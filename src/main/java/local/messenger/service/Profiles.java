package local.messenger.service;

import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/user/accounts/{id}")
class Profiles {
    private final JdbcTemplate db;
    private final Accounts accounts;
    private final Sessions sessions;
    private final NotificationEvents events;

    Profiles(JdbcTemplate db, Accounts accounts, Sessions sessions, NotificationEvents events) {
        this.db = db;
        this.accounts = accounts;
        this.sessions = sessions;
        this.events = events;
    }

    private UUID viewer(HttpServletRequest req, UUID id) {
        UUID self = sessions.require(req, Sessions.Role.USER).accountId();
        accounts.user(id);
        if (self.equals(id)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose another person");
        return self;
    }

    record Profile(Accounts.Account account, Map<String,Object> relationship, List<Map<String,Object>> posts) {}

    @GetMapping("/profile")
    public Profile profile(HttpServletRequest req, @PathVariable UUID id) {
        UUID self = sessions.require(req, Sessions.Role.USER).accountId();
        var account = accounts.user(id);
        var relationship = db.queryForMap("""
                select a.private_account,
                       case when not a.private_account or a.id=? then
                           (select count(*) from user_follows where following_id=a.id and status='ACCEPTED') end followers,
                       case when not a.private_account or a.id=? then
                           (select count(*) from user_follows where follower_id=a.id and status='ACCEPTED') end following,
                       (select status from user_follows where follower_id=? and following_id=?) outgoing,
                       (select status from user_follows where follower_id=? and following_id=?) incoming
                from accounts a where a.id=?
                """, self,self,self,id,id,self,id);
        return new Profile(account, relationship, db.queryForList(
                """
                select p.id,p.caption,p.feed_format,p.thread_root_id,p.image_id,p.video_id,
                       p.thumbnail_key as cover_version,lead.id as lead_id,lead.post_video as lead_video,
                       p.gallery_covers->>lead.id::text as lead_cover
                from posts p
                left join uploads lead on lead.id=p.gallery_ids[1]
                where p.author=? and vesper_visible(p.author,?)
                order by p.created_at desc,p.id desc limit 50
                """,id,self));
    }

    record Privacy(boolean privateAccount) {}
    @PutMapping("/privacy")
    @Transactional
    public Privacy privacy(HttpServletRequest req,@PathVariable UUID id,@RequestBody Privacy input) {
        UUID self=sessions.require(req,Sessions.Role.USER).accountId();
        if (!self.equals(id)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        db.update("update accounts set private_account=? where id=?",input.privateAccount(),self);
        events.accessChanged(null,null);
        return input;
    }

    enum ConnectionList { FOLLOWERS, FOLLOWING, REQUESTS, REQUESTED }
    record Connections(List<Accounts.Account> people, UUID next) {}

    @GetMapping("/profile/connections")
    @Transactional(readOnly=true,isolation=Isolation.REPEATABLE_READ)
    public Connections connections(HttpServletRequest request, @PathVariable UUID id,
            @RequestParam ConnectionList list, @RequestParam(required=false) UUID after) {
        UUID self = sessions.require(request, Sessions.Role.USER).accountId();
        accounts.user(id);
        boolean pending = list == ConnectionList.REQUESTS || list == ConnectionList.REQUESTED;
        if (!self.equals(id) && (pending || Boolean.TRUE.equals(db.queryForObject(
                "select private_account from accounts where id=?", Boolean.class, id)))) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }

        boolean inbound = list == ConnectionList.FOLLOWERS || list == ConnectionList.REQUESTS;
        String member = inbound ? "f.follower_id" : "f.following_id";
        String owner = inbound ? "f.following_id" : "f.follower_id";
        var rows = db.query("""
                select a.id,a.name,a.handle,a.avatar_version,a.google_picture,a.verified
                from user_follows f join accounts a on a.id=%s
                where %s=? and f.status=? and a.role='USER' and (?::uuid is null or a.id>?)
                order by %s limit 31
                """.formatted(member, owner, member), Accounts.ACCOUNT, id, pending ? "PENDING" : "ACCEPTED", after, after);
        if (rows.size() < 31) return new Connections(rows, null);
        return new Connections(rows.subList(0, 30), rows.get(29).id());
    }

    @PostMapping("/follow")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void request(HttpServletRequest req, @PathVariable UUID id) {
        UUID self = viewer(req,id);
        if (db.update("insert into user_follows(follower_id,following_id,status) values (?,?,'PENDING') on conflict do nothing",self,id)>0)
            events.social(id,self,"follow_request",self,"requested to follow you");
    }

    @PostMapping("/follow/accept")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void accept(HttpServletRequest req, @PathVariable UUID id) {
        UUID self = viewer(req,id);
        if (db.update("update user_follows set status='ACCEPTED' where follower_id=? and following_id=? and status='PENDING'",id,self)>0) {
            events.accessChanged(self,id);
            clearRequest(self,id);
            events.afterCommit(List.of(self));
            events.social(id,self,"follow_accepted",self,"accepted your follow request");
        }
    }

    @DeleteMapping("/follow")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void remove(HttpServletRequest req, @PathVariable UUID id, @RequestParam(defaultValue="false") boolean incoming) {
        UUID self = viewer(req,id);
        UUID from = incoming ? id : self, to = incoming ? self : id;
        if (db.update("delete from user_follows where follower_id=? and following_id=?" + (incoming ? " and status='PENDING'" : ""),from,to)>0) {
            events.accessChanged(self,id);
            clearRequest(to,from);
            events.afterCommit(List.of(from,to));
        }
    }

    private void clearRequest(UUID to, UUID from) {
        db.update("delete from notifications where recipient_id=? and actor_id=? and type='follow_request'",to,from);
    }
}
