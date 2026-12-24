package local.messenger.service;

import local.messenger.config.Settings;

import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Duration;
import java.util.UUID;
import java.util.regex.Pattern;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.http.ResponseCookie;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

@Component
public final class Sessions {
    public enum Role {
        USER("still_user", "/api/user"), ADMIN("still_admin", "/api/admin");
        final String cookie;
        final String path;
        Role(String cookie, String path) { this.cookie = cookie; this.path = path; }
    }

    public record Identity(UUID accountId, String token) {}
    private static final Duration SESSION_TTL = Duration.ofHours(12);
    private static final Pattern TOKEN = Pattern.compile("[a-f0-9-]{36}");
    private final StringRedisTemplate redis;
    private final Settings settings;

    private final JdbcTemplate db;

    Sessions(StringRedisTemplate redis, Settings settings, JdbcTemplate db) {
        this.redis = redis;
        this.settings = settings;
        this.db = db;
    }

    public Identity find(HttpServletRequest request, Role role) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) return null;
        for (Cookie cookie : cookies) {
            String token = cookie.getValue();
            if (cookie.getName().equals(role.cookie) && TOKEN.matcher(token).matches()) {
                String id = redis.opsForValue().get(key(role, token));
                if (id != null) return new Identity(UUID.fromString(id), token);
            }
        }
        return null;
    }

    public Identity require(HttpServletRequest request, Role role) {
        Identity identity = find(request, role);
        if (identity == null) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "Sign in first");
        return identity;
    }

    public void start(HttpServletRequest request, HttpServletResponse response, Role role, UUID id) {
        end(request, role);
        String token = UUID.randomUUID().toString();
        redis.opsForValue().set(key(role, token), id.toString(), SESSION_TTL);
        cookie(response, role, token, SESSION_TTL);
    }

    public void clear(HttpServletRequest request, HttpServletResponse response, Role role) {
        end(request, role);
        cookie(response, role, "", Duration.ZERO);
    }

    private void end(HttpServletRequest request, Role role) {
        Identity current = find(request, role);
        if (current != null) {
            if (role == Role.USER) {
                db.update("delete from browser_push_devices where owner=? and session_binding=md5(?)",
                        current.accountId(), current.token());
            }
            redis.delete(key(role, current.token()));
        }
    }

    public boolean active(Identity identity) {
        return Boolean.TRUE.equals(redis.hasKey(key(Role.USER, identity.token())));
    }

    private void cookie(HttpServletResponse response, Role role, String value, Duration maxAge) {
        response.addHeader("Set-Cookie", ResponseCookie.from(role.cookie, value).path(role.path)
                .httpOnly(true).secure("https".equals(settings.origin.getScheme())).sameSite("Strict").maxAge(maxAge).build().toString());
    }

    private String key(Role role, String token) {
        return "still:session:" + role.name() + ":" + (role == Role.USER && settings.googleLogin() ? "google:" : "") + token;
    }
}
