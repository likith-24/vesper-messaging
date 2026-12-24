package local.messenger.service;

import local.messenger.config.Settings;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.ArrayList;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider;
import software.amazon.awssdk.core.ResponseInputStream;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.S3Configuration;
import software.amazon.awssdk.services.s3.model.*;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;
import software.amazon.awssdk.services.s3.presigner.model.PresignedPutObjectRequest;

@Component
public final class Media {
    public record Ticket(UUID id, String url, Map<String, String> headers) {}
    record Upload(UUID id, UUID owner, UUID peer, long size, boolean finalized, boolean claimed, boolean postVideo, boolean postImage,
            boolean postThumbnail, Integer storySeconds, StoryEdit storyEdit) {}
    public record StoryEdit(Long startMs,Long endMs,Integer turns,Integer zoom,Integer degrees,UUID sharedPost,Integer offsetX,Integer offsetY) {
        public StoryEdit {
            turns = turns == null ? 0 : turns;
            offsetX=offsetX==null?0:offsetX; offsetY=offsetY==null?0:offsetY;
            degrees = degrees == null ? turns*90 : degrees;
            zoom = zoom == null ? 100 : zoom;
        }
        boolean reframed() { return offsetX!=0 || offsetY!=0 || degrees != 0 || zoom != 100; }
    }
    record MediaInfo(String mime,double seconds) {}
    public record Story(UUID id, UUID author, String name, String handle, String mime, Instant createdAt, Instant expiresAt, String avatar, long bytes,
            Integer viewingSeconds,UUID sharedPost) {}

    private static final Logger LOG = LoggerFactory.getLogger(Media.class);
    private static final String BINARY = "application/octet-stream";
    private static final int THUMBNAIL_LIMIT = 120 * 1024;
    private static final Duration UPLOAD_LIFETIME = Duration.ofMinutes(8);
    private static final Set<String> BROWSER_PROVIDED = Set.of("host", "content-length");
    private static final RowMapper<Upload> UPLOAD = (rs, n) -> new Upload(rs.getObject("id", UUID.class),
            rs.getObject("owner_id", UUID.class), rs.getObject("peer_id", UUID.class), rs.getLong("size_bytes"),
            rs.getBoolean("finalized"), rs.getBoolean("claimed"), rs.getBoolean("post_video"), rs.getBoolean("post_image"),
            rs.getBoolean("post_thumbnail"),rs.getObject("story_seconds",Integer.class),
            new StoryEdit(rs.getObject("story_start_ms",Long.class),rs.getObject("story_end_ms",Long.class),
                    rs.getInt("story_turns"),rs.getInt("story_zoom"),rs.getInt("story_degrees")+rs.getInt("story_turns")*90,rs.getObject("shared_post",UUID.class),rs.getInt("story_x"),rs.getInt("story_y")));
    private static final RowMapper<Story> STORY = (rs, n) -> new Story(rs.getObject("id", UUID.class),
            rs.getObject("author", UUID.class), rs.getString("name"), rs.getString("handle"), rs.getString("mime"),
            rs.getTimestamp("created_at").toInstant(), rs.getTimestamp("expires_at").toInstant(),
            Accounts.avatarUrl(rs.getObject("author", UUID.class), rs.getObject("avatar_version", UUID.class), rs.getString("google_picture")),
            rs.getLong("size_bytes"),rs.getObject("viewing_seconds",Integer.class),rs.getObject("shared_post",UUID.class));

    private final Settings settings;
    private final JdbcTemplate db;
    private final TransactionTemplate transaction;
    private final ObjectMapper json;
    private final S3Client storage;
    private final S3Presigner presigner;
    private final Semaphore storyProbes = new Semaphore(2);
    private final Semaphore downloads = new Semaphore(16);

    private final local.messenger.realtime.LiveEvents live;

    Media(Settings settings, JdbcTemplate db, TransactionTemplate transaction, ObjectMapper json, local.messenger.realtime.LiveEvents live) {
        this.live = live;
        this.settings = settings;
        this.db = db;
        this.transaction = transaction;
        this.json = json;
        var credentials = StaticCredentialsProvider.create(AwsBasicCredentials.create(settings.accessKey, settings.secretKey));
        var pathStyle = S3Configuration.builder().pathStyleAccessEnabled(true).build();
        var region = Region.of(settings.storageRegion);
        storage = S3Client.builder().region(region).credentialsProvider(credentials)
                .endpointOverride(settings.storage).serviceConfiguration(pathStyle)
                .overrideConfiguration(b -> b.apiCallTimeout(Duration.ofSeconds(30)).apiCallAttemptTimeout(Duration.ofSeconds(20)))
                .build();
        presigner = S3Presigner.builder().region(region).credentialsProvider(credentials)
                .endpointOverride(settings.uploadOrigin).serviceConfiguration(pathStyle).build();
    }

