package local.messenger.service;

import local.messenger.realtime.LiveEvents;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Component
public final class Chats {
    public record Conversation(long id, UUID first, UUID second) {
        public UUID peer(UUID account) { return first.equals(account) ? second : first; }
    }

    public record Message(long sequence, UUID sender, UUID id, String ciphertext, UUID attachment, Instant createdAt, Instant readAt, int editVersion) {}
    public record Page(List<Message> messages, boolean more, Long readThrough) {}
    public record BotReply(UUID id, String ciphertext) {}
    private record Delivery(Message message, boolean inserted) {}
    public record Send(UUID id, String ciphertext, UUID attachment, BotReply botReply, UUID storyId) {}
    public record Reaction(long sequence, UUID id, UUID sender, String ciphertext, int editVersion) {}
    public record Edit(String ciphertext, int version) {}

    public Message edit(long id, UUID self, long sequence, Edit input) {
        Conversation chat = require(id, self);
        if (!encrypted(input.ciphertext()) || input.version() < 0) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid encrypted edit");
        }
        List<Message> changed = db.query("""
                update messages set edited_ciphertext=?,edit_version=edit_version+1
                where conversation_id=? and sequence=? and sender=? and attachment_id is null
                  and edit_version=? and vesper_connected(?,?)
                returning
                """ + COLUMNS, MESSAGE, input.ciphertext(), id, sequence, self, input.version(), chat.first(), chat.second());
        if (changed.isEmpty()) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "This message changed or is unavailable");
        }
        live.publish(chat.first(), chat.second(), id);
        return changed.getFirst();
    }

    public List<Reaction> reactions(long id, UUID self, long from, long through, boolean includeEdits) {
        require(id, self);
        String sql = """
                select m.sequence,m.client_id,r.actor,r.ciphertext,0 from reactions r
                join messages m on m.sequence=r.target
                where m.conversation_id=? and m.sequence between ? and ?
                """;
        RowMapper<Reaction> row = (rs, n) -> new Reaction(rs.getLong(1), rs.getObject(2, UUID.class),
                rs.getObject(3, UUID.class), rs.getString(4), rs.getInt(5));
        if (!includeEdits) return db.query(sql, row, id, from, through);
        return db.query(sql + """
                union all
                select sequence,client_id,sender,edited_ciphertext,edit_version from messages
                where conversation_id=? and sequence between ? and ? and edit_version>0
                """, row, id, from, through, id, from, through);
    }

    public void react(long id, UUID self, long target, String cipher) {
        Conversation chat = require(id, self);
        if (cipher == null || cipher.length() > 8192 || !cipher.startsWith("-----BEGIN PGP MESSAGE-----")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid encrypted reaction");
        }
        db.update("""
                insert into reactions(target,actor,ciphertext)
                select sequence,?,? from messages where conversation_id=? and sequence=?
                on conflict (target,actor) do update set ciphertext=excluded.ciphertext
                """, self, cipher, id, target);
        live.publish(chat.first(), chat.second(), id);
    }

    public void typing(long id, UUID self) {
        Conversation chat = require(id, self);
        live.publish(chat.peer(self), chat.peer(self), "typing:" + id);
    }

    private static final int PAGE_SIZE = 32;
    private static final String COLUMNS = "sequence,sender,client_id,ciphertext,attachment_id,created_at,read_at,edited_ciphertext,edit_version";
    private static String displayCiphertext(java.sql.ResultSet row) throws java.sql.SQLException {
        String edit = row.getString("edited_ciphertext");
        return edit == null ? row.getString("ciphertext") : edit;
    }
    private static final RowMapper<Message> MESSAGE = (rs, n) -> new Message(rs.getLong("sequence"),
            rs.getObject("sender", UUID.class), rs.getObject("client_id", UUID.class), displayCiphertext(rs),
            rs.getObject("attachment_id", UUID.class), rs.getTimestamp("created_at").toInstant(),
            rs.getTimestamp("read_at") == null ? null : rs.getTimestamp("read_at").toInstant(), rs.getInt("edit_version"));
    private static final RowMapper<Conversation> CONVERSATION = (rs, n) -> new Conversation(rs.getLong("id"),
            rs.getObject("first_user", UUID.class), rs.getObject("second_user", UUID.class));

    private final JdbcTemplate db;
    private final TransactionTemplate transaction;
    private final Accounts accounts;
    private final LiveEvents live;

    Chats(JdbcTemplate db, TransactionTemplate transaction, Accounts accounts, LiveEvents live) {
        this.db = db;
        this.transaction = transaction;
        this.accounts = accounts;
        this.live = live;
    }

    public Conversation open(UUID self, UUID other) {
        if (self.equals(other)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose another account");
        if (!accounts.isBot(other)) accounts.user(other);
        if (!Boolean.TRUE.equals(db.queryForObject("select vesper_connected(?,?)", Boolean.class,self,other)))
            throw new ResponseStatusException(HttpStatus.FORBIDDEN,"An accepted follow request is required to chat.");
        UUID first = self.toString().compareTo(other.toString()) < 0 ? self : other;
        UUID second = first.equals(self) ? other : self;
        return transaction.execute(status -> {
            db.update("insert into conversations(first_user,second_user) values (?,?) on conflict do nothing", first, second);
            return db.query("select * from conversations where first_user=? and second_user=?", CONVERSATION, first, second).getFirst();
        });
    }

    public Conversation require(long id, UUID account) {
        return db.query("select * from conversations where id=? and (first_user=? or second_user=?) and vesper_connected(first_user,second_user)", CONVERSATION, id, account, account)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Conversation unavailable"));
    }

    public Page history(long id, UUID account, Long before, Long after) {
        require(id, account);
        if ((before != null && after != null) || (before != null && before < 1) || (after != null && after < 0)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid cursor");
        }
        String base = "select " + COLUMNS + " from messages where conversation_id=?";
        List<Message> rows;
        if (after != null) rows = db.query(base + " and sequence>? order by sequence limit ?", MESSAGE, id, after, PAGE_SIZE + 1);
        else if (before != null) rows = db.query(base + " and sequence<? order by sequence desc limit ?", MESSAGE, id, before, PAGE_SIZE + 1);
        else rows = db.query(base + " order by sequence desc limit ?", MESSAGE, id, PAGE_SIZE + 1);
        boolean more = rows.size() > PAGE_SIZE;
        List<Message> page = new ArrayList<>(rows.subList(0, Math.min(PAGE_SIZE, rows.size())));
        if (after == null) Collections.reverse(page);
        Long readThrough = db.queryForObject("""
                select max(sequence) from messages
                where conversation_id=? and sender=? and read_at is not null
                """, Long.class, id, account);
        return new Page(page, more, readThrough);
    }

    private static boolean encrypted(String value) {
        return value != null && value.length() <= 60_000 && value.startsWith("-----BEGIN PGP MESSAGE-----")
                && value.stripTrailing().endsWith("-----END PGP MESSAGE-----");
    }

    public Message send(long id, UUID self, Send input) {
        Conversation chat = require(id, self);
        if (input.id() == null || !encrypted(input.ciphertext())) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "An encrypted message is required");
        }
        UUID peer = chat.peer(self);
        BotReply reply = input.botReply();
        if (accounts.isBot(peer) != (reply != null)
                || (reply != null && (reply.id() == null || reply.id().equals(input.id()) || !encrypted(reply.ciphertext())))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid test bot reply");
        }
        UUID recipient = reply == null ? peer : self;
        Delivery delivery = transaction.execute(status -> {
            db.queryForObject("select id from conversations where id=? for update", Long.class, id);
            Message previous = existing(id, self, input);
            if (previous != null) return new Delivery(previous, false);
            if (input.attachment() != null && db.update("""
                    update uploads set claimed=true
                    where id=? and owner_id=? and peer_id=? and finalized and not claimed
                    """, input.attachment(), self, chat.peer(self)) != 1) {
                throw new ResponseStatusException(HttpStatus.CONFLICT, "Attachment is unavailable");
            }
            if (input.storyId() != null && db.queryForList("""
                    select id from stories where id=? and author=? and vesper_visible(author,?) and deleted_at is null and expires_at>now() for share
                    """, UUID.class, input.storyId(), peer, self).isEmpty()) throw new ResponseStatusException(HttpStatus.GONE, "Story unavailable");
            List<Message> inserted = db.query("""
                    insert into messages(conversation_id,sender,client_id,ciphertext,attachment_id,story_id)
                    values (?,?,?,?,?,?) on conflict (sender,client_id) do nothing returning
                    """ + COLUMNS, MESSAGE, id, self, input.id(), input.ciphertext(), input.attachment(), input.storyId());
            if (!inserted.isEmpty()) {
                if (reply != null && db.update("""
                        insert into messages(conversation_id,sender,client_id,ciphertext) values (?,?,?,?)
                        on conflict (sender,client_id) do nothing
                        """, id, peer, reply.id(), reply.ciphertext()) != 1) {
                    throw new ResponseStatusException(HttpStatus.CONFLICT, "Bot reply ID was already used");
                }
                return new Delivery(inserted.getFirst(), true);
            }
            Message concurrent = existing(id, self, input);
            if (concurrent == null) throw new IllegalStateException("Message conflict without an existing row");
            return new Delivery(concurrent, false);
        });
        live.publish(chat.first(), chat.second(), delivery.inserted() ? "message:" + recipient + ":" + id : Long.toString(id));
        if (delivery.inserted()) {
            live.publish(recipient, recipient, "notifications");
        }
        return delivery.message();
    }

    public void read(long id, UUID self, long through) {
        Conversation chat = require(id, self);
        if (through < 1) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid read cursor");
        UUID peer = chat.peer(self);
        int[] changes = transaction.execute(status -> {
            // Serialize against sends so a newer message cannot lose its notification.
            db.queryForObject("select id from conversations where id=? for update", Long.class, id);
            int receipts = db.update("""
                    update messages set read_at=now()
                    where conversation_id=? and sender=? and sequence<=? and read_at is null
                    """, id, peer, through);
            int notifications = db.update("""
                    update notifications set is_read=true
                    where recipient_id=? and reference_id=? and type='message' and not is_read
                      and not exists(select 1 from messages
                          where conversation_id=? and sender=? and sequence>? and read_at is null)
                    """, self, Long.toString(id), id, peer, through);
            return new int[]{receipts, notifications};
        });
        if (changes[0] > 0) live.publish(chat.first(), chat.second(), id);
        if (changes[0] > 0 || changes[1] > 0) live.publish(self, self, "notifications");
    }

    private Message existing(long chat, UUID self, Send send) {
        List<Message> existing = db.query("select " + COLUMNS + ",conversation_id,story_id from messages where sender=? and client_id=?",
                (rs, n) -> {
                    Message message = MESSAGE.mapRow(rs, n);
                    if (!java.util.Objects.equals(rs.getObject("story_id", UUID.class), send.storyId()) || rs.getLong("conversation_id") != chat || !rs.getString("ciphertext").equals(send.ciphertext())
                            || !java.util.Objects.equals(message.attachment(), send.attachment())) {
                        throw new ResponseStatusException(HttpStatus.CONFLICT, "Message ID was already used");
                    }
                    return message;
                }, self, send.id());
        return existing.isEmpty() ? null : existing.getFirst();
    }
}
