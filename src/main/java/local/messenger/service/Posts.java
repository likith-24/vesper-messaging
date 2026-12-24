package local.messenger.service;

import local.messenger.config.Settings;
import local.messenger.realtime.LiveEvents;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import local.messenger.controller.Api;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.net.URI;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import org.springframework.transaction.annotation.Transactional;
import java.util.List;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.support.SqlArrayValue;
import org.springframework.http.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/user/posts")
class Posts {
    private final JdbcTemplate db;
    private final Sessions sessions;
    private final Media media;
    private final boolean google;
    private final NotificationEvents notifications;

    private final LiveEvents live;
    private final StringRedisTemplate redis;
    private static final DefaultRedisScript<Long> RATE = new DefaultRedisScript<>("""
            local count = redis.call('INCR', KEYS[1])
            if count == 1 then redis.call('EXPIRE', KEYS[1], 60) end
            return count
            """, Long.class);

    Posts(JdbcTemplate db, Sessions sessions, Media media, Settings settings, NotificationEvents notifications, LiveEvents live,
            StringRedisTemplate redis) {
        this.live = live;
        this.redis = redis;
        this.notifications = notifications;
        this.db = db; this.sessions = sessions; this.media = media; google = settings.googleLogin();
    }
    record Draft(String caption, String source, UUID videoId, String link, UUID imageId, UUID clientId,
            List<String> parts, UUID threadRootId, UUID repostOfId, UUID thumbnailId, String format, List<UUID> media,
            List<Part> threadParts, String tags, List<UUID> mediaOrder, UUID thumbnailFor, boolean removeThumbnail) {}
    record Part(String text, List<UUID> media, String tags, String link) {}
    record Review(String body, UUID replyTo) {}
    record Like(boolean liked) {}

    private UUID user(HttpServletRequest request) {
        return sessions.require(request, Sessions.Role.USER).accountId();
    }

    private UUID viewer(HttpServletRequest request, UUID post) {
        UUID self = user(request);
        if (!Boolean.TRUE.equals(db.queryForObject("""
                select exists(select 1 from posts p where p.id=? and vesper_visible(p.author,?)
                  and (not p.repost_only or exists(select 1 from posts original join accounts a on a.id=original.author
                      where original.id=p.repost_of_id and vesper_visible(original.author,?)
                        and (a.google_subject is not null)=?)))
                """,Boolean.class,post,self,self,google)))
            throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Post unavailable");
        return self;
    }