    public void initialize() {
        if (!settings.development || settings.usesAwsS3()) {
            // A provisioned bucket owns its lifecycle policy.
            storage.headBucket(b -> b.bucket(settings.bucket));
            return;
        }
        try {
            storage.headBucket(b -> b.bucket(settings.bucket));
        } catch (S3Exception e) {
            if (e.statusCode() != 404) throw e;
            storage.createBucket(b -> b.bucket(settings.bucket));
        }
        storage.putBucketLifecycleConfiguration(b -> b.bucket(settings.bucket).lifecycleConfiguration(c -> c.rules(r ->
                r.id("expire-unclaimed-staging").status(ExpirationStatus.ENABLED)
                        .filter(f -> f.prefix("incoming/")).expiration(e -> e.days(1)))));
    }

    @PreDestroy
    void close() {
        presigner.close();
        storage.close();
    }

    public Ticket ticket(UUID owner, UUID peer, long size, String checksum) {
        return ticket(owner, peer, size, checksum, false, false, false,null,null);
    }

    public Ticket storyTicket(UUID owner,long size,String checksum,Integer viewingSeconds,StoryEdit edit) {
        if (size>32*1024*1024 || viewingSeconds!=null && (viewingSeconds<1 || viewingSeconds>60))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Stories support uploads up to 32 MiB");
        Long start = edit.startMs(), end = edit.endMs();
        if ((start != null || end != null) && (start == null || end == null || start < 0 ||
                start > 86_400_000L || end <= start || end-start > 60_000L || end-start < 200L))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Select a clip between 0.2 and 60 seconds");
        if (edit.offsetX() < -100 || edit.offsetX()>100 || edit.offsetY() < -100 || edit.offsetY()>100 || edit.degrees()<0 || edit.degrees()>359 || edit.turns()<0 || edit.turns()>3 || edit.zoom()<100 || edit.zoom()>300)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid Story framing");
        if (edit.sharedPost()!=null && !Boolean.TRUE.equals(db.queryForObject(
                "select exists(select 1 from posts where id=? and vesper_visible(author,?))",Boolean.class,edit.sharedPost(),owner)))
            throw missing("Post unavailable");
        return ticket(owner,null,size,checksum,false,false,false,viewingSeconds,edit);
    }

    Ticket postVideoTicket(UUID owner, long size, String checksum) {
        return ticket(owner, null, size, checksum, true, false, false,null,null);
    }

    Ticket postImageTicket(UUID owner, long size, String checksum) {
        return ticket(owner, null, size, checksum, false, true, false,null,null);
    }

    Ticket postThumbnailTicket(UUID owner, long size, String checksum) {
        return ticket(owner,null,size,checksum,false,false,true,null,null);
    }

    private Ticket ticket(UUID owner, UUID peer, long size, String checksum, boolean postVideo, boolean postImage, boolean thumbnail,
            Integer storySeconds,StoryEdit edit) {
        long limit = thumbnail ? THUMBNAIL_LIMIT : postImage ? PostPhoto.MAX_BYTES : peer == null ? settings.storyLimit : settings.fileLimit + 65_536L;
        if (size < 1 || size > limit || checksum == null || !checksum.matches("[A-Za-z0-9+/]{43}=")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Upload has an invalid size or checksum");
        }
        UUID id = UUID.randomUUID();
        db.update("""
                insert into uploads(id,owner_id,peer_id,size_bytes,post_video,post_image,post_thumbnail,story_seconds,
                    story_start_ms,story_end_ms,story_turns,story_zoom,story_degrees,shared_post,story_x,story_y,story_reshare)
                values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """, id, owner, peer, size, postVideo, postImage,thumbnail,storySeconds,
                edit == null ? null : edit.startMs(),edit == null ? null : edit.endMs(),0,edit == null ? 100 : edit.zoom(),edit == null ? 0 : edit.degrees(),edit == null ? null : edit.sharedPost(),edit==null?0:edit.offsetX(),edit==null?0:edit.offsetY(),edit!=null && edit.sharedPost()!=null);
        PresignedPutObjectRequest request = presigner.presignPutObject(b -> b.signatureDuration(UPLOAD_LIFETIME)
                .putObjectRequest(o -> o.bucket(settings.bucket).key(incoming(id)).contentLength(size)
                        .contentType(BINARY).checksumSHA256(checksum)));
        Map<String, String> headers = request.signedHeaders().entrySet().stream()
                .filter(entry -> !BROWSER_PROVIDED.contains(entry.getKey().toLowerCase(java.util.Locale.ROOT)))
                .collect(Collectors.toMap(Map.Entry::getKey, entry -> String.join(",", entry.getValue())));
        return new Ticket(id, request.url().toString(), headers);
    }

