// Higher Music Platform — Phase 1 backend (audio upload + streaming + artist profiles + Paystack tips/buy)
// Node built-ins only. Port 8855.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 8855;
const ROOT = __dirname;
const UPLOADS = path.join(ROOT, "uploads");
fs.mkdirSync(UPLOADS, { recursive: true });

// ---------- env ----------
function loadEnv() {
  const env = {};
  try {
    const lines = fs.readFileSync("/root/omnicrm/apps/api/.env", "utf8").split("\n");
    for (const ln of lines) {
      const m = ln.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch (e) {}
  return env;
}
const ENV = loadEnv();
const PAYSTACK_SECRET = ENV.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY || "";
const PAYSTACK_PUBLIC = ENV.PAYSTACK_PUBLIC_KEY || process.env.PAYSTACK_PUBLIC_KEY || "";
const ADMIN_EMAIL = "chukwudebelu.ojijieme@gmail.com";
const PLATFORM_CUT = 0.20; // 20%

// ---------- db ----------
const db = new DatabaseSync(path.join(ROOT, "higher.db"));
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  role TEXT NOT NULL DEFAULT 'fan',
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS artists (
  user_id INTEGER PRIMARY KEY,
  stage_name TEXT NOT NULL,
  bio TEXT,
  genre TEXT,
  avatar_path TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  genre TEXT,
  price_ngn INTEGER NOT NULL DEFAULT 0,
  file_path TEXT NOT NULL,
  cover_path TEXT,
  duration_sec REAL,
  plays INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  gift_name TEXT,
  fan_id INTEGER NOT NULL,
  artist_id INTEGER NOT NULL,
  track_id INTEGER,
  amount_ngn INTEGER NOT NULL,
  fee_ngn INTEGER NOT NULL,
  net_ngn INTEGER NOT NULL,
  paystack_ref TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'success',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
try { db.exec("ALTER TABLE transactions ADD COLUMN gift_name TEXT"); } catch (e) { /* already exists */ }
db.prepare("UPDATE users SET is_admin = 1 WHERE email = ?").run(ADMIN_EMAIL);

// ---------- helpers ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}
function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("payload too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(pw, salt, 64).toString("hex");
}
function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(pw, salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(test, "hex"));
}
function authedUser(req) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return null;
  const row = db.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?").get(token);
  return row || null;
}
function okEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "")); }
const MIME = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
const AUDIO_EXT = [".mp3", ".m4a", ".aac", ".wav", ".ogg", ".opus"];

function serveFile(res, filePath, opts = {}) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (e) { return json(res, 404, { error: "Not found" }); }
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const range = opts.range ? req => req : null;
  return { stat, type };
}
function streamFile(req, res, filePath) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (e) { json(res, 404, { error: "Not found" }); return; }
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const range = req.headers.range;
  cors(res);
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= stat.size) end = stat.size - 1;
      if (start > end) { res.writeHead(416, { "Content-Range": `bytes */${stat.size}` }); res.end(); return; }
      res.writeHead(206, {
        "Content-Type": type,
        "Content-Length": end - start + 1,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
      });
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on("error", () => res.end());
      stream.pipe(res);
      return;
    }
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": stat.size, "Accept-Ranges": "bytes" });
  fs.createReadStream(filePath).pipe(res);
}

