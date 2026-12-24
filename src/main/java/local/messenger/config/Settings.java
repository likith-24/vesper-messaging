package local.messenger.config;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;
import java.util.UUID;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

@Component
public final class Settings {
    public final boolean development;
    final String proxyToken;
    final String proxyUpstream;
    public final String storageRegion;
    public final URI origin;
    public final URI storage;
    public final URI uploadOrigin;
    public final String accessKey;
    public final String secretKey;
    public final String bucket;
    public final String ffprobe;
    public final String ffmpeg;
    public final int fileLimit;
    public final int storyLimit;
    public final String instance;
    public final String googleClientId;
    public final String googleClientSecret;
    private static final Set<String> LOOPBACK = Set.of("127.0.0.1", "localhost", "[::1]");

    Settings(Environment env) {
        development = "true".equals(env.getProperty("MESSENGER_LOCAL_DEV"));
        origin = URI.create(env.getProperty("PUBLIC_ORIGIN", "http://127.0.0.1:8080"));
        googleClientId = env.getProperty("GOOGLE_CLIENT_ID", "").strip();
        googleClientSecret = env.getProperty("GOOGLE_CLIENT_SECRET", "").strip();
        if (!development) {
            if (!googleLogin()) throw new IllegalArgumentException("Configure both Google OAuth credentials for production");
            if (!httpsOrigin(origin) || !origin.getRawPath().isEmpty())
                throw new IllegalArgumentException("PUBLIC_ORIGIN must be an HTTPS origin without a path");
        }
        String bind = env.getProperty("server.address", "127.0.0.1");
        boolean privateProxy = "true".equals(env.getProperty("PRIVATE_PROXY_BACKEND"));
        proxyToken = privateProxy ? required(env, "PRIVATE_PROXY_TOKEN") : "";
        proxyUpstream = !development && privateProxy ? env.getProperty("PRIVATE_PROXY_UPSTREAM", "").strip() : "";
        if (privateProxy && proxyToken.length() < 20) throw new IllegalArgumentException("Private proxy requires a gateway token");
        if (development && (!LOOPBACK.contains(origin.getHost()) || !"http".equals(origin.getScheme())
                || origin.getPort() < 1 || origin.getRawUserInfo() != null || !origin.getRawPath().isEmpty()
                || origin.getRawQuery() != null || origin.getRawFragment() != null
                || (!LOOPBACK.contains(bind) && !privateProxy))) {
            throw new IllegalArgumentException("Local development requires a loopback HTTP origin and a loopback bind or private proxy backend");
        }
        storage = URI.create(env.getProperty("S3_ENDPOINT", "http://127.0.0.1:9010"));
        uploadOrigin = URI.create(env.getProperty("S3_UPLOAD_ORIGIN", "http://127.0.0.1:9010"));
        if (development && !LOOPBACK.contains(uploadOrigin.getHost())
                && !(usesAwsS3() && awsS3Origin(uploadOrigin))) {
            throw new IllegalArgumentException("Development uploads require loopback or the configured HTTPS S3 origin in us-east-1");
        }
        if (!development) {
            if (!httpsOrigin(storage) || !httpsOrigin(uploadOrigin))
                throw new IllegalArgumentException("Production object storage requires HTTPS origins");
            if (env.getProperty("DATABASE_URL", "").isBlank()) required(env, "DATABASE_HOST");
            required(env, "DATABASE_USER");
            required(env, "DATABASE_PASSWORD");
            if (env.getProperty("REDIS_URL", "").isBlank()) required(env, "REDIS_HOST");
        }
        accessKey = development ? env.getProperty("S3_ACCESS_KEY", "review-local-database") : required(env, "S3_ACCESS_KEY");
        secretKey = development ? env.getProperty("S3_SECRET_KEY", "review-local-storage-only") : required(env, "S3_SECRET_KEY");
        bucket = development ? env.getProperty("S3_BUCKET", "still-media") : required(env, "S3_BUCKET");
        storageRegion = env.getProperty("S3_REGION", "us-east-1");
        ffprobe = resolveProbe(env.getProperty("FFPROBE"));
        ffmpeg = env.getProperty("FFMPEG","ffmpeg");
        fileLimit = limit(env, "ATTACHMENT_LIMIT_MIB", 64);
        storyLimit = limit(env, "STORY_LIMIT_MIB", 32);
        instance = env.getProperty("INSTANCE_NAME", UUID.randomUUID().toString());
    }

    private static boolean httpsOrigin(URI value) {
        return "https".equals(value.getScheme()) && value.getHost() != null && value.getRawUserInfo() == null
                && (value.getRawPath().isEmpty() || "/".equals(value.getRawPath()))
                && value.getRawQuery() == null && value.getRawFragment() == null;
    }

    private static String required(Environment env, String key) {
        String value = env.getProperty(key, "");
        if (value.isBlank()) throw new IllegalArgumentException("Set " + key + " for this deployment");
        return value;
    }

    public boolean usesAwsS3() { return awsS3Origin(storage); }

    private static boolean awsS3Origin(URI uri) {
        return "https".equalsIgnoreCase(uri.getScheme())
                && ("s3.us-east-1.amazonaws.com".equalsIgnoreCase(uri.getHost())
                    || "s3.amazonaws.com".equalsIgnoreCase(uri.getHost()))
                && (uri.getPort() == -1 || uri.getPort() == 443) && uri.getRawUserInfo() == null
                && (uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath()))
                && uri.getRawQuery() == null && uri.getRawFragment() == null;
    }

    private static String resolveProbe(String configured) {
        if (configured != null && !configured.isBlank()) return configured;
        if (System.getProperty("os.name").startsWith("Windows")) {
            Path bundled = Path.of(".runtime/windows/tools/node_modules/@ffprobe-installer/win32-x64/ffprobe.exe");
            if (Files.isRegularFile(bundled)) return bundled.toAbsolutePath().normalize().toString();
        }
        return "ffprobe";
    }

    public boolean googleLogin() { return !googleClientId.isEmpty() && !googleClientSecret.isEmpty(); }
    public boolean testLogin() { return development && !googleLogin(); }

    private int limit(Environment env, String name, int fallback) {
        int mib = env.getProperty(name, Integer.class, fallback);
        if (mib < 1 || mib > 256) throw new IllegalArgumentException(name + " must be 1–256");
        return mib * 1024 * 1024;
    }
}
