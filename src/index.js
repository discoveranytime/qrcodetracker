/**
 * qrcodetracker — Cloudflare Worker
 * ============================================================
 * Self-hosted QR tracking for door-to-door advertising.
 *
 * Routes
 *   GET  /r/:code          Track a scan, then 302-redirect to the link destination.
 *   GET  /api/health       Public health check (no auth).
 *   POST /api/auth/login   { password } -> { token } (token IS the admin password).
 *   GET/POST            /api/campaigns            CRUD (auth)
 *   GET/PUT/DELETE      /api/campaigns/:id        (auth)
 *   GET/POST            /api/links                (auth; ?campaign_id=)
 *   GET/PUT/DELETE      /api/links/:id            (auth)
 *   GET                 /api/scans                (auth; filters + ?include_bots=1)
 *   GET                 /api/stats/overview       (auth)
 *   GET                 /api/stats/funnel         (auth)
 *   GET                 /api/stats/revenue        (auth)
 *   GET/POST            /api/customers            (auth)
 *   GET/PUT/DELETE      /api/customers/:id        (auth)
 *   GET/POST            /api/sales                (auth)
 *   GET/POST            /api/distribution         (auth)
 *   GET                 /api/export/csv?type=...  (auth)
 *   GET/POST/DELETE     /api/templates            (auth)
 *
 * Auth: every /api/* route except /api/health requires
 * `Authorization: Bearer <ADMIN_PASSWORD>`. The token IS the admin
 * password (sent over HTTPS only). Use a long random value and
 * consider Cloudflare Access as an extra layer — see README.md.
 *
 * Privacy: raw IP addresses are NEVER stored. The only visitor
 * identifier is visitor_hash = SHA-256(IP + "|" + UA + "|" + UTC-day).
 * The day salt means a visitor is counted once per day; the same
 * person on different days may count more than once, so uniques are
 * always labelled "estimated". No cookies are set.
 *
 * Bot filtering: User-Agent regex + Cloudflare Bot Management score
 * (when present). Bot scans are stored with is_bot=1 and EXCLUDED
 * from stats by default. See README.md for limitations.
 */

const DEFAULT_DESTINATION = "https://www.skool.com/pushingp/about";

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function uid() {
  return crypto.randomUUID();
}

/** 6-character base62 short code, e.g. "aK3xQ9". */
function shortCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += BASE62[b % 62];
  return out;
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function jsonError(message, status = 400) {
  return json({ error: message }, status);
}

/** Constant-time string comparison (no early exit on mismatch). */
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const la = a.length, lb = b.length;
  let diff = la ^ lb;
  const max = Math.max(la, lb);
  for (let i = 0; i < max; i++) {
    const ca = i < la ? a.charCodeAt(i) : 0;
    const cb = i < lb ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function utcDay(d = new Date()) {
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

function nowIso() {
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ */
/*  CORS                                                               */
/* ------------------------------------------------------------------ */

// Allowed dashboard origins. Add more via the ALLOWED_ORIGINS env var
// (comma-separated). The GitHub Pages dashboard and localhost are
// allowed by default.
function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (!origin) return null;
  const allow = new Set([
    "https://discoveranytime.github.io",
    ...(env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean) : []),
  ]);
  if (allow.has(origin)) return origin;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

function corsHeaders(request, env) {
  const origin = allowedOrigin(request, env);
  const h = {};
  if (origin) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    h["Access-Control-Max-Age"] = "86400";
    h["Vary"] = "Origin";
  }
  return h;
}

function withCors(response, request, env) {
  const h = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(request, env))) h.set(k, v);
  return new Response(response.body, { status: response.status, headers: h });
}

/* ------------------------------------------------------------------ */
/*  Auth                                                               */
/* ------------------------------------------------------------------ */