// ---------- paystack ----------
async function paystackInit(email, amountNgn, metadata) {
  const resp = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify({ email, amount: Math.round(amountNgn * 100), currency: "NGN", metadata }),
  });
  return resp.json();
}
async function paystackVerify(ref) {
  const resp = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(ref)}`, {
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` },
  });
  return resp.json();
}
function recordTransaction(kind, fanId, artistId, trackId, amountNgn, ref, giftName) {
  const fee = Math.round(amountNgn * PLATFORM_CUT);
  const net = amountNgn - fee;
  try {
    db.prepare("INSERT INTO transactions (kind, gift_name, fan_id, artist_id, track_id, amount_ngn, fee_ngn, net_ngn, paystack_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(kind, giftName || null, fanId, artistId, trackId || null, amountNgn, fee, net, ref);
    return true;
  } catch (e) { return false; } // duplicate ref
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    // ----- auth -----
    if (req.method === "POST" && p === "/auth/register") {
      const b = JSON.parse((await readBody(req)).toString() || "{}");
      const email = String(b.email || "").trim().toLowerCase();
      const password = String(b.password || "");
      const displayName = String(b.display_name || "").trim().slice(0, 80);
      const role = b.role === "artist" ? "artist" : "fan";
      if (!okEmail(email)) return json(res, 400, { error: "Enter a valid email address." });
      if (password.length < 6) return json(res, 400, { error: "Password must be at least 6 characters." });
      if (!displayName) return json(res, 400, { error: "Enter your name." });
      if (db.prepare("SELECT id FROM users WHERE email = ?").get(email)) return json(res, 409, { error: "An account with this email already exists. Sign in instead." });
      const info = db.prepare("INSERT INTO users (email, password_hash, display_name, role) VALUES (?, ?, ?, ?)").run(email, hashPassword(password), displayName, role);
      const token = crypto.randomBytes(24).toString("hex");
      db.prepare("INSERT INTO sessions (token, user_id) VALUES (?, ?)").run(token, info.lastInsertRowid);
      return json(res, 200, { ok: true, token, user: { id: Number(info.lastInsertRowid), email, display_name: displayName, role } });
    }
    if (req.method === "POST" && p === "/auth/login") {
      const b = JSON.parse((await readBody(req)).toString() || "{}");
      const email = String(b.email || "").trim().toLowerCase();
      const u = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
      if (!u || !checkPassword(String(b.password || ""), u.password_hash)) return json(res, 401, { error: "Wrong email or password." });
      const token = crypto.randomBytes(24).toString("hex");
      db.prepare("INSERT INTO sessions (token, user_id) VALUES (?, ?)").run(token, u.id);
      return json(res, 200, { ok: true, token, user: { id: u.id, email: u.email, display_name: u.display_name, role: u.role, is_admin: !!u.is_admin } });
    }
    if (req.method === "GET" && p === "/me") {
      const u = authedUser(req);
      if (!u) return json(res, 401, { error: "Sign in required" });
      const artist = db.prepare("SELECT * FROM artists WHERE user_id = ?").get(u.id);
      return json(res, 200, { user: { id: u.id, email: u.email, display_name: u.display_name, role: u.role, is_admin: !!u.is_admin }, artist: artist ? { stage_name: artist.stage_name, bio: artist.bio, genre: artist.genre, has_avatar: !!artist.avatar_path } : null });
    }
    // ----- artist profile -----
    if (req.method === "POST" && p === "/artist/profile") {
      const u = authedUser(req);
      if (!u) return json(res, 401, { error: "Sign in required" });
      const b = JSON.parse((await readBody(req)).toString() || "{}");
      const stageName = String(b.stage_name || "").trim().slice(0, 80);
      if (!stageName) return json(res, 400, { error: "Stage name is required." });
      const bio = String(b.bio || "").trim().slice(0, 500);
      const genre = String(b.genre || "").trim().slice(0, 40);
      db.prepare("UPDATE users SET role = 'artist' WHERE id = ?").run(u.id);
      db.prepare("INSERT INTO artists (user_id, stage_name, bio, genre) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET stage_name = excluded.stage_name, bio = excluded.bio, genre = excluded.genre, updated_at = datetime('now')")
        .run(u.id, stageName, bio, genre);
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && p === "/artist/avatar") {
      const u = authedUser(req);
      if (!u) return json(res, 401, { error: "Sign in required" });
      const ext = (url.searchParams.get("ext") || ".jpg").toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".webp"].includes(ext)) return json(res, 400, { error: "Use a JPG, PNG or WebP image." });
      const buf = await readBody(req, 5 * 1024 * 1024);
      if (buf.length < 100) return json(res, 400, { error: "Empty image." });
      const file = path.join(UPLOADS, `avatar_${u.id}${ext}`);
      fs.writeFileSync(file, buf);
      db.prepare("INSERT INTO artists (user_id, stage_name, avatar_path) VALUES (?, '', ?) ON CONFLICT(user_id) DO UPDATE SET avatar_path = excluded.avatar_path, updated_at = datetime('now')")
        .run(u.id, `avatar_${u.id}${ext}`);
      db.prepare("UPDATE users SET role = 'artist' WHERE id = ?").run(u.id);
      return json(res, 200, { ok: true });
    }
    // ----- track upload -----
    if (req.method === "POST" && p === "/tracks/upload") {
      const u = authedUser(req);
      if (!u) return json(res, 401, { error: "Sign in required" });
      const title = String(url.searchParams.get("title") || "").trim().slice(0, 100);
      const genre = String(url.searchParams.get("genre") || "").trim().slice(0, 40);
      const price = parseInt(url.searchParams.get("price") || "0", 10);
      const ext = (url.searchParams.get("ext") || "").toLowerCase();
      if (!title) return json(res, 400, { error: "Title is required." });
      if (!AUDIO_EXT.includes(ext)) return json(res, 400, { error: "Upload MP3, M4A, WAV, OGG or AAC audio." });
      if (isNaN(price) || price < 0 || price > 100000) return json(res, 400, { error: "Price must be between 0 and 100,000." });
      const buf = await readBody(req, 30 * 1024 * 1024);
      if (buf.length < 1000) return json(res, 400, { error: "Audio file is empty or too small." });
      db.prepare("UPDATE users SET role = 'artist' WHERE id = ?").run(u.id);
      const info = db.prepare("INSERT INTO tracks (artist_id, title, genre, price_ngn, file_path) VALUES (?, ?, ?, ?, '')").run(u.id, title, genre, price);
      const trackId = Number(info.lastInsertRowid);
      const file = path.join(UPLOADS, `track_${trackId}${ext}`);
      fs.writeFileSync(file, buf);
      db.prepare("UPDATE tracks SET file_path = ? WHERE id = ?").run(`track_${trackId}${ext}`, trackId);
      return json(res, 200, { ok: true, track_id: trackId });
    }
    if (req.method === "POST" && p.match(/^\/tracks\/\d+\/cover$/)) {
      const u = authedUser(req);
      if (!u) return json(res, 401, { error: "Sign in required" });
      const trackId = parseInt(p.split("/")[2], 10);
      const track = db.prepare("SELECT * FROM tracks WHERE id = ?").get(trackId);
      if (!track || (track.artist_id !== u.id && !u.is_admin)) return json(res, 403, { error: "Not your track." });
      const ext = (url.searchParams.get("ext") || ".jpg").toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".webp"].includes(ext)) return json(res, 400, { error: "Use a JPG, PNG or WebP image." });
      const buf = await readBody(req, 5 * 1024 * 1024);
      if (buf.length < 100) return json(res, 400, { error: "Empty image." });
      const file = path.join(UPLOADS, `cover_${trackId}${ext}`);
      fs.writeFileSync(file, buf);
      db.prepare("UPDATE tracks SET cover_path = ? WHERE id = ?").run(`cover_${trackId}${ext}`, trackId);
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && p.match(/^\/tracks\/\d+\/delete$/)) {
      const u = authedUser(req);
      if (!u) return json(res, 401, { error: "Sign in required" });
      const trackId = parseInt(p.split("/")[2], 10);
      const track = db.prepare("SELECT * FROM tracks WHERE id = ?").get(trackId);
      if (!track || (track.artist_id !== u.id && !u.is_admin)) return json(res, 403, { error: "Not your track." });
      try { fs.unlinkSync(path.join(UPLOADS, track.file_path)); } catch (e) {}
      if (track.cover_path) { try { fs.unlinkSync(path.join(UPLOADS, track.cover_path)); } catch (e) {} }
      db.prepare("DELETE FROM tracks WHERE id = ?").run(trackId);
      return json(res, 200, { ok: true });
    }
    // ----- listings -----
    if (req.method === "GET" && p === "/tracks") {
      const q = String(url.searchParams.get("q") || "").trim();
      const genre = String(url.searchParams.get("genre") || "").trim();
      const sort = url.searchParams.get("sort") || "latest";
      let sql = `SELECT t.id, t.title, t.genre, t.price_ngn, t.plays, t.cover_path, t.created_at, u.id AS artist_id, COALESCE(a.stage_name, u.display_name, 'Artist') AS stage_name, a.avatar_path
        FROM tracks t JOIN users u ON u.id = t.artist_id LEFT JOIN artists a ON a.user_id = u.id WHERE 1=1`;
      const params = [];
      if (q) { sql += " AND (t.title LIKE ? OR a.stage_name LIKE ? OR u.display_name LIKE ?)"; params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
      if (genre) { sql += " AND t.genre = ?"; params.push(genre); }
      sql += sort === "plays" ? " ORDER BY t.plays DESC LIMIT 50" : " ORDER BY t.id DESC LIMIT 50";
      const rows = db.prepare(sql).all(...params).map((r) => ({ ...r, has_cover: !!r.cover_path, has_avatar: !!r.avatar_path }));
      return json(res, 200, { tracks: rows });
    }
    if (req.method === "GET" && p === "/artists") {
      const rows = db.prepare(`SELECT u.id AS artist_id, COALESCE(a.stage_name, u.display_name, 'Artist') AS stage_name, a.bio, a.genre, a.avatar_path, (SELECT COUNT(*) FROM tracks t WHERE t.artist_id = u.id) AS track_count, (SELECT COALESCE(SUM(plays), 0) FROM tracks t WHERE t.artist_id = u.id) AS total_plays
        FROM users u LEFT JOIN artists a ON a.user_id = u.id WHERE u.role = 'artist' ORDER BY total_plays DESC LIMIT 30`).all();
      return json(res, 200, { artists: rows.map((r) => ({ ...r, has_avatar: !!r.avatar_path })) });
    }
    if (req.method === "GET" && p.match(/^\/artists\/\d+$/)) {
      const uid = parseInt(p.split("/")[2], 10);
      const u = db.prepare("SELECT * FROM users WHERE id = ?").get(uid);
      if (!u || u.role !== "artist") return json(res, 404, { error: "Artist not found" });
      const a = db.prepare("SELECT * FROM artists WHERE user_id = ?").get(uid);
      const tracks = db.prepare("SELECT id, title, genre, price_ngn, plays, cover_path, created_at FROM tracks WHERE artist_id = ? ORDER BY id DESC").all(uid);
      return json(res, 200, { artist: { id: uid, stage_name: (a && a.stage_name) || u.display_name, bio: a ? a.bio : null, genre: a ? a.genre : null, has_avatar: !!(a && a.avatar_path) }, tracks: tracks.map((t) => ({ ...t, has_cover: !!t.cover_path })) });
    }
    // ----- media -----
    if (req.method === "GET" && p.match(/^\/tracks\/\d+\/stream$/)) {
      const trackId = parseInt(p.split("/")[2], 10);
      const t = db.prepare("SELECT * FROM tracks WHERE id = ?").get(trackId);
      if (!t || !t.file_path) return json(res, 404, { error: "Not found" });
      return streamFile(req, res, path.join(UPLOADS, t.file_path));
    }
    if (req.method === "GET" && p.match(/^\/tracks\/\d+\/cover$/)) {
      const trackId = parseInt(p.split("/")[2], 10);
      const t = db.prepare("SELECT * FROM tracks WHERE id = ?").get(trackId);
      if (!t || !t.cover_path) return json(res, 404, { error: "No cover" });
      return streamFile(req, res, path.join(UPLOADS, t.cover_path));
    }
    if (req.method === "GET" && p.match(/^\/artists\/\d+\/avatar$/)) {
      const uid = parseInt(p.split("/")[2], 10);
      const a = db.prepare("SELECT * FROM artists WHERE user_id = ?").get(uid);
      if (!a || !a.avatar_path) return json(res, 404, { error: "No avatar" });
      return streamFile(req, res, path.join(UPLOADS, a.avatar_path));
    }
    // ----- play count -----
    if (req.method === "POST" && p.match(/^\/tracks\/\d+\/play$/)) {
      const trackId = parseInt(p.split("/")[2], 10);
      db.prepare("UPDATE tracks SET plays = plays + 1 WHERE id = ?").run(trackId);
      return json(res, 200, { ok: true });
    }
    // ----- payconfig + checkout + verify + webhook -----
    if (req.method === "GET" && p === "/payconfig") {
      return json(res, 200, { enabled: !!(PAYSTACK_SECRET && PAYSTACK_PUBLIC), public_key: PAYSTACK_PUBLIC, cut: Math.round(PLATFORM_CUT * 100) });
    }
    if (req.method === "POST" && p === "/checkout") {
      const u = authedUser(req);
      if (!u) return json(res, 401, { error: "Sign in required" });
      const b = JSON.parse((await readBody(req)).toString() || "{}");
      const kind = b.kind === "tip" ? "tip" : "buy";
      const giftName = String(b.gift || "").trim().slice(0, 40) || null;
      let amount = 0, artistId = null, trackId = null;
      if (kind === "tip") {
        artistId = parseInt(b.artist_id, 10);
        amount = parseInt(b.amount, 10);
        const artist = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'artist'").get(artistId);
        if (!artist) return json(res, 404, { error: "Artist not found." });
        if (isNaN(amount) || amount < 100 || amount > 1000000) return json(res, 400, { error: "Tip must be between 100 and 1,000,000." });
      } else {
        trackId = parseInt(b.track_id, 10);
        const t = db.prepare("SELECT * FROM tracks WHERE id = ?").get(trackId);
        if (!t) return json(res, 404, { error: "Track not found." });
        if (!t.price_ngn || t.price_ngn <= 0) return json(res, 400, { error: "This track is free to download." });
        amount = t.price_ngn;
        artistId = t.artist_id;
      }
      if (!(PAYSTACK_SECRET && PAYSTACK_PUBLIC)) return json(res, 503, { demo: true, error: "Payments not configured yet. Demo mode." });
      const metadata = { platform: "higher", kind, artist_id: artistId, track_id: trackId || null, fan_id: u.id, gift: giftName };
      const init = await paystackInit(u.email, amount, metadata);
      if (!init || !init.status) return json(res, 502, { error: (init && init.message) || "Paystack error." });
      return json(res, 200, { authorization_url: init.data.authorization_url, reference: init.data.reference });
    }
    if (req.method === "GET" && p === "/pay/verify") {
      const ref = String(url.searchParams.get("ref") || "");
      if (!ref) return json(res, 400, { error: "Missing reference." });
      const v = await paystackVerify(ref);
      if (!v || !v.status || v.data.status !== "success") return json(res, 200, { ok: false, status: v && v.data ? v.data.status : "unknown" });
      const md = (v.data.metadata && v.data.metadata.platform === "higher") ? v.data.metadata : {};
      const kind = md.kind === "buy" ? "buy" : "tip";
      const giftName = md.gift || null;
      const fanId = md.fan_id || authedUser(req)?.id;
      const artistId = md.artist_id;
      const trackId = md.track_id || null;
      if (!fanId || !artistId) return json(res, 400, { error: "Bad metadata." });
      recordTransaction(kind, fanId, artistId, trackId, Math.round(v.data.amount / 100), ref, giftName);
      return json(res, 200, { ok: true, kind, track_id: trackId });
    }
    if (req.method === "POST" && p === "/webhook/paystack") {
      const raw = (await readBody(req, 1024 * 1024)).toString();
      const sig = req.headers["x-paystack-signature"] || "";
      const expect = crypto.createHmac("sha512", PAYSTACK_SECRET).update(raw).digest("hex");
      if (!sig || sig !== expect) return json(res, 401, { error: "Bad signature" });
      const ev = JSON.parse(raw || "{}");
      if (ev.event === "charge.success" && ev.data && ev.data.metadata && ev.data.metadata.platform === "higher") {
        const md = ev.data.metadata;
        const kind = md.kind === "buy" ? "buy" : "tip";
        const giftName = md.gift || null;
        const fanId = md.fan_id;
        const artistId = md.artist_id;
        const trackId = md.track_id || null;
        if (fanId && artistId) recordTransaction(kind, fanId, artistId, trackId, Math.round(ev.data.amount / 100), ev.data.reference, giftName);
      }
      return json(res, 200, { ok: true });
    }
    // ----- download -----
    if (req.method === "GET" && p.match(/^\/tracks\/\d+\/download$/)) {
      const trackId = parseInt(p.split("/")[2], 10);
      const t = db.prepare("SELECT * FROM tracks WHERE id = ?").get(trackId);
      if (!t || !t.file_path) return json(res, 404, { error: "Not found" });
      const u = authedUser(req);
      const owned = u && (t.artist_id === u.id || !!u.is_admin);
      const purchased = u && db.prepare("SELECT id FROM transactions WHERE kind = 'purchase' AND track_id = ? AND fan_id = ?").get(trackId, u.id);
      if (t.price_ngn > 0 && !owned && !purchased) return json(res, 402, { error: "Buy this track to download it." });
      return streamFile(req, res, path.join(UPLOADS, t.file_path));
    }
    // ----- artist dashboard -----
    if (req.method === "GET" && p === "/artist/dashboard") {
      const u = authedUser(req);
      if (!u) return json(res, 401, { error: "Sign in required" });
      const tracks = db.prepare("SELECT id, title, genre, price_ngn, plays, cover_path, created_at FROM tracks WHERE artist_id = ? ORDER BY id DESC").all(u.id);
      const tips = db.prepare("SELECT COALESCE(SUM(amount_ngn), 0) AS gross, COALESCE(SUM(net_ngn), 0) AS net, COUNT(*) AS count FROM transactions WHERE kind = 'tip' AND artist_id = ?").get(u.id);
      const sales = db.prepare("SELECT COALESCE(SUM(amount_ngn), 0) AS gross, COALESCE(SUM(net_ngn), 0) AS net, COUNT(*) AS count FROM transactions WHERE kind = 'purchase' AND artist_id = ?").get(u.id);
      const totalPlays = db.prepare("SELECT COALESCE(SUM(plays), 0) AS p FROM tracks WHERE artist_id = ?").get(u.id);
      const gifts = db.prepare("SELECT kind, gift_name, amount_ngn, fee_ngn, created_at FROM transactions WHERE artist_id = ? AND kind = 'tip' ORDER BY id DESC LIMIT 10").all(u.id);
      return json(res, 200, { tracks: tracks.map((t) => ({ ...t, has_cover: !!t.cover_path })), tips, sales, total_plays: totalPlays.p, gifts });
    }
    // ----- admin -----
    if (req.method === "GET" && p === "/admin/summary") {
      const u = authedUser(req);
      if (!u || !u.is_admin) return json(res, 403, { error: "Admins only." });
      const users = db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
      const artists = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'artist'").get().c;
      const tracks = db.prepare("SELECT COUNT(*) AS c FROM tracks").get().c;
      const plays = db.prepare("SELECT COALESCE(SUM(plays), 0) AS c FROM tracks").get().c;
      const money = db.prepare("SELECT COUNT(*) AS c, COALESCE(SUM(amount_ngn), 0) AS gross, COALESCE(SUM(fee_ngn), 0) AS fees, COALESCE(SUM(net_ngn), 0) AS artist_net FROM transactions").get();
      return json(res, 200, { users, artists, tracks, plays, transactions: money.c, gross_ngn: money.gross, platform_fees_ngn: money.fees, artist_net_ngn: money.artist_net });
    }
    json(res, 404, { error: "Not found" });
  } catch (e) {
    json(res, 400, { error: e.message || "Bad request" });
  }
});

server.listen(PORT, () => console.log(`higher-server on :${PORT}`));
