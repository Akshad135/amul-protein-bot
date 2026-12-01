-- One row per Telegram user. pincode/substore = the ACTIVE pincode.
CREATE TABLE users (
  chat_id     INTEGER PRIMARY KEY,
  first_name  TEXT,
  username    TEXT,
  pincode     TEXT,
  substore    TEXT,
  mode        TEXT    NOT NULL DEFAULT 'restock', -- restock | once | repeat
  paused      INTEGER NOT NULL DEFAULT 0,
  blocked     INTEGER NOT NULL DEFAULT 0,         -- Telegram said 403; cleared on next message
  awaiting    TEXT,                               -- e.g. 'pincode' while we wait for a reply
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_users_substore ON users (substore);

-- Saved pincodes per user (switch between them).
CREATE TABLE pincodes (
  chat_id     INTEGER NOT NULL,
  pincode     TEXT    NOT NULL,
  substore    TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (chat_id, pincode)
);

-- Favourite products (SKUs are global across regions).
CREATE TABLE favs (
  chat_id       INTEGER NOT NULL,
  sku           TEXT    NOT NULL,
  name          TEXT,
  acked         INTEGER NOT NULL DEFAULT 0, -- "Got it" pressed for the current restock
  last_alert_at INTEGER,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (chat_id, sku)
);
CREATE INDEX idx_favs_sku ON favs (sku);

-- Last known stock state per region; transitions trigger alerts.
CREATE TABLE stock (
  substore    TEXT    NOT NULL,
  sku         TEXT    NOT NULL,
  name        TEXT,
  in_stock    INTEGER NOT NULL,
  price       REAL,
  changed_at  INTEGER NOT NULL,
  PRIMARY KEY (substore, sku)
);

-- Pincode -> substore lookups (substore NULL = Amul does not deliver there).
CREATE TABLE pincode_map (
  pincode     TEXT PRIMARY KEY,
  substore    TEXT,
  checked_at  INTEGER NOT NULL
);

-- Small key/value store: Amul sessions, last sweep summary.
CREATE TABLE meta (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