    @GetMapping
    List<Map<String,Object>> feed(HttpServletRequest request, @RequestParam(required=false) UUID post,
            @RequestParam(defaultValue="false") boolean summary, @RequestParam(required=false) String tag,
            @RequestParam(required=false) String before, @RequestParam(defaultValue="50") int limit,
            @RequestParam(defaultValue="all") String type) {
        if (tag != null && !tag.matches("[A-Za-z0-9_]{1,64}")) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid hashtag");
        String kind = switch (type) {
            case "all" -> "";
            case "threads" -> " and coalesce(p.feed_format,p.post_kind)='thread'";
            case "photos" -> " and coalesce(p.feed_format,p.post_kind)='photo'";
            case "reels" -> " and coalesce(p.feed_format,p.post_kind)='video'";
            default -> throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid feed type");
        };
        UUID self = user(request);
        Instant time = null;
        UUID cursorId = null;
        if (before != null) {
            try {
                String[] parts = before.split(",", -1);
                if (parts.length != 2 || before.length() > 80) throw new IllegalArgumentException();
                time = Instant.parse(parts[0]);
                cursorId = UUID.fromString(parts[1]);
            } catch (DateTimeParseException | IllegalArgumentException error) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid feed cursor");
            }
        }
        return db.queryForList("""
            select p.id,p.author,p.caption,p.edited_at,case when ? then null else p.source end as source,
                   p.source<>'' as has_source,p.created_at,a.name,a.handle,a.verified,f.status as follow_status,p.video_id,p.image_id,p.link_url,
                   photo.image_width,photo.image_height,coalesce(p.feed_format,p.post_kind) as post_kind,
                   p.thread_root_id,p.thread_order,(p.thumbnail_key is not null) as has_thumbnail,p.thumbnail_key as cover_version,
                   cast((select json_agg(json_build_object('id',u.id,'video',u.post_video,'width',u.image_width,'height',u.image_height,
                       'cover',p.gallery_covers->>u.id::text) order by items.position)
                       from unnest(p.gallery_ids) with ordinality items(id,position) join uploads u on u.id=items.id) as text) as gallery,
                   case when qa.id is not null then q.id end as quote_id,
                   case when qa.id is not null then left(q.caption,240) end as quote_caption,qa.name as quote_author,
                   (p.repost_of_id is not null or p.repost_only) as has_quote,p.repost_only,
                   cast((select json_agg(json_build_object('id',t.id,'caption',t.caption,'link',t.link_url,'hasMedia',cardinality(t.gallery_ids)>0,
                         'leadImage',case when lead.post_image then lead.id end) order by t.thread_order)
                       from posts t left join uploads lead on lead.id=t.gallery_ids[1] where t.thread_root_id=p.id) as text) as thread_parts,
                   (select count(*) from posts r where r.repost_of_id=p.id and vesper_visible(r.author,viewer.id)) as repost_count,
                   (select r.id from posts r where r.repost_of_id=p.id and r.author=viewer.id and r.repost_only) as viewer_repost_id,
                   exists(select 1 from posts r where r.repost_of_id=p.id and r.author=viewer.id and r.repost_only) as viewer_reposted,
                   to_char(p.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || ',' || p.id as cursor,
                   case when a.avatar_version is null then a.google_picture
                        else '/api/user/accounts/' || a.id || '/avatar?v=' || a.avatar_version end as avatar,
                   (select count(*) from post_likes l where l.post=p.id) as likes,
                   exists(select 1 from post_likes l where l.post=p.id and l.author=?) as liked
            from posts p join accounts a on a.id=p.author left join uploads photo on photo.id=p.image_id
            cross join (select ?::uuid as id) viewer
            left join posts q on q.id=p.repost_of_id and vesper_visible(q.author,viewer.id)
            left join accounts qa on qa.id=q.author and (qa.google_subject is not null)=?
            left join user_follows f on f.follower_id=? and f.following_id=p.author
            where vesper_visible(p.author,viewer.id) and (a.google_subject is not null)=? and (?::uuid is null or p.id=?)
              and (not p.repost_only or qa.id is not null)
            """ + (post == null ? " and p.thread_root_id is null" : "") + """
              and (?::uuid is null or (p.created_at,p.id) < (?::timestamptz,?::uuid))
              and (?::text is null or p.id in (
                select id from posts where vesper_tags(caption) @> array[lower(?)]
                union all select thread_root_id from posts where thread_root_id is not null and vesper_tags(caption) @> array[lower(?)]
                union all select post from post_reviews where vesper_tags(body) @> array[lower(?)])
                or p.id in (select t.thread_root_id from posts t join post_reviews r on r.post=t.id
                    where t.thread_root_id is not null and vesper_tags(r.body) @> array[lower(?)]))
            """ + (post == null ? kind : "") + """
            order by p.created_at desc,p.id desc limit ?
            """, summary, self, self, google, self, google, post, post, cursorId, time == null ? null : time.toString(),
                cursorId, tag, tag, tag, tag, tag, Math.clamp(limit, 1, 50));
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    @Transactional
    public Map<String,UUID> create(HttpServletRequest request, @RequestBody Draft draft) {
        UUID owner = user(request);
        UUID clientId = draft.clientId();
        if (clientId != null) {
            db.query("select pg_advisory_xact_lock(hashtextextended(?,17))",
                    rs -> {}, owner + ":" + clientId);
            var existing = db.queryForList("select id from posts where author=? and client_id=?", UUID.class, owner, clientId);
            if (!existing.isEmpty()) return Map.of("id", existing.getFirst());
        }
        UUID id = UUID.randomUUID();
        boolean video = draft.videoId() != null;
        boolean photo = draft.imageId() != null;
        var gallery = mediaList(draft.media());
        List<Part> parts = draft.threadParts() != null ? draft.threadParts() :
                draft.parts() == null ? List.of() : draft.parts().stream().map(text -> new Part(text,null,null,null)).toList();
        boolean chain = draft.threadRootId() != null || !parts.isEmpty();
        boolean repost = draft.repostOfId() != null;
        String format = draft.format();
        if (format != null && !List.of("thread","photo","video").contains(format)
                || (chain && format != null && !"thread".equals(format))
                || (format != null && draft.source() != null)
                || ("photo".equals(format) && gallery.isEmpty() && !photo)
                || ("video".equals(format) && !video)
                || (video && format != null && !"video".equals(format))
                || (!gallery.isEmpty() && (repost || photo || video || draft.source() != null || format == null))
                || (repost && format != null)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Choose a valid post type and media");
        }
        if ((chain || repost) && (clientId == null || video || photo || draft.source() != null || chain && repost)
                || draft.thumbnailId() != null && !video) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose one Post format and provide a retry key");
        }
        if (chain || repost) limit(owner, "social", 30);
        if ((video || photo) && (draft.source() != null || video && photo)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose one type of media");
        }
        String caption = caption(draft.caption(),draft.tags(),photo || repost || video && "video".equals(format) || !gallery.isEmpty());
        String link = checkedLink(draft.link());
        String source = draft.source() == null ? "" : checked(draft.source(), 32000);
        if (repost) return repost(owner,draft,caption,link,id);
        int firstOrder = 0;
        if (draft.threadRootId() != null) {
            var root = db.queryForList("""
                    select id from posts where id=? and author=? and thread_root_id is null
                    and coalesce(feed_format,post_kind)='thread' and repost_of_id is null and not repost_only for update
                    """, UUID.class,draft.threadRootId(),owner);
            if (root.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Thread unavailable");
            firstOrder = db.queryForObject("select coalesce(max(thread_order),0)+1 from posts where thread_root_id=?",Integer.class,draft.threadRootId());
        }
        if (parts.size() > 9 - firstOrder) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"A thread can contain up to 10 posts");
        if (video || photo) {
            UUID upload = video ? draft.videoId() : draft.imageId();
            if (db.update("""
                    update uploads set claimed=true
                    where id=? and owner_id=? and post_video=? and post_image=? and not post_thumbnail and finalized and not claimed
                    """, upload, owner, video, photo) != 1) {
                throw new ResponseStatusException(HttpStatus.CONFLICT, "Post upload unavailable. Choose the file again.");
            }
        }
        if (draft.thumbnailId() != null && db.update("""
                update uploads set claimed=true where id=? and owner_id=? and post_thumbnail and finalized and not claimed
                """,draft.thumbnailId(),owner) != 1) throw new ResponseStatusException(HttpStatus.CONFLICT,"Thumbnail upload unavailable");
        claimGallery(owner,gallery);
        db.update("""
                insert into posts(id,author,caption,source,link_url,video_id,image_id,client_id,thread_root_id,thread_order,thumbnail_key,feed_format,gallery_ids)
                values(?,?,?,?,?,?,?,?,?,?,?,?,?)
                """, id, owner, caption, source, link, draft.videoId(), draft.imageId(), clientId, draft.threadRootId(),
                draft.threadRootId() == null ? null : firstOrder, draft.thumbnailId() == null ? null : draft.thumbnailId().toString(),
                format,new SqlArrayValue("uuid",gallery.toArray()));
        if (caption.contains("@")) notifications.post(id, owner, "mention", "mentioned you in a post", caption);
        UUID rootId = draft.threadRootId() == null ? id : draft.threadRootId();
        int order = firstOrder;
        for (Part value : parts) {
            if (value == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid thread part");
            var media = mediaList(value.media());
            String body = caption(value.text(),value.tags(),!media.isEmpty());
            claimGallery(owner,media);
            UUID child = UUID.randomUUID();
            db.update("insert into posts(id,author,caption,source,thread_root_id,thread_order,gallery_ids,link_url) values(?,?,?,'',?,?,?,?)",
                    child,owner,body,rootId,++order,new SqlArrayValue("uuid",media.toArray()),checkedLink(value.link()));
            if (body.contains("@")) notifications.post(child,owner,"mention","mentioned you in a post",body);
        }
        changed();
        return Map.of("id", id);
    }

