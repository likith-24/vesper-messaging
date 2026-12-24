package local.messenger.realtime;

import local.messenger.config.Settings;
import local.messenger.service.Sessions;

import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadPoolExecutor;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.*;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.handler.TextWebSocketHandler;
import org.springframework.web.socket.server.HandshakeInterceptor;

@Component
public final class LiveEvents extends TextWebSocketHandler {
    static final String CHANNEL = "still:live:v1";
    private static final String IDENTITY = "stillIdentity";
    private static final int MAX_CONNECTIONS = 160;
    private static final DefaultRedisScript<Long> FOREGROUND = new DefaultRedisScript<>("""
            redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
            redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])
            return redis.call('EXPIRE', KEYS[1], 36)
            """, Long.class);
    private record Connection(Sessions.Identity identity, WebSocketSession socket) {}
    private final Map<String, Connection> connections = new ConcurrentHashMap<>();
    private final Sessions sessions;
    private final StringRedisTemplate redis;
    private final Settings settings;

    LiveEvents(Sessions sessions, StringRedisTemplate redis, Settings settings) {
        this.sessions = sessions;
        this.redis = redis;
        this.settings = settings;
    }

    HandshakeInterceptor authentication() {
        return new HandshakeInterceptor() {
            @Override
            public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response,
                    WebSocketHandler handler, Map<String, Object> attributes) {
                HttpServletRequest servlet = ((ServletServerHttpRequest) request).getServletRequest();
                Sessions.Identity identity = sessions.find(servlet, Sessions.Role.USER);
                if (identity == null) {
                    response.setStatusCode(org.springframework.http.HttpStatus.UNAUTHORIZED);
                    return false;
                }
                attributes.put(IDENTITY, identity);
                return true;
            }

            @Override
            public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response,
                    WebSocketHandler handler, Exception error) {}
        };
    }

    @Override
    public synchronized void afterConnectionEstablished(WebSocketSession socket) throws IOException {
        if (connections.size() >= MAX_CONNECTIONS) {
            socket.close(CloseStatus.SERVICE_OVERLOAD);
            return;
        }
        socket.setTextMessageSizeLimit(64);
        Sessions.Identity identity = (Sessions.Identity) socket.getAttributes().get(IDENTITY);
        Connection connection = new Connection(identity, new ConcurrentWebSocketSessionDecorator(socket, 3000, 4096));
        connections.put(socket.getId(), connection);
        refreshPresence(identity.accountId());
        send(connection, "instance:" + settings.instance);
    }

    @Override
    public void afterConnectionClosed(WebSocketSession socket, CloseStatus status) {
        var connection = connections.remove(socket.getId());
        if (connection != null) setForeground(connection, false);
    }

    @Override
    protected void handleTextMessage(WebSocketSession socket, TextMessage message) {
        String status = message.getPayload();
        if (!"ping".equals(status) && !"foreground".equals(status) && !"background".equals(status)) return;
        Connection connection = connections.get(socket.getId());
        if (connection != null && sessions.active(connection.identity())) {
            refreshPresence(connection.identity().accountId());
            if (!"ping".equals(status)) setForeground(connection, "foreground".equals(status));
            send(connection, "pong");
        }
    }

    @Scheduled(fixedDelay = 15000)
    void closeRevokedSockets() {
        for (Connection connection : connections.values()) {
            if (!sessions.active(connection.identity())) close(connection);
        }
    }

    @org.springframework.context.event.EventListener(org.springframework.context.event.ContextClosedEvent.class)
    void shutdown() {
        for (Connection connection : connections.values()) close(connection);
    }

    public void publish(UUID first, UUID second, long conversation) {
        publish(first, second, Long.toString(conversation));
    }

    public void publish(UUID first, UUID second, String event) {
        try {
            redis.convertAndSend(CHANNEL, first + "," + second + "," + event);
        } catch (org.springframework.dao.DataAccessException ignored) {
            // The committed message remains available through cursor recovery.
        }
    }

    public void privacyChanged() { broadcast("privacy"); }
    public void storiesChanged() { broadcast("stories"); }
    public void postsChanged() { broadcast("posts"); }
    private void broadcast(String event) {
        try {
            redis.convertAndSend(CHANNEL, "*,*," + event);
        } catch (org.springframework.dao.DataAccessException ignored) {
            // Visibility and reconnect refresh the feed.
        }
    }

    void receive(String event) {
        String[] parts = event.split(",", -1);
        if (parts.length != 3) return;
        String[] message = parts[2].startsWith("message:") ? parts[2].split(":", 3) : null;
        String hint = message != null && message.length == 3 ? message[2] : parts[2];
        for (Connection connection : connections.values()) {
            String account = connection.identity().accountId().toString();
            if (!parts[0].equals("*") && !account.equals(parts[0]) && !account.equals(parts[1])) continue;
            send(connection, hint);
            if (message != null && message.length == 3 && account.equals(message[1])) send(connection, "incoming-message");
        }
    }

    public List<UUID> online(List<UUID> accounts) {
        if (accounts.isEmpty()) return List.of();
        List<String> values = redis.opsForValue().multiGet(accounts.stream().map(this::presenceKey).toList());
        List<UUID> online = new ArrayList<>();
        if (values != null) for (int i = 0; i < values.size(); i++) if (values.get(i) != null) online.add(accounts.get(i));
        return online;
    }

    private String presenceKey(UUID account) { return "still:presence:" + account; }

    private String foregroundKey(UUID account) { return "still:foreground:" + account; }

    private void setForeground(Connection connection, boolean visible) {
        String key = foregroundKey(connection.identity().accountId());
        String member = settings.instance + ":" + connection.socket().getId();
        try {
            if (visible) {
                long now = System.currentTimeMillis();
                redis.execute(FOREGROUND, java.util.List.of(key), Long.toString(now), Long.toString(now + 35_000), member);
            } else redis.opsForZSet().remove(key, member);
        } catch (org.springframework.dao.DataAccessException ignored) {
            // Notifications default to away if foreground status cannot be checked.
        }
    }

    public boolean foreground(UUID account) {
        try {
            Long count = redis.opsForZSet().count(foregroundKey(account), System.currentTimeMillis() + 1, Double.POSITIVE_INFINITY);
            return count != null && count > 0;
        } catch (org.springframework.dao.DataAccessException ignored) {
            return false;
        }
    }

    private void refreshPresence(UUID account) {
        String key = presenceKey(account);
        Duration expiry = Duration.ofSeconds(35);
        if (Boolean.TRUE.equals(redis.opsForValue().setIfAbsent(key, "1", expiry))) {
            try {
                redis.convertAndSend(CHANNEL, "*,*,presence");
            } catch (org.springframework.dao.DataAccessException ignored) {
                // Directory polling recovers missed presence hints.
            }
        } else {
            redis.expire(key, expiry);
        }
    }

    private void send(Connection connection, String content) {
        try {
            if (connection.socket().isOpen()) connection.socket().sendMessage(new TextMessage(content));
        } catch (IOException | IllegalStateException e) {
            close(connection);
        }
    }

    private void close(Connection connection) {
        connections.remove(connection.socket().getId());
        try {
            connection.socket().close(CloseStatus.GOING_AWAY);
        } catch (IOException ignored) {}
    }
}

@Configuration
@EnableWebSocket
class LiveConfiguration implements WebSocketConfigurer {
    private final LiveEvents live;
    private final Settings settings;

    LiveConfiguration(LiveEvents live, Settings settings) {
        this.live = live;
        this.settings = settings;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        if (settings.development || settings.googleLogin()) registry.addHandler(live, "/api/user/events")
                .addInterceptors(live.authentication()).setAllowedOrigins(settings.origin.toString());
    }

    @Bean
    ThreadPoolTaskExecutor liveExecutor() {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(2);
        executor.setMaxPoolSize(4);
        executor.setQueueCapacity(128);
        executor.setThreadNamePrefix("still-live-");
        executor.setRejectedExecutionHandler(new ThreadPoolExecutor.CallerRunsPolicy());
        return executor;
    }

    @Bean
    RedisMessageListenerContainer redisListeners(RedisConnectionFactory factory, ThreadPoolTaskExecutor liveExecutor) {
        RedisMessageListenerContainer container = new RedisMessageListenerContainer();
        container.setConnectionFactory(factory);
        container.setTaskExecutor(liveExecutor);
        container.addMessageListener((message, pattern) -> live.receive(message.toString()), new ChannelTopic(LiveEvents.CHANNEL));
        return container;
    }
}