function getBearer(request) {
  const h = request.headers.get("Authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function requireAuth(request, env) {
  const secret = env.ADMIN_PASSWORD;
  if (!secret) return jsonError("Server misconfigured: ADMIN_PASSWORD is not set", 500);
  const token = getBearer(request);
  if (!token || !constantTimeEqual(token, secret)) {
    return jsonError("Unauthorized", 401);
  }
  return null; // authorized
}

/* ------------------------------------------------------------------ */
/*  User-Agent parsing + bot detection                                 */
/* ------------------------------------------------------------------ */

const BOT_RE =
  /(bot|crawler|spider|headless|python-requests|curl|wget|facebookexternalhit|twitterbot|linkedinbot|googlebot|bingbot|ahrefs|semrush|mj12bot|dotbot|petalbot|slurp|duckduckbot|baiduspider|yandexbot|sogou|exabot|facebot|ia_archiver)/i;

function isBotUA(ua) {
  return BOT_RE.test(ua || "");
}

function parseUA(ua = "") {
  const u = ua.toLowerCase();
  let device = "desktop";
  if (/ipad|tablet|kindle|silk|playbook/.test(u) || (/android/.test(u) && !/mobile/.test(u))) device = "tablet";
  else if (/iphone|ipod|android|mobile|blackberry|iemobile|opera mini/.test(u)) device = "mobile";

  let browser = "Other";
  if (/edg\//.test(u)) browser = "Edge";
  else if (/opr\/|opera/.test(u)) browser = "Opera";
  else if (/samsungbrowser/.test(u)) browser = "Samsung Internet";
  else if (/crios|chrome/.test(u)) browser = "Chrome";
  else if (/fxios|firefox/.test(u)) browser = "Firefox";
  else if (/safari/.test(u)) browser = "Safari";

  let os = "Other";
  if (/iphone|ipad|ipod/.test(u)) os = "iOS";
  else if (/android/.test(u)) os = "Android";
  else if (/windows/.test(u)) os = "Windows";
  else if (/cros/.test(u)) os = "ChromeOS";
  else if (/mac os/.test(u)) os = "macOS";
  else if (/linux/.test(u)) os = "Linux";

  return { device, browser, os };
}

/** Cloudflare Bot Management score, when the feature is enabled. */
function cfBotScore(request) {
  try {
    const s = request.cf && request.cf.botManagement ? request.cf.botManagement.score : null;
    return typeof s === "number" ? s : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  Scan logging (redirect path)                                       */
/* ------------------------------------------------------------------ */

async function logScan(env, request, link) {
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "";
    const ua = request.headers.get("User-Agent") || "";
    // Privacy: the raw IP is used ONLY to derive a one-way hash and is
    // never stored, logged, or returned. The UTC day is mixed in as a
    // salt so a hash cannot track a visitor across days.
    const visitorHash = await sha256hex(`${ip}|${ua}|${utcDay()}`);
    const { device, browser, os } = parseUA(ua);
    const cf = request.cf || {};
    const botScore = cfBotScore(request);
    const isBot = isBotUA(ua) || (botScore !== null && botScore < 30) ? 1 : 0;
    await env.DB.prepare(
      `INSERT INTO scans
         (link_id, campaign_id, neighborhood, visitor_hash, country, region, city,
          device, browser, os, user_agent, is_bot, referrer, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        link.id,
        link.campaign_id,
        link.neighborhood || "",
        visitorHash,
        cf.country || null,
        cf.region || null,
        cf.city || null,
        device,
        browser,
        os,
        ua.slice(0, 500),
        isBot,
        (request.headers.get("Referer") || "").slice(0, 500),
        nowIso()
      )
      .run();
  } catch (err) {
    // Never break the redirect because logging failed.
    console.error("scan log failed:", err);
  }
}

const NOT_FOUND_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link not found</title><style>body{font-family:system-ui,sans-serif;background:#0f1115;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;text-align:center;padding:24px}h1{font-size:22px}a{color:#fb923c}</style></head><body><div><h1>This QR link is no longer active.</h1><p>The campaign may have been paused or the link removed.</p><p><a href="${DEFAULT_DESTINATION}">Visit the Pushing P Community</a></p></div></body></html>`;

async function handleRedirect(request, env, ctx, code) {
  if (!env.DB) return new Response("Database not configured", { status: 500 });
  const link = await env.DB.prepare(
    `SELECT l.*, c.status AS campaign_status, c.destination AS campaign_destination
     FROM links l LEFT JOIN campaigns c ON c.id = l.campaign_id
     WHERE l.code = ?`
  ).bind(code).first();
  if (!link || link.status !== "active" || (link.campaign_status && link.campaign_status !== "active")) {
    return new Response(NOT_FOUND_HTML, { status: 404, headers: { "content-type": "text/html" } });
  }
  // Log the scan in the background so the redirect stays fast.
  ctx.waitUntil(logScan(env, request, link));
  const dest = link.destination || link.campaign_destination || DEFAULT_DESTINATION;
  return Response.redirect(dest, 302);
}

/* ------------------------------------------------------------------ */
/*  Small DB helpers                                                   */
/* ------------------------------------------------------------------ */

function requireDB(env) {
  if (!env.DB) return jsonError("Database not configured (D1 binding DB missing)", 500);
  return null;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function cleanStr(v, max = 500) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Build a WHERE clause + bindings from optional filters. */
function scanFilter(params) {
  const where = ["is_bot = 0"];
  const bind = [];
  if (params.get("campaign_id")) { where.push("campaign_id = ?"); bind.push(params.get("campaign_id")); }
  if (params.get("neighborhood")) { where.push("neighborhood = ?"); bind.push(params.get("neighborhood")); }
  if (params.get("link_id")) { where.push("link_id = ?"); bind.push(params.get("link_id")); }
  if (params.get("from")) { where.push("date(scanned_at) >= date(?)"); bind.push(params.get("from")); }
  if (params.get("to")) { where.push("date(scanned_at) <= date(?)"); bind.push(params.get("to")); }
  if (params.get("include_bots") === "1") where[0] = "1=1";
  return { where: where.join(" AND "), bind };
}

/* ------------------------------------------------------------------ */
/*  API handlers                                                       */
/* ------------------------------------------------------------------ */

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const params = url.searchParams;

  // Public: health check.
  if (path === "/api/health" && method === "GET") {
    return json({ ok: true, time: nowIso(), db: !!env.DB });
  }

  // Public: login. Returns the token (which IS the admin password).
  if (path === "/api/auth/login" && method === "POST") {
    const body = await readJson(request);
    const secret = env.ADMIN_PASSWORD;
    if (!secret) return jsonError("Server misconfigured: ADMIN_PASSWORD is not set", 500);
    if (!body || !constantTimeEqual(String(body.password || ""), secret)) {
      return jsonError("Invalid password", 401);
    }
    return json({ token: secret });
  }

  // Everything else under /api requires auth.
  const authErr = requireAuth(request, env);
  if (authErr) return authErr;
  const dbErr = requireDB(env);
  if (dbErr) return dbErr;
  const db = env.DB;

  /* ---- Campaigns ---- */
  if (path === "/api/campaigns" && method === "GET") {
    const { results } = await db.prepare("SELECT * FROM campaigns ORDER BY created_at DESC").all();
    return json({ campaigns: results });
  }
  if (path === "/api/campaigns" && method === "POST") {
    const b = (await readJson(request)) || {};
    const name = cleanStr(b.name, 200);
    if (!name) return jsonError("name is required", 400);
    const now = nowIso();
    const id = uid();
    await db.prepare(
      "INSERT INTO campaigns (id, name, neighborhood, destination, status, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(id, name, cleanStr(b.neighborhood, 200), cleanStr(b.destination || DEFAULT_DESTINATION, 500), b.status === "paused" ? "paused" : "active", cleanStr(b.notes, 2000), now, now).run();
    const row = await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first();
    return json({ campaign: row }, 201);
  }
  const campMatch = path.match(/^\/api\/campaigns\/([^/]+)$/);
  if (campMatch) {
    const id = campMatch[1];
    if (method === "GET") {
      const row = await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first();
      return row ? json({ campaign: row }) : jsonError("Campaign not found", 404);
    }
    if (method === "PUT") {
      const b = (await readJson(request)) || {};
      const cur = await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first();
      if (!cur) return jsonError("Campaign not found", 404);
      await db.prepare(
        "UPDATE campaigns SET name=?, neighborhood=?, destination=?, status=?, notes=?, updated_at=? WHERE id=?"
      ).bind(
        cleanStr(b.name ?? cur.name, 200), cleanStr(b.neighborhood ?? cur.neighborhood, 200),
        cleanStr(b.destination ?? cur.destination, 500),
        b.status === "paused" ? "paused" : "active",
        cleanStr(b.notes ?? cur.notes, 2000), nowIso(), id
      ).run();
      const row = await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(id).first();
      return json({ campaign: row });
    }
    if (method === "DELETE") {
      await db.prepare("DELETE FROM campaigns WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }
  }

  /* ---- Links (QR codes) ---- */
  if (path === "/api/links" && method === "GET") {
    let sql = "SELECT * FROM links";
    const bind = [];
    if (params.get("campaign_id")) { sql += " WHERE campaign_id = ?"; bind.push(params.get("campaign_id")); }
    sql += " ORDER BY created_at DESC";
    const { results } = await db.prepare(sql).bind(...bind).all();
    return json({ links: results });
  }
  if (path === "/api/links" && method === "POST") {
    const b = (await readJson(request)) || {};
    const campaignId = cleanStr(b.campaign_id, 100) || null;
    let dest = cleanStr(b.destination, 500);
    let neighborhood = cleanStr(b.neighborhood, 200);
    if (campaignId && !dest) {
      const camp = await db.prepare("SELECT destination, neighborhood FROM campaigns WHERE id = ?").bind(campaignId).first();
      if (camp) { dest = camp.destination; if (!neighborhood) neighborhood = camp.neighborhood || ""; }
    }
    if (!dest) dest = DEFAULT_DESTINATION;
    // Unique 6-char base62 code (retry on collision).
    let code = "";
    for (let i = 0; i < 10; i++) {
      const candidate = shortCode();
      const taken = await db.prepare("SELECT 1 FROM links WHERE code = ?").bind(candidate).first();
      if (!taken) { code = candidate; break; }
    }
    if (!code) return jsonError("Could not generate a unique code, try again", 500);
    const id = uid();
    await db.prepare(
      "INSERT INTO links (id, campaign_id, neighborhood, code, destination, distribution_date, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(id, campaignId, neighborhood, code, dest, cleanStr(b.distribution_date, 20) || null, b.status === "paused" ? "paused" : "active", nowIso()).run();
    const row = await db.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
    return json({ link: row }, 201);
  }
  const linkMatch = path.match(/^\/api\/links\/([^/]+)$/);
  if (linkMatch) {
    const id = linkMatch[1];
    if (method === "GET") {
      const row = await db.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
      return row ? json({ link: row }) : jsonError("Link not found", 404);
    }
    if (method === "PUT") {
      const b = (await readJson(request)) || {};
      const cur = await db.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
      if (!cur) return jsonError("Link not found", 404);
      // Editing the destination does NOT change the code, so printed
      // QR codes keep working — only the redirect target moves.
      await db.prepare(
        "UPDATE links SET campaign_id=?, neighborhood=?, destination=?, distribution_date=?, status=? WHERE id=?"
      ).bind(
        b.campaign_id !== undefined ? cleanStr(b.campaign_id, 100) || null : cur.campaign_id,
        cleanStr(b.neighborhood ?? cur.neighborhood, 200),
        cleanStr(b.destination ?? cur.destination, 500),
        b.distribution_date !== undefined ? cleanStr(b.distribution_date, 20) || null : cur.distribution_date,
        b.status === "paused" ? "paused" : "active", id
      ).run();
      const row = await db.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
      return json({ link: row });
    }
    if (method === "DELETE") {
      await db.prepare("DELETE FROM links WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }
  }

  /* ---- Scans ---- */
  if (path === "/api/scans" && method === "GET") {
    const { where, bind } = scanFilter(params);
    const limit = Math.min(Math.max(num(params.get("limit"), 100), 1), 1000);
    const { results } = await db.prepare(
      `SELECT s.*, l.code AS link_code FROM scans s LEFT JOIN links l ON l.id = s.link_id
       WHERE ${where} ORDER BY s.scanned_at DESC LIMIT ?`
    ).bind(...bind, limit).all();
    return json({ scans: results });
  }

  /* ---- Stats: overview ---- */
  if (path === "/api/stats/overview" && method === "GET") {
    const { where, bind } = scanFilter(params);
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM scans WHERE ${where}`).bind(...bind).first();
    const uniq = await db.prepare(`SELECT COUNT(DISTINCT visitor_hash) AS n FROM scans WHERE ${where}`).bind(...bind).first();
    const byNb = await db.prepare(
      `SELECT neighborhood, COUNT(*) AS scans, COUNT(DISTINCT visitor_hash) AS uniques FROM scans WHERE ${where} GROUP BY neighborhood ORDER BY scans DESC`
    ).bind(...bind).all();
    const byCamp = await db.prepare(
      `SELECT s.campaign_id, c.name AS campaign_name, COUNT(*) AS scans, COUNT(DISTINCT visitor_hash) AS uniques
       FROM scans s LEFT JOIN campaigns c ON c.id = s.campaign_id WHERE ${where}
       GROUP BY s.campaign_id ORDER BY scans DESC`
    ).bind(...bind).all();
    const byLink = await db.prepare(
      `SELECT s.link_id, l.code AS link_code, s.neighborhood, COUNT(*) AS scans, COUNT(DISTINCT visitor_hash) AS uniques
       FROM scans s LEFT JOIN links l ON l.id = s.link_id WHERE ${where}
       GROUP BY s.link_id ORDER BY scans DESC LIMIT 50`
    ).bind(...bind).all();
    const byDevice = await db.prepare(
      `SELECT device, COUNT(*) AS scans FROM scans WHERE ${where} GROUP BY device ORDER BY scans DESC`
    ).bind(...bind).all();
    const byBrowser = await db.prepare(
      `SELECT browser, COUNT(*) AS scans FROM scans WHERE ${where} GROUP BY browser ORDER BY scans DESC`
    ).bind(...bind).all();
    const daily = await db.prepare(
      `SELECT date(scanned_at) AS d, COUNT(*) AS scans, COUNT(DISTINCT visitor_hash) AS uniques
       FROM scans WHERE ${where} GROUP BY date(scanned_at) ORDER BY d ASC`
    ).bind(...bind).all();
    const weekly = await db.prepare(
      `SELECT strftime('%Y-%W', scanned_at) AS w, COUNT(*) AS scans, COUNT(DISTINCT visitor_hash) AS uniques
       FROM scans WHERE ${where} GROUP BY w ORDER BY w ASC`
    ).bind(...bind).all();
    const monthly = await db.prepare(
      `SELECT strftime('%Y-%m', scanned_at) AS m, COUNT(*) AS scans, COUNT(DISTINCT visitor_hash) AS uniques
       FROM scans WHERE ${where} GROUP BY m ORDER BY m ASC`
    ).bind(...bind).all();
    const repeat = await db.prepare(
      `SELECT COUNT(*) AS n FROM (SELECT visitor_hash FROM scans WHERE ${where} GROUP BY visitor_hash HAVING COUNT(*) > 1)`
    ).bind(...bind).first();
    return json({
      total_scans: total?.n || 0,
      unique_visitors: uniq?.n || 0,
      repeat_visitors: repeat?.n || 0,
      scans_by_neighborhood: byNb.results,
      scans_by_campaign: byCamp.results,
      scans_by_link: byLink.results,
      scans_by_device: byDevice.results,
      scans_by_browser: byBrowser.results,
      timeseries: { daily: daily.results, weekly: weekly.results, monthly: monthly.results },
    });
  }

  /* ---- Stats: funnel ---- */
  if (path === "/api/stats/funnel" && method === "GET") {
    const camp = params.get("campaign_id") || "";
    const nb = params.get("neighborhood") || "";
    const distWhere = ["1=1"], distBind = [];
    if (camp) { distWhere.push("campaign_id = ?"); distBind.push(camp); }
    if (nb) { distWhere.push("neighborhood = ?"); distBind.push(nb); }
    const dist = await db.prepare(
      `SELECT COALESCE(SUM(distributed),0) AS distributed, COALESCE(SUM(printed),0) AS printed,
              COALESCE(SUM(houses_reached),0) AS houses, COALESCE(SUM(print_cost+distribution_cost),0) AS spend
       FROM distribution WHERE ${distWhere.join(" AND ")}`
    ).bind(...distBind).first();
    const { where, bind } = scanFilter(params);
    const scans = await db.prepare(`SELECT COUNT(*) AS n FROM scans WHERE ${where}`).bind(...bind).first();
    const uniq = await db.prepare(`SELECT COUNT(DISTINCT visitor_hash) AS n FROM scans WHERE ${where}`).bind(...bind).first();
    const custWhere = ["1=1"], custBind = [];
    if (camp) { custWhere.push("campaign_id = ?"); custBind.push(camp); }
    if (nb) { custWhere.push("neighborhood = ?"); custBind.push(nb); }
    const members = await db.prepare(`SELECT COUNT(*) AS n FROM customers WHERE ${custWhere.join(" AND ")}`).bind(...custBind).first();
    const paying = await db.prepare(
      `SELECT COUNT(*) AS n FROM customers WHERE ${custWhere.join(" AND ")} AND status='active' AND subscription_price > 0`
    ).bind(...custBind).first();
    // Landing = redirects fired. The redirect goes straight to Skool, so
    // every non-bot scan is a landing-page arrival.
    const stages = [
      { key: "distributed", label: "Door hangers distributed", value: dist?.distributed || 0, source: "manual" },
      { key: "scans", label: "QR scans", value: scans?.n || 0, source: "measured" },
      { key: "unique", label: "Estimated unique visitors", value: uniq?.n || 0, source: "measured" },
      { key: "landing", label: "Reached Skool (redirects)", value: scans?.n || 0, source: "measured" },
      { key: "members", label: "New members", value: members?.n || 0, source: "manual" },
      { key: "paying", label: "Paying subscribers", value: paying?.n || 0, source: "manual" },
    ];
    const rates = [];
    for (let i = 1; i < stages.length; i++) {
      const prev = stages[i - 1].value, cur = stages[i].value;
      rates.push({ from: stages[i - 1].key, to: stages[i].key, rate: prev > 0 ? (cur / prev) * 100 : null });
    }
    return json({ stages, rates, spend: dist?.spend || 0, printed: dist?.printed || 0, houses: dist?.houses || 0 });
  }

  /* ---- Stats: revenue ---- */
  if (path === "/api/stats/revenue" && method === "GET") {
    const camp = params.get("campaign_id") || "";
    const nb = params.get("neighborhood") || "";
    const custWhere = ["1=1"], custBind = [];
    if (camp) { custWhere.push("campaign_id = ?"); custBind.push(camp); }
    if (nb) { custWhere.push("neighborhood = ?"); custBind.push(nb); }
    const whereSql = custWhere.join(" AND ");
    const mrr = await db.prepare(
      `SELECT COALESCE(SUM(subscription_price),0) AS mrr, COUNT(*) AS active
       FROM customers WHERE ${whereSql} AND status='active' AND subscription_price > 0`
    ).bind(...custBind).first();
    const counts = await db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled,
              SUM(CASE WHEN status='refunded' THEN 1 ELSE 0 END) AS refunded,
              COALESCE(AVG(subscription_price),0) AS avg_price
       FROM customers WHERE ${whereSql}`
    ).bind(...custBind).first();
    const sales = await db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN s.type='refund' THEN -s.amount ELSE s.amount END),0) AS revenue,
              COALESCE(SUM(CASE WHEN s.type='subscription' THEN s.amount ELSE 0 END),0) AS recurring,
              COUNT(*) AS sale_count
       FROM sales s JOIN customers c ON c.id = s.customer_id WHERE ${whereSql.replace(/campaign_id/g, "c.campaign_id").replace(/neighborhood/g, "c.neighborhood")}`
    ).bind(...custBind).first();
    const spend = await db.prepare(
      `SELECT COALESCE(SUM(print_cost+distribution_cost),0) AS spend, COALESCE(SUM(distributed),0) AS distributed
       FROM distribution WHERE 1=1${camp ? " AND campaign_id = ?" : ""}${nb ? " AND neighborhood = ?" : ""}`
    ).bind(...(camp ? [camp] : []), ...(nb ? [nb] : [])).first();
    const paying = counts?.active || 0;
    const total = counts?.total || 0;
    const churn = total > 0 ? (counts.cancelled || 0) / total : 0;
    const revenue = sales?.revenue || 0;
    const adSpend = spend?.spend || 0;
    const distributed = spend?.distributed || 0;
    const avgPrice = counts?.avg_price || 0;
    // LTV estimate: average monthly price / churn. If churn is 0 (no
    // cancellations yet) fall back to 12 months of the average price.
    const ltv = churn > 0 ? avgPrice / churn : avgPrice * 12;
    const byNb = await db.prepare(
      `SELECT c.neighborhood, COUNT(*) AS customers,
              COALESCE(SUM(CASE WHEN c.status='active' AND c.subscription_price>0 THEN c.subscription_price ELSE 0 END),0) AS mrr
       FROM customers c WHERE ${whereSql} GROUP BY c.neighborhood ORDER BY mrr DESC`
    ).bind(...custBind).all();
    const byCamp = await db.prepare(
      `SELECT c.campaign_id, camp.name AS campaign_name, COUNT(*) AS customers,
              COALESCE(SUM(CASE WHEN c.status='active' AND c.subscription_price>0 THEN c.subscription_price ELSE 0 END),0) AS mrr
       FROM customers c LEFT JOIN campaigns camp ON camp.id = c.campaign_id
       WHERE ${whereSql.replace(/campaign_id/g, "c.campaign_id").replace(/neighborhood/g, "c.neighborhood")}
       GROUP BY c.campaign_id ORDER BY mrr DESC`
    ).bind(...custBind).all();
    const monthlyRev = await db.prepare(
      `SELECT strftime('%Y-%m', s.sale_date) AS m,
              SUM(CASE WHEN s.type='refund' THEN -s.amount ELSE s.amount END) AS revenue
       FROM sales s JOIN customers c ON c.id = s.customer_id
       WHERE ${whereSql.replace(/campaign_id/g, "c.campaign_id").replace(/neighborhood/g, "c.neighborhood")}
       GROUP BY m ORDER BY m ASC`
    ).bind(...custBind).all();
    return json({
      mrr: mrr?.mrr || 0,
      active_paying: mrr?.active || 0,
      total_customers: total,
      active_customers: counts?.active || 0,
      cancelled_customers: counts?.cancelled || 0,
      refunded_customers: counts?.refunded || 0,
      total_revenue: revenue,
      recurring_revenue: sales?.recurring || 0,
      avg_revenue_per_customer: total > 0 ? revenue / total : 0,
      avg_subscription_price: avgPrice,
      cac: paying > 0 ? adSpend / paying : null,
      roas: adSpend > 0 ? revenue / adSpend : null,
      revenue_per_100_hangers: distributed > 0 ? (revenue / distributed) * 100 : null,
      ad_spend: adSpend,
      distributed,
      ltv_estimate: ltv,
      churn_rate: churn,
      retention_rate: 1 - churn,
      revenue_by_neighborhood: byNb.results,
      revenue_by_campaign: byCamp.results,
      monthly_revenue: monthlyRev.results,
    });
  }

  /* ---- Customers ---- */
  if (path === "/api/customers" && method === "GET") {
    let sql = "SELECT * FROM customers";
    const bind = [];
    const clauses = [];
    if (params.get("campaign_id")) { clauses.push("campaign_id = ?"); bind.push(params.get("campaign_id")); }
    if (params.get("neighborhood")) { clauses.push("neighborhood = ?"); bind.push(params.get("neighborhood")); }
    if (params.get("status")) { clauses.push("status = ?"); bind.push(params.get("status")); }
    if (clauses.length) sql += " WHERE " + clauses.join(" AND ");
    sql += " ORDER BY signup_date DESC, created_at DESC";
    const { results } = await db.prepare(sql).bind(...bind).all();
    return json({ customers: results });
  }
  if (path === "/api/customers" && method === "POST") {
    const b = (await readJson(request)) || {};
    const name = cleanStr(b.name, 200);
    if (!name) return jsonError("name is required", 400);
    const id = uid();
    await db.prepare(
      "INSERT INTO customers (id, name, neighborhood, campaign_id, signup_date, subscription_price, status, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(id, name, cleanStr(b.neighborhood, 200), cleanStr(b.campaign_id, 100) || null,
      cleanStr(b.signup_date, 20) || null, num(b.subscription_price, 0),
      ["active", "cancelled", "refunded"].includes(b.status) ? b.status : "active",
      cleanStr(b.notes, 2000), nowIso()).run();
    const row = await db.prepare("SELECT * FROM customers WHERE id = ?").bind(id).first();
    return json({ customer: row }, 201);
  }
  const custMatch = path.match(/^\/api\/customers\/([^/]+)$/);
  if (custMatch) {
    const id = custMatch[1];
    if (method === "GET") {
      const row = await db.prepare("SELECT * FROM customers WHERE id = ?").bind(id).first();
      return row ? json({ customer: row }) : jsonError("Customer not found", 404);
    }
    if (method === "PUT") {
      const b = (await readJson(request)) || {};
      const cur = await db.prepare("SELECT * FROM customers WHERE id = ?").bind(id).first();
      if (!cur) return jsonError("Customer not found", 404);
      await db.prepare(
        "UPDATE customers SET name=?, neighborhood=?, campaign_id=?, signup_date=?, subscription_price=?, status=?, notes=? WHERE id=?"
      ).bind(
        cleanStr(b.name ?? cur.name, 200), cleanStr(b.neighborhood ?? cur.neighborhood, 200),
        b.campaign_id !== undefined ? cleanStr(b.campaign_id, 100) || null : cur.campaign_id,
        b.signup_date !== undefined ? cleanStr(b.signup_date, 20) || null : cur.signup_date,
        b.subscription_price !== undefined ? num(b.subscription_price, cur.subscription_price) : cur.subscription_price,
        ["active", "cancelled", "refunded"].includes(b.status) ? b.status : cur.status,
        cleanStr(b.notes ?? cur.notes, 2000), id
      ).run();
      const row = await db.prepare("SELECT * FROM customers WHERE id = ?").bind(id).first();
      return json({ customer: row });
    }
    if (method === "DELETE") {
      await db.prepare("DELETE FROM customers WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }
  }

  /* ---- Sales ---- */
  if (path === "/api/sales" && method === "GET") {
    let sql = "SELECT s.*, c.name AS customer_name FROM sales s JOIN customers c ON c.id = s.customer_id";
    const bind = [];
    if (params.get("customer_id")) { sql += " WHERE s.customer_id = ?"; bind.push(params.get("customer_id")); }
    sql += " ORDER BY s.sale_date DESC, s.id DESC";
    const { results } = await db.prepare(sql).bind(...bind).all();
    return json({ sales: results });
  }
  if (path === "/api/sales" && method === "POST") {
    const b = (await readJson(request)) || {};
    if (!b.customer_id) return jsonError("customer_id is required", 400);
    const amount = num(b.amount, 0);
    if (amount === 0) return jsonError("amount must be non-zero", 400);
    const { results } = await db.prepare(
      "INSERT INTO sales (customer_id, amount, sale_date, type) VALUES (?, ?, ?, ?) RETURNING *"
    ).bind(cleanStr(b.customer_id, 100), amount, cleanStr(b.sale_date, 20) || utcDay(),
      ["subscription", "one-time", "refund"].includes(b.type) ? b.type : "subscription").all();
    return json({ sale: results[0] }, 201);
  }

  /* ---- Distribution ---- */
  if (path === "/api/distribution" && method === "GET") {
    let sql = "SELECT * FROM distribution";
    const bind = [];
    if (params.get("campaign_id")) { sql += " WHERE campaign_id = ?"; bind.push(params.get("campaign_id")); }
    sql += " ORDER BY dist_date DESC, id DESC";
    const { results } = await db.prepare(sql).bind(...bind).all();
    return json({ distribution: results });
  }
  if (path === "/api/distribution" && method === "POST") {
    const b = (await readJson(request)) || {};
    const { results } = await db.prepare(
      "INSERT INTO distribution (campaign_id, neighborhood, printed, distributed, houses_reached, print_cost, distribution_cost, dist_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *"
    ).bind(cleanStr(b.campaign_id, 100) || null, cleanStr(b.neighborhood, 200),
      Math.max(0, Math.floor(num(b.printed, 0))), Math.max(0, Math.floor(num(b.distributed, 0))),
      Math.max(0, Math.floor(num(b.houses_reached, 0))), Math.max(0, num(b.print_cost, 0)),
      Math.max(0, num(b.distribution_cost, 0)), cleanStr(b.dist_date, 20) || utcDay()).all();
    return json({ distribution: results[0] }, 201);
  }

  /* ---- CSV export ---- */
  if (path === "/api/export/csv" && method === "GET") {
    const type = params.get("type") || "scans";
    const esc = (v) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const toCsv = (cols, rows) =>
      [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\r\n");
    let csv = "", filename = "export.csv";
    if (type === "scans") {
      const { where, bind } = scanFilter(params);
      const { results } = await db.prepare(`SELECT * FROM scans WHERE ${where} ORDER BY scanned_at DESC LIMIT 5000`).bind(...bind).all();
      csv = toCsv(["id", "link_id", "campaign_id", "neighborhood", "country", "region", "city", "device", "browser", "os", "is_bot", "scanned_at"], results);
      filename = "scans.csv";
    } else if (type === "customers") {
      const { results } = await db.prepare("SELECT * FROM customers ORDER BY signup_date DESC").all();
      csv = toCsv(["id", "name", "neighborhood", "campaign_id", "signup_date", "subscription_price", "status", "notes"], results);
      filename = "customers.csv";
    } else if (type === "sales") {
      const { results } = await db.prepare("SELECT s.*, c.name AS customer_name FROM sales s JOIN customers c ON c.id = s.customer_id ORDER BY s.sale_date DESC").all();
      csv = toCsv(["id", "customer_id", "customer_name", "amount", "sale_date", "type"], results);
      filename = "sales.csv";
    } else if (type === "distribution") {
      const { results } = await db.prepare("SELECT * FROM distribution ORDER BY dist_date DESC").all();
      csv = toCsv(["id", "campaign_id", "neighborhood", "printed", "distributed", "houses_reached", "print_cost", "distribution_cost", "dist_date"], results);
      filename = "distribution.csv";
    } else {
      return jsonError("Unknown export type. Use scans, customers, sales or distribution.", 400);
    }
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
      },
    });
  }

  /* ---- QR design templates ---- */
  if (path === "/api/templates" && method === "GET") {
    const { results } = await db.prepare("SELECT * FROM templates ORDER BY created_at DESC").all();
    return json({ templates: results.map((t) => ({ ...t, design: JSON.parse(t.design_json) })) });
  }
  if (path === "/api/templates" && method === "POST") {
    const b = (await readJson(request)) || {};
    const name = cleanStr(b.name, 200);
    if (!name || !b.design) return jsonError("name and design are required", 400);
    const id = uid();
    await db.prepare("INSERT INTO templates (id, name, design_json, created_at) VALUES (?, ?, ?, ?)")
      .bind(id, name, JSON.stringify(b.design), nowIso()).run();
    return json({ template: { id, name, design: b.design } }, 201);
  }
  const tplMatch = path.match(/^\/api\/templates\/([^/]+)$/);
  if (tplMatch && method === "DELETE") {
    await db.prepare("DELETE FROM templates WHERE id = ?").bind(tplMatch[1]).run();
    return json({ ok: true });
  }

  return jsonError("Not found", 404);
}

/* ------------------------------------------------------------------ */
/*  Entry point                                                        */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS preflight.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    let response;
    const redirectMatch = url.pathname.match(/^\/r\/([A-Za-z0-9]+)$/);
    if (redirectMatch) {
      response = await handleRedirect(request, env, ctx, redirectMatch[1]);
    } else if (url.pathname === "/" ) {
      response = json({
        service: "qrcodetracker",
        usage: "GET /r/:code redirects a QR scan. The dashboard lives on GitHub Pages; the JSON API is under /api/*.",
        health: "/api/health",
      });
    } else if (url.pathname.startsWith("/api/")) {
      response = await handleApi(request, env, ctx);
    } else {
      response = jsonError("Not found", 404);
    }
    return withCors(response, request, env);
  },
};
