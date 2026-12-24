package local.messenger.service;

import local.messenger.config.Settings;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.jwk.source.JWKSourceBuilder;
import com.nimbusds.jose.proc.JWSVerificationKeySelector;
import com.nimbusds.jose.proc.SecurityContext;
import com.nimbusds.jose.util.DefaultResourceRetriever;
import com.nimbusds.jwt.proc.DefaultJWTProcessor;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.net.URI;
import java.net.MalformedURLException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Set;
import java.util.UUID;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.*;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.util.LinkedMultiValueMap;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.util.UriComponentsBuilder;

@RestController
@RequestMapping(GoogleLogin.PATH)
final class GoogleLogin {
    static final String PATH = "/api/user/auth/google";
    private static final String COOKIE = "vesper_google";
    private static final String KEY = "vesper:google:";
    private static final Duration LIFETIME = Duration.ofMinutes(8);
    private static final Set<String> ISSUERS = Set.of("https://accounts.google.com", "accounts.google.com");
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Base64.Encoder BASE64 = Base64.getUrlEncoder().withoutPadding();
    private final Settings settings;
    private final Sessions sessions;
    private final Accounts accounts;
    private final StringRedisTemplate redis;
    private final ObjectMapper json;
    private final RestClient http;
    private final DefaultJWTProcessor<SecurityContext> verifier = new DefaultJWTProcessor<>();

    record Attempt(String nonce, String verifier, String next) {}
    record Token(@JsonProperty("id_token") String idToken) {}

    GoogleLogin(Settings settings, Sessions sessions, Accounts accounts, StringRedisTemplate redis, ObjectMapper json)
            throws MalformedURLException {
        this.settings = settings;
        this.sessions = sessions;
        this.accounts = accounts;
        this.redis = redis;
        this.json = json;
        var timeouts = new SimpleClientHttpRequestFactory();
        timeouts.setConnectTimeout(4000);
        timeouts.setReadTimeout(5000);
        http = RestClient.builder().requestFactory(timeouts).build();
        var keys = JWKSourceBuilder.<SecurityContext>create(URI.create("https://www.googleapis.com/oauth2/v3/certs").toURL(),
                new DefaultResourceRetriever(4000, 5000, 65_536)).cache(true).rateLimited(true).build();
        verifier.setJWSKeySelector(new JWSVerificationKeySelector<>(JWSAlgorithm.RS256, keys));
    }

    @GetMapping("/start")
    ResponseEntity<Void> start(HttpServletRequest request, HttpServletResponse response,
            @RequestParam(required=false) UUID post, @RequestParam(required=false) UUID review)
            throws com.fasterxml.jackson.core.JsonProcessingException {
        requireConfigured();
        String next = post == null ? "/" : "/?post=" + post + (review == null ? "" : "#review-" + review);
        if (sessions.find(request, Sessions.Role.USER) != null) return redirect(URI.create(next));
        String state = randomToken();
        var attempt = new Attempt(randomToken(), randomToken(), next);
        redis.opsForValue().set(KEY + state, json.writeValueAsString(attempt), LIFETIME);
        cookie(response, state, LIFETIME);
        return redirect(UriComponentsBuilder.fromUriString("https://accounts.google.com/o/oauth2/v2/auth")
                .queryParam("client_id", settings.googleClientId)
                .queryParam("redirect_uri", settings.origin + PATH + "/callback")
                .queryParam("response_type", "code")
                .queryParam("scope", "openid profile")
                .queryParam("state", state)
                .queryParam("nonce", attempt.nonce())
                .queryParam("code_challenge", challenge(attempt.verifier()))
                .queryParam("code_challenge_method", "S256")
                .queryParam("prompt", "select_account")
                .build().encode().toUri());
    }

    @GetMapping("/callback")
    ResponseEntity<Void> complete(HttpServletRequest request, HttpServletResponse response,
            @RequestParam(required=false) String state, @RequestParam(required=false) String code) {
        requireConfigured();
        if (state == null || !state.matches("[A-Za-z0-9_-]{43}") || !sameBrowser(request, state)) {
            return redirect(URI.create("/?login=failed"));
        }
        cookie(response, "", Duration.ZERO);
        String saved = redis.opsForValue().getAndDelete(KEY + state);
        if (saved == null) return redirect(URI.create("/?login=failed"));
        String retry = "/?login=failed";
        try {
            var attempt = json.readValue(saved, Attempt.class);
            if (attempt.next().startsWith("/?post=")) retry += "&" + attempt.next().substring(2);
            if (code == null || code.isBlank() || code.length() > 2048) return redirect(URI.create(retry));
            var form = new LinkedMultiValueMap<String, String>();
            form.add("grant_type", "authorization_code");
            form.add("code", code);
            form.add("client_id", settings.googleClientId);
            form.add("client_secret", settings.googleClientSecret);
            form.add("redirect_uri", settings.origin + PATH + "/callback");
            form.add("code_verifier", attempt.verifier());
            Token token = http.post().uri("https://oauth2.googleapis.com/token").contentType(MediaType.APPLICATION_FORM_URLENCODED)
                    .body(form).retrieve().body(Token.class);
            if (token == null || token.idToken() == null) return redirect(URI.create(retry));

            var claims = verifier.process(token.idToken(), null);
            String subject = claims.getSubject();
            String party = claims.getStringClaim("azp");
            if (claims.getIssuer() == null || !ISSUERS.contains(claims.getIssuer())
                    || !claims.getAudience().contains(settings.googleClientId)
                    || ((party != null || claims.getAudience().size() != 1) && !settings.googleClientId.equals(party))
                    || claims.getExpirationTime() == null || !claims.getExpirationTime().toInstant().isAfter(Instant.now())
                    || !attempt.nonce().equals(claims.getStringClaim("nonce"))
                    || subject == null || subject.isBlank() || subject.length() > 255) {
                return redirect(URI.create(retry));
            }
            var account = accounts.googleUser(subject, claims.getStringClaim("name"), picture(claims.getStringClaim("picture")));
            sessions.start(request, response, Sessions.Role.USER, account.id());
            return redirect(URI.create(attempt.next()));
        } catch (Exception failure) {
            LoggerFactory.getLogger(GoogleLogin.class).warn("Google sign-in could not complete ({})", failure.getClass().getSimpleName());
            return redirect(URI.create(retry));
        }
    }

    private static String picture(String value) {
        if (value == null || value.length() > 2048) return null;
        try {
            var uri = URI.create(value);
            return "https".equals(uri.getScheme()) && "lh3.googleusercontent.com".equals(uri.getHost())
                    && uri.getPort() == -1 && uri.getRawUserInfo() == null ? uri.toASCIIString() : null;
        } catch (IllegalArgumentException invalid) {
            return null;
        }
    }

    private static boolean sameBrowser(HttpServletRequest request, String state) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) return false;
        for (Cookie cookie : cookies) if (COOKIE.equals(cookie.getName()) && state.equals(cookie.getValue())) return true;
        return false;
    }

    private void cookie(HttpServletResponse response, String state, Duration age) {
        response.addHeader("Set-Cookie", ResponseCookie.from(COOKIE, state).httpOnly(true).sameSite("Lax")
                .secure("https".equals(settings.origin.getScheme())).maxAge(age).path(PATH).build().toString());
    }

    private void requireConfigured() {
        if (!settings.googleLogin()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    private static String randomToken() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return BASE64.encodeToString(bytes);
    }

    private static String challenge(String verifier) {
        try {
            return BASE64.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static ResponseEntity<Void> redirect(URI location) {
        return ResponseEntity.status(HttpStatus.SEE_OTHER).location(location).build();
    }
}
