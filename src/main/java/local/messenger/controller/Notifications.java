package local.messenger.controller;

import local.messenger.service.NotificationEvents;
import local.messenger.service.Sessions;
import local.messenger.service.UnreadInbox;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/user/notifications")
class Notifications {
    record Item(String id, UUID actorId, String actorName, String type, String referenceId, String message,
            boolean read, Instant createdAt, String avatar, UUID reviewId, boolean liked, long count) {}
    record Feed(List<Item> items, long unread, List<UnreadInbox.Chat> chats, long unreadMessages) {}
    record Read(Long id, boolean all) {}

    private final Sessions sessions;
    private final JdbcTemplate db;
    private final NotificationEvents events;
    private final UnreadInbox inbox;

    Notifications(Sessions sessions, JdbcTemplate db, NotificationEvents events, UnreadInbox inbox) {
        this.sessions = sessions;
        this.db = db;
        this.events = events;
        this.inbox = inbox;
    }

    @GetMapping
    @Transactional(readOnly=true, isolation=Isolation.REPEATABLE_READ)
    public Feed feed(HttpServletRequest request) {
        UUID self = sessions.require(request, Sessions.Role.USER).accountId();
        var items = db.query("""
                select n.id,n.actor_id,a.name,n.type,n.reference_id,n.message,n.is_read,n.created_at,
                       case when a.avatar_version is null then a.google_picture
                            else '/api/user/accounts/' || a.id || '/avatar?v=' || a.avatar_version end as avatar,
                       n.review_id,
                       exists(select 1 from post_review_likes l where l.review_id=n.review_id and l.account_id=n.recipient_id),
                       coalesce(n.message_count,1)
                from notifications n join accounts a on a.id=n.actor_id
                where n.recipient_id=? order by n.created_at desc,n.id desc limit 10
                """, (r,i) -> new Item(r.getString(1), r.getObject(2, UUID.class), r.getString(3),
                r.getString(4), r.getString(5), r.getString(6), r.getBoolean(7), r.getTimestamp(8).toInstant(),
                r.getString(9), r.getObject(10, UUID.class), r.getBoolean(11), r.getLong(12)), self);
        var chats = inbox.read(self);
        return new Feed(items, db.queryForObject("select count(*) from notifications where recipient_id=? and not is_read",
                Long.class, self), chats, chats.stream().mapToLong(UnreadInbox.Chat::count).sum());
    }

    @PostMapping("/read")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void read(HttpServletRequest request, @RequestBody Read input) {
        UUID self = sessions.require(request, Sessions.Role.USER).accountId();
        if (input.all() == (input.id() != null)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose one notification or all");
        int changed = input.all()
                ? db.update("update notifications set is_read=true where recipient_id=? and not is_read", self)
                : db.update("update notifications set is_read=true where recipient_id=? and id=? and not is_read", self, input.id());
        if (changed > 0) events.hint(self);
    }
}
