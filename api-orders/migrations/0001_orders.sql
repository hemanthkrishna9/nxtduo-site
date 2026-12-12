-- Custom theme orders (T-20261212-CT2). All times are Unix milliseconds.
CREATE TABLE orders (
  ref TEXT PRIMARY KEY,                       -- NX-xxxx
  purchase_token TEXT NOT NULL UNIQUE,        -- one order per Play purchase
  play_order_id TEXT,                         -- from the Play API, not the client
  client_order_id TEXT,
  test INTEGER NOT NULL DEFAULT 0,            -- 1 = license-tester purchase
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','in_progress','first_look','ready','refunded')),
  mood TEXT NOT NULL,
  idea TEXT NOT NULL,
  who TEXT NOT NULL CHECK (who IN ('only_me','everyone')),
  name TEXT,                                  -- personal fields: emptied 1 year after ready
  email TEXT,
  mobile TEXT,
  theme_name TEXT,
  consent_given INTEGER NOT NULL DEFAULT 0,
  consent_at INTEGER,
  photo_keys TEXT NOT NULL DEFAULT '[]',      -- JSON list of R2 keys
  photo_count INTEGER NOT NULL DEFAULT 0,
  app_version TEXT,
  locale TEXT,
  recovery_hash TEXT NOT NULL,                -- HMAC of the recovery code; the code itself is never stored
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
  photos_deleted_at INTEGER,
  pack_deleted_at INTEGER,
  personal_deleted_at INTEGER
);
CREATE INDEX orders_status ON orders(status);

-- Fixed-window counters. The key holds an HMAC of the IP, never the raw IP.
CREATE TABLE rate_limits (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
