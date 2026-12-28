package dev.dsh.androidassistant;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.net.ssl.*;
import kotlin.Unit;

// JVM-only negative-path fixture. Same real Kotlin protocol classes as
// ProtocolPeer, but each round attempts one hostile step and reports the exact
// refusal point instead of driving the happy path.
public final class HostilePeer {
    private static String saved;
    private static long now() { return System.nanoTime() / 1_000_000L; }

    public static void main(String[] args) throws Exception {
        char[] password = System.getenv("DSA_FIXTURE_PASSWORD").toCharArray();
        var keys = KeyStore.getInstance(new File(args[0]), password);
        var km = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        km.init(keys, password);
        var phone = ProtocolKt.digest(keys.getCertificate("loopback").getEncoded());
        for (int round = 0; round < 5; round++) {
            var ctx = SSLContext.getInstance("TLSv1.3");
            ctx.init(km.getKeyManagers(), new TrustManager[]{new HostVerifier(saved)}, null);
            try (var server = (SSLServerSocket) ctx.getServerSocketFactory().createServerSocket(
                     0, 1, InetAddress.getByName("127.0.0.1"))) {
                server.setEnabledProtocols(new String[]{"TLSv1.3"});
                server.setNeedClientAuth(true);
                server.setSoTimeout(12000);
                System.out.println(server.getLocalPort() + " " + phone);
                try (var peer = (SSLSocket) server.accept()) {
                    peer.setSoTimeout(6000);
                    try {
                        peer.startHandshake();
                    } catch (SSLHandshakeException | SocketException refused) {
                        // Round 1 must learn the honest host pin before any
                        // comparison; later rounds verify the TLS layer refuses
                        // a certificate that does not match it.
                        if (round == 1) { System.out.println("REJECT:tls"); continue; }
                        throw refused;
                    }
                    var host = ProtocolKt.digest(peer.getSession().getPeerCertificates()[0].getEncoded());
                    if (round == 0) {
                        saved = host;
                        System.out.println("HOST:" + host);
                        continue;
                    }
                    var input = new BufferedInputStream(peer.getInputStream());
                    var output = peer.getOutputStream();
                    var protocol = new Protocol(phone, host, "测试机 A", () -> saved,
                        pin -> { saved = pin; return Unit.INSTANCE; }, line -> {
                            try {
                                output.write((line + "\n").getBytes(StandardCharsets.UTF_8));
                                output.flush();
                            } catch (IOException e) { throw new UncheckedIOException(e); }
                            return Unit.INSTANCE;
                        }, state -> { System.out.println(state.getPhase() + ":" + state.getCode()); return Unit.INSTANCE; },
                        now(), "15");
                    var name = switch (round) {
                        case 2 -> "check";
                        case 3 -> "sid";
                        default -> "limit";
                    };
                    try {
                        while (!protocol.getEnded()) protocol.receive(ProtocolKt.readFrame(input), now());
                        System.out.println("ACCEPTED:" + name);
                    } catch (Exception refused) {
                        System.out.println("REJECT:" + name);
                    }
                }
            }
        }
    }
}
