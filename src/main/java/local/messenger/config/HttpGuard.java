package local.messenger.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Set;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

@Component
final class HttpGuard extends OncePerRequestFilter {
    private static final String RELEASE = System.getenv("RENDER_GIT_COMMIT");
    private final Settings settings;
    private static final Set<String> SAFE = Set.of("GET", "HEAD", "OPTIONS");

    HttpGuard(Settings settings) {
        this.settings = settings;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws IOException, ServletException {
        String path = request.getRequestURI();
        if (path.contains(";") || path.contains("%") || path.contains("//") || path.contains("\\")
                || java.util.Arrays.stream(path.split("/")).anyMatch(segment -> segment.equals(".") || segment.equals(".."))) {
            response.sendError(400);
            return;
        }
        boolean api = path.startsWith("/api/");
        boolean asset = path.startsWith("/assets/");
        response.setHeader("Cache-Control", asset ? "public, max-age=31536000, immutable" : "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; worker-src 'self'; "
                + "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:"
                + (settings.googleLogin() ? " https://lh3.googleusercontent.com" : "") + "; media-src 'self' blob:; "
                + "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; connect-src 'self' "
                + settings.origin.toString().replaceFirst("^http", "ws") + " " + settings.uploadOrigin);
        if (path.equals("/healthz")) {
            chain.doFilter(request, response);
            return;
        }
        String gateway = request.getHeader("X-Still-Gateway");
        boolean trustedProxy = !settings.proxyToken.isEmpty() && gateway != null
                && MessageDigest.isEqual(settings.proxyToken.getBytes(StandardCharsets.UTF_8), gateway.getBytes(StandardCharsets.UTF_8));
        String host = request.getHeader("Host");
        boolean canonical = settings.origin.getRawAuthority().equals(host);
        boolean proxied = trustedProxy && !settings.proxyUpstream.isEmpty() && settings.proxyUpstream.equals(host)
                && settings.origin.getRawAuthority().equals(request.getHeader("X-Still-Public-Host"));
        if ((!canonical && !proxied) || (!settings.proxyToken.isEmpty() && !trustedProxy)) {
            response.sendError(403);
            return;
        }
        if (path.equals("/") && RELEASE!=null && RELEASE.matches("[0-9a-f]{40}")) {
            response.setHeader("X-Vesper-Release",RELEASE);
        }
        if (api) {
            response.setHeader("X-Messenger-Instance", settings.instance);
            if (!settings.development && !(settings.googleLogin() && path.startsWith("/api/user/"))) {
                response.sendError(404);
                return;
            }
            if ((!SAFE.contains(request.getMethod()) || path.equals("/api/user/events"))
                    && !settings.origin.toString().equals(request.getHeader("Origin"))) {
                response.sendError(403);
                return;
            }
            if (request.getContentLengthLong() > 131_072 || request.getHeader("Transfer-Encoding") != null) {
                response.sendError(413);
                return;
            }
        }
        chain.doFilter(request, response);
    }
}
