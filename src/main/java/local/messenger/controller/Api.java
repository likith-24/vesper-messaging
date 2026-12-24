package local.messenger.controller;

import local.messenger.config.Settings;
import local.messenger.config.Startup;
import local.messenger.realtime.LiveEvents;
import local.messenger.service.Accounts;
import local.messenger.service.Chats;
import local.messenger.service.Media;
import local.messenger.service.Sessions;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.List;
import java.util.UUID;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
public final class Api {
    record SignIn(UUID id) {}
    record NewAccount(String name, String handle) {}
    record Admin(boolean signedIn) {}
    record UserPanel(Accounts.Account account, List<Accounts.Account> accounts, int fileLimit, int storyLimit, boolean testLogin, boolean googleLogin) {}
    record Directory(List<Accounts.Account> accounts, List<UUID> online) {}
    public record TicketRequest(long size, String checksum) {}
    public record StoryTicketRequest(long size, String checksum, Integer viewingSeconds,Long trimStartMs,Long trimEndMs,Integer turns,Integer zoom,Integer degrees,UUID sharedPost,Integer offsetX,Integer offsetY) {}
    record ReadRequest(long through) {}
    record ReactionRequest(long target, String ciphertext) {}

    @GetMapping("/api/user/conversations/{id}/reactions")
    List<Chats.Reaction> reactions(HttpServletRequest request, @PathVariable long id,
            @RequestParam long from, @RequestParam long through, @RequestParam(defaultValue = "false") boolean includeEdits) {
        return chats.reactions(id, user(request), from, through, includeEdits);
    }

    @PostMapping("/api/user/conversations/{id}/reactions")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void react(HttpServletRequest request, @PathVariable long id, @RequestBody ReactionRequest input) {
        chats.react(id, user(request), input.target(), input.ciphertext());
    }

    @PostMapping("/api/user/conversations/{id}/typing")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void typing(HttpServletRequest request, @PathVariable long id) {
        chats.typing(id, user(request));
    }
    record Enrollment(UUID account, String publicKey) {}

    private final Sessions sessions;
    private final Accounts accounts;
    private final Chats chats;
    private final LiveEvents live;
    private final Media media;
    private final Settings settings;
    private final Startup startup;

    Api(Sessions sessions, Accounts accounts, Chats chats, LiveEvents live, Media media, Settings settings, Startup startup) {
        this.sessions = sessions;
        this.accounts = accounts;
        this.chats = chats;
        this.live = live;
        this.media = media;
        this.settings = settings;
        this.startup = startup;
    }

    @GetMapping("/healthz")
    ResponseEntity<String> health() {
        return startup.healthy() ? ResponseEntity.ok("ready") : ResponseEntity.status(503).body("unavailable");
    }

    @GetMapping("/api/admin/session")
    Admin admin(HttpServletRequest request) {
        return new Admin(sessions.find(request, Sessions.Role.ADMIN) != null);
    }

    @PostMapping("/api/admin/session")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void adminLogin(HttpServletRequest request, HttpServletResponse response) {
        sessions.start(request, response, Sessions.Role.ADMIN, Accounts.ADMIN);
    }

    @DeleteMapping("/api/admin/session")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void adminLogout(HttpServletRequest request, HttpServletResponse response) {
        sessions.clear(request, response, Sessions.Role.ADMIN);
    }

    @GetMapping("/api/admin/accounts")
    List<Accounts.AdminAccount> adminAccounts(HttpServletRequest request) {
        sessions.require(request, Sessions.Role.ADMIN);
        return accounts.all();
    }

    @PostMapping("/api/admin/accounts")
    @ResponseStatus(HttpStatus.CREATED)
    Accounts.Account create(HttpServletRequest request, @RequestBody NewAccount input) {
        sessions.require(request, Sessions.Role.ADMIN);
        return accounts.create(input.name(), input.handle());
    }

    @PostMapping("/api/user/accounts")
    @ResponseStatus(HttpStatus.CREATED)
    Accounts.Account register(@RequestBody NewAccount input, HttpServletRequest request, HttpServletResponse response) {
        requireTestLogin();
        var account = accounts.create(input.name(), input.handle());
        sessions.start(request, response, Sessions.Role.USER, account.id());
        return account;
    }

    @GetMapping("/api/user/session")
    UserPanel userPanel(HttpServletRequest request) {
        var identity = sessions.find(request, Sessions.Role.USER);
        return new UserPanel(identity == null ? null : accounts.user(identity.accountId()),
                identity != null ? accounts.contacts() : settings.testLogin() ? accounts.users() : List.of(),
                settings.fileLimit, settings.storyLimit, settings.testLogin(), settings.googleLogin());
    }

    @PostMapping("/api/user/session")
    Accounts.Account userLogin(HttpServletRequest request, HttpServletResponse response, @RequestBody SignIn input) {
        requireTestLogin();
        var account = accounts.user(input.id());
        sessions.start(request, response, Sessions.Role.USER, account.id());
        return account;
    }

    @DeleteMapping("/api/user/session")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void userLogout(HttpServletRequest request, HttpServletResponse response) {
        sessions.clear(request, response, Sessions.Role.USER);
    }