    private List<UUID> mediaList(List<UUID> items) {
        if (items == null) return List.of();
        if (items.size()>4 || items.contains(null) || new LinkedHashSet<>(items).size()!=items.size())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Choose up to four distinct attachments");
        return items;
    }

    private void claimGallery(UUID owner,List<UUID> items) {
        if (items.isEmpty()) return;
        var videos = db.queryForList("""
                update uploads set claimed=true where owner_id=? and id=any(?) and finalized and not claimed
                    and (post_image or post_video) and not post_thumbnail returning post_video
                """,Boolean.class,owner,new SqlArrayValue("uuid",items.toArray()));
        if (videos.size()!=items.size()) throw new ResponseStatusException(HttpStatus.CONFLICT,"An attachment is no longer available");
        if (videos.stream().filter(Boolean::booleanValue).count()>2)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Choose at most two videos");
    }

    private String caption(String text,String tags,boolean allowEmpty) {
        String body = text == null ? "" : text.strip();
        if (tags != null && !tags.isBlank()) {
            if (tags.length()>800) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Too many tags");
            var unique = new LinkedHashSet<String>();
            for (String tag : tags.strip().split("[,\\s]+")) {
                if (!tag.matches("#?[A-Za-z0-9_]{1,64}")) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Use letters, numbers or underscores in tags");
                unique.add("#" + tag.replaceFirst("^#","").toLowerCase(java.util.Locale.ROOT));
            }
            if (unique.size()>12) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Choose up to 12 tags");
            body = String.join(" ",body,String.join(" ",unique)).strip();
        }
        return allowEmpty && body.isEmpty() ? "" : checked(body,2000);
    }

