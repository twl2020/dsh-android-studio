package dev.dsh.androidassistant

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.net.Socket
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.security.interfaces.RSAPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Date
import javax.net.ssl.SSLContext
import javax.net.ssl.X509KeyManager
import javax.net.ssl.X509TrustManager
import javax.security.auth.x500.X500Principal

internal data class Endpoint(val fingerprint: String, val port: Int)

/** Only shell can obtain the current non-secret anti-impersonation hint. */
class IdentityProvider : ContentProvider() {
    override fun onCreate() = true
    override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
        if (Binder.getCallingUid() != 2000 || method != "identity") throw SecurityException()
        val active = SessionService.endpoint ?: return Bundle.EMPTY
        return Bundle().apply {
            putString("fingerprint", active.fingerprint)
            putInt("port", active.port)
        }
    }
    override fun getType(uri: Uri): String? = null
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?): Cursor = throw SecurityException()
    override fun insert(uri: Uri, values: ContentValues?): Uri = throw SecurityException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = throw SecurityException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?,
        selectionArgs: Array<out String>?): Int = throw SecurityException()
}

private const val ALIAS = "dsh.assistant.identity.v1"

internal class DeviceIdentity : X509KeyManager {
    private val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private val certificate: X509Certificate
    val fingerprint: String

    init {
        if (!store.containsAlias(ALIAS)) {
            val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_NONE)
                .setCertificateSubject(X500Principal("CN=DSH Android Assistant"))
                .setCertificateNotBefore(Date(System.currentTimeMillis() - 86_400_000L))
                .setCertificateNotAfter(Date(System.currentTimeMillis() + 3650L * 86_400_000))
                .build()
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
                initialize(spec)
                generateKeyPair()
            }
        }
        certificate = store.getCertificate(ALIAS) as X509Certificate
        certificate.checkValidity()
        certificate.verify(certificate.publicKey)
        fingerprint = digest(certificate.encoded)
    }

    override fun getPrivateKey(alias: String?): PrivateKey? =
        if (alias == ALIAS) store.getKey(alias, null) as PrivateKey else null
    override fun getCertificateChain(alias: String?) = if (alias == ALIAS) arrayOf(certificate) else null
    override fun chooseServerAlias(type: String?, issuers: Array<out Principal>?, socket: Socket?) =
        if (type == "EC") ALIAS else null
    override fun getServerAliases(type: String?, issuers: Array<out Principal>?) =
        if (type == "EC") arrayOf(ALIAS) else null
    override fun chooseClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?): String? = null
    override fun getClientAliases(type: String?, issuers: Array<out Principal>?): Array<String>? = null

    fun context(pin: String?) = SSLContext.getInstance("TLSv1.3").apply {
        init(arrayOf(this@DeviceIdentity), arrayOf(HostVerifier(pin)), null)
    }
}

/** TLS CertificateVerify proves possession; first-use trust is not granted until local consent. */
private class HostVerifier(private val pin: String?) : X509TrustManager {
    override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        throw CertificateException()
    }
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        try {
            val cert = requireNotNull(chain?.singleOrNull())
            val key = cert.publicKey as RSAPublicKey
            require(key.modulus.bitLength() == 2048 && cert.subjectX500Principal == cert.issuerX500Principal)
            cert.checkValidity()
            cert.verify(key)
            require(pin == null || pin == digest(cert.encoded))
        } catch (e: Exception) {
            throw CertificateException("Client identity not accepted", e)
        }
    }
}
