package local.messenger.service;

import local.messenger.config.Settings;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

@Component
public class Accounts {
    public record Account(UUID id, String name, String handle, String avatar, boolean verified) {}
    public record AdminAccount(UUID id, String name, String handle, String role) {}
    public record Device(String publicKey, List<String> publicKeys) {}
    public static final UUID ADMIN = UUID.fromString("10000000-0000-4000-8000-000000000001");
    private static final String COLUMNS = "id,name,handle,avatar_version,google_picture,verified";
    static final RowMapper<Account> ACCOUNT = (rs, n) -> {
        UUID id = rs.getObject("id", UUID.class);
        return new Account(id, rs.getString("name"), rs.getString("handle"),
                avatarUrl(id, rs.getObject("avatar_version", UUID.class), rs.getString("google_picture")), rs.getBoolean("verified"));
    };
    private final JdbcTemplate db;
    private final StringRedisTemplate redis;
    private final ObjectMapper json;
    private final boolean google;
    private final String directoryKey;
    private volatile Account bot;

    public void seedBot() {
        db.update("insert into accounts(id,name,handle,role) values (?,?,'vesper-bot','USER') on conflict (handle) do nothing",
                UUID.randomUUID(), "Vesper Bot");
        bot = db.queryForObject("select " + COLUMNS
                + " from accounts where handle='vesper-bot' and role='USER' and google_subject is null", ACCOUNT);
    }

    boolean isBot(UUID id) {
        Account current = bot;
        return current != null && current.id().equals(id);
    }

    public List<Account> contacts() {
        Account current = bot;
        if (current == null) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Starting directory");
        var contacts = new java.util.ArrayList<Account>();
        contacts.add(current);
        contacts.addAll(users());
        return contacts;
    }

    Accounts(JdbcTemplate db, StringRedisTemplate redis, ObjectMapper json, Settings settings) {
        this.db = db;
        this.redis = redis;
        this.json = json;
        google = settings.googleLogin();
        directoryKey = "still:directory:v3:" + google;
    }

    public List<Account> users() {
        String cached = redis.opsForValue().get(directoryKey);
        try {
            if (cached != null) return json.readerForListOf(Account.class).readValue(cached);
            List<Account> users = db.query("select " + COLUMNS
                    + " from accounts where role='USER' and handle<>'vesper-bot' and (google_subject is not null)=? order by lower(name),handle", ACCOUNT, google);
            redis.opsForValue().set(directoryKey, json.writeValueAsString(users), Duration.ofSeconds(15));
            return users;
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Directory serialization failed", e);
        }
    }

    public List<AdminAccount> all() {
        return db.query("select id,name,handle,role from accounts order by role,lower(name),handle", (rs, n) ->
                new AdminAccount(rs.getObject("id", UUID.class), rs.getString("name"), rs.getString("handle"), rs.getString("role")));
    }

