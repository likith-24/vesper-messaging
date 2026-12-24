package local.messenger.config;

import local.messenger.service.Accounts;
import local.messenger.service.Media;

import java.sql.Connection;
import org.springframework.util.DigestUtils;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.init.ScriptUtils;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

@Component
public final class Startup implements ApplicationRunner {
    private volatile boolean ready;
    private final JdbcTemplate db;
    private final TransactionTemplate transaction;
    private final StringRedisTemplate redis;
    private final Accounts accounts;
    private final Media media;
    private final Settings settings;

    Startup(JdbcTemplate db, TransactionTemplate transaction, StringRedisTemplate redis, Media media, Settings settings, Accounts accounts) {
        this.db = db;
        this.transaction = transaction;
        this.redis = redis;
        this.media = media;
        this.accounts = accounts;
        this.settings = settings;
    }

    public boolean healthy() {
        if (!ready) return false;
        try {
            db.queryForObject("select 1", Integer.class);
            redis.hasKey("still:readiness");
            return true;
        } catch (org.springframework.dao.DataAccessException error) {
            return false;
        }
    }

    @Override
    public void run(ApplicationArguments args) throws InterruptedException {
        ClassPathResource schema = new ClassPathResource("schema.sql");
        String revision;
        try (var stream = schema.getInputStream()) {
            revision = DigestUtils.md5DigestAsHex(stream);
        } catch (java.io.IOException error) {
            throw new IllegalStateException("Cannot read database schema", error);
        }
        RuntimeException last = null;
        for (int attempt = 0; attempt < 15; attempt++) {
            try {
                transaction.executeWithoutResult(status -> {
                    db.execute("select pg_advisory_xact_lock(573198)");
                    db.execute("create table if not exists vesper_schema_history (revision text primary key)");
                    if (db.update("insert into vesper_schema_history values (?) on conflict do nothing", revision) == 1) {
                        db.execute((ConnectionCallback<Void>) (Connection connection) -> {
                            ScriptUtils.executeSqlScript(connection, schema);
                            return null;
                        });
                    }
                    if (settings.development) db.update("""
                            insert into accounts(id,name,handle,role) values
                            ('10000000-0000-4000-8000-000000000001','Local administrator','admin','ADMIN'),
                            ('10000000-0000-4000-8000-000000000002','Maya Chen','maya','USER'),
                            ('10000000-0000-4000-8000-000000000003','Theo Reed','theo','USER')
                            on conflict do nothing
                            """);
                    accounts.seedBot();
                });
                media.initialize();
                redis.hasKey("still:readiness");
                ready = true;
                return;
            } catch (RuntimeException error) {
                last = error;
                Thread.sleep(2000);
            }
        }
        throw new IllegalStateException("Could not initialize PostgreSQL, Redis, and object storage", last);
    }
}
