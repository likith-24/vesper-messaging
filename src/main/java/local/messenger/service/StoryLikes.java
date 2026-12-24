package local.messenger.service;

import local.messenger.config.Settings;
import jakarta.servlet.http.HttpServletRequest;
import java.util.UUID;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/user/stories/{id}")
class StoryLikes {
    private final JdbcTemplate db;
    private final Sessions sessions;
    private final Settings settings;
    private final NotificationEvents events;
    StoryLikes(JdbcTemplate db, Sessions sessions, Settings settings, NotificationEvents events) {
        this.db=db; this.sessions=sessions; this.settings=settings; this.events=events;
    }
    record Like(boolean liked) {}
    private UUID author(UUID id,UUID self) {
        return db.queryForList("""
                select s.author from stories s join accounts a on a.id=s.author
                where s.id=? and vesper_visible(s.author,?) and s.deleted_at is null and s.expires_at>now() and (a.google_subject is not null)=?
                for share of s
                """, UUID.class,id,self,settings.googleLogin()).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Story unavailable"));
    }
    @PutMapping("/view")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void viewed(HttpServletRequest req, @PathVariable UUID id) {
        UUID self = sessions.require(req,Sessions.Role.USER).accountId();
        UUID owner = author(id,self);
        if (!self.equals(owner) && db.update("insert into story_views(story_id,viewer_id) values (?,?) on conflict do nothing",id,self)>0)
            events.storyActivity(owner);
    }

    record Viewer(UUID id, String name, String handle, String avatar, java.time.Instant viewedAt, boolean liked) {}
    record Audience(List<Viewer> people, UUID next, long views, long likes) {}

    @GetMapping("/viewers")
    @Transactional
    public Audience audience(HttpServletRequest req, @PathVariable UUID id, @RequestParam(required=false) UUID after) {
        UUID self = sessions.require(req,Sessions.Role.USER).accountId();
        if (!self.equals(author(id,self))) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        var people = db.query("""
            select a.id,a.name,a.handle,a.avatar_version,a.google_picture,w.viewed_at,(l.actor_id is not null) from (
                select viewer_id from story_views where story_id=? and (?::uuid is null or viewer_id>?)
                union select actor_id from story_likes where story_id=? and (?::uuid is null or actor_id>?)
            ) v join accounts a on a.id=v.viewer_id
            left join story_views w on w.story_id=? and w.viewer_id=v.viewer_id
            left join story_likes l on l.story_id=? and l.actor_id=v.viewer_id
            order by a.id limit 31
            """,(r,n) -> new Viewer(r.getObject(1,UUID.class),r.getString(2),r.getString(3),
                Accounts.avatarUrl(r.getObject(1,UUID.class),r.getObject(4,UUID.class),r.getString(5)),
                r.getTimestamp(6)==null ? null : r.getTimestamp(6).toInstant(),r.getBoolean(7)),id,after,after,id,after,after,id,id);
        long views = db.queryForObject("select count(*) from story_views where story_id=?",Long.class,id);
        long likes = db.queryForObject("select count(*) from story_likes where story_id=?",Long.class,id);
        return new Audience(people.subList(0,Math.min(30,people.size())),people.size()>30 ? people.get(29).id() : null,views,likes);
    }

    @GetMapping("/like")
    @Transactional
    Like get(HttpServletRequest req, @PathVariable UUID id) {
        UUID self=sessions.require(req,Sessions.Role.USER).accountId();
        author(id,self);
        return new Like(db.queryForObject("select exists(select 1 from story_likes where story_id=? and actor_id=?)",Boolean.class,id,self));
    }
    @PutMapping("/like")
    @Transactional
    public Like put(HttpServletRequest req, @PathVariable UUID id, @RequestBody Like input) {
        UUID self=sessions.require(req,Sessions.Role.USER).accountId(), owner=author(id,self);
        if (self.equals(owner)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        if (input.liked()) {
            if (db.update("insert into story_likes values (?,?) on conflict do nothing",id,self)>0)
                events.social(owner,self,"story_like",id,"liked your story");
        } else db.update("delete from story_likes where story_id=? and actor_id=?",id,self);
        events.storyActivity(owner);
        events.storyActivity(self);
        return input;
    }
}
