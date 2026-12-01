-- "favs" used to mean "alert me". Split it:
--   tracks = products that send alerts
--   favs   = bookmarked products for quick access (no alerts by themselves)
ALTER TABLE favs RENAME TO tracks;
DROP INDEX IF EXISTS idx_favs_sku;
CREATE INDEX idx_tracks_sku ON tracks (sku);

CREATE TABLE favs (
  chat_id     INTEGER NOT NULL,
  sku         TEXT    NOT NULL,
  name        TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (chat_id, sku)
);

-- Everything already tracked is also a favourite.
INSERT INTO favs (chat_id, sku, name, created_at)
SELECT chat_id, sku, name, created_at FROM tracks;
