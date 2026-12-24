package local.messenger.controller;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.nimbusds.jose.*;
import com.nimbusds.jose.crypto.ECDSASigner;
import com.nimbusds.jose.jwk.*;
import com.nimbusds.jose.jwk.gen.ECKeyGenerator;
import com.nimbusds.jwt.*;
import jakarta.servlet.http.HttpServletRequest;
import java.net.URI;
import java.net.http.*;
import java.time.*;
import java.util.*;
import local.messenger.config.Settings;
import local.messenger.service.Sessions;
import local.messenger.service.UnreadInbox;
import java.security.GeneralSecurityException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.*;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/user/notifications/push")
final class BrowserPush {
    record Device(String endpoint,String p256dh,String auth) {}
    record Job(String endpoint,int attempt,long revision) {}
    record Payload(UUID recipient,UUID actorId,String actorName,long count,long total) {}
    private static final org.slf4j.Logger LOG=org.slf4j.LoggerFactory.getLogger(BrowserPush.class);
    private final JdbcTemplate db;
    private final Sessions sessions;
    private final Settings settings;
    private final UnreadInbox inbox;
    private final ObjectMapper json;
    private volatile ECKey signingKey;
    private final HttpClient client=HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();

    BrowserPush(JdbcTemplate db,Sessions sessions,Settings settings,UnreadInbox inbox,ObjectMapper json) {
        this.db=db; this.sessions=sessions; this.settings=settings; this.inbox=inbox; this.json=json;
    }
    private synchronized ECKey key() throws Exception {
        if (signingKey==null) {
            var rows=db.queryForList("select jwk from browser_push_keys where id=1",String.class);
            if (rows.isEmpty()) {
                db.update("insert into browser_push_keys values(1,?) on conflict do nothing",new ECKeyGenerator(Curve.P_256).generate().toJSONString());
                rows=db.queryForList("select jwk from browser_push_keys where id=1",String.class);
            }
            signingKey=ECKey.parse(rows.getFirst());
        }
        return signingKey;
    }
    private String publicKey(ECKey key) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(WebPushPayload.point(key));
    }
    @GetMapping public Map<String,String> publicKey(HttpServletRequest r) throws Exception {
        sessions.require(r,Sessions.Role.USER);
        return Map.of("key",publicKey(key()));
    }
    @PutMapping @ResponseStatus(HttpStatus.NO_CONTENT)
    public void subscribe(HttpServletRequest r,@RequestBody Device device) {
        var session=sessions.require(r,Sessions.Role.USER);
        URI uri;
        try {uri=URI.create(device.endpoint());} catch(RuntimeException e){throw invalid();}
        String host=uri.getHost();
        if (!"https".equals(uri.getScheme()) || host==null || uri.getPort()!=-1 || uri.getUserInfo()!=null ||
            uri.getFragment()!=null || device.endpoint().length()>1800 ||
            !(host.equals("fcm.googleapis.com") || host.equals("web.push.apple.com") || host.endsWith(".push.apple.com") ||
              host.equals("updates.push.services.mozilla.com") || host.endsWith(".push.services.mozilla.com") ||
              host.endsWith(".notify.windows.com"))) throw invalid();
        if (device.p256dh()==null || device.p256dh().length()>90 || device.auth()==null || device.auth().length()>24)
            throw invalid();
        try {
            WebPushPayload.parsePoint(Base64.getUrlDecoder().decode(device.p256dh()));
            if (Base64.getUrlDecoder().decode(device.auth()).length!=16) throw invalid();
        } catch (IllegalArgumentException | GeneralSecurityException e) { throw invalid(); }
        db.update("""
                insert into browser_push_devices(endpoint,owner,push_key,auth_secret,session_binding) values(?,?,?,?,md5(?))
                on conflict(endpoint) do update set owner=excluded.owner,push_key=excluded.push_key,
                    auth_secret=excluded.auth_secret,session_binding=excluded.session_binding
                """,device.endpoint(),session.accountId(),device.p256dh(),device.auth(),session.token());
    }
    private ResponseStatusException invalid(){return new ResponseStatusException(HttpStatus.BAD_REQUEST,"Unsupported push endpoint");}
    @DeleteMapping @ResponseStatus(HttpStatus.NO_CONTENT)
    public void unsubscribe(HttpServletRequest r,@RequestBody Device device){
        db.update("delete from browser_push_devices where endpoint=? and owner=?",device.endpoint(),sessions.require(r,Sessions.Role.USER).accountId());
    }
    @Scheduled(fixedDelay=4000,scheduler="pushScheduler")
    void dispatch(){
        var jobs=db.query("""
            update browser_push_queue q set due=now()+interval '2 minutes',attempts=q.attempts+1
            from (select endpoint from browser_push_queue where due<=now() order by due limit 8 for update skip locked) batch
            where batch.endpoint=q.endpoint returning q.endpoint,q.attempts,q.revision
            """, (r,i)->new Job(r.getString(1),r.getInt(2),r.getLong(3)));
        for (Job job:jobs) {
            try {
                deliver(job);
            } catch(InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            } catch(Exception e) {
                LOG.warn("Push dispatch failed: {}",e.getClass().getSimpleName());
                if(job.attempt()>=5) complete(job);
            }
        }
    }

    private void deliver(Job job) throws Exception {
        var devices=db.queryForList("""
                select d.owner,d.push_key,d.auth_secret
                from browser_push_devices d join browser_push_queue q using(endpoint)
                where q.endpoint=? and q.revision=? and d.push_key is not null
                """,job.endpoint(),job.revision());
        if(devices.isEmpty()) { complete(job); return; }
        var device=devices.getFirst();
        UUID recipient=(UUID)device.get("owner");
        var unread=inbox.read(recipient);
        if(unread.isEmpty()) { complete(job); return; }
        var latest=unread.getFirst();
        long total=unread.stream().mapToLong(UnreadInbox.Chat::count).sum();
        var payload=new Payload(recipient,latest.actorId(),latest.actorName(),latest.count(),total);
        int code=send(job.endpoint(), device, json.writeValueAsBytes(payload),"vesper-inbox");
        if (expired(code)) {
            db.update("delete from browser_push_devices where endpoint=? and owner=? and push_key=?",
                    job.endpoint(),recipient,device.get("push_key"));
        } else if (code/100==2 || job.attempt()>=5 || (code>=400 && code<500 && code!=408 && code!=429)) {
            complete(job);
        }
    }

    @PostMapping("/test")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void testDevice(HttpServletRequest request,@RequestBody Device input) throws Exception {
        UUID owner=sessions.require(request,Sessions.Role.USER).accountId();
        var devices=db.queryForList("""
                update browser_push_devices set test_after=now()+interval '45 seconds'
                where endpoint=? and owner=? and push_key is not null and (test_after is null or test_after<=now())
                returning push_key,auth_secret
                """,input.endpoint(),owner);
        if(devices.isEmpty()) {
            boolean registered=Boolean.TRUE.equals(db.queryForObject("""
                    select exists(select 1 from browser_push_devices where endpoint=? and owner=? and push_key is not null)
                    """,Boolean.class,input.endpoint(),owner));
            throw new ResponseStatusException(registered ? HttpStatus.TOO_MANY_REQUESTS : HttpStatus.GONE,
                    registered ? "Wait 45 seconds before sending another test." : "This device needs to reconnect its alerts.");
        }
        int status;
        try {
            status=send(input.endpoint(),devices.getFirst(),json.writeValueAsBytes(Map.of("test",true)),"vesper-test");
        } catch (java.io.IOException e) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,"The notification provider could not be reached.",e);
        }
        if(expired(status)) {
            db.update("delete from browser_push_devices where endpoint=? and owner=? and push_key=?",
                    input.endpoint(),owner,devices.getFirst().get("push_key"));
            throw new ResponseStatusException(HttpStatus.GONE,"This subscription expired. Reconnect alerts and try again.");
        }
        if(status/100!=2) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,"The notification provider rejected the test ("+status+").");
    }

    private boolean expired(int status) { return status==404 || status==410; }

    private int send(String endpoint,Map<String,Object> device,byte[] jsonPayload,String topic) throws Exception {
        byte[] body=WebPushPayload.encode(jsonPayload,(String)device.get("push_key"),(String)device.get("auth_secret"));
        URI uri=URI.create(endpoint);
        ECKey key=key();
        var claims=new JWTClaimsSet.Builder().audience("https://"+uri.getHost()).subject(settings.origin.toString())
                .expirationTime(Date.from(Instant.now().plusSeconds(3600))).build();
        var jwt=new SignedJWT(new JWSHeader(JWSAlgorithm.ES256),claims);
        jwt.sign(new ECDSASigner(key));
        var req=HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(5)).header("TTL","600").header("Topic",topic).header("Urgency","high")
                .header("Content-Encoding","aes128gcm").header("Content-Type","application/octet-stream")
                .header("Authorization","vapid t="+jwt.serialize()+", k="+publicKey(key))
                .POST(HttpRequest.BodyPublishers.ofByteArray(body)).build();
        int code=client.send(req,HttpResponse.BodyHandlers.discarding()).statusCode();
        if(code/100!=2 && code!=404 && code!=410) LOG.warn("Push provider {} returned {}",uri.getHost(),code);
        return code;
    }

    private void complete(Job job) {
        db.update("delete from browser_push_queue where endpoint=? and revision=? and attempts=?",
                job.endpoint(),job.revision(),job.attempt());
    }
}
