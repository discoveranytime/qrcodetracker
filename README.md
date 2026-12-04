# QR Code Tracker — Pushing P Community

A lightweight, self-hosted QR code tracking system for door-to-door
advertising. Print a QR code on a door hanger, a neighbor scans it, and
you see exactly which neighborhood and campaign produced the scan — and,
with manually recorded customers, which ones turned into paying members.

No paid QR subscription. No ads on the redirect. No visitor login.

## What it is

| Piece | Technology | Cost |
|---|---|---|
| Redirect + tracking API | Cloudflare Workers (free tier) | $0 |
| Scan/event storage | Cloudflare D1 (SQLite, free tier) | $0 |
| Dashboard + QR designer | GitHub Pages (this repo's `index.html`) | $0 |

The dashboard is a single self-contained `index.html`. It works when
opened directly from disk and when served from GitHub Pages at
`https://discoveranytime.github.io/qrcodetracker/`.

## Architecture

```
Door hanger QR ──> https://<worker>/r/Ab3xQ9 ──> 302 redirect ──> Skool community
                        │  (logs a scan in D1, async)
                        └─> Cloudflare D1 (scans, campaigns, links,
                            customers, sales, distribution, templates)

Dashboard (GitHub Pages) ──> Worker JSON API (/api/*, Bearer auth)
                          └─> or localStorage demo mode (no Worker yet)
```

**Tracking URLs are permanent and under your control.** Each QR encodes
`https://<your-worker>/r/<CODE>` where `CODE` is a 6-character short
code. Editing a link's destination never changes its code, so a printed
door hanger keeps working forever. The QR never encodes the Skool URL
directly — if it did, scans would bypass tracking entirely.

**Redirect speed:** the redirect path does minimal work. It looks up the
link, fires the D1 insert with `ctx.waitUntil()` (so it does not block
the response), and returns a 302 immediately. No external fetches, no
interstitial, no ads.

## Quick start

### 1. Cloudflare account + Wrangler

```bash
npm install -g wrangler
wrangler login
```

### 2. Create the D1 database

```bash
npx wrangler d1 create qrcodetracker-db
```

Copy the `database_id` it prints into `wrangler.toml`
(replace `REPLACE_WITH_YOUR_D1_DATABASE_ID`).

Apply the schema (local first, then remote):

```bash
npx wrangler d1 execute qrcodetracker-db --local --file=./schema.sql
npx wrangler d1 execute qrcodetracker-db --remote --file=./schema.sql
```

### 3. Set the admin password

```bash
npx wrangler secret put ADMIN_PASSWORD
# paste a long random value, e.g. the output of:  openssl rand -hex 32
```

This password **is** the dashboard token. The dashboard sends it as
`Authorization: Bearer <token>` over HTTPS. It is never stored in the
repo. If it leaks, rotate it with `wrangler secret put` again.

Optional hardening: put the dashboard behind **Cloudflare Access**
(Zero Trust) so only you can open it at all, even if the password
leaks. The Worker API still checks the Bearer token as well.

### 4. Deploy the Worker

```bash
npx wrangler deploy
# note the URL, e.g. https://qrcodetracker.<subdomain>.workers.dev
```

Test it:

```bash
curl https://qrcodetracker.<subdomain>.workers.dev/api/health
# {"ok":true,"time":"...","db":true}
```

### 5. Publish the dashboard on GitHub Pages

1. Create a repo named `qrcodetracker` under `discoveranytime`.
2. Push this folder (make sure `index.html` is at the repo root).
3. In the repo: **Settings → Pages → Source: Deploy from a branch**,
   branch `main`, folder `/ (root)`.
4. Open `https://discoveranytime.github.io/qrcodetracker/`.
5. Go to the **Settings** tab, paste your Worker URL and admin
   password, click **Save & test connection**. The banner switches
   from "DEMO · local data" to "LIVE · Worker connected".

### 6. (Optional) Custom domain for the tracking URLs

A short, branded domain looks better on a door hanger than
`*.workers.dev`. In the Cloudflare dashboard, add a custom domain to
the Worker (Workers & Pages → your Worker → Settings → Custom Domains),
e.g. `qr.pushingp.com`. The dashboard will use whatever base URL you
enter in Settings, so tracking URLs become `https://qr.pushingp.com/r/Ab3xQ9`.
Printed QR codes use the base URL saved at creation time — if you
change the domain later, create new links (old printed codes keep
pointing at the old domain, which still works as long as the Worker
is attached to it).

### 7. Try it before you print

In the dashboard, go to **Settings → Load demo data**. The whole
dashboard fills with realistic sample campaigns, scans, customers and
distribution so you can explore every tab. **Clear demo data** removes
it. Demo data lives only in your browser (localStorage) and is never
sent to the Worker.

## Using it

1. **Campaigns** — create a campaign (name, neighborhood, destination;
   the default destination is `https://www.skool.com/pushingp/about`).
   Pause / resume / edit / delete from the table.
2. **Links** — under Campaigns, create a tracking link per
   neighborhood batch. Each gets a permanent short code.
3. **QR Designer** — pick a link, customize the code (colors,
   gradient, module/eye shapes, logo, error correction), preview it
   live, then download PNG / SVG / PDF. The QR always encodes the
   tracking URL.
4. **Distribution** — log printed / distributed / houses reached /
   print + labor costs per campaign and neighborhood.
5. **Customers & Sales** — manually add members and record sales.
   Skool does not reliably attribute a signup to a QR scan, so this
   is a manual step. Attribution is recorded on the customer
   (neighborhood, campaign, signup date, notes).
6. **Analytics** — funnel, revenue, comparison table, charts and
   auto-generated recommendations. Export anything to CSV.

## QR designer

- **Colors:** foreground / background, transparent background,
  two-color gradient (linear with angle, or radial).
- **Modules:** square, dots (circles), rounded.
- **Eyes (finder patterns):** outer shape (square / rounded / circle),
  inner shape, independent eye and eyeball colors, or "match
  foreground".
- **Logo:** upload an image, resize 10–30% of QR width, optional white
  padding. Setting a logo forces error correction **H**.
- **Error correction:** L / M / Q / H (default M, H with a logo).
  **Quiet zone:** 2 / 4 / 6 / 8 modules (4+ recommended).
- **Templates:** save the current design as a named template, apply /
  duplicate / delete. Templates are stored in the Worker when live,
  otherwise in localStorage. (A logo image is not stored in a
  template — re-upload it when applying one.)
- **Exports:** PNG at 512 / 1024 / 2048 / 4096 px, vector SVG, and
  print PDF (A6 / A5 / A4 / Letter, QR centered with quiet zone).
  Filenames include campaign, neighborhood, code and date.

### Scannability rules (enforced)

- **Contrast:** a warning appears if foreground/background contrast is
  below ~2.5:1. Dark-on-light only.
- **Quiet zone:** kept at 4+ modules by default; the designer warns
  if you lower it.
- **Logo cap:** 30% of QR width, error correction forced to H.
- **Minimum print size:** ≥ 2 cm wide for short tracking URLs.
- **Test before you print:** point your phone camera at the live
  preview. It must open the tracking URL (`…/r/Ab3xQ9`), not Skool
  directly. If it opens Skool directly, the code is not tracking.

## Privacy

- **Raw IP addresses are never stored.** Each scan stores only
  `visitor_hash` = SHA-256(IP + "|" + User-Agent + "|" + UTC day).
  The hash cannot be reversed into an IP, and the day salt means a
  visitor is counted once per day — the same person on different days
  may count more than once. Uniques are therefore always labelled
  **"estimated unique visitors"**.
- What is stored per scan: the hash, Cloudflare's country / region /
  city (when available), device, browser, OS, the User-Agent string
  (for bot review — it contains no IP), a bot flag, referrer and
  timestamp.
- **No cookies** are set. Visitors are never asked to register or log
  in. The redirect shows no ads and no interstitial.

## Bot filtering (and its limits)

A scan is flagged `is_bot = 1` when:

- the User-Agent matches a bot regex (`bot|crawler|spider|headless|
  python-requests|curl|wget|facebookexternalhit|twitterbot|
  linkedinbot|googlebot|bingbot|ahrefs|semrush|mj12bot|dotbot|
  petalbot|…`), or
- Cloudflare Bot Management reports a score below 30 (only when that
  Cloudflare feature is enabled for the zone).

Bot scans are stored but **excluded from stats by default**. There is
a toggle in Settings to include them.

**Limitations — be honest about these:**

- No filter catches every bot. A headless browser with a real
  User-Agent looks human.
- VPNs, iOS Private Relay and shared networks (an office, a school)
  make many people share one IP, which deflates unique counts; one
  person on mobile + Wi-Fi + VPN can look like several people, which
  inflates them.
- A scan is not a person and does not prove a signup came from that
  QR code. Members and paying customers are recorded manually and
  attributed by you.

## Metrics & formulas

All rates are computed from real data. A stage with no data shows
"—" and is never invented or estimated.

| Metric | Formula |
|---|---|
| Scan rate | QR scans ÷ door hangers distributed × 100 |
| Visitor → member | new members ÷ unique visitors × 100 |
| Member → customer | paying customers ÷ new members × 100 |
| Overall conversion | paying customers ÷ door hangers distributed × 100 |
| CAC | total advertising spend ÷ new paying customers |
| MRR | Σ active monthly subscription revenue |
| ROAS | attributed revenue ÷ advertising spend |
| Revenue / 100 hangers | attributed revenue ÷ door hangers distributed × 100 |
| LTV (estimate) | avg monthly price ÷ churn rate |
| Churn rate | cancelled customers ÷ all customers |
| Retention rate | 1 − churn rate |
| Net profit | attributed revenue − ad spend − operating expenses |

**Revenue is not profit.** The Analytics tab has an operating-expenses
input so you can see net profit after ad spend and other costs.

**Attribution:** a member counts toward a neighborhood/campaign only
when you recorded it on that customer. Delayed purchases can still be
attributed — put the timing in the customer's notes (e.g. "signed up
3 weeks after the scan"). The dashboard never auto-links a scan to a
signup.

## API reference

Base: your Worker URL. All `/api/*` except `/api/health` require
`Authorization: Bearer <ADMIN_PASSWORD>`.

| Method & path | Purpose |
|---|---|
| `GET /r/:code` | Track a scan, 302-redirect to the link destination |
| `GET /api/health` | Health check |
| `POST /api/auth/login` | `{password}` → `{token}` |
| `GET/POST /api/campaigns` · `GET/PUT/DELETE /api/campaigns/:id` | Campaigns |
| `GET/POST /api/links` · `GET/PUT/DELETE /api/links/:id` | Tracking links (QR codes) |
| `GET /api/scans?campaign_id=&neighborhood=&from=&to=&limit=` | Scan log, newest first (`include_bots=1` to include bots) |
| `GET /api/stats/overview` | Totals, uniques, by neighborhood/campaign/link/device/browser, daily/weekly/monthly series |
| `GET /api/stats/funnel` | 6-stage funnel + rates between stages |
| `GET /api/stats/revenue` | MRR, revenue, CAC, ROAS, LTV, churn, retention, by neighborhood/campaign |
| `GET/POST /api/customers` · `GET/PUT/DELETE /api/customers/:id` | Customers |
| `GET/POST /api/sales` | Sales (one row per charge) |
| `GET/POST /api/distribution` | Distribution log |
| `GET /api/export/csv?type=scans\|customers\|sales\|distribution` | CSV download |
| `GET/POST/DELETE /api/templates` | QR design templates |

## File map

| File | What it is |
|---|---|
| `index.html` | The whole dashboard + QR designer (single file, GitHub Pages) |
| `src/index.js` | Cloudflare Worker: redirect, JSON API, auth, bot filter |
| `schema.sql` | D1 tables + indexes |
| `wrangler.toml` | Worker config (D1 binding) |
| `README.md` | This file |
| `.gitignore` | node_modules, .wrangler, .dev.vars |

## Troubleshooting

| Symptom | Fix |
|---|---|
| Dashboard says "Worker unreachable" | Check the URL in Settings (no trailing slash) and that the Worker is deployed. `curl <url>/api/health` should return `{"ok":true,…}`. |
| `401 Unauthorized` on API calls | The token in Settings must exactly match `ADMIN_PASSWORD`. Re-run `wrangler secret put ADMIN_PASSWORD` and re-save the token. |
| `500 Database not configured` | The D1 binding is missing — check `database_id` in `wrangler.toml` and redeploy. |
| QR opens Skool directly, no scan recorded | The code encodes the Skool URL instead of the tracking URL. In the designer, pick a link so the QR encodes `…/r/<CODE>`. |
| Scans show 0 after a test scan | Hard-refresh the dashboard, and check the Worker logs (`wrangler tail`). Bot User-Agents (curl, python-requests) are flagged as bots and excluded from stats by default. |
| `database_id` error on deploy | Run `wrangler d1 create qrcodetracker-db` and paste the real ID into `wrangler.toml`. |
| Dashboard looks broken / charts missing | A CDN (Chart.js / qrcode-generator / jsPDF) failed to load. The page shows a warning banner naming the missing library. Check the connection and refresh. |

## Costs

Cloudflare Workers free tier: 100,000 requests/day. D1 free tier:
5 GB storage, 5M rows read/day, 100k rows written/day. A door-to-door
campaign is far below all of these. GitHub Pages is free. Total
running cost: **$0** at this scale.