    private Map<String,UUID> repost(UUID owner, Draft draft, String caption, String link, UUID id) {
        if (link != null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Use commentary for a quote");
        var target = db.queryForList("""
                select p.author from posts p join accounts a on a.id=p.author
                where p.id=? and vesper_visible(p.author,?) and (a.google_subject is not null)=?
                  and not p.repost_only for update of p
                """,UUID.class,draft.repostOfId(),owner,google);
        if (target.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND,"Post unavailable");
        if (caption.isEmpty()) {
            var existing = db.queryForList("select id from posts where author=? and repost_of_id=? and repost_only",
                    UUID.class,owner,draft.repostOfId());
            if (!existing.isEmpty()) return Map.of("id",existing.getFirst());
        }
        db.update("insert into posts(id,author,caption,source,client_id,repost_of_id,repost_only) values(?,?,?,'',?,?,?)",
                id,owner,caption,draft.clientId(),draft.repostOfId(),caption.isEmpty());
        if (!target.getFirst().equals(owner) && Boolean.TRUE.equals(db.queryForObject(
                "select vesper_visible(?,?)",Boolean.class,owner,target.getFirst())))
            notifications.social(target.getFirst(),owner,caption.isEmpty() ? "repost" : "quote",id,
                    caption.isEmpty() ? "reposted your post" : "quoted your post");
        if (caption.contains("@")) notifications.post(id,owner,"mention","mentioned you in a post",caption);
        changed();
        return Map.of("id",id);
    }

    private void limit(UUID owner, String scope, int maximum) {
        Long count = redis.execute(RATE,List.of("still:posts:" + scope + ":" + owner));
        if (count == null || count > maximum) throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS,"Try again in a minute");
    }