    private void requireTestLogin() {
        if (!settings.testLogin()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    @GetMapping(value="/api/user/accounts/{id}/avatar", produces=MediaType.IMAGE_JPEG_VALUE)
    byte[] avatar(HttpServletRequest request, @PathVariable UUID id) {
        user(request);
        return accounts.avatar(id);
    }

    @PutMapping(value="/api/user/profile/avatar", consumes=MediaType.IMAGE_JPEG_VALUE)
    Accounts.Account putAvatar(HttpServletRequest request, @RequestParam UUID account, @RequestBody byte[] image) {
        requireProfile(request, account);
        if (image.length > 96 * 1024 || !validAvatar(image)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose a JPEG profile photo up to 512 pixels and 96 KiB");
        }
        return accounts.updateAvatar(account, image);
    }

    @DeleteMapping("/api/user/profile/avatar")
    Accounts.Account removeAvatar(HttpServletRequest request, @RequestParam UUID account) {
        requireProfile(request, account);
        return accounts.updateAvatar(account, null);
    }

    private void requireProfile(HttpServletRequest request, UUID account) {
        if (!user(request).equals(account)) throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Account changed");
    }

    private boolean validAvatar(byte[] bytes) {
        try (var source = new MemoryCacheImageInputStream(new ByteArrayInputStream(bytes))) {
            var readers = ImageIO.getImageReaders(source);
            if (!readers.hasNext()) return false;
            var reader = readers.next();
            try {
                reader.setInput(source, true, true);
                return reader.getFormatName().equalsIgnoreCase("jpeg") && reader.getWidth(0) <= 512 && reader.getHeight(0) <= 512
                        && reader.read(0) != null;
            } finally {
                reader.dispose();
            }
        } catch (IOException | RuntimeException invalid) {
            return false;
        }
    }

    @GetMapping("/api/user/directory")
    Directory directory(HttpServletRequest request) {
        user(request);
        List<Accounts.Account> people = accounts.contacts();
        return new Directory(people, live.online(people.stream().map(Accounts.Account::id).toList()));
    }

    @GetMapping("/api/user/devices/{id}")
    Accounts.Device device(HttpServletRequest request, @PathVariable UUID id) {
        user(request);
        return accounts.device(id);
    }

    @PutMapping("/api/user/device")
    Accounts.Device enroll(HttpServletRequest request, @RequestBody Enrollment device) {
        UUID self = user(request);
        if (!self.equals(device.account())) throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Account changed during enrollment");
        return accounts.enroll(self, device.publicKey());
    }

    @PostMapping("/api/user/peers/{peer}/conversation")
    Chats.Conversation conversation(HttpServletRequest request, @PathVariable UUID peer) {
        return chats.open(user(request), peer);
    }

    @GetMapping("/api/user/conversations/{id}/messages")
    Chats.Page history(HttpServletRequest request, @PathVariable long id,
            @RequestParam(required = false) Long before, @RequestParam(required = false) Long after) {
        return chats.history(id, user(request), before, after);
    }

    @PostMapping("/api/user/conversations/{id}/messages")
    Chats.Message send(HttpServletRequest request, @PathVariable long id, @RequestBody Chats.Send input) {
        return chats.send(id, user(request), input);
    }

    @PatchMapping("/api/user/conversations/{id}/messages/{sequence}")
    Chats.Message editMessage(HttpServletRequest request, @PathVariable long id, @PathVariable long sequence,
            @RequestBody Chats.Edit input) {
        return chats.edit(id, user(request), sequence, input);
    }

    @PostMapping("/api/user/conversations/{id}/read")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void read(HttpServletRequest request, @PathVariable long id, @RequestBody ReadRequest input) {
        chats.read(id, user(request), input.through());
    }

    @PostMapping("/api/user/conversations/{id}/uploads")
    Media.Ticket chatTicket(HttpServletRequest request, @PathVariable long id, @RequestBody TicketRequest input) {
        UUID user = user(request);
        return media.ticket(user, chats.require(id, user).peer(user), input.size(), input.checksum());
    }

    @PostMapping("/api/user/stories/uploads")
    Media.Ticket storyTicket(HttpServletRequest request, @RequestBody StoryTicketRequest input) {
        return media.storyTicket(user(request),input.size(),input.checksum(),input.viewingSeconds(),
                new Media.StoryEdit(input.trimStartMs(),input.trimEndMs(),input.turns(),input.zoom(),input.degrees(),input.sharedPost(),input.offsetX(),input.offsetY()));
    }

    @PostMapping("/api/user/uploads/{id}/finish")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void finish(HttpServletRequest request, @PathVariable UUID id) {
        media.finish(user(request), id);
    }

    @GetMapping("/api/user/attachments/{id}")
    void attachment(HttpServletRequest request, HttpServletResponse response, @PathVariable UUID id) throws IOException {
        media.privateFile(id, user(request), request, response);
    }

    @GetMapping("/api/user/stories")
    List<Media.Story> stories(HttpServletRequest request) {
        return media.stories(user(request));
    }

    @GetMapping("/api/user/stories/{id}/media")
    void storyMedia(HttpServletRequest request, HttpServletResponse response, @PathVariable UUID id) throws IOException {
        media.storyFile(user(request), id, request, response);
    }

    @DeleteMapping("/api/user/stories/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void deleteStory(HttpServletRequest request, @PathVariable UUID id) {
        media.deleteStory(user(request), id);
    }

    private UUID user(HttpServletRequest request) {
        return sessions.require(request, Sessions.Role.USER).accountId();
    }
}

@RestControllerAdvice
class ApiErrors {
    record ErrorBody(String detail) {}

    @ExceptionHandler(ResponseStatusException.class)
    ResponseEntity<ErrorBody> expected(ResponseStatusException error) {
        return ResponseEntity.status(error.getStatusCode()).body(new ErrorBody(error.getReason()));
    }

    @ExceptionHandler(software.amazon.awssdk.core.exception.SdkException.class)
    ResponseEntity<ErrorBody> storageUnavailable() {
        return ResponseEntity.status(503).body(new ErrorBody("Object storage is unavailable. Retry shortly."));
    }
}
