CREATE TABLE IF NOT EXISTS accounts (
  id uuid PRIMARY KEY,
  name varchar(80) NOT NULL,
  handle varchar(30) UNIQUE NOT NULL,
  role varchar(5) NOT NULL CHECK (role IN ('USER','ADMIN')),
  device_key text
);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS google_subject varchar(255);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_google_subject ON accounts(google_subject);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS google_picture text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS avatar bytea;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS avatar_version uuid;
CREATE TABLE IF NOT EXISTS conversations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  first_user uuid REFERENCES accounts NOT NULL,
  second_user uuid REFERENCES accounts NOT NULL,
  UNIQUE (first_user, second_user),
  CHECK (first_user <> second_user)
);
CREATE TABLE IF NOT EXISTS uploads (
  id uuid PRIMARY KEY,
  owner_id uuid REFERENCES accounts NOT NULL,
  peer_id uuid REFERENCES accounts,
  size_bytes bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finalized boolean NOT NULL DEFAULT false,
  claimed boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS uploads_cleanup ON uploads(created_at) WHERE NOT claimed;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS post_video boolean NOT NULL DEFAULT false;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS video_mime text;
CREATE TABLE IF NOT EXISTS messages (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id bigint REFERENCES conversations NOT NULL,
  sender uuid REFERENCES accounts NOT NULL,
  client_id uuid NOT NULL,
  ciphertext text NOT NULL,
  attachment_id uuid UNIQUE REFERENCES uploads,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sender, client_id)
);
CREATE INDEX IF NOT EXISTS messages_history ON messages(conversation_id, sequence DESC);
CREATE TABLE IF NOT EXISTS reactions (
  target bigint REFERENCES messages(sequence) ON DELETE CASCADE,
  actor uuid REFERENCES accounts,
  ciphertext text NOT NULL,
  PRIMARY KEY (target, actor)
);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_at timestamptz;
CREATE TABLE IF NOT EXISTS stories (
  id uuid PRIMARY KEY REFERENCES uploads,
  author uuid REFERENCES accounts NOT NULL,
  mime text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  deleted_at timestamptz,
  purged_at timestamptz
);
CREATE INDEX IF NOT EXISTS stories_expiry ON stories(expires_at) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS posts (
  id uuid PRIMARY KEY, author uuid NOT NULL REFERENCES accounts,
  caption text NOT NULL, source text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS post_likes (
  post uuid REFERENCES posts ON DELETE CASCADE, author uuid REFERENCES accounts,
  PRIMARY KEY(post,author)
);
ALTER TABLE posts ADD COLUMN IF NOT EXISTS video_id uuid UNIQUE REFERENCES uploads;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS link_url text;
CREATE TABLE IF NOT EXISTS post_reviews (
  id uuid PRIMARY KEY, post uuid NOT NULL REFERENCES posts ON DELETE CASCADE,
  author uuid NOT NULL REFERENCES accounts, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recipient_id uuid NOT NULL REFERENCES accounts,
  actor_id uuid NOT NULL REFERENCES accounts,
  type text NOT NULL,
  reference_id text NOT NULL,
  message text NOT NULL,
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_recent ON notifications(recipient_id,id DESC);
CREATE INDEX IF NOT EXISTS notifications_unread ON notifications(recipient_id) WHERE NOT is_read;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS story_id uuid REFERENCES stories(id);
CREATE TABLE IF NOT EXISTS story_likes (
  story_id uuid NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES accounts(id),
  PRIMARY KEY (story_id,actor_id)
);
CREATE INDEX IF NOT EXISTS notification_requests ON notifications(recipient_id,actor_id) WHERE type='follow_request';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS message_count bigint;
CREATE UNIQUE INDEX IF NOT EXISTS notification_unread_conversation ON notifications(recipient_id,reference_id)
  WHERE type='message' AND NOT is_read AND message_count IS NOT NULL;
CREATE INDEX IF NOT EXISTS notification_activity ON notifications(recipient_id,created_at DESC,id DESC);

-- A retried send that performed no insert produces no notification.
CREATE OR REPLACE FUNCTION notify_private_message() RETURNS trigger LANGUAGE plpgsql AS '
BEGIN
  INSERT INTO notifications(recipient_id,actor_id,type,reference_id,message,message_count)
  SELECT a.id,NEW.sender,CASE WHEN NEW.story_id IS NULL THEN ''message'' ELSE ''story_reply'' END,
         COALESCE(NEW.story_id::text, NEW.conversation_id::text),
         CASE WHEN NEW.story_id IS NULL THEN ''sent you a message'' ELSE ''replied to your story'' END,
         CASE WHEN NEW.story_id IS NULL THEN 1 END
  FROM conversations c JOIN accounts a ON a.id =
    CASE WHEN NEW.sender=c.first_user THEN c.second_user ELSE c.first_user END
  WHERE c.id=NEW.conversation_id AND a.handle<>''vesper-bot''
  ON CONFLICT (recipient_id,reference_id) WHERE type=''message'' AND NOT is_read AND message_count IS NOT NULL
  DO UPDATE SET message_count=notifications.message_count+1,created_at=excluded.created_at;
  RETURN NEW;
END;';
CREATE OR REPLACE TRIGGER notify_private_message AFTER INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION notify_private_message();

CREATE TABLE IF NOT EXISTS user_follows (
  follower_id uuid NOT NULL REFERENCES accounts(id),
  following_id uuid NOT NULL REFERENCES accounts(id),
  status text NOT NULL CHECK (status IN ('PENDING','ACCEPTED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_id,following_id),
  CHECK (follower_id<>following_id)
);
CREATE INDEX IF NOT EXISTS follows_inbound ON user_follows(following_id,status,follower_id);
CREATE INDEX IF NOT EXISTS follows_outbound ON user_follows(follower_id,status);
CREATE INDEX IF NOT EXISTS posts_by_author ON posts(author,created_at DESC);

CREATE OR REPLACE FUNCTION vesper_tags(body text) RETURNS text[] LANGUAGE sql IMMUTABLE STRICT AS
'SELECT ARRAY(SELECT lower(m[1]) FROM regexp_matches(body, ''(?<![A-Za-z0-9_#@])#([A-Za-z0-9_]{1,64})(?![A-Za-z0-9_])'', ''g'') m)';
CREATE INDEX IF NOT EXISTS posts_caption_tags ON posts USING gin(vesper_tags(caption));
CREATE INDEX IF NOT EXISTS reviews_body_tags ON post_reviews USING gin(vesper_tags(body));
CREATE INDEX IF NOT EXISTS reviews_by_post ON post_reviews(post,created_at DESC);

ALTER TABLE posts ADD COLUMN IF NOT EXISTS edited_at timestamptz;
ALTER TABLE post_reviews ADD COLUMN IF NOT EXISTS edited_at timestamptz;
CREATE TABLE IF NOT EXISTS post_review_likes (
  review_id uuid NOT NULL REFERENCES post_reviews(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (review_id, account_id)
);

ALTER TABLE post_reviews ADD COLUMN IF NOT EXISTS reply_to uuid REFERENCES post_reviews(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS reviews_replies ON post_reviews(reply_to) WHERE reply_to IS NOT NULL;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS review_id uuid REFERENCES post_reviews(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS notifications_review ON notifications(review_id) WHERE review_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS follows_outbound_page ON user_follows(follower_id,status,following_id);

ALTER TABLE uploads ADD COLUMN IF NOT EXISTS post_image boolean NOT NULL DEFAULT false;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS image_width integer;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS image_height integer;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS image_id uuid UNIQUE REFERENCES uploads;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS client_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS posts_client_id ON posts(author,client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS posts_feed ON posts(created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS account_browser_keys (
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    key_hash bytea NOT NULL,
    public_key text NOT NULL,
    PRIMARY KEY(account_id,key_hash)
);

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS private_account boolean NOT NULL DEFAULT false;
CREATE OR REPLACE FUNCTION vesper_visible(owner_id uuid, viewer_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
 SELECT owner_id=viewer_id OR EXISTS(SELECT 1 FROM accounts WHERE id=owner_id AND NOT private_account)
 OR EXISTS(SELECT 1 FROM user_follows WHERE follower_id=viewer_id AND following_id=owner_id AND status='ACCEPTED')
$$;
CREATE OR REPLACE FUNCTION vesper_connected(a uuid,b uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM user_follows WHERE status='ACCEPTED' AND
 ((follower_id=a AND following_id=b) OR (follower_id=b AND following_id=a)))
 OR EXISTS(SELECT 1 FROM accounts WHERE handle='vesper-bot' AND id IN (a,b))
$$;

CREATE TABLE IF NOT EXISTS story_views (
    story_id uuid NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    viewer_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    PRIMARY KEY(story_id,viewer_id)
);
ALTER TABLE story_views ADD COLUMN IF NOT EXISTS viewed_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_ciphertext text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS edit_version integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS messages_edits ON messages(conversation_id,sequence) WHERE edit_version>0;

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS verified boolean NOT NULL DEFAULT false;

-- Generated kind classifies existing posts and inserts from older builds.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS post_kind text GENERATED ALWAYS AS (
  CASE WHEN video_id IS NOT NULL THEN 'video' WHEN image_id IS NOT NULL THEN 'photo'
       WHEN source<>'' THEN 'interactive' ELSE 'thread' END
) STORED;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS thread_root_id uuid REFERENCES posts(id) ON DELETE CASCADE;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS thread_order int;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS repost_of_id uuid REFERENCES posts(id) ON DELETE SET NULL;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS repost_only boolean NOT NULL DEFAULT false;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS thumbnail_key text;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS post_thumbnail boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS posts_kind_cursor ON posts(post_kind,created_at DESC,id DESC) WHERE thread_root_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS posts_thread_order ON posts(thread_root_id,thread_order) WHERE thread_root_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS posts_repost_source ON posts(repost_of_id,author) WHERE repost_of_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS posts_repost_once ON posts(author,repost_of_id) WHERE repost_only AND repost_of_id IS NOT NULL;

ALTER TABLE posts ADD COLUMN IF NOT EXISTS feed_format text CHECK(feed_format IN ('thread','photo','video'));
ALTER TABLE posts ADD COLUMN IF NOT EXISTS gallery_ids uuid[] NOT NULL DEFAULT '{}' CHECK(cardinality(gallery_ids)<=4);
CREATE INDEX IF NOT EXISTS posts_format_cursor ON posts((coalesce(feed_format,post_kind)),created_at DESC,id DESC)
    WHERE thread_root_id IS NULL;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_seconds integer CHECK(story_seconds BETWEEN 1 AND 60);
ALTER TABLE stories ADD COLUMN IF NOT EXISTS viewing_seconds integer CHECK(viewing_seconds BETWEEN 1 AND 60);
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_start_ms bigint;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_end_ms bigint;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_turns int NOT NULL DEFAULT 0 CHECK(story_turns BETWEEN 0 AND 3);
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_zoom int NOT NULL DEFAULT 100 CHECK(story_zoom BETWEEN 100 AND 300);
ALTER TABLE posts ADD COLUMN IF NOT EXISTS gallery_covers jsonb NOT NULL DEFAULT '{}';

ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_degrees integer NOT NULL DEFAULT 0 CHECK(story_degrees BETWEEN 0 AND 359);
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS shared_post uuid REFERENCES posts(id) ON DELETE SET NULL;

ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_x integer NOT NULL DEFAULT 0;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_y integer NOT NULL DEFAULT 0;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS story_reshare boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS browser_push_keys (id integer PRIMARY KEY, jwk text NOT NULL);
CREATE TABLE IF NOT EXISTS browser_push_devices (endpoint text PRIMARY KEY, owner uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS browser_push_owner ON browser_push_devices(owner);
CREATE TABLE IF NOT EXISTS browser_push_queue (
 endpoint text PRIMARY KEY REFERENCES browser_push_devices(endpoint) ON DELETE CASCADE,
 due timestamptz NOT NULL, attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS browser_push_due ON browser_push_queue(due);
ALTER TABLE browser_push_devices ADD COLUMN IF NOT EXISTS push_key text;
ALTER TABLE browser_push_devices ADD COLUMN IF NOT EXISTS auth_secret text;
ALTER TABLE browser_push_devices ADD COLUMN IF NOT EXISTS session_binding text;
ALTER TABLE browser_push_devices ADD COLUMN IF NOT EXISTS test_after timestamptz;
CREATE INDEX IF NOT EXISTS browser_push_session ON browser_push_devices(owner,session_binding);
ALTER TABLE browser_push_queue ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS messages_unread_by_conversation ON messages(conversation_id,sender,sequence DESC) WHERE read_at IS NULL;
CREATE OR REPLACE FUNCTION queue_browser_push() RETURNS trigger LANGUAGE plpgsql AS '
BEGIN
 INSERT INTO browser_push_queue(endpoint,due) SELECT endpoint,now()+interval ''3 seconds'' FROM browser_push_devices
 WHERE owner=NEW.recipient_id AND push_key IS NOT NULL
 ON CONFLICT(endpoint) DO UPDATE SET revision=browser_push_queue.revision+1,
   attempts=0,due=CASE WHEN browser_push_queue.attempts>0 THEN now()+interval ''3 seconds'' ELSE browser_push_queue.due END;
 RETURN NEW;
END;';
CREATE OR REPLACE TRIGGER queue_browser_push AFTER INSERT OR UPDATE OF message_count ON notifications FOR EACH ROW WHEN (NEW.type='message' AND NOT NEW.is_read) EXECUTE FUNCTION queue_browser_push();
