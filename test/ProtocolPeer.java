package dev.dsh.androidassistant;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.net.ssl.*;
import kotlin.Unit;

// JVM-only fixture, compiled *outside* the Android app and the DSH bundle.
// The network parser, protocol and client certificate verifier are the actual
// Kotlin release classes. JSSE, a throwaway EC key and scripted button choices
// replace Android's TLS provider, AndroidKeyStore and the phone UI respectively.
public final class ProtocolPeer {
    private static String saved;
    private static long now() { return System.nanoTime() / 1_000_000L; }

    public static void main(String[] args) throws Exception {
        char[] password = System.getenv("DSA_FIXTURE_PASSWORD").toCharArray();
        var keys = KeyStore.getInstance(new File(args[0]), password);
        var km = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        km.init(keys, password);
        var phone = ProtocolKt.digest(keys.getCertificate("loopback").getEncoded());
        var buttons = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.US_ASCII));
        for (int round = 0; round < 6; round++) {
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
                    } catch (SSLHandshakeException | SocketException rejected) {
                        // A pin rejection can close TLS 1.3 before the client's
                        // final handshake flight reaches the server.
                        if (round == 0) continue;
                        throw rejected;
                    }
                    if (!"TLSv1.3".equals(peer.getSession().getProtocol())) throw new AssertionError();
                    var input = new BufferedInputStream(peer.getInputStream());
                    if (round == 0) {
                        // Wrong server pin: the client must not send even a hello.
                        try {
                            if (input.read() != -1) throw new AssertionError("unexpected application data");
                        } catch (SocketException closed) { /* abortive close */ }
                        continue;
                    }
                    var host = ProtocolKt.digest(peer.getSession().getPeerCertificates()[0].getEncoded());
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
                    while (!protocol.getEnded()) {
                        protocol.receive(ProtocolKt.readFrame(input), now());
                        var view = protocol.getState();
                        if (view.getPhase() == Phase.PAIR || view.getPhase() == Phase.REQUEST) {
                            protocol.choose(Choice.valueOf(buttons.readLine()), view.getRevision(), now());
                        }
                        protocol.tick(now());
                    }
                }
            }
        }
        if (saved != null) throw new AssertionError("phone still paired");
    }
}
