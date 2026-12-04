-- QR Code Tracker — Cloudflare D1 schema
-- Apply with:  npx wrangler d1 execute qrcodetracker-db --file=./schema.sql
-- (Use --remote for the deployed database, --local for local dev.)
--
-- Privacy note: scans NEVER store a raw IP address. The only visitor
-- identifier is `visitor_hash` = SHA-256(IP + User-Agent + day-salt),
-- which cannot be reversed into an IP. See README.md for the full
-- privacy and bot-filtering documentation.

PRAGMA foreign_keys = ON;

-- Advertising campaigns (one row per campaign, e.g. "Spring Push — Malton").
CREATE TABLE IF NOT EXISTS campaigns (
  id          TEXT PRIMARY KEY,              -- crypto.randomUUID()
  name        TEXT NOT NULL,
  neighborhood TEXT NOT NULL DEFAULT '',
  destination TEXT NOT NULL,                 -- final URL (usually the Skool community)
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  notes       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,                 -- ISO 8601 UTC
  updated_at  TEXT NOT NULL
);

-- Trackable links / QR codes. Each printed QR encodes
--   https://<your-worker-domain>/r/<code>
-- The `code` never changes, so a printed QR keeps working even when
-- you edit the link's destination.
CREATE TABLE IF NOT EXISTS links (
  id                TEXT PRIMARY KEY,
  campaign_id       TEXT REFERENCES campaigns(id) ON DELETE CASCADE,
  neighborhood      TEXT NOT NULL DEFAULT '',
  code              TEXT NOT NULL UNIQUE,    -- 6-char base62 short code
  destination       TEXT NOT NULL,           -- where the redirect lands (defaults to campaign destination)
  distribution_date TEXT,                    -- YYYY-MM-DD, when this batch went out
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  created_at        TEXT NOT NULL
);

-- One row per scan (redirect). `is_bot` rows are excluded from stats
-- by default. No raw IP is ever stored — see visitor_hash.
CREATE TABLE IF NOT EXISTS scans (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id       TEXT REFERENCES links(id) ON DELETE SET NULL,
  campaign_id   TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
  neighborhood  TEXT NOT NULL DEFAULT '',
  visitor_hash  TEXT NOT NULL,               -- SHA-256(IP + UA + day-salt), not reversible
  country       TEXT,                        -- Cloudflare cf-ipcountry (e.g. "CA")
  region        TEXT,                        -- cf.region if present
  city          TEXT,                        -- cf.city if present
  device        TEXT,                        -- mobile | desktop | tablet | unknown
  browser       TEXT,                        -- Chrome, Safari, Firefox, Edge, ...
  os            TEXT,                        -- iOS, Android, Windows, macOS, ...
  user_agent    TEXT,                        -- stored for bot review; contains no IP
  is_bot        INTEGER NOT NULL DEFAULT 0,  -- 1 = matched bot filter
  referrer      TEXT,
  scanned_at    TEXT NOT NULL                -- ISO 8601 UTC
);

-- Manually recorded customers (Skool does not reliably attribute
-- signups to a QR scan, so members/paying customers are entered here).
CREATE TABLE IF NOT EXISTS customers (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  neighborhood       TEXT NOT NULL DEFAULT '',
  campaign_id        TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
  signup_date        TEXT,                   -- YYYY-MM-DD
  subscription_price REAL NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','refunded')),
  notes              TEXT NOT NULL DEFAULT '',
  created_at         TEXT NOT NULL
);

-- Individual payments / sales (one row per charge; recurring revenue
-- is derived from active customers' subscription_price).
CREATE TABLE IF NOT EXISTS sales (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  amount      REAL NOT NULL,
  sale_date   TEXT NOT NULL,                 -- YYYY-MM-DD
  type        TEXT NOT NULL DEFAULT 'subscription' CHECK (type IN ('subscription','one-time','refund'))
);

-- Door-hanger distribution log: what was printed, handed out, and what
-- it cost, per campaign + neighborhood + date.
CREATE TABLE IF NOT EXISTS distribution (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id       TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
  neighborhood      TEXT NOT NULL DEFAULT '',
  printed           INTEGER NOT NULL DEFAULT 0,
  distributed       INTEGER NOT NULL DEFAULT 0,
  houses_reached    INTEGER NOT NULL DEFAULT 0,
  print_cost        REAL NOT NULL DEFAULT 0,
  distribution_cost REAL NOT NULL DEFAULT 0,
  dist_date         TEXT                     -- YYYY-MM-DD
);

-- Saved QR design templates (the JSON mirrors what the dashboard
-- stores in localStorage when no Worker is configured).
CREATE TABLE IF NOT EXISTS templates (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  design_json TEXT NOT NULL,                 -- JSON of the designer settings
  created_at  TEXT NOT NULL
);

-- Indexes for the hot queries (redirect lookup + stats).
CREATE INDEX IF NOT EXISTS idx_links_code        ON links(code);
CREATE INDEX IF NOT EXISTS idx_scans_link_time   ON scans(link_id, scanned_at);
CREATE INDEX IF NOT EXISTS idx_scans_campaign    ON scans(campaign_id);
CREATE INDEX IF NOT EXISTS idx_scans_visitor     ON scans(visitor_hash);
CREATE INDEX IF NOT EXISTS idx_scans_time        ON scans(scanned_at);
CREATE INDEX IF NOT EXISTS idx_scans_neighborhood ON scans(neighborhood);
CREATE INDEX IF NOT EXISTS idx_sales_customer    ON sales(customer_id);
CREATE INDEX IF NOT EXISTS idx_dist_campaign     ON distribution(campaign_id);