    public void finish(UUID owner, UUID id) {
        boolean story = Boolean.TRUE.equals(transaction.execute(status -> {
            Upload upload = db.query("select * from uploads where id=? and owner_id=? for update", UPLOAD, id, owner)
                    .stream().findFirst().orElseThrow(() -> missing("Upload unavailable"));
            if (upload.finalized()) return false;
            HeadObjectResponse head;
            try {
                head = storage.headObject(b -> b.bucket(settings.bucket).key(incoming(id)));
            } catch (S3Exception e) {
                if (e.statusCode() == 404) throw new ResponseStatusException(HttpStatus.CONFLICT, "Upload has not arrived");
                throw e;
            }
            if (head.contentLength() != upload.size() || !BINARY.equals(head.contentType())) {
                throw new ResponseStatusException(HttpStatus.CONFLICT, "Upload does not match its ticket");
            }
            String key = uploadKey(upload);
            if (upload.postImage() || upload.postThumbnail()) {
                finishPostImage(upload, head.eTag(), key);
                return false;
            }
            if (!upload.postVideo() && upload.peer() == null) {
                finishStory(upload,head.eTag(),key);
                return true;
            }
            storage.copyObject(b -> b.sourceBucket(settings.bucket).sourceKey(incoming(id)).copySourceIfMatch(head.eTag())
                    .destinationBucket(settings.bucket).destinationKey(key));
            if (upload.postVideo()) {
                String mime = probe(key);
                if (!mime.startsWith("video/")) throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY, "Choose an MP4 or WebM video");
                db.update("update uploads set finalized=true,video_mime=? where id=?", mime, id);
            } else {
                db.update("update uploads set finalized=true where id=?", id);
            }
            return false;
        }));
        if (story) live.storiesChanged();
        delete(incoming(id));
    }

    private void finishPostImage(Upload upload, String etag, String key) {
        if (!storyProbes.tryAcquire()) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Try again shortly");
        try (var source = storage.getObject(b -> b.bucket(settings.bucket).key(incoming(upload.id())).ifMatch(etag))) {
            byte[] bytes = source.readNBytes(Math.toIntExact(upload.size()) + 1);
            if (bytes.length != upload.size()) throw new ResponseStatusException(HttpStatus.CONFLICT, "Upload does not match its ticket");
            var photo = upload.postThumbnail() ? PostPhoto.sanitize(bytes,640,640,THUMBNAIL_LIMIT) : PostPhoto.sanitize(bytes);
            storage.putObject(b -> b.bucket(settings.bucket).key(key).contentType("image/jpeg"), RequestBody.fromBytes(photo.bytes()));
            db.update("update uploads set finalized=true,image_width=?,image_height=? where id=?",
                    photo.width(), photo.height(), upload.id());
        } catch (IOException e) {
            LOG.warn("Could not read staged Post photo", e);
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Try again shortly");
        } finally {
            storyProbes.release();
        }
    }

    public List<Story> stories(UUID viewer) {
        return db.query("""
                select s.*,u.shared_post,u.size_bytes,a.name,a.handle,a.avatar_version,a.google_picture from stories s join uploads u on u.id=s.id join accounts a on a.id=s.author
                where (not u.story_reshare or exists(select 1 from posts p where p.id=u.shared_post and vesper_visible(p.author,?))) and vesper_visible(s.author,?) and s.deleted_at is null and s.expires_at>now() and (a.google_subject is not null)=?
                order by s.created_at desc limit 200
                """, STORY, viewer,viewer, settings.googleLogin());
    }

    public void deleteStory(UUID owner, UUID id) {
        if (db.update("update stories set deleted_at=coalesce(deleted_at,now()) where id=? and author=?", id, owner) != 1) {
            throw missing("Story unavailable");
        }
        live.storiesChanged();
        purgeStory(id);
    }

    public void privateFile(UUID id, UUID user, HttpServletRequest request, HttpServletResponse response) throws IOException {
        boolean allowed = Boolean.TRUE.equals(db.queryForObject("""
                select exists(select 1 from messages m join conversations c on c.id=m.conversation_id
                  where vesper_connected(c.first_user,c.second_user) and m.attachment_id=? and (c.first_user=? or c.second_user=?))
                """, Boolean.class, id, user, user));
        if (!allowed) throw missing("Attachment unavailable");
        stream(objectKey(id, false), BINARY, request, response);
    }

    public void storyFile(UUID viewer, UUID id, HttpServletRequest request, HttpServletResponse response) throws IOException {
        String mime = db.queryForList("""
                select s.mime from stories s join uploads u on u.id=s.id join accounts a on a.id=s.author
                where s.id=? and (not u.story_reshare or exists(select 1 from posts p where p.id=u.shared_post and vesper_visible(p.author,?))) and vesper_visible(s.author,?) and s.deleted_at is null and s.expires_at>now() and (a.google_subject is not null)=?
                """, String.class, id, viewer,viewer, settings.googleLogin()).stream().findFirst().orElseThrow(() -> missing("Story unavailable"));
        stream(objectKey(id, true), mime, request, response);
    }

    void postVideo(UUID id, HttpServletRequest request, HttpServletResponse response) throws IOException {
        var video = db.query("""
                select u.id,u.video_mime from posts p join uploads u on u.id=p.video_id
                join accounts a on a.id=p.author
                where p.id=? and u.post_video and u.finalized and u.claimed and (a.google_subject is not null)=?
                """, (rs, row) -> Map.entry(rs.getObject("id", UUID.class), rs.getString("video_mime")), id, settings.googleLogin())
                .stream().findFirst().orElseThrow(() -> missing("Post video unavailable"));
        stream("posts/" + video.getKey(), video.getValue(), request, response);
    }

    void postImage(UUID id, HttpServletRequest request, HttpServletResponse response) throws IOException {
        UUID image = db.queryForList("""
                select u.id from posts p join uploads u on u.id=p.image_id
                join accounts a on a.id=p.author
                where p.id=? and u.post_image and u.finalized and u.claimed and (a.google_subject is not null)=?
                """, UUID.class, id, settings.googleLogin()).stream().findFirst()
                .orElseThrow(() -> missing("Post photo unavailable"));
        stream("posts/images/" + image, "image/jpeg", request, response);
    }

    void postThumbnail(UUID id,HttpServletRequest request,HttpServletResponse response) throws IOException {
        UUID thumbnail = db.queryForList("""
                select u.id from posts p join uploads u on u.id=p.thumbnail_key::uuid
                join accounts a on a.id=p.author
                where p.id=? and u.post_thumbnail and u.finalized and u.claimed and (a.google_subject is not null)=?
                """,UUID.class,id,settings.googleLogin()).stream().findFirst()
                .orElseThrow(() -> missing("Post thumbnail unavailable"));
        stream("posts/thumbnails/" + thumbnail,"image/jpeg",request,response);
    }

    void postAttachment(UUID post,UUID attachment,UUID viewer,boolean video,HttpServletRequest request,HttpServletResponse response) throws IOException {
        var mime = db.queryForList("""
                select case when u.post_video then u.video_mime else 'image/jpeg' end
                from posts p join accounts a on a.id=p.author join uploads u on u.id=? and u.id=any(p.gallery_ids)
                where p.id=? and u.owner_id=p.author and u.finalized and u.claimed
                  and u.post_video=? and u.post_image=? and not u.post_thumbnail
                  and vesper_visible(p.author,?) and (a.google_subject is not null)=?
                """,String.class,attachment,post,video,!video,viewer,settings.googleLogin()).stream()
                .findFirst().orElseThrow(() -> missing("Post attachment unavailable"));
        stream((video ? "posts/" : "posts/images/") + attachment,mime,request,response);
    }

    void postGalleryCover(UUID post,UUID attachment,UUID viewer,HttpServletRequest request,HttpServletResponse response) throws IOException {
        UUID cover = db.queryForList("""
                select u.id from posts p join accounts a on a.id=p.author
                join uploads u on u.id=(p.gallery_covers->>?)::uuid
                where p.id=? and ?=any(p.gallery_ids) and u.owner_id=p.author and u.post_thumbnail and u.finalized and u.claimed
                  and vesper_visible(p.author,?) and (a.google_subject is not null)=?
                """,UUID.class,attachment.toString(),post,attachment,viewer,settings.googleLogin()).stream()
                .findFirst().orElseThrow(() -> missing("Post thumbnail unavailable"));
        stream("posts/thumbnails/" + cover,"image/jpeg",request,response);
    }

    private void stream(String key, String mime, HttpServletRequest request, HttpServletResponse response) throws IOException {
        String range = request.getHeader("Range");
        if (range != null && !range.matches("bytes=(?:[0-9]{1,18}-[0-9]{0,18}|-[0-9]{1,18})")) {
            throw new ResponseStatusException(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE);
        }
        // Published Story and Post objects are immutable. This runs after the visibility and expiry checks.
        boolean reusable = !key.startsWith("chat/");
        String tag = reusable ? "\"" + key.substring(key.lastIndexOf('/') + 1) + "\"" : null;
        if (reusable && new org.springframework.web.context.request.ServletWebRequest(request, response).checkNotModified(tag)) {
            response.setHeader("Cache-Control", "private, no-cache");
            response.addHeader("Vary", "Cookie");
            return;
        }
        if (!downloads.tryAcquire()) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Try again shortly");
        try (ResponseInputStream<GetObjectResponse> body = storage.getObject(b -> b.bucket(settings.bucket).key(key).range(range))) {
            var object = body.response();
            response.setStatus(object.contentRange() == null ? 200 : 206);
            response.setHeader("Accept-Ranges", "bytes");
            response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
            if (reusable) {
                response.setHeader("Cache-Control", "private, no-cache");
                response.setHeader("ETag", tag);
                response.addHeader("Vary", "Cookie");
            }
            response.setContentType(mime);
            response.setContentLengthLong(object.contentLength());
            if (object.contentRange() != null) response.setHeader("Content-Range", object.contentRange());
            try {
                if ("HEAD".equals(request.getMethod())) body.abort();
                else body.transferTo(response.getOutputStream());
            } catch (IOException error) {
                body.abort();
                throw error;
            }
        } catch (S3Exception e) {
            if (e.statusCode() == 404) throw missing("Media unavailable");
            if (e.statusCode() == 416) throw new ResponseStatusException(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE);
            throw e;
        } finally {
            downloads.release();
        }
    }

    private String probe(String key) {
        if (!storyProbes.tryAcquire()) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Try again shortly");
        Path temp = null;
        try {
            temp = Files.createTempFile("vesper-media-", ".input");
            try (var source = storage.getObject(b -> b.bucket(settings.bucket).key(key));
                    var destination = Files.newOutputStream(temp)) {
                source.transferTo(destination);
            }
            MediaInfo info = inspect(temp);
            if (info.seconds()>60) throw invalidStory();
            return info.mime();
        } catch (IOException error) {
            LOG.warn("Could not inspect stored media",error);
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Media validation is unavailable");
        } finally {
            deleteTemp(temp);
            storyProbes.release();
        }
    }

    private void finishStory(Upload upload,String etag,String key) {
        if (!storyProbes.tryAcquire()) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Try again shortly");
        Path source = null;
        Path output = null;
        try {
            source = Files.createTempFile("vesper-story-", ".input");
            try (var body = storage.getObject(b -> b.bucket(settings.bucket).key(incoming(upload.id())).ifMatch(etag));
                    var file = Files.newOutputStream(source)) {
                body.transferTo(file);
            }
            MediaInfo info = inspect(source);
            StoryEdit edit = upload.storyEdit();
            boolean video = info.mime().startsWith("video/");
            if (!video && edit.startMs()!=null)
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Only videos can be trimmed");
            double start = edit.startMs() == null ? 0 : edit.startMs()/1000.0;
            double end = Math.min(info.seconds(),edit.endMs() == null ? 60 : edit.endMs()/1000.0);
            if (video && end<=start) throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY,"The selected clip is outside the video");
            boolean trim = video && (start>0 || info.seconds()>end+.001);
            long bytes = upload.size();
            if (trim || edit.reframed()) {
                output = Files.createTempFile("vesper-story-",video ? ".mp4" : ".jpg");
                encodeStory(source,output,video,start,end-start,edit);
                MediaInfo result = inspect(output);
                bytes = Files.size(output);
                if (bytes<1 || bytes>Math.min(settings.storyLimit,32*1024*1024) ||
                        video && (result.seconds()>60 || result.seconds()<end-start-.15))
                    throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY,"The edited Story did not fit. Select a shorter clip.");
                info = result;
                String mime = result.mime();
                storage.putObject(b -> b.bucket(settings.bucket).key(key).contentType(mime),RequestBody.fromFile(output));
            } else {
                storage.copyObject(b -> b.sourceBucket(settings.bucket).sourceKey(incoming(upload.id())).copySourceIfMatch(etag)
                        .destinationBucket(settings.bucket).destinationKey(key));
            }
            db.update("insert into stories(id,author,mime,viewing_seconds) values (?,?,?,?)",upload.id(),upload.owner(),info.mime(),upload.storySeconds());
            db.update("update uploads set finalized=true,claimed=true,size_bytes=? where id=?",bytes,upload.id());
        } catch (IOException error) {
            LOG.warn("Could not stage or encode Story",error);
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Story processing is unavailable");
        } finally {
            deleteTemp(output);
            deleteTemp(source);
            storyProbes.release();
        }
    }

    private void encodeStory(Path source,Path output,boolean video,double start,double duration,StoryEdit edit) throws IOException {
        var args = new ArrayList<>(List.of(settings.ffmpeg,"-y","-nostdin","-v","error","-protocol_whitelist","file",
                "-format_whitelist","mov,matroska,webm,png_pipe,jpeg_pipe,webp_pipe","-threads","2","-filter_threads","1"));
        if (video && start>0) args.addAll(List.of("-ss",seconds(start)));
        args.addAll(List.of("-i",source.toString(),"-map","0:V:0","-map_metadata","-1"));
        var filters = new ArrayList<String>();
        if (edit.degrees()%90==0) {
            for (int i=0;i<edit.degrees()/90;i++) filters.add("transpose=clock");
        } else {
            String radians = seconds(Math.toRadians(edit.degrees()));
            filters.add("rotate="+radians+":ow=ceil(rotw("+radians+")/2)*2:oh=ceil(roth("+radians+")/2)*2:c=0x12121b");
        }
        if (edit.reframed()) {
            filters.add("scale=540:960:force_original_aspect_ratio=decrease:force_divisible_by=2");
            filters.add("pad=540:960:(ow-iw)/2:(oh-ih)/2:color=0x12121b");
            if (edit.zoom()!=100) {
                int width = (540*edit.zoom()/200)*2, height = (960*edit.zoom()/200)*2;
                filters.add("scale="+width+":"+height);
                filters.add("crop=540:960:(iw-ow)/2:(ih-oh)/2");
            }
            if (edit.offsetX()!=0 || edit.offsetY()!=0) {
                int x=Math.round(540*edit.offsetX()/200f)*2, y=Math.round(960*edit.offsetY()/200f)*2;
                filters.add("pad="+(540+Math.abs(x))+":"+(960+Math.abs(y))+":"+Math.max(x,0)+":"+Math.max(y,0)+":color=0x12121b");
                filters.add("crop=540:960:"+Math.max(-x,0)+":"+Math.max(-y,0));
            }
            filters.add("setsar=1");
        } else filters.add("scale='min(960,iw)':'min(960,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2");
        args.addAll(List.of("-vf",String.join(",",filters),"-threads","2"));
        if (video) {
            double clip = Math.max(1/30.0,Math.floor(duration*30 + 1e-6)/30.0);
            int kbps = Math.clamp((int)(Math.min(settings.storyLimit,32*1024*1024)*.007/Math.max(1,clip))-64,128,2000);
            args.addAll(List.of("-t",seconds(clip),"-map","0:a:0?","-r","30","-c:v","libx264","-preset","ultrafast","-crf","29",
                    "-maxrate",kbps+"k","-bufsize",kbps+"k","-pix_fmt","yuv420p","-c:a","aac","-b:a","64k",
                    "-movflags","+faststart","-fs",Integer.toString(Math.min(settings.storyLimit,32*1024*1024))));
        } else args.addAll(List.of("-frames:v","1","-q:v","3","-update","1"));
        args.add(output.toString());
        runMedia(args,32,false);
    }

    private static String seconds(double value) { return String.format(Locale.ROOT,"%.6f",value); }

    private MediaInfo inspect(Path temp) throws IOException {
            byte[] output = runMedia(List.of(settings.ffprobe, "-v", "error", "-protocol_whitelist", "file",
                    "-format_whitelist", "mov,matroska,webm,png_pipe,jpeg_pipe,webp_pipe",
                    "-show_entries", "stream=codec_name,codec_type:format=duration,format_name", "-of", "json", temp.toString()),8,true);
            JsonNode details = json.readTree(output);
            String format = details.path("format").path("format_name").asText();
            String image = switch (format) {
                case "png_pipe" -> "image/png";
                case "jpeg_pipe" -> "image/jpeg";
                case "webp_pipe" -> "image/webp";
                default -> null;
            };
            if (image != null) return new MediaInfo(image,0);
            double duration = details.path("format").path("duration").asDouble();
            if (!(duration > 0 && Double.isFinite(duration))) throw invalidStory();
            for (JsonNode stream : details.path("streams")) {
                if (!"video".equals(stream.path("codec_type").asText())) continue;
                String codec = stream.path("codec_name").asText();
                if (format.contains("mp4") && Set.of("h264", "av1").contains(codec)) return new MediaInfo("video/mp4",duration);
                if (format.contains("webm") && Set.of("vp8", "vp9", "av1").contains(codec)) return new MediaInfo("video/webm",duration);
            }
            throw invalidStory();
    }

    private byte[] runMedia(List<String> args,int timeout,boolean capture) throws IOException {
        Process process = null;
        try {
            var builder = new ProcessBuilder(args).redirectError(ProcessBuilder.Redirect.DISCARD);
            if (!capture) builder.redirectOutput(ProcessBuilder.Redirect.DISCARD);
            try { process = builder.start(); }
            catch (IOException error) {
                LOG.warn("Cannot launch media executable {}",args.getFirst(),error);
                throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                        capture ? "Media validator could not start. Configure FFPROBE." : "Story editor could not start. Configure FFMPEG.");
            }
            if (!process.waitFor(timeout,TimeUnit.SECONDS) || process.exitValue()!=0) throw invalidStory();
            return capture ? process.getInputStream().readAllBytes() : new byte[0];
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Story media validation was interrupted");
        } finally {
            if (process != null && process.isAlive()) process.destroyForcibly();
        }
    }

    private void deleteTemp(Path file) {
        if (file != null) try { Files.deleteIfExists(file); } catch (IOException ignored) {}
    }

    private ResponseStatusException invalidStory() {
        return new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY, "Choose a JPEG, PNG, WebP, MP4, or WebM up to 60 seconds");
    }

    @Scheduled(fixedDelay = 60_000, initialDelay = 60_000)
    void cleanup() {
        for (UUID id : db.queryForList("""
                select id from stories where purged_at is null and (deleted_at is not null or expires_at<=now()) limit 25
                """, UUID.class)) purgeStory(id);
        transaction.executeWithoutResult(status -> {
            List<Upload> stale = db.query("""
                    select * from uploads where not claimed and created_at<now()-interval '30 minutes'
                    order by created_at limit 20 for update skip locked
                    """, UPLOAD);
            for (Upload upload : stale) {
                if (delete(incoming(upload.id())) && delete(uploadKey(upload))) {
                    db.update("delete from uploads where id=? and not claimed", upload.id());
                }
            }
        });
    }

    private void purgeStory(UUID id) {
        if (delete(objectKey(id, true))) db.update("update stories set purged_at=now() where id=?", id);
    }

    private boolean delete(String key) {
        try {
            storage.deleteObject(b -> b.bucket(settings.bucket).key(key));
            return true;
        } catch (software.amazon.awssdk.core.exception.SdkException e) {
            return false; // The scheduled cleanup retries unavailable storage.
        }
    }

    private String incoming(UUID id) { return "incoming/" + id; }
    private String objectKey(UUID id, boolean story) { return (story ? "stories/" : "chat/") + id; }
    private String uploadKey(Upload upload) {
        if (upload.postThumbnail()) return "posts/thumbnails/" + upload.id();
        if (upload.postImage()) return "posts/images/" + upload.id();
        return upload.postVideo() ? "posts/" + upload.id() : objectKey(upload.id(), upload.peer() == null);
    }
    private ResponseStatusException missing(String message) { return new ResponseStatusException(HttpStatus.NOT_FOUND, message); }
}
