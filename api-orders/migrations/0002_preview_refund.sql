-- Founder 12 Dec: preview video before delivery, and "refund + delete everything".
-- A refund keeps only ref, Play order number, amount, dates and status, so the brief
-- and purchase fields must be able to become NULL. SQLite cannot drop NOT NULL in
-- place, so the table is rebuilt. All times are Unix milliseconds.
CREATE TABLE orders_new (
  ref TEXT PRIMARY KEY,
  purchase_token TEXT UNIQUE,                 -- NULL after a refund wipe
  play_order_id TEXT,                         -- kept (payment record)
  client_order_id TEXT,
  amount_micros INTEGER,                      -- kept: Play orders.get total, in micros
  currency TEXT,                              -- kept
  test INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','in_progress','first_look','ready','refunded')),
  mood TEXT,
  idea TEXT,
  who TEXT CHECK (who IS NULL OR who IN ('only_me','everyone')),
  name TEXT,
  email TEXT,
  mobile TEXT,
  theme_name TEXT,
  consent_given INTEGER,
  consent_at INTEGER,
  photo_keys TEXT NOT NULL DEFAULT '[]',
  photo_count INTEGER NOT NULL DEFAULT 0,
  app_version TEXT,
  locale TEXT,
  recovery_hash TEXT NOT NULL,                -- kept so the app can still read "refunded"
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consume_attempts INTEGER NOT NULL DEFAULT 0,
  email_status TEXT NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending','sent','failed')),
  email_attempts INTEGER NOT NULL DEFAULT 0,
  email_error TEXT,
  emailed_at INTEGER,
  ready_at INTEGER,
  refunded_at INTEGER,
  pack_key TEXT,
  pack_sha256 TEXT,
  pack_size INTEGER,
  pack_uploaded_at INTEGER,
  preview_key TEXT,                           -- preview video, shows the buyer's photos
  preview_uploaded_at INTEGER,
  photos_deleted_at INTEGER,                  -- photos and preview video
  pack_deleted_at INTEGER,
  personal_deleted_at INTEGER,
  wiped_at INTEGER                            -- refund: everything but the payment record deleted
);
INSERT INTO orders_new (ref, purchase_token, play_order_id, client_order_id, test, status, mood, idea, who,
  name, email, mobile, theme_name, consent_given, consent_at, photo_keys, photo_count, app_version, locale,
  recovery_hash, created_at, updated_at, consumed_at, consume_attempts, email_status, email_attempts,
  email_error, emailed_at, ready_at, refunded_at, pack_key, pack_sha256, pack_size, pack_uploaded_at,
  photos_deleted_at, pack_deleted_at, personal_deleted_at)
SELECT ref, purchase_token, play_order_id, client_order_id, test, status, mood, idea, who,
  name, email, mobile, theme_name, consent_given, consent_at, photo_keys, photo_count, app_version, locale,
  recovery_hash, created_at, updated_at, consumed_at, consume_attempts, email_status, email_attempts,
  email_error, emailed_at, ready_at, refunded_at, pack_key, pack_sha256, pack_size, pack_uploaded_at,
  photos_deleted_at, pack_deleted_at, personal_deleted_at
FROM orders;
DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;
CREATE INDEX orders_status ON orders(status);
