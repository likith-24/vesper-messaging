package local.messenger.service;

import java.util.List;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
public final class UnreadInbox {
    public record Chat(UUID actorId, String actorName, long count) {}
    private final JdbcTemplate db;

    UnreadInbox(JdbcTemplate db) { this.db = db; }

    public List<Chat> read(UUID recipient) {
        return db.query("""
                select a.id,a.name,count(*)
                from (
                    select id,second_user as peer from conversations where first_user=?
                    union all
                    select id,first_user as peer from conversations where second_user=?
                ) c
                join messages m on m.conversation_id=c.id and m.sender=c.peer and m.read_at is null
                join accounts a on a.id=c.peer
                where vesper_connected(?,c.peer)
                group by a.id,a.name order by max(m.sequence) desc
                """, (r,i) -> new Chat(r.getObject(1,UUID.class),r.getString(2),r.getLong(3)),
                recipient,recipient,recipient);
    }
}
