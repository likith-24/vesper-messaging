package local.messenger.controller;

import com.nimbusds.jose.jwk.ECKey;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.spec.*;
import java.util.Base64;
import javax.crypto.*;
import javax.crypto.spec.*;

final class WebPushPayload {
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final ECParameterSpec CURVE = curve();

    private static ECParameterSpec curve() {
        try {
            var parameters = AlgorithmParameters.getInstance("EC");
            parameters.init(new ECGenParameterSpec("secp256r1"));
            return parameters.getParameterSpec(ECParameterSpec.class);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    static byte[] point(ECKey key) {
        return join(new byte[] {4}, key.getX().decode(), key.getY().decode());
    }

    static PublicKey parsePoint(byte[] point) throws GeneralSecurityException {
        if (point.length != 65 || point[0] != 4) throw new InvalidKeySpecException("Invalid push public key");
        return KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(
                new ECPoint(new BigInteger(1,point,1,32), new BigInteger(1,point,33,32)), CURVE));
    }

    static byte[] encode(byte[] message, String receiver, String secret) throws GeneralSecurityException {
        byte[] receiverPoint = Base64.getUrlDecoder().decode(receiver);
        var generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(CURVE);
        var sender = generator.generateKeyPair();
        var senderKey = new ECKey.Builder(com.nimbusds.jose.jwk.Curve.P_256,
                (java.security.interfaces.ECPublicKey)sender.getPublic()).build();
        byte[] senderPoint = point(senderKey);
        var agreement = KeyAgreement.getInstance("ECDH");
        agreement.init(sender.getPrivate());
        agreement.doPhase(parsePoint(receiverPoint), true);

        // RFC 8291 and RFC 8188 single-record aes128gcm.
        byte[] auth = Base64.getUrlDecoder().decode(secret);
        byte[] keyInfo = join(ascii("WebPush: info\0"), receiverPoint, senderPoint);
        byte[] inputKey = hmac(hmac(auth, agreement.generateSecret()), join(keyInfo,new byte[] {1}));
        byte[] salt = new byte[16];
        RANDOM.nextBytes(salt);
        byte[] prk = hmac(salt,inputKey);
        byte[] key = java.util.Arrays.copyOf(hmac(prk,ascii("Content-Encoding: aes128gcm\0\1")),16);
        byte[] nonce = java.util.Arrays.copyOf(hmac(prk,ascii("Content-Encoding: nonce\0\1")),12);
        var cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE,new SecretKeySpec(key,"AES"),new GCMParameterSpec(128,nonce));
        byte[] encrypted = cipher.doFinal(join(message,new byte[] {2}));
        return ByteBuffer.allocate(21+senderPoint.length+encrypted.length).put(salt).putInt(4096)
                .put((byte)senderPoint.length).put(senderPoint).put(encrypted).array();
    }
    private static byte[] ascii(String text) { return text.getBytes(StandardCharsets.US_ASCII); }
    private static byte[] hmac(byte[] key, byte[] data) throws GeneralSecurityException {
        var mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key,"HmacSHA256"));
        return mac.doFinal(data);
    }
    private static byte[] join(byte[]... parts) {
        var buffer = ByteBuffer.allocate(java.util.Arrays.stream(parts).mapToInt(part -> part.length).sum());
        for (byte[] part : parts) buffer.put(part);
        return buffer.array();
    }
}