    @PostMapping("/uploads")
    Media.Ticket upload(HttpServletRequest request, @RequestBody Api.TicketRequest input,
            @RequestParam(defaultValue="false") boolean thumbnail) {
        UUID owner = user(request);
        if (!thumbnail) return media.postVideoTicket(owner,input.size(),input.checksum());
        limit(owner,"thumbnail",20);
        return media.postThumbnailTicket(owner,input.size(),input.checksum());
    }

    @GetMapping("/{id}/video")
    void video(HttpServletRequest request, HttpServletResponse response, @PathVariable UUID id,
            @RequestParam(required=false) UUID attachment) throws IOException {
        UUID self = viewer(request,id);
        if (attachment != null) media.postAttachment(id,attachment,self,true,request,response);
        else media.postVideo(id, request, response);
    }

    @PostMapping("/image-uploads")
    Media.Ticket imageUpload(HttpServletRequest request, @RequestBody Api.TicketRequest input) {
        return media.postImageTicket(user(request), input.size(), input.checksum());
    }

    @GetMapping("/{id}/image")
    void image(HttpServletRequest request, HttpServletResponse response, @PathVariable UUID id,
            @RequestParam(defaultValue="false") boolean thumbnail, @RequestParam(required=false) UUID attachment) throws IOException {
        UUID self = viewer(request,id);
        if (attachment != null && thumbnail) media.postGalleryCover(id,attachment,self,request,response);
        else if (attachment != null) media.postAttachment(id,attachment,self,false,request,response);
        else if (thumbnail) media.postThumbnail(id,request,response);
        else media.postImage(id, request, response);
    }

    @DeleteMapping("/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void delete(HttpServletRequest request, @PathVariable UUID id) {
        UUID owner = user(request);
        if (Boolean.TRUE.equals(db.queryForObject("select exists(select 1 from posts where id=? and author=? and repost_of_id is not null)",
                Boolean.class,id,owner))) limit(owner,"social",30);
        int removed = db.queryForObject("""
                with target as (
                    select id from posts where id=? and author=? for update
                ), removed as (
                    delete from posts where id in(select id from target) or thread_root_id in(select id from target)
                    returning id,video_id,image_id,thumbnail_key,gallery_ids,gallery_covers
                ),
                released as (
                    update uploads set claimed=false,finalized=false
                    where id in (select video_id from removed union all select image_id from removed
                                 union all select thumbnail_key::uuid from removed union all select unnest(gallery_ids) from removed
                                 union all select value::uuid from removed cross join lateral jsonb_each_text(gallery_covers))
                )
                select count(*) from removed
                """, Integer.class, id, owner);
        if (removed == 0) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        changed();
    }

    @PutMapping("/{id}/like")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void like(HttpServletRequest request, @PathVariable UUID id, @RequestBody Like like) {
        UUID author = viewer(request,id);
        if (like.liked()) {
            int added = db.update("""
                    insert into post_likes(post,author)
                    select p.id,? from posts p join accounts a on a.id=p.author where p.id=? and (a.google_subject is not null)=?
                    on conflict do nothing
                    """, author, id, google);
            if (added > 0) notifications.post(id, author, "like", "liked your post", "");
        } else db.update("delete from post_likes where post=? and author=?", id, author);
        changed();
    }

