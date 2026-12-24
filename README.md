# Vesper

Vesper combines private chat, attachments, short videos, posts and Stories in a React and TypeScript app. The backend uses Java 21, Spring Boot, PostgreSQL and Redis. [Open Vesper](https://vesper-messenger.onrender.com/) to see the sign-in screen. Private conversations require an account.

## How a message travels

1. A [browser worker](web/crypto/crypto.worker.ts) signs and encrypts message content and attachments with OpenPGP.js. The service stores encrypted content and routing metadata.
2. The [chat service](src/main/java/local/messenger/service/Chats.java) uses the sender and client message ID to recognize retries. If the original write succeeded but its response was lost, the server can return the stored message without adding a second copy.
3. After the database transaction, [Redis and WebSockets](src/main/java/local/messenger/realtime/LiveEvents.java) tell connected clients which conversation changed. Clients reload missed messages after reconnecting.

The [database schema](src/main/resources/schema.sql) defines message uniqueness, read receipts and notification triggers. The [video component](web/features/posts/PostVideo.tsx) buffers nearby videos and pauses playback outside the viewport.

## Build and test

Use Node.js 24, JDK 21 and Maven 3.9 or the included Maven wrapper.

```sh
npm ci
npm run build
node --test tests/gateway.test.mjs
mvn -B verify
```

Docker Compose can start the loopback development stack with `docker compose up --build`. Open `http://127.0.0.1:8080`. The optional `scale` profile adds another Java service instance. Local identity selection and sample configuration are for development only. Keep these services on loopback.

## Scope of this copy

This source snapshot excludes deployment records, account-specific migrations, private settings and binary test fixtures. The Playwright scenarios are included for inspection. The media tests need local files named `photo.png`, `clip.webm`, `story.webm` and `tone.wav` under `tests/fixtures/`. The bundled skyline clip is a silent demo asset.