    public Account user(UUID id) {
        if (id == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Account is required");
        return db.query("select " + COLUMNS + " from accounts where id=? and role='USER' and handle<>'vesper-bot' and (google_subject is not null)=?", ACCOUNT, id, google)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Account unavailable"));
    }

    public Account create(String name, String handle) {
        name = name == null ? "" : name.strip();
        handle = handle == null ? "" : handle.strip().toLowerCase(Locale.ROOT);
        if (name.isEmpty() || name.length() > 80 || name.codePoints().anyMatch(Character::isISOControl) || !handle.matches("[a-z0-9_]{3,30}")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Use a display name and a handle of 3–30 letters, digits, or underscores");
        }
        Account account = new Account(UUID.randomUUID(), name, handle, null, false);
        try {
            db.update("insert into accounts(id,name,handle,role) values (?,?,?,'USER')", account.id(), name, handle);
        } catch (DuplicateKeyException e) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "That handle is taken");
        }
        redis.delete("still:directory:v3:false");
        return account;
    }

    Account googleUser(String subject, String fullName, String picture) {
        String clean = fullName == null ? "" : fullName.replaceAll("\\p{Cc}", "").strip();
        String name = clean.isEmpty() ? "Vesper member" : clean.substring(0, clean.offsetByCodePoints(0, Math.min(80, clean.codePointCount(0, clean.length()))));
        String stem = name.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "_").replaceAll("^_|_$", "");
        if (stem.length() < 3) stem = "vesper";
        for (int attempt = 0; attempt < 3; attempt++) {
            UUID id = UUID.randomUUID();
            String handle = attempt == 0 ? stem.substring(0, Math.min(30, stem.length()))
                    : stem.substring(0, Math.min(23, stem.length())) + "_" + id.toString().substring(30);
            try {
                Account account = db.queryForObject("""
                        insert into accounts(id,name,handle,role,google_subject,google_picture)
                        values(?,?,?,'USER',?,?)
                        on conflict (google_subject) do update set
                            name=case when ? then accounts.name else excluded.name end,
                            google_picture=coalesce(excluded.google_picture,accounts.google_picture)
                        returning
                        """ + COLUMNS, ACCOUNT, id, name, handle, subject, picture, clean.isEmpty());
                redis.delete(directoryKey);
                return account;
            } catch (DuplicateKeyException ignored) {
                // A local handle collision is retried with a new UUID.
            }
        }
        throw new IllegalStateException("Could not allocate an account handle");
    }

    static String avatarUrl(UUID id, UUID version, String picture) {
        return version == null ? picture : "/api/user/accounts/" + id + "/avatar?v=" + version;
    }

    public Account updateAvatar(UUID id, byte[] image) {
        if (db.update("update accounts set avatar=?,avatar_version=? where id=? and role='USER' and (google_subject is not null)=?",
                image, image == null ? null : UUID.randomUUID(), id, google) != 1) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Account unavailable");
        }
        redis.delete(directoryKey);
        return user(id);
    }

    public byte[] avatar(UUID id) {
        return db.query("select avatar from accounts where id=? and role='USER' and avatar is not null and (google_subject is not null)=?",
                (rs, n) -> rs.getBytes(1), id, google).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Profile photo unavailable"));
    }

    public Device device(UUID id) {
        return db.query("""
                select a.device_key,k.public_key from accounts a
                left join account_browser_keys k on k.account_id=a.id
                where a.id=? and a.role='USER' and a.handle<>'vesper-bot' and (a.google_subject is not null)=?
                order by k.key_hash
                """, rows -> {
                    if (!rows.next()) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Account unavailable");
                    String primary = rows.getString(1);
                    var keys = new java.util.ArrayList<String>();
                    if (primary != null) keys.add(primary);
                    do {
                        String extra = rows.getString(2);
                        if (extra != null) keys.add(extra);
                    } while (rows.next());
                    return new Device(primary, List.copyOf(keys));
                }, id, google);
    }

    @org.springframework.transaction.annotation.Transactional
    public Device enroll(UUID id, String key) {
        if (key == null || key.length() > 8192 || !key.startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----")
                || !key.stripTrailing().endsWith("-----END PGP PUBLIC KEY BLOCK-----") || key.contains("PRIVATE KEY")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "A public device key is required");
        }
        db.update("update accounts set device_key=? where id=? and role='USER' and device_key is null", key, id);
        Device device = device(id);
        if (!key.equals(device.publicKey())) {
            db.queryForObject("select id from accounts where id=? for update", UUID.class, id);
            device = device(id);
            if (device.publicKeys().contains(key)) return device;
            if (device.publicKeys().size() >= 32) throw new ResponseStatusException(HttpStatus.CONFLICT, "Browser key limit reached");
            db.update("insert into account_browser_keys(account_id,key_hash,public_key) values (?,sha256(convert_to(?, 'UTF8')),?) on conflict do nothing",
                    id, key, key);
            return device(id);
        }
        return device;
    }
}