    @GetMapping("/{id}/reviews")
    List<Map<String,Object>> reviews(HttpServletRequest request, @PathVariable UUID id, @RequestParam(required=false) UUID focus) {
        UUID viewer = viewer(request,id);
        return db.queryForList("""
            select r.id,r.body,r.author,r.edited_at,a.name,a.handle,a.verified,r.reply_to,parent_account.name as reply_name,
                   case when a.avatar_version is null then a.google_picture
                        else '/api/user/accounts/' || a.id || '/avatar?v=' || a.avatar_version end as avatar,
                   (select count(*) from post_review_likes l where l.review_id=r.id) as likes,
                   exists(select 1 from post_review_likes l where l.review_id=r.id and l.account_id=?) as liked
            from post_reviews r join accounts a on a.id=r.author
            left join post_reviews parent on parent.id=r.reply_to
            left join accounts parent_account on parent_account.id=parent.author
            join posts p on p.id=r.post join accounts owner on owner.id=p.author
            where r.post=? and (owner.google_subject is not null)=? order by (r.id=?::uuid) desc, r.created_at desc limit 100
            """, viewer, id, google, focus);
    }

    @PostMapping("/{id}/reviews")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void review(HttpServletRequest request, @PathVariable UUID id, @RequestBody Review review) {
        UUID author = viewer(request,id);
        String body = checked(review.body(), 1000);
        UUID created = UUID.randomUUID();
        requireMatch(db.update("""
            with parent as (select id from post_reviews where id=? and post=? for key share)
            insert into post_reviews(id,post,author,body,reply_to)
            select ?,p.id,?,?,parent.id
            from posts p join accounts a on a.id=p.author left join parent on true
            where p.id=? and (a.google_subject is not null)=? and (?::uuid is null or parent.id is not null)
            """, review.replyTo(), id, created, author, body, id, google, review.replyTo()));
        changed();
        notifications.post(id, author, "review", "reviewed your post", body, created);
    }

