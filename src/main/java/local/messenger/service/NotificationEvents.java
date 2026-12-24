package local.messenger.service;

import local.messenger.realtime.LiveEvents;
import java.util.List;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

@Component
public final class NotificationEvents {
    private final JdbcTemplate db;
    private final LiveEvents live;

    NotificationEvents(JdbcTemplate db, LiveEvents live) {
        this.db = db;
        this.live = live;
    }

    void post(UUID post, UUID actor, String activity, String message, String text) {
        post(post, actor, activity, message, text, null);
    }

    void post(UUID post, UUID actor, String activity, String message, String text, UUID review) {
        List<UUID> recipients = db.query("""
                with mentioned as (
                    select lower(m[1]) as handle from regexp_matches(?, '(?<![[:alnum:]_@])@([[:alnum:]_]{3,30})(?![[:alnum:]_-])', 'g') as m
                )
                insert into notifications(recipient_id,actor_id,type,reference_id,message,review_id)
                select a.id,?,
                       case when a.id=parent.author then 'review_reply' when a.id=p.author then ? else 'mention' end,
                       p.id::text,
                       case when a.id=parent.author then 'replied to your comment'
                            when a.id=p.author then ? else 'mentioned you in a post' end,
                       review.id
                from posts p join accounts owner on owner.id=p.author
                left join post_reviews review on review.id=? and review.post=p.id
                left join post_reviews parent on parent.id=review.reply_to
                join accounts a on a.id=p.author or a.id=parent.author or a.handle in (select handle from mentioned)
                where p.id=? and a.id<>? and vesper_visible(p.author,a.id) and a.role='USER' and a.handle<>'vesper-bot'
                  and (a.google_subject is null)=(owner.google_subject is null)
                returning recipient_id
                """, (rs, row) -> rs.getObject(1, UUID.class), text, actor, activity, message, review, post, actor);
        afterCommit(recipients);
    }

    void social(UUID recipient, UUID actor, String type, UUID reference, String message) {
        db.update("insert into notifications(recipient_id,actor_id,type,reference_id,message) values (?,?,?,?,?)",
                recipient,actor,type,reference.toString(),message);
        afterCommit(List.of(recipient));
    }

    void afterCommit(List<UUID> recipients) {
        if (!recipients.isEmpty()) TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override public void afterCommit() {
                recipients.forEach(NotificationEvents.this::hint);
            }
        });
    }

    void storyActivity(UUID recipient) {
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override public void afterCommit() { live.publish(recipient,recipient,"story-activity"); }
        });
    }

    void accessChanged(UUID first, UUID second) {
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override public void afterCommit() {
                if (first == null) live.privacyChanged();
                else live.publish(first,second,"privacy");
            }
        });
    }

    public void hint(UUID recipient) {
        live.publish(recipient, recipient, "notifications");
    }
}