    private void changed() {
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override public void afterCommit() { live.postsChanged(); }
        });
    }

    private static void requireMatch(int rows) {
        if (rows == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    @PatchMapping("/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void editPost(HttpServletRequest request, @PathVariable UUID id, @RequestBody Draft draft) {
        UUID owner = user(request);
        if (draft.thumbnailId() != null || draft.removeThumbnail()) {
            editCover(id,owner,draft);
        } else if (draft.mediaOrder() != null) {
            var items = mediaList(draft.mediaOrder());
            var array = new SqlArrayValue("uuid",items.toArray());
            requireMatch(db.update("""
                    update posts set gallery_ids=? where id=? and author=? and cardinality(gallery_ids)=?
                    and gallery_ids @> ?::uuid[]
                    """,array,id,owner,items.size(),new SqlArrayValue("uuid",items.toArray())));
        } else {
            requireMatch(db.update("update posts set caption=?,edited_at=now() where id=? and author=? and not repost_only",
                    draft.caption() != null && draft.caption().isBlank() ? "" : checked(draft.caption(), 2000), id, owner));
        }
        changed();
    }

    private void editCover(UUID id, UUID owner, Draft draft) {
        UUID attachment = draft.thumbnailFor();
        UUID next = draft.thumbnailId();
        if (next != null && draft.removeThumbnail()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Choose or remove the cover");
        List<String> covers = attachment == null ? db.queryForList("""
                select thumbnail_key from posts where id=? and author=? and video_id is not null and not repost_only for update
                """,String.class,id,owner) : db.queryForList("""
                select p.gallery_covers->>? from posts p join uploads u on u.id=? and u.id=any(p.gallery_ids)
                where p.id=? and p.author=? and u.post_video and not p.repost_only for update of p
                """,String.class,attachment.toString(),attachment,id,owner);
        requireMatch(covers.size());
        String previous = covers.getFirst();
        String replacement = next == null ? null : next.toString();
        if (next != null && !replacement.equals(previous)) {
            requireMatch(db.update("""
                    update uploads set claimed=true where id=? and owner_id=? and post_thumbnail and finalized and not claimed
                    """,next,owner));
        }
        String caption = draft.caption();
        if (caption != null) caption = caption.isBlank() ? "" : checked(caption,2000);
        if (attachment == null) {
            db.update("update posts set thumbnail_key=?,caption=coalesce(?,caption),edited_at=now() where id=?",replacement,caption,id);
        } else if (next == null) {
            db.update("update posts set gallery_covers=gallery_covers-?::text,caption=coalesce(?,caption),edited_at=now() where id=?",
                    attachment.toString(),caption,id);
        } else {
            db.update("""
                    update posts set gallery_covers=jsonb_set(gallery_covers,array[?::text],to_jsonb(?::text)),
                    caption=coalesce(?,caption),edited_at=now() where id=?
                    """,attachment.toString(),replacement,caption,id);
        }
        if (previous != null && !previous.equals(replacement)) {
            db.update("update uploads set claimed=false,finalized=false where id=? and owner_id=? and post_thumbnail",
                    UUID.fromString(previous),owner);
        }
    }

    @PatchMapping("/{id}/reviews/{review}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void editReview(HttpServletRequest request, @PathVariable UUID id, @PathVariable UUID review,
            @RequestBody Review input) {
        requireMatch(db.update("update post_reviews set body=?,edited_at=now() where post=? and id=? and author=?",
                checked(input.body(), 1000), id, review, viewer(request,id)));
        changed();
    }

    @DeleteMapping("/{id}/reviews/{review}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void deleteReview(HttpServletRequest request, @PathVariable UUID id, @PathVariable UUID review) {
        UUID actor = viewer(request,id);
        requireMatch(db.update("""
                delete from post_reviews r using posts p
                where p.id=r.post and p.id=? and r.id=? and (r.author=? or p.author=?)
                """, id, review, actor, actor));
        changed();
    }

    @RequestMapping(value="/{id}/reviews/{review}/like", method={RequestMethod.PUT, RequestMethod.DELETE})
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void likeReview(HttpServletRequest request, @PathVariable UUID id, @PathVariable UUID review) {
        UUID actor = viewer(request,id);
        var ids = db.queryForList("""
                select r.id from post_reviews r join posts p on p.id=r.post join accounts a on a.id=p.author
                where p.id=? and r.id=? and (a.google_subject is not null)=? for key share of r
                """, UUID.class, id, review, google);
        requireMatch(ids.size());
        int rows = "PUT".equals(request.getMethod())
                ? db.update("insert into post_review_likes(review_id,account_id) values(?,?) on conflict do nothing", review, actor)
                : db.update("delete from post_review_likes where review_id=? and account_id=?", review, actor);
        if (rows > 0) changed();
    }

    @GetMapping(value="/{id}/preview", produces="text/html;charset=UTF-8")
    String preview(HttpServletRequest request, HttpServletResponse response, @PathVariable UUID id) {
        viewer(request,id);
        String html = db.queryForList("""
                select p.source from posts p join accounts a on a.id=p.author
                where p.id=? and p.video_id is null and p.source<>'' and (a.google_subject is not null)=?
                """, String.class, id, google)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        response.setHeader("Content-Security-Policy",
                "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; form-action 'none'; base-uri 'none'");
        return html;
    }

    private String checked(String value, int limit) {
        if (value == null || value.isBlank() || value.length() > limit) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Post field length is invalid");
        }
        return value.strip();
    }

    private String checkedLink(String value) {
        if (value == null || value.isBlank()) return null;
        try {
            URI uri = URI.create(value.strip());
            if (value.length() <= 2048 && ("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()))
                    && uri.getHost() != null && uri.getRawUserInfo() == null && uri.getPort() <= 65535) return uri.toASCIIString();
        } catch (IllegalArgumentException invalid) {
            // A malformed URL uses the same validation response.
        }
        throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Use a valid HTTP or HTTPS link");
    }
}
