/*
 * MRCY External — Centralized VIP Backend (Admin Dashboard + Universal License Keys + Remote Content)
 * Zero npm dependencies. Run:  node server.js   (default http://localhost:8787)
 * Admin panel:  http://localhost:8787/admin   (default password: mrcy-admin)
 *
 * Two independent content panels / editions:
 *   /e/3105/...  -> IPA 3105 panel (content, IPAs, app-update, resellers, pricing)
 *   /e/3106/...  -> IPA 3106 panel (content, IPAs, app-update, resellers, pricing)
 * Legacy paths without /e/<edition> use the "3106" edition.
 *
 * License keys are UNIVERSAL: one shared key database + validation system for
 * both the 3105 and 3106 apps. Activation, expiry, duration and status changes
 * made from the admin dashboard apply to both apps instantly.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Secrets (Telegram bot token, admin ids, admin password) are read from the
// environment or from an untracked .env file next to this script. They are
// never hardcoded in the backend sources or shipped inside any IPA.
function loadEnvFile() {
  try {
    const envPath = process.env.MRCY_ENV_FILE || path.join(__dirname, '.env');
    const text = fs.readFileSync(envPath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m) continue;
      if (process.env[m[1]] != null) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      process.env[m[1]] = v;
    }
  } catch (e) { /* no .env file — env vars only */ }
}
loadEnvFile();

const PORT = parseInt(process.env.PORT || '8787', 10);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'mrcy-admin';
const DATA_DIR = process.env.MRCY_DATA_DIR ? path.resolve(process.env.MRCY_DATA_DIR) : path.join(__dirname, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
// Telegram Admin Board independent storage (never mixed with the dashboard DB).
const BOARD_FILE = path.join(DATA_DIR, 'tgboard.json');
const DEFAULT_CHANNEL_LINK = 'https://whatsapp.com/channel/0029Vb9DUCQ3bbV7Vnf1j21a';
function readBoard() {
  try { return JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function activeMaintenance() {
  const b = readBoard();
  if (b && b.maintenance && b.maintenance.enabled) {
    return { enabled: true, message: String(b.maintenance.message || 'MRCY External is under maintenance. Please try again shortly.') };
  }
  return { enabled: false, message: '' };
}
function boardChannelLink() {
  const b = readBoard();
  return String((b && b.channelLink) || DEFAULT_CHANNEL_LINK);
}
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const GAMES = ['normal', 'max'];
const SECTIONS = ['app', 'hologram', 'skin', 'extras'];
const EDITIONS = ['3105', '3106'];
const DEFAULT_EDITION = '3106';
const EDITION_LABELS = { '3105': 'IPA 3105', '3106': 'IPA 3106' };
const EDITION_HINTS = {
  '3105': '3105 panel — content, IPAs, resellers, pricing and updates for the 3105 IPA',
  '3106': '3106 panel — content, IPAs, resellers, pricing and updates for the 3106 IPA'
};
const MAX_BODY = 80 * 1024 * 1024;

fs.mkdirSync(FILES_DIR, { recursive: true });
const adminTokens = new Map();
const resellerTokens = new Map();

function nowIso() { return new Date().toISOString(); }
function defaultEdition() {
  return {
    games: {
      normal: { title: 'Free Fire Normal', sections: { app: [], hologram: [], skin: [], extras: [] } },
      max: { title: 'Free Fire MAX', sections: { app: [], hologram: [], skin: [], extras: [] } }
    },
    ipas: { normal: null, max: null },
    appUpdate: { enabled: false, version: '', build: 0, required: false, notes: '', url: '', updatedAt: null },
    resellers: [],
    transactions: [],
    pricing: { hourly: 2, weekly: 8, monthly: 20 },
    updatedAt: nowIso()
  };
}
function defaultDb() {
  return {
    keys: [],
    sessions: [],
    activityLog: [],
    telegram: { adminIds: [] },
    editions: { '3105': defaultEdition(), '3106': defaultEdition() },
    updatedAt: nowIso()
  };
}

const DURATION_MS = { hourly: 3600000, weekly: 7 * 86400000, monthly: 30 * 86400000 };
const DURATION_DAYS = { hourly: 1, weekly: 7, monthly: 30 };
function durationSecondsFor(rec) {
  if (Number(rec.durationSeconds) > 0) return Number(rec.durationSeconds);
  if (rec.durationType && DURATION_MS[rec.durationType]) return DURATION_MS[rec.durationType] / 1000;
  return (Number(rec.durationDays) || 30) * 86400;
}
function applyDuration(rec, seconds) {
  const sec = Math.max(60, Math.round(seconds));
  rec.durationSeconds = sec;
  const std = Object.keys(DURATION_MS).find((t) => DURATION_MS[t] / 1000 === sec);
  if (std) {
    rec.durationType = std;
    rec.durationDays = DURATION_DAYS[std];
  } else {
    rec.durationType = null;
    rec.durationDays = Math.max(1, Math.round(sec / 86400));
  }
}
function hashPassword(pw, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  return { salt: useSalt, hash: crypto.scryptSync(String(pw), useSalt, 32).toString('hex') };
}
function verifyPassword(pw, salt, hash) {
  try {
    const a = crypto.scryptSync(String(pw), String(salt), 32);
    const b = Buffer.from(String(hash), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}
function newId(prefix) { return prefix + '_' + crypto.randomBytes(6).toString('hex'); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function publicReseller(r) {
  return {
    id: r.id, username: r.username, name: r.name || r.username, credits: r.credits || 0,
    usedCredits: r.usedCredits || 0, allowedDurations: r.allowedDurations || [],
    batchLimit: r.batchLimit || 10, maxKeys: r.maxKeys || 0,
    status: r.status || 'active', note: r.note || '',
    createdAt: r.createdAt, keysGenerated: r.keysGenerated || 0
  };
}
function recordTx(ed, resellerId, type, amount, balanceAfter, note, actor) {
  const tx = { id: newId('tx'), resellerId, type, amount, balanceAfter, note: note || '', actor: actor || 'admin', createdAt: nowIso() };
  ed.transactions.unshift(tx);
  if (ed.transactions.length > 5000) ed.transactions.length = 5000;
  return tx;
}
function logActivity(edition, actor, action, target, details) {
  db.activityLog.unshift({
    id: newId('log'), at: nowIso(), edition: edition || 'global',
    actor: actor || 'admin', action, target: target || '', details: details || ''
  });
  if (db.activityLog.length > 5000) db.activityLog.length = 5000;
}

// MARK: - Normalization / DB migration

function normalizeKeys(list) {
  const out = [];
  const seen = new Set();
  for (const k of (Array.isArray(list) ? list : [])) {
    if (!k || !k.key) continue;
    const key = normalizeKey(k.key);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const rec = {
      key,
      status: k.status === 'disabled' ? 'disabled' : 'active',
      durationDays: Number(k.durationDays) || 30,
      durationType: k.durationType || null,
      durationSeconds: Number(k.durationSeconds) > 0 ? Number(k.durationSeconds) : durationSecondsFor(k),
      note: k.note || '',
      createdAt: k.createdAt || nowIso(),
      activatedAt: k.activatedAt || null,
      expiresAt: k.expiresAt || null,
      deviceId: k.deviceId || null,
      createdBy: k.createdBy || { type: 'admin', id: 'admin', name: 'Admin' },
      origin: k.origin || k.edition || '3106',
      lastUsedAt: k.lastUsedAt || k.activatedAt || null,
      usage: Array.isArray(k.usage) ? k.usage.slice(-100) : []
    };
    if (!rec.usage.length && rec.activatedAt) {
      rec.usage.push({ at: rec.activatedAt, action: 'activated', by: 'app', details: rec.deviceId ? ('device ' + rec.deviceId) : '' });
    }
    out.push(rec);
  }
  return out;
}
function normalizeFeatureList(list) {
  return (Array.isArray(list) ? list : []).filter((f) => f && typeof f === 'object').map((f) => ({
    id: String(f.id || ('f_' + crypto.randomBytes(5).toString('hex'))),
    name: String(f.name || 'Unnamed'),
    subtitle: String(f.subtitle || ''),
    icon: String(f.icon || ''),
    fileName: String(f.fileName || ''),
    size: Number(f.size || 0),
    enabled: f.enabled !== false,
    updatedAt: f.updatedAt || nowIso()
  }));
}
function normalizeEdition(src) {
  const base = defaultEdition();
  src = src && typeof src === 'object' ? src : {};
  for (const g of GAMES) {
    const gsrc = src.games && src.games[g] ? src.games[g] : {};
    base.games[g].title = gsrc.title || base.games[g].title;
    const srcSections = gsrc.sections && typeof gsrc.sections === 'object' ? gsrc.sections : {};
    for (const s of SECTIONS) {
      const list = Array.isArray(srcSections[s]) ? srcSections[s] : [];
      base.games[g].sections[s] = normalizeFeatureList(list);
    }
    // Legacy migration: the old "aim" (Aimbot) section becomes "App".
    if (!base.games[g].sections.app.length && Array.isArray(srcSections.aim) && srcSections.aim.length) {
      base.games[g].sections.app = normalizeFeatureList(srcSections.aim);
    }
  }
  const srcIpas = src.ipas && typeof src.ipas === 'object' ? src.ipas : {};
  base.ipas = { normal: srcIpas.normal || null, max: srcIpas.max || null };
  base.appUpdate = Object.assign({ enabled: false, version: '', build: 0, required: false, notes: '', url: '', updatedAt: null }, src.appUpdate && typeof src.appUpdate === 'object' ? src.appUpdate : {});
  base.resellers = (Array.isArray(src.resellers) ? src.resellers : []).filter((r) => r && r.id).map((r) => Object.assign({
    name: r.username || 'Reseller', credits: 0, usedCredits: 0, allowedDurations: ['hourly'], batchLimit: 10, maxKeys: 0,
    status: 'active', note: '', createdAt: nowIso(), keysGenerated: 0
  }, r, { maxKeys: Number(r.maxKeys) || 0 }));
  base.transactions = Array.isArray(src.transactions) ? src.transactions : [];
  base.pricing = Object.assign({ hourly: 2, weekly: 8, monthly: 20 }, src.pricing && typeof src.pricing === 'object' ? src.pricing : {});
  base.updatedAt = src.updatedAt || nowIso();
  return base;
}

function loadDb() {
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    const out = defaultDb();
    if (raw && raw.editions && typeof raw.editions === 'object') {
      for (const e of EDITIONS) out.editions[e] = normalizeEdition(raw.editions[e]);
      if (Array.isArray(raw.keys) || Array.isArray(raw.sessions)) {
        // Already global-key shape.
        out.keys = normalizeKeys(raw.keys);
        out.sessions = Array.isArray(raw.sessions) ? raw.sessions : [];
        out.activityLog = Array.isArray(raw.activityLog) ? raw.activityLog : [];
      } else {
        // v2 shape: separate keys per edition -> merge into one universal key database.
        const merged = [];
        for (const e of EDITIONS) {
          for (const k of ((raw.editions[e] && raw.editions[e].keys) || [])) {
            merged.push(Object.assign({}, k, { origin: k.origin || e }));
          }
        }
        out.keys = normalizeKeys(merged);
        const seenS = new Set();
        for (const e of EDITIONS) {
          for (const s of ((raw.editions[e] && raw.editions[e].sessions) || [])) {
            if (s && s.token && !seenS.has(s.token)) { seenS.add(s.token); out.sessions.push(s); }
          }
        }
      }
    } else if (raw) {
      // v1 shape: single legacy panel -> 3106 edition + universal keys.
      out.editions['3106'] = normalizeEdition(raw);
      out.keys = normalizeKeys(raw.keys);
      out.sessions = Array.isArray(raw.sessions) ? raw.sessions : [];
    }
    out.telegram = {
      adminIds: Array.isArray(raw && raw.telegram && raw.telegram.adminIds) ? raw.telegram.adminIds.map(String) : []
    };
    out.updatedAt = (raw && raw.updatedAt) || nowIso();
    fs.writeFileSync(DB_FILE, JSON.stringify(out, null, 2));
    return out;
  } catch (e) {
    const d = defaultDb();
    try { fs.writeFileSync(DB_FILE, JSON.stringify(d, null, 2)); } catch (err) {}
    return d;
  }
}
let db = loadDb();
function saveDb() { db.updatedAt = nowIso(); fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }

// MARK: - HTTP helpers

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Payload too large'), { statusCode: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}
function normalizeKey(k) { return String(k || '').trim().toUpperCase().replace(/\s+/g, ''); }
function safeFileName(name) {
  let base = String(name || '').replace(/\\/g, '/').split('/').pop().trim();
  base = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-');
  return base || ('feature-' + Date.now() + '.3105');
}
function computeKeyStatus(k) {
  if (k.status === 'disabled') return 'disabled';
  if (k.expiresAt && new Date(k.expiresAt).getTime() <= Date.now()) return 'expired';
  if (!k.activatedAt) return 'unused';
  return 'active';
}
function publicKey(k) {
  return {
    key: k.key, status: computeKeyStatus(k), tier: k.tier === 'simple' ? 'simple' : 'pro', durationDays: k.durationDays,
    durationSeconds: durationSecondsFor(k), durationType: k.durationType || null,
    createdBy: k.createdBy || null, origin: k.origin || null,
    createdAt: k.createdAt, activatedAt: k.activatedAt || null, expiresAt: k.expiresAt || null,
    deviceId: k.deviceId || null, note: k.note || '',
    lastUsedAt: k.lastUsedAt || null,
    usage: (k.usage || []).slice(-100).reverse()
  };
}
function generateKey() {
  // Fully random license key: 4 random groups of 4 characters, no brand prefix.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = () => Array.from({ length: 4 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  return `${part()}-${part()}-${part()}-${part()}`;
}
function requireAdmin(req, res) {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const exp = adminTokens.get(token);
  if (!exp || exp < Date.now()) { sendJson(res, 401, { error: 'Admin login required.' }); return false; }
  return true;
}
function findFeature(ed, id) {
  for (const g of GAMES) for (const s of SECTIONS) {
    const list = ed.games[g].sections[s];
    const idx = list.findIndex((f) => f.id === id);
    if (idx >= 0) return { game: g, section: s, list, idx, feature: list[idx] };
  }
  return null;
}
// Resolves the requesting key's tier for the content API:
//   Simple key -> only the M-Bot (AimBot / "app") section is returned; Hologram, Mod Skin, Extras are locked (empty).
//   Pro key / legacy requests without key credentials -> all sections.
function resolveContentTier(req, url) {
  try {
    const token = String((req.headers && req.headers['x-license-token']) || '').trim();
    const keyHeader = String((req.headers && req.headers['x-license-key']) || '').trim();
    const auth = String((req.headers && req.headers['authorization']) || '');
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const qKey = (url && url.searchParams) ? String(url.searchParams.get('key') || '').trim() : '';
    let record = null;
    let device = '';
    if (token) {
      const session = db.sessions.find((s) => s.token === token);
      if (session) {
        record = db.keys.find((k) => k.key === session.key) || null;
        device = session.deviceId || '';
      } else {
        const rk = normalizeKey(token);
        if (rk) record = db.keys.find((k) => k.key === rk) || null;
      }
    }
    const bearerIsToken = bearer && db.sessions.some((s) => s.token === bearer);
    const rawKey = keyHeader || qKey || (bearer && !bearerIsToken ? bearer : '');
    if (!record && rawKey) {
      const nk = normalizeKey(rawKey);
      if (nk) record = db.keys.find((k) => k.key === nk) || null;
    }
    if (record && device && record.deviceId && record.deviceId !== device) return 'simple';
    return record && record.tier === 'simple' ? 'simple' : 'pro';
  } catch (e) {
    return 'pro';
  }
}
function publicContent(ed, tier) {
  const effectiveTier = tier === 'simple' ? 'simple' : 'pro';
  const out = { updatedAt: ed.updatedAt || db.updatedAt, tier: effectiveTier, games: {} };
  for (const g of GAMES) {
    const sections = {};
    for (const s of SECTIONS) {
      // Simple Key: M-Bot (AimBot / app) only; all Pro sections stay locked.
      if (effectiveTier === 'simple' && s !== 'app') { sections[s] = []; continue; }
      sections[s] = ed.games[g].sections[s]
        .filter((f) => f.enabled !== false && f.fileName)
        .map((f) => ({
          id: f.id, name: f.name, subtitle: f.subtitle || '', icon: f.icon || '',
          section: s, category: s, game: g, fileName: f.fileName, size: f.size || 0, updatedAt: f.updatedAt
        }));
    }
    out.games[g] = { title: ed.games[g].title, sections };
  }
  return out;
}
function baseURL(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost');
  return proto + '://' + host;
}
function featureStoredName(edition, id, rawName) {
  let name = String(rawName || '').trim() || 'feature.3105';
  const ext = /\.310[56]$/i.test(name) ? name.slice(name.lastIndexOf('.')) : '.3105';
  const stem = name.replace(/\.[^.]*$/, '');
  return safeFileName(edition + '-' + id + '-' + stem).replace(/\.310[56]$/i, '') + ext.toLowerCase();
}
function ipaStoredName(edition, game, rawName) {
  let name = safeFileName(decodeURIComponent(rawName || ('MRCY-' + edition + '-' + game + '.ipa')));
  if (!/\.ipa$/i.test(name)) name += '.ipa';
  return safeFileName(edition + '-' + game + '-' + name.replace(/^((3105|3106)-(normal|max)-)+/i, ''));
}
function syncSessionsForKey(record) {
  for (const s of db.sessions) if (s.key === record.key) s.expiresAt = record.expiresAt;
}
function findKey(rawKey) {
  const key = normalizeKey(decodeURIComponent(String(rawKey || '')));
  return db.keys.find((k) => k.key === key) || null;
}
function logKeyUsage(k, action, details, by) {
  if (!Array.isArray(k.usage)) k.usage = [];
  k.usage.push({ at: nowIso(), action, details: details || '', by: by || 'admin' });
  if (k.usage.length > 100) k.usage.splice(0, k.usage.length - 100);
}
function statsSnapshot(edition) {
  const ed = db.editions[edition];
  const keys = { total: db.keys.length, active: 0, unused: 0, expired: 0, disabled: 0, expiringSoon: 0 };
  const now = Date.now();
  for (const k of db.keys) {
    const st = computeKeyStatus(k);
    keys[st] = (keys[st] || 0) + 1;
    if (st === 'active' && k.expiresAt) {
      const left = new Date(k.expiresAt).getTime() - now;
      if (left > 0 && left <= 24 * 3600 * 1000) keys.expiringSoon++;
    }
  }
  let creditsAdded = 0, creditsSpent = 0, creditsRemaining = 0, activeResellers = 0, suspendedResellers = 0;
  for (const r of ed.resellers) {
    creditsRemaining += Number(r.credits) || 0;
    if ((r.status || 'active') === 'active') activeResellers++; else suspendedResellers++;
  }
  let keysByResellers = 0;
  for (const t of ed.transactions) {
    if (t.type === 'credit_add') creditsAdded += Math.max(0, Number(t.amount) || 0);
    if (t.type === 'key_generate') creditsSpent += Math.abs(Number(t.amount) || 0);
  }
  for (const k of db.keys) {
    if (k.createdBy && k.createdBy.type === 'reseller' && ed.resellers.some((r) => r.id === k.createdBy.id)) keysByResellers++;
  }
  const recentKeys = db.keys.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 5).map(publicKey);
  const recentActivity = db.activityLog.slice(0, 12);
  return {
    edition,
    keys,
    resellers: { total: ed.resellers.length, active: activeResellers, suspended: suspendedResellers },
    revenue: { creditsAdded, creditsSpent, creditsRemaining, keysByResellers, transactions: ed.transactions.length },
    recentKeys,
    recentActivity,
    updatedAt: nowIso()
  };
}

async function handle(req, res, url) {
  let pathname = url.pathname;
  const method = req.method;
  let edition = DEFAULT_EDITION;
  const em = /^\/e\/(3105|3106)(\/.*)?$/.exec(pathname);
  if (em) {
    edition = em[1];
    pathname = em[2] || '/';
  } else {
    const q = url.searchParams.get('edition');
    if (q === '3105' || q === '3106') edition = q;
  }
  const ed = db.editions[edition];
  const editionPrefix = '/e/' + edition;

// ------------------------- Clients & usage tracking (device activity) -------------------------
// Mirrors the usage log concept of the 3105 reference server: one record per
// key|device pair with model/iOS/game mode, sessions and accumulated time.
function usageStore() {
  if (!db.usage || typeof db.usage !== 'object') db.usage = {};
  return db.usage;
}
function usageClientIp(req) {
  const fwd = String((req && req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return fwd || (req && req.socket && req.socket.remoteAddress) || '';
}
function recordUsage(req, info) {
  const rawKey = String((info && info.key) || '').trim();
  const key = rawKey ? (normalizeKey(rawKey) || rawKey.toUpperCase()) : '';
  const device = String((info && (info.device || info.deviceId || info.hwid)) || '').trim();
  if (!key && !device) return null;
  const store = usageStore();
  const id = (key || 'UNKNOWN') + '|' + (device || 'unknown');
  const nowSec = Math.floor(Date.now() / 1000);
  let rec = store[id];
  if (!rec) {
    const ids = Object.keys(store);
    if (ids.length >= 3000) {
      ids.sort((a, b) => Number((store[a] && store[a].lastSeen) || 0) - Number((store[b] && store[b].lastSeen) || 0));
      for (const old of ids.slice(0, ids.length - 2999)) delete store[old];
    }
    rec = {
      id, key: key || 'UNKNOWN', device: device || 'unknown', ip: '',
      model: '', ios: '', gameMode: '', edition: '', firstSeen: nowSec, lastSeen: nowSec,
      totalSeconds: 0, sessions: 0, lastEvent: 'ping'
    };
    store[id] = rec;
  }
  const ip = usageClientIp(req);
  if (ip) rec.ip = ip;
  if (info.model) rec.model = String(info.model).slice(0, 60);
  if (info.ios) rec.ios = String(info.ios).slice(0, 40);
  const gm = info.gameMode || info.game_mode || info.game || '';
  if (gm) rec.gameMode = String(gm).slice(0, 30);
  if (info.edition) rec.edition = String(info.edition).slice(0, 10);
  const event = String(info.event || 'ping').slice(0, 20);
  if (event === 'activate' || event === 'login') rec.sessions = Number(rec.sessions || 0) + 1;
  else if (nowSec - Number(rec.lastSeen || 0) > 180) rec.sessions = Number(rec.sessions || 0) + 1;
  rec.lastSeen = nowSec;
  rec.totalSeconds = Number(rec.totalSeconds || 0) + Math.max(0, Math.min(120, parseInt(info.seconds, 10) || 0));
  rec.lastEvent = event;
  return rec;
}
function publicUsageList() {
  return Object.keys(usageStore()).map((k) => usageStore()[k]).filter((r) => r && typeof r === 'object')
    .sort((a, b) => Number(b.lastSeen || 0) - Number(a.lastSeen || 0));
}

// ------------------------- Public API -------------------------
  if (pathname === '/api/v1/health') {
    return sendJson(res, 200, { ok: true, service: 'mrcy-external-backend', edition, editions: EDITIONS, keySystem: 'universal', time: nowIso() });
  }

  if (pathname === '/api/v1/content' && method === 'GET') {
    return sendJson(res, 200, publicContent(ed, resolveContentTier(req, url)));
  }

  // Public remote config for the External app (managed from the Telegram Admin Board).
  if (pathname === '/api/v1/config' && method === 'GET') {
    const mt = activeMaintenance();
    return sendJson(res, 200, { ok: true, channelLink: boardChannelLink(), maintenance: mt });
  }

  // App usage ping: records device activity (key/token + device + optional model/iOS/game/seconds).
  if (pathname === '/api/v1/usage/ping' && method === 'POST') {
    const body = await readJson(req);
    const token = String(body.token || '');
    let device = String(body.deviceId || body.device || body.hwid || '').trim();
    let record = null;
    if (token) {
      const session = db.sessions.find((s) => s.token === token);
      if (session) {
        record = db.keys.find((k) => k.key === session.key) || null;
        if (!device) device = session.deviceId || '';
      }
    }
    const rawKey = normalizeKey(body.key || '');
    if (!record && rawKey) record = db.keys.find((k) => k.key === rawKey) || null;
    if (!record && !device) return sendJson(res, 400, { error: 'key or deviceId is required.' });
    if (!device && record) device = record.deviceId || '';
    const rec = recordUsage(req, {
      key: record ? record.key : rawKey,
      device,
      event: body.event || 'ping',
      edition,
      model: body.model || body.deviceModel || '',
      ios: body.ios || body.iosVersion || '',
      gameMode: body.gameMode || body.game_mode || body.mode || '',
      seconds: body.seconds || body.uptime || body.duration || 0
    });
    saveDb();
    return sendJson(res, 200, { ok: true, id: rec ? rec.id : '' });
  }

  if (pathname === '/api/v1/ipas' && method === 'GET') {
    const out = {};
    for (const g of GAMES) {
      const ipa = ed.ipas && ed.ipas[g];
      if (ipa && ipa.enabled !== false) {
        out[g] = { game: g, edition, version: ipa.version || '', notes: ipa.notes || '', fileName: ipa.fileName, size: ipa.size || 0, updatedAt: ipa.updatedAt, downloadUrl: `${editionPrefix}/download/ipa/${g}` };
      }
    }
    return sendJson(res, 200, { edition, ipas: out, updatedAt: ed.updatedAt || db.updatedAt });
  }

  if (pathname === '/api/v1/app-update' && method === 'GET') {
    const base = baseURL(req);
    const au = ed.appUpdate || {};
    let url = au.url || '';
    if (!url) {
      const ipa = ed.ipas && (ed.ipas.normal || ed.ipas.max);
      if (ipa) url = base + editionPrefix + '/download/ipa/' + (ed.ipas.normal ? 'normal' : 'max');
    }
    return sendJson(res, 200, {
      edition, enabled: !!au.enabled, version: au.version || '', build: Number(au.build) || 0,
      required: !!au.required, notes: au.notes || '', url, updatedAt: au.updatedAt || null
    });
  }

  if (pathname.startsWith('/download/ipa/') && method === 'GET') {
    const game = pathname.slice('/download/ipa/'.length).replace(/\/$/, '');
    if (!GAMES.includes(game)) return sendJson(res, 404, { error: 'IPA not available' });
    const ipa = ed.ipas && ed.ipas[game];
    if (!ipa || !ipa.fileName) return sendJson(res, 404, { error: 'IPA not available' });
    const target = path.join(FILES_DIR, safeFileName(ipa.fileName));
    if (!fs.existsSync(target)) return sendJson(res, 404, { error: 'IPA file missing' });
    const stat = fs.statSync(target);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${safeFileName(ipa.fileName)}"`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Disposition'
    };
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
        if (!m[1] && m[2]) { start = Math.max(0, stat.size - parseInt(m[2], 10)); end = stat.size - 1; }
        if (start > end || start >= stat.size) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'Access-Control-Allow-Origin': '*' });
          return res.end();
        }
        end = Math.min(end, stat.size - 1);
        res.writeHead(206, Object.assign({ 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 }, headers));
        fs.createReadStream(target, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(200, Object.assign({ 'Content-Length': stat.size }, headers));
    fs.createReadStream(target).pipe(res);
    return;
  }

  // ------------------------- Universal license activation / verification -------------------------
  if (pathname === '/api/v1/licenses/activate' && method === 'POST') {
    const mt = activeMaintenance();
    if (mt.enabled) return sendJson(res, 503, { error: mt.message, maintenance: true });
    const body = await readJson(req);
    const key = normalizeKey(body.key);
    const deviceId = String(body.deviceId || '').trim();
    if (!key) return sendJson(res, 400, { error: 'License key is required.' });
    const record = db.keys.find((k) => k.key === key);
    if (!record) return sendJson(res, 404, { error: 'Invalid license key.' });
    const status = computeKeyStatus(record);
    if (status === 'disabled') return sendJson(res, 403, { error: 'This license key has been disabled.' });
    if (status === 'expired') return sendJson(res, 403, { error: 'This license key has expired.' });
    if (record.deviceId && deviceId && record.deviceId !== deviceId) {
      return sendJson(res, 403, { error: 'This license key is already activated on another device.' });
    }
    if (!record.activatedAt) {
      record.activatedAt = nowIso();
      if (!record.expiresAt) record.expiresAt = new Date(Date.now() + durationSecondsFor(record) * 1000).toISOString();
      record.deviceId = deviceId || record.deviceId || '';
      record.origin = edition;
      logKeyUsage(record, 'activated', 'Activated on ' + edition + ' app' + (deviceId ? (' • device ' + deviceId.slice(0, 12)) : ''), 'app:' + edition);
      logActivity(edition, 'app:' + edition, 'key_activate', record.key, 'Device ' + (deviceId || 'unknown'));
    } else if (!record.deviceId && deviceId) {
      record.deviceId = deviceId;
    }
    record.lastUsedAt = nowIso();
    const token = crypto.randomBytes(24).toString('hex');
    db.sessions.push({ token, key: record.key, deviceId: record.deviceId || '', expiresAt: record.expiresAt, edition, createdAt: nowIso() });
    recordUsage(req, {
      key: record.key, device: record.deviceId || deviceId, event: 'activate', edition,
      model: body.model || body.deviceModel, ios: body.ios || body.iosVersion,
      gameMode: body.gameMode || body.game_mode || body.mode, seconds: body.seconds
    });
    db.sessions = db.sessions.filter((s) => new Date(s.expiresAt).getTime() > Date.now());
    saveDb();
    return sendJson(res, 200, { ok: true, edition, token, key: record.key, tier: record.tier === 'simple' ? 'simple' : 'pro', activatedAt: record.activatedAt, expiresAt: record.expiresAt, durationDays: record.durationDays, durationSeconds: durationSecondsFor(record), universal: true });
  }

  if (pathname === '/api/v1/licenses/verify' && method === 'POST') {
    const mt = activeMaintenance();
    if (mt.enabled) return sendJson(res, 503, { error: mt.message, maintenance: true });
    const body = await readJson(req);
    const token = String(body.token || '');
    const deviceId = String(body.deviceId || '').trim();
    const session = db.sessions.find((s) => s.token === token);
    if (!session) return sendJson(res, 401, { error: 'Session not found. Please activate again.' });
    const record = db.keys.find((k) => k.key === session.key);
    if (!record) return sendJson(res, 403, { error: 'License key no longer exists.' });
    const status = computeKeyStatus(record);
    if (status === 'disabled') return sendJson(res, 403, { error: 'This license key has been disabled.' });
    if (status === 'expired') return sendJson(res, 403, { error: 'This license key has expired.' });
    if (deviceId && record.deviceId && record.deviceId !== deviceId) {
      return sendJson(res, 403, { error: 'License key is bound to another device.' });
    }
    record.lastUsedAt = nowIso();
    recordUsage(req, {
      key: record.key, device: deviceId || record.deviceId || '', event: 'verify', edition,
      model: body.model || body.deviceModel, ios: body.ios || body.iosVersion,
      gameMode: body.gameMode || body.game_mode || body.mode, seconds: body.seconds
    });
    session.expiresAt = record.expiresAt;
    saveDb();
    return sendJson(res, 200, { ok: true, edition, key: record.key, tier: record.tier === 'simple' ? 'simple' : 'pro', activatedAt: record.activatedAt, expiresAt: record.expiresAt, durationDays: record.durationDays, durationSeconds: durationSecondsFor(record), universal: true });
  }

  // App Logout: ends the active key session for this device and clears the device binding.
  // Activation date/expiry are kept so the key can be re-activated later without losing time.
  if (pathname === '/api/v1/licenses/logout' && method === 'POST') {
    const body = await readJson(req);
    const token = String(body.token || '');
    const deviceId = String(body.deviceId || '').trim();
    const session = token ? db.sessions.find((s) => s.token === token) : null;
    const record = session ? db.keys.find((k) => k.key === session.key) : null;
    if (session && record) {
      db.sessions = db.sessions.filter((s) => s.key !== record.key);
      if (!deviceId || !record.deviceId || record.deviceId === deviceId) record.deviceId = null;
      record.lastUsedAt = nowIso();
      logKeyUsage(record, 'logout', 'Logged out from ' + edition + ' app' + (deviceId ? (' • device ' + deviceId.slice(0, 12)) : ''), 'app:' + edition);
      logActivity(edition, 'app:' + edition, 'key_logout', record.key, 'Logged out — active session cleared');
      recordUsage(req, { key: record.key, device: deviceId || record.deviceId || '', event: 'logout', edition });
      saveDb();
    }
    return sendJson(res, 200, { ok: true, edition, loggedOut: !!(session && record) });
  }

  // ------------------------- Reseller dashboard API (per edition) -------------------------
  if (pathname === '/api/reseller/login' && method === 'POST') {
    const body = await readJson(req);
    const username = String(body.username || '').trim().toLowerCase();
    const pw = String(body.password || '');
    const r = ed.resellers.find((x) => String(x.username).toLowerCase() === username);
    if (!r || !verifyPassword(pw, r.salt, r.passwordHash)) return sendJson(res, 401, { error: 'Invalid username or password.' });
    if ((r.status || 'active') !== 'active') return sendJson(res, 403, { error: 'Your reseller account is disabled.' });
    const token = crypto.randomBytes(24).toString('hex');
    resellerTokens.set(token, { id: r.id, edition, exp: Date.now() + 12 * 3600 * 1000 });
    logActivity(edition, 'reseller:@' + r.username, 'reseller_login', r.username, 'Reseller logged in');
    saveDb();
    return sendJson(res, 200, { ok: true, edition, token, reseller: publicReseller(r), pricing: ed.pricing });
  }

  if (pathname.startsWith('/api/reseller/')) {
    const auth = req.headers['authorization'] || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const session = resellerTokens.get(token);
    if (!session || session.exp < Date.now() || session.edition !== edition) return sendJson(res, 401, { error: 'Reseller login required.' });
    const r = ed.resellers.find((x) => x.id === session.id);
    if (!r) return sendJson(res, 401, { error: 'Account not found.' });
    if ((r.status || 'active') !== 'active') return sendJson(res, 403, { error: 'Your reseller account is disabled.' });

    if (pathname === '/api/reseller/me' && method === 'GET') {
      return sendJson(res, 200, { edition, reseller: publicReseller(r), pricing: ed.pricing });
    }
    if (pathname === '/api/reseller/keys' && method === 'GET') {
      const keys = db.keys.filter((k) => k.createdBy && k.createdBy.type === 'reseller' && k.createdBy.id === r.id).slice().reverse().map(publicKey);
      return sendJson(res, 200, { keys, universal: true });
    }
    if (pathname === '/api/reseller/keys' && method === 'POST') {
      const body = await readJson(req);
      const durationType = String(body.durationType || '').toLowerCase();
      const allowed = Array.isArray(r.allowedDurations) ? r.allowedDurations : [];
      if (!DURATION_MS[durationType] && !(body.customDays > 0)) return sendJson(res, 400, { error: 'Choose a valid key duration.' });
      if (DURATION_MS[durationType] && !allowed.includes(durationType)) return sendJson(res, 403, { error: 'This key type is not enabled for your account.' });
      const batchLimit = Math.max(1, Number(r.batchLimit) || 10);
      const count = Math.min(batchLimit, Math.max(1, parseInt(body.count || 1, 10) || 1));
      const generatedTotal = db.keys.filter((k) => k.createdBy && k.createdBy.type === 'reseller' && k.createdBy.id === r.id).length;
      if (Number(r.maxKeys) > 0 && generatedTotal + count > Number(r.maxKeys)) {
        return sendJson(res, 403, { error: 'Key generation limit reached (' + r.maxKeys + ' keys max, ' + generatedTotal + ' already generated).' });
      }
      const unitPrice = DURATION_MS[durationType] ? Math.max(0, Number(ed.pricing[durationType]) || 0) : Math.max(1, Math.ceil((Number(body.customDays) || 1) * ((Number(ed.pricing.monthly) || 0) / 30)));
      const total = unitPrice * count;
      if ((r.credits || 0) < total) return sendJson(res, 402, { error: 'Not enough credits. Need ' + total + ', available ' + (r.credits || 0) + '.' });
      r.credits = (r.credits || 0) - total;
      r.usedCredits = (r.usedCredits || 0) + total;
      r.keysGenerated = (r.keysGenerated || 0) + count;
      const created = [];
      for (let i = 0; i < count; i++) {
        let key = generateKey();
        while (db.keys.some((k) => k.key === key)) key = generateKey();
        const days = DURATION_MS[durationType] ? DURATION_DAYS[durationType] : (Number(body.customDays) || 1);
        const rec = {
          key, status: 'active', durationType: DURATION_MS[durationType] ? durationType : null,
          durationDays: days, durationSeconds: days * 86400, edition, origin: edition, tier: 'pro',
          note: String(body.note || '').slice(0, 80), createdAt: nowIso(), activatedAt: null, expiresAt: null, deviceId: null,
          createdBy: { type: 'reseller', id: r.id, name: r.name || r.username }, usage: []
        };
        logKeyUsage(rec, 'created', 'Generated by reseller @' + r.username + ' (' + edition + ' panel)', 'reseller:' + r.username);
        db.keys.push(rec);
        created.push(publicKey(rec));
      }
      recordTx(ed, r.id, 'key_generate', -total, r.credits, count + ' x ' + (durationType || body.customDays + 'd') + ' key(s) generated', 'reseller:' + r.username);
      logActivity(edition, 'reseller:@' + r.username, 'key_generate', count + ' key(s)', 'Duration ' + (durationType || body.customDays + ' days') + ' • -' + total + ' credits');
      saveDb();
      return sendJson(res, 200, { ok: true, universal: true, keys: created, credits: r.credits, pricing: ed.pricing });
    }
    if (pathname === '/api/reseller/transactions' && method === 'GET') {
      const list = ed.transactions.filter((t) => t.resellerId === r.id).slice(0, 200);
      return sendJson(res, 200, { transactions: list });
    }
    if (pathname === '/api/reseller/password' && method === 'POST') {
      const body = await readJson(req);
      if (!verifyPassword(String(body.current || ''), r.salt, r.passwordHash)) return sendJson(res, 403, { error: 'Current password is wrong.' });
      const next = String(body.next || '');
      if (next.length < 6) return sendJson(res, 400, { error: 'New password must be at least 6 characters.' });
      const h = hashPassword(next);
      r.salt = h.salt; r.passwordHash = h.hash;
      logActivity(edition, 'reseller:@' + r.username, 'reseller_password', r.username, 'Reseller changed own password');
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  // ------------------------- Admin login (global) -------------------------
  if (pathname === '/api/admin/login' && method === 'POST') {
    const body = await readJson(req);
    if (String(body.password || '') !== ADMIN_PASSWORD) return sendJson(res, 401, { error: 'Wrong admin password.' });
    const token = crypto.randomBytes(20).toString('hex');
    adminTokens.set(token, Date.now() + 12 * 3600 * 1000);
    return sendJson(res, 200, { ok: true, token });
  }

  // ------------------------- Admin API (edition scoped + universal keys) -------------------------
  if (pathname.startsWith('/api/admin/')) {
    if (!requireAdmin(req, res)) return;

    // ---- Stats / analytics ----
    if (pathname === '/api/admin/stats' && method === 'GET') {
      return sendJson(res, 200, statsSnapshot(edition));
    }

    // ---- Activity log ----
    if (pathname === '/api/admin/activity' && method === 'GET') {
      const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get('limit') || '200', 10) || 200));
      const scope = url.searchParams.get('scope') || 'all';
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      let list = db.activityLog.slice();
      if (scope === 'panel') list = list.filter((a) => a.edition === edition || a.edition === 'global');
      if (q) list = list.filter((a) => (a.actor + ' ' + a.action + ' ' + a.target + ' ' + a.details + ' ' + a.edition).toLowerCase().includes(q));
      return sendJson(res, 200, { edition, total: db.activityLog.length, activity: list.slice(0, limit) });
    }

    // ---- Universal license keys ----
    if (pathname === '/api/admin/keys' && method === 'GET') {
      return sendJson(res, 200, { edition, universal: true, keys: db.keys.slice().reverse().map(publicKey) });
    }
    if (pathname === '/api/admin/keys' && method === 'POST') {
      const body = await readJson(req);
      const count = Math.min(100, Math.max(1, parseInt(body.count || 1, 10) || 1));
      const dtype = DURATION_MS[String(body.durationType || '').toLowerCase()] ? String(body.durationType).toLowerCase() : null;
      const days = dtype ? DURATION_DAYS[dtype] : Math.min(3650, Math.max(1, parseInt(body.durationDays || 30, 10) || 30));
      const note = String(body.note || '').slice(0, 80);
      const created = [];
      const keyTier = String(body.tier || '').toLowerCase() === 'simple' ? 'simple' : 'pro';
      for (let i = 0; i < count; i++) {
        let key = generateKey();
        while (db.keys.some((k) => k.key === key)) key = generateKey();
        const rec = {
          key, status: 'active', durationDays: days, durationType: dtype, tier: keyTier,
          durationSeconds: dtype ? DURATION_MS[dtype] / 1000 : days * 86400,
          edition, origin: edition, note, createdAt: nowIso(), activatedAt: null, expiresAt: null, deviceId: null,
          createdBy: { type: 'admin', id: 'admin', name: 'Admin' }, usage: []
        };
        logKeyUsage(rec, 'created', 'Generated from ' + edition + ' admin panel (universal key)', 'admin');
        db.keys.push(rec);
        created.push(publicKey(rec));
      }
      logActivity(edition, 'admin', 'key_generate', count + ' key(s)', (dtype || days + ' days') + ' • universal');
      saveDb();
      return sendJson(res, 200, { ok: true, edition, universal: true, keys: created });
    }
    let km = /^\/api\/admin\/keys\/([^/]+)\/(disable|enable|reset|extend|reduce|history)$/.exec(pathname);
    if (km && method === 'POST' && km[2] === 'history') {
      const record = findKey(km[1]);
      if (!record) return sendJson(res, 404, { error: 'Key not found.' });
      const sessions = db.sessions.filter((s) => s.key === record.key).map((s) => ({ edition: s.edition, deviceId: s.deviceId, createdAt: s.createdAt, expiresAt: s.expiresAt }));
      return sendJson(res, 200, { edition, universal: true, key: publicKey(record), sessions });
    }
    if (km && method === 'POST') {
      const record = findKey(km[1]);
      if (!record) return sendJson(res, 404, { error: 'Key not found.' });
      const action = km[2];
      if (action === 'disable') {
        record.status = 'disabled';
        logKeyUsage(record, 'disabled', 'Disabled from ' + edition + ' admin panel', 'admin');
        logActivity(edition, 'admin', 'key_disable', record.key, 'Universal key disabled');
      } else if (action === 'enable') {
        record.status = 'active';
        logKeyUsage(record, 'enabled', 'Enabled from ' + edition + ' admin panel', 'admin');
        logActivity(edition, 'admin', 'key_enable', record.key, 'Universal key enabled');
      } else if (action === 'reset') {
        record.activatedAt = null; record.expiresAt = null; record.deviceId = null; record.lastUsedAt = null;
        db.sessions = db.sessions.filter((s) => s.key !== record.key);
        logKeyUsage(record, 'reset', 'Activation reset (device binding + expiry cleared)', 'admin');
        logActivity(edition, 'admin', 'key_reset', record.key, 'Device binding and expiry cleared');
      } else if (action === 'extend' || action === 'reduce') {
        const body = await readJson(req);
        const unit = String(body.unit || 'days').toLowerCase();
        const unitSec = unit === 'seconds' ? 1 : unit === 'minutes' ? 60 : unit === 'hours' ? 3600 : unit === 'weeks' ? 7 * 86400 : unit === 'months' ? 30 * 86400 : 86400;
        let amount = Math.abs(Number(body.amount) || 0);
        if (!amount) return sendJson(res, 400, { error: 'Enter a valid amount.' });
        const delta = (action === 'reduce' ? -1 : 1) * amount * unitSec;
        if (record.activatedAt || record.expiresAt) {
          if (!record.expiresAt) record.expiresAt = new Date(Date.now() + durationSecondsFor(record) * 1000).toISOString();
          const current = new Date(record.expiresAt).getTime();
          let next = current + delta * 1000;
          if (action === 'reduce' && next <= Date.now()) next = Date.now() + 1000; // reduce below now = expired
          record.expiresAt = new Date(Math.max(Date.now() + 1000, next)).toISOString();
          syncSessionsForKey(record);
          const label = (action === 'extend' ? 'Extended' : 'Reduced') + ' by ' + amount + ' ' + unit + ' → new expiry ' + record.expiresAt.slice(0, 19).replace('T', ' ');
          logKeyUsage(record, action === 'extend' ? 'extended' : 'reduced', label, 'admin');
          logActivity(edition, 'admin', 'key_' + action, record.key, label);
        } else {
          const totalSec = durationSecondsFor(record) + delta;
          if (totalSec < 60) return sendJson(res, 400, { error: 'Duration cannot be reduced below 1 minute.' });
          applyDuration(record, totalSec);
          const label = (action === 'extend' ? 'Extended' : 'Reduced') + ' by ' + amount + ' ' + unit + ' → duration now ' + record.durationDays + ' day(s)';
          logKeyUsage(record, action === 'extend' ? 'extended' : 'reduced', label + ' (before activation)', 'admin');
          logActivity(edition, 'admin', 'key_' + action, record.key, label);
        }
      }
      saveDb();
      return sendJson(res, 200, { ok: true, edition, universal: true, key: publicKey(record) });
    }
    km = /^\/api\/admin\/keys\/([^/]+)\/expiry$/.exec(pathname);
    if (km && method === 'POST') {
      const record = findKey(km[1]);
      if (!record) return sendJson(res, 404, { error: 'Key not found.' });
      const body = await readJson(req);
      let nextIso = null;
      if (body.expiresAt) {
        const t = new Date(body.expiresAt).getTime();
        if (Number.isNaN(t)) return sendJson(res, 400, { error: 'Invalid expiry date/time.' });
        nextIso = new Date(t).toISOString();
      } else if (body.secondsFromNow != null) {
        nextIso = new Date(Date.now() + Number(body.secondsFromNow) * 1000).toISOString();
      } else if (body.minutesFromNow != null) {
        nextIso = new Date(Date.now() + Number(body.minutesFromNow) * 60000).toISOString();
      } else if (body.daysFromNow != null) {
        nextIso = new Date(Date.now() + Number(body.daysFromNow) * 86400000).toISOString();
      }
      if (!nextIso) return sendJson(res, 400, { error: 'Provide expiresAt or secondsFromNow.' });
      record.expiresAt = nextIso;
      syncSessionsForKey(record);
      logKeyUsage(record, 'expiry_changed', 'Expiry set to ' + nextIso.slice(0, 19).replace('T', ' '), 'admin');
      logActivity(edition, 'admin', 'key_expiry', record.key, 'Expiry changed to ' + nextIso);
      saveDb();
      return sendJson(res, 200, { ok: true, edition, universal: true, key: publicKey(record) });
    }
    km = /^\/api\/admin\/keys\/([^/]+)$/.exec(pathname);
    if (km && method === 'DELETE') {
      const record = findKey(km[1]);
      if (!record) return sendJson(res, 404, { error: 'Key not found.' });
      db.keys = db.keys.filter((k) => k.key !== record.key);
      db.sessions = db.sessions.filter((s) => s.key !== record.key);
      logActivity(edition, 'admin', 'key_delete', record.key, 'Universal key deleted');
      saveDb();
      return sendJson(res, 200, { ok: true, edition });
    }

    // ---- Reseller management ----
    if (pathname === '/api/admin/resellers' && method === 'GET') {
      return sendJson(res, 200, { edition, resellers: ed.resellers.map(publicReseller), pricing: ed.pricing });
    }
    if (pathname === '/api/admin/resellers' && method === 'POST') {
      const body = await readJson(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!/^[a-z0-9_.-]{3,32}$/.test(username)) return sendJson(res, 400, { error: 'Username must be 3-32 chars (a-z, 0-9, . _ -).' });
      if (ed.resellers.some((r) => String(r.username).toLowerCase() === username)) return sendJson(res, 400, { error: 'Username already exists.' });
      if (password.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
      const allowed = Array.isArray(body.allowedDurations) ? body.allowedDurations.filter((d) => DURATION_MS[d]) : ['hourly'];
      const credits = Math.max(0, Math.floor(Number(body.credits) || 0));
      const h = hashPassword(password);
      const r = {
        id: newId('rs'), username, name: String(body.name || username).slice(0, 60), salt: h.salt, passwordHash: h.hash,
        credits, usedCredits: 0, allowedDurations: allowed.length ? allowed : ['hourly'],
        batchLimit: Math.min(100, Math.max(1, parseInt(body.batchLimit || 10, 10) || 10)),
        maxKeys: Math.max(0, parseInt(body.maxKeys || 0, 10) || 0),
        status: 'active', note: String(body.note || '').slice(0, 120), createdAt: nowIso(), keysGenerated: 0, edition
      };
      ed.resellers.push(r);
      if (credits > 0) recordTx(ed, r.id, 'credit_add', credits, credits, 'Initial credits', 'admin');
      logActivity(edition, 'admin', 'reseller_create', r.username, 'Created reseller • ' + credits + ' credits • maxKeys ' + r.maxKeys);
      saveDb();
      return sendJson(res, 200, { ok: true, edition, reseller: publicReseller(r) });
    }
    let rm = /^\/api\/admin\/resellers\/([^/]+)\/activity$/.exec(pathname);
    if (rm && method === 'GET') {
      const r = ed.resellers.find((x) => x.id === rm[1]);
      if (!r) return sendJson(res, 404, { error: 'Reseller not found.' });
      const keys = db.keys.filter((k) => k.createdBy && k.createdBy.type === 'reseller' && k.createdBy.id === r.id).slice().reverse().map(publicKey);
      const transactions = ed.transactions.filter((t) => t.resellerId === r.id).slice(0, 300);
      const uname = '@' + String(r.username).toLowerCase();
      const log = db.activityLog.filter((a) => String(a.actor).toLowerCase().includes(uname) || (a.edition === edition && String(a.target).toLowerCase().includes(r.username.toLowerCase()))).slice(0, 200);
      return sendJson(res, 200, { edition, reseller: publicReseller(r), keys, transactions, log });
    }
    rm = /^\/api\/admin\/resellers\/([^/]+)$/.exec(pathname);
    if (rm && method === 'PUT') {
      const r = ed.resellers.find((x) => x.id === rm[1]);
      if (!r) return sendJson(res, 404, { error: 'Reseller not found.' });
      const body = await readJson(req);
      const changes = [];
      if (typeof body.username === 'string' && body.username.trim()) {
        const nextUser = body.username.trim().toLowerCase();
        if (!/^[a-z0-9_.-]{3,32}$/.test(nextUser)) return sendJson(res, 400, { error: 'Username must be 3-32 chars (a-z, 0-9, . _ -).' });
        if (ed.resellers.some((x) => x.id !== r.id && String(x.username).toLowerCase() === nextUser)) return sendJson(res, 400, { error: 'Username already exists.' });
        if (nextUser !== r.username) { changes.push('username ' + r.username + ' → ' + nextUser); r.username = nextUser; }
      }
      if (typeof body.name === 'string' && body.name.trim()) { r.name = body.name.trim().slice(0, 60); changes.push('name'); }
      if (body.status === 'active' || body.status === 'disabled') { r.status = body.status; changes.push('status ' + body.status); }
      if (Array.isArray(body.allowedDurations)) { r.allowedDurations = body.allowedDurations.filter((d) => DURATION_MS[d]); changes.push('durations ' + r.allowedDurations.join(',')); }
      if (body.batchLimit != null) { r.batchLimit = Math.min(100, Math.max(1, parseInt(body.batchLimit, 10) || 10)); changes.push('batchLimit ' + r.batchLimit); }
      if (body.maxKeys != null) { r.maxKeys = Math.max(0, parseInt(body.maxKeys, 10) || 0); changes.push('maxKeys ' + r.maxKeys); }
      if (typeof body.note === 'string') { r.note = body.note.slice(0, 120); changes.push('note'); }
      if (typeof body.password === 'string' && body.password.length >= 6) { const h = hashPassword(body.password); r.salt = h.salt; r.passwordHash = h.hash; changes.push('password reset'); }
      logActivity(edition, 'admin', 'reseller_update', r.username, changes.join(', ') || 'details updated');
      saveDb();
      return sendJson(res, 200, { ok: true, reseller: publicReseller(r) });
    }
    if (rm && method === 'DELETE') {
      const idx = ed.resellers.findIndex((x) => x.id === rm[1]);
      if (idx < 0) return sendJson(res, 404, { error: 'Reseller not found.' });
      const removed = ed.resellers[idx];
      ed.resellers.splice(idx, 1);
      for (const [tk, s] of resellerTokens) if (s.id === rm[1] && s.edition === edition) resellerTokens.delete(tk);
      logActivity(edition, 'admin', 'reseller_delete', removed.username, 'Reseller deleted (generated keys stay valid)');
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    rm = /^\/api\/admin\/resellers\/([^/]+)\/credits$/.exec(pathname);
    if (rm && method === 'POST') {
      const r = ed.resellers.find((x) => x.id === rm[1]);
      if (!r) return sendJson(res, 404, { error: 'Reseller not found.' });
      const body = await readJson(req);
      const amount = Math.trunc(Number(body.amount));
      if (!amount || Number.isNaN(amount)) return sendJson(res, 400, { error: 'Enter a valid credit amount (+ to add, - to remove).' });
      if ((r.credits || 0) + amount < 0) return sendJson(res, 400, { error: 'Not enough credits to remove.' });
      r.credits = (r.credits || 0) + amount;
      recordTx(ed, r.id, amount > 0 ? 'credit_add' : 'credit_remove', amount, r.credits, String(body.note || '').slice(0, 120), 'admin');
      logActivity(edition, 'admin', amount > 0 ? 'reseller_credit_add' : 'reseller_credit_remove', r.username, (amount > 0 ? '+' : '') + amount + ' credits • balance ' + r.credits + (body.note ? ' • ' + body.note : ''));
      saveDb();
      return sendJson(res, 200, { ok: true, reseller: publicReseller(r) });
    }
    if (pathname === '/api/admin/pricing' && method === 'GET') return sendJson(res, 200, { edition, pricing: ed.pricing });
    if (pathname === '/api/admin/pricing' && method === 'PUT') {
      const body = await readJson(req);
      for (const t of ['hourly', 'weekly', 'monthly']) {
        if (body[t] != null) {
          const v = Math.max(0, Math.floor(Number(body[t]) || 0));
          ed.pricing[t] = v;
        }
      }
      logActivity(edition, 'admin', 'pricing_update', edition, 'hourly ' + ed.pricing.hourly + ' • weekly ' + ed.pricing.weekly + ' • monthly ' + ed.pricing.monthly);
      saveDb();
      return sendJson(res, 200, { ok: true, pricing: ed.pricing });
    }
    if (pathname === '/api/admin/transactions' && method === 'GET') {
      return sendJson(res, 200, { edition, transactions: ed.transactions.slice(0, 300) });
    }

    // ---- Content manager ----
    if (pathname === '/api/admin/usage' && method === 'GET') {
      return sendJson(res, 200, { usage: publicUsageList() });
    }
    if (pathname === '/api/admin/content' && method === 'GET') {
      return sendJson(res, 200, { edition, games: ed.games, sections: SECTIONS, ipas: ed.ipas || {} });
    }
    if (pathname === '/api/admin/content/feature' && method === 'POST') {
      const body = await readJson(req);
      const game = String(body.game || '');
      const section = String(body.section || '');
      if (!GAMES.includes(game) || !SECTIONS.includes(section)) return sendJson(res, 400, { error: 'Invalid game or section.' });
      const name = String(body.name || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Feature name is required.' });
      const id = 'f_' + crypto.randomBytes(6).toString('hex');
      let fileName = body.fileName ? featureStoredName(edition, id, body.fileName) : '';
      let size = 0;
      if (body.fileBase64) {
        const buf = Buffer.from(String(body.fileBase64), 'base64');
        if (!fileName) fileName = featureStoredName(edition, id, name + '.3105');
        fs.writeFileSync(path.join(FILES_DIR, fileName), buf);
        size = buf.length;
      }
      if (!fileName) return sendJson(res, 400, { error: 'Please upload a feature file.' });
      const feature = {
        id, name, subtitle: String(body.subtitle || ''), icon: String(body.icon || ''),
        fileName, size, enabled: body.enabled !== false, updatedAt: nowIso()
      };
      ed.games[game].sections[section].push(feature);
      ed.updatedAt = nowIso();
      logActivity(edition, 'admin', 'feature_add', name, game + '/' + section + ' • ' + fileName);
      saveDb();
      return sendJson(res, 200, { ok: true, edition, feature, game, section });
    }
    let m = /^\/api\/admin\/content\/feature\/([^/]+)$/.exec(pathname);
    if (m && method === 'PUT') {
      const body = await readJson(req);
      const found = findFeature(ed, decodeURIComponent(m[1]));
      if (!found) return sendJson(res, 404, { error: 'Feature not found.' });
      const f = found.feature;
      if (typeof body.name === 'string' && body.name.trim()) f.name = body.name.trim();
      if (typeof body.subtitle === 'string') f.subtitle = body.subtitle;
      if (typeof body.icon === 'string') f.icon = body.icon;
      if (typeof body.enabled === 'boolean') f.enabled = body.enabled;
      if (body.fileBase64) {
        const fileName = featureStoredName(edition, f.id, body.fileName || f.fileName || (f.name + '.3105'));
        const buf = Buffer.from(String(body.fileBase64), 'base64');
        fs.writeFileSync(path.join(FILES_DIR, fileName), buf);
        f.fileName = fileName;
        f.size = buf.length;
      }
      f.updatedAt = nowIso();
      ed.updatedAt = nowIso();
      logActivity(edition, 'admin', 'feature_update', f.name, found.game + '/' + found.section + (typeof body.enabled === 'boolean' ? (' • ' + (body.enabled ? 'VISIBLE' : 'HIDDEN')) : ''));
      saveDb();
      return sendJson(res, 200, { ok: true, edition, feature: f, game: found.game, section: found.section });
    }
    if (m && method === 'DELETE') {
      const found = findFeature(ed, decodeURIComponent(m[1]));
      if (!found) return sendJson(res, 404, { error: 'Feature not found.' });
      const removed = found.list.splice(found.idx, 1)[0];
      ed.updatedAt = nowIso();
      logActivity(edition, 'admin', 'feature_delete', removed && removed.name || m[1], found.game + '/' + found.section);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    // ---- IPAs + app update ----
    if (pathname === '/api/admin/ipas' && method === 'GET') {
      return sendJson(res, 200, { edition, ipas: ed.ipas || {} });
    }
    if (pathname === '/api/admin/app-update' && method === 'GET') {
      return sendJson(res, 200, { edition, appUpdate: ed.appUpdate || {} });
    }
    if (pathname === '/api/admin/app-update' && method === 'PUT') {
      const body = await readJson(req);
      ed.appUpdate = {
        enabled: !!body.enabled,
        version: String(body.version || '').slice(0, 20),
        build: Math.max(0, parseInt(body.build || 0, 10) || 0),
        required: !!body.required,
        notes: String(body.notes || '').slice(0, 300),
        url: String(body.url || '').slice(0, 400),
        updatedAt: nowIso()
      };
      logActivity(edition, 'admin', 'app_update_save', edition, 'v' + ed.appUpdate.version + ' build ' + ed.appUpdate.build + (ed.appUpdate.enabled ? ' • enabled' : ' • disabled'));
      saveDb();
      return sendJson(res, 200, { ok: true, edition, appUpdate: ed.appUpdate });
    }
    let im = /^\/api\/admin\/ipas\/(normal|max)$/.exec(pathname);
    if (im && method === 'POST') {
      const game = im[1];
      const version = String(url.searchParams.get('version') || '').slice(0, 30);
      const notes = String(url.searchParams.get('notes') || '').slice(0, 300);
      const fileName = ipaStoredName(edition, game, url.searchParams.get('filename') || ('MRCY-' + game + '.ipa'));
      const finalPath = path.join(FILES_DIR, fileName);
      const tmp = finalPath + '.part';
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(tmp);
        req.on('error', reject);
        ws.on('error', reject);
        ws.on('finish', resolve);
        req.pipe(ws);
      });
      fs.renameSync(tmp, finalPath);
      const stat = fs.statSync(finalPath);
      ed.ipas[game] = { game, fileName, version, notes, size: stat.size, enabled: true, updatedAt: nowIso() };
      logActivity(edition, 'admin', 'ipa_upload', edition + '/' + game, fileName + ' • v' + version + ' • ' + (stat.size / 1048576).toFixed(1) + ' MB');
      saveDb();
      return sendJson(res, 200, { ok: true, edition, ipa: ed.ipas[game] });
    }
    if (im && method === 'DELETE') {
      ed.ipas[im[1]] = null;
      logActivity(edition, 'admin', 'ipa_delete', edition + '/' + im[1], 'IPA removed from panel');
      saveDb();
      return sendJson(res, 200, { ok: true, edition });
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  // ------------------------- Static / public files -------------------------
  if (pathname.startsWith('/files/') && method === 'GET') {
    const name = safeFileName(decodeURIComponent(pathname.slice('/files/'.length)));
    const target = path.join(FILES_DIR, name);
    if (!fs.existsSync(target)) return sendJson(res, 404, { error: 'File not found' });
    const stat = fs.statSync(target);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    fs.createReadStream(target).pipe(res);
    return;
  }

  if (method === 'GET' && (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin.html')) {
    const page = fs.readFileSync(path.join(PUBLIC_DIR, 'admin.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': page.length, 'Cache-Control': 'no-store' });
    res.end(page);
    return;
  }
  if (method === 'GET' && (pathname === '/reseller' || pathname === '/reseller/' || pathname === '/reseller.html')) {
    const page = fs.readFileSync(path.join(PUBLIC_DIR, 'reseller.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': page.length, 'Cache-Control': 'no-store' });
    res.end(page);
    return;
  }
  if (method === 'GET' && (pathname === '/' || pathname === '/download' || pathname === '/index.html')) {
    const section = (editionKey) => {
      const ep = db.editions[editionKey];
      const cards = GAMES.map((g) => {
        const ipa = ep.ipas && ep.ipas[g];
        const title = g === 'normal' ? 'FREE FIRE NORMAL' : 'FREE FIRE MAX';
        if (!ipa || ipa.enabled === false) {
          return `<div class="card"><h2>${title}</h2><p class="muted">No IPA uploaded yet in the ${esc(EDITION_LABELS[editionKey])} panel.</p></div>`;
        }
        const mb = ((ipa.size || 0) / 1048576).toFixed(1);
        return `<div class="card"><h2>${title}</h2><p>Version <b>${esc(ipa.version || '-')}</b> &nbsp;•&nbsp; ${mb} MB</p><p class="muted">${esc(ipa.notes || '')}</p><a class="btn" href="/e/${editionKey}/download/ipa/${g}">DOWNLOAD IPA</a></div>`;
      }).join('');
      return `<section class="panel"><div class="panelhead"><span class="tag">${esc(EDITION_LABELS[editionKey])}</span><h3>${esc(EDITION_LABELS[editionKey])}</h3><p class="muted">${esc(EDITION_HINTS[editionKey])}</p></div>${cards}</section>`;
    };
    const rows = section('3105') + section('3106');
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MRCY External — IPA Downloads</title><style>body{margin:0;font-family:Segoe UI,Arial,sans-serif;background:radial-gradient(600px 300px at 50% -10%,rgba(255,40,40,.35),transparent 70%),#070203;color:#fff;min-height:100vh}.wrap{max-width:720px;margin:0 auto;padding:40px 18px}h1{text-align:center;font-size:34px;letter-spacing:3px;margin:0;background:linear-gradient(180deg,#fff,#ff8a8a 60%,#ff2b2b);-webkit-background-clip:text;background-clip:text;color:transparent}.sub{text-align:center;color:#ff6b6b;font-weight:800;letter-spacing:4px;font-size:12px;margin:8px 0 28px}.panel{margin-bottom:26px}.panelhead{text-align:center;margin-bottom:12px}.panelhead h3{margin:6px 0 4px;font-size:18px;letter-spacing:2px;color:#ffd7d7}.tag{display:inline-block;font-size:10px;font-weight:900;letter-spacing:2px;padding:4px 12px;border-radius:999px;border:1px solid rgba(255,80,80,.5);color:#ff9c9c;background:rgba(255,60,60,.15)}.card{background:#150708;border:1px solid rgba(255,70,70,.35);border-radius:18px;padding:20px;margin-bottom:16px;box-shadow:0 12px 28px rgba(0,0,0,.5)}h2{margin:0 0 8px;color:#ff5c5c;font-size:16px;letter-spacing:2px}.muted{color:#b9a3a3;font-size:13px}.btn{display:inline-block;margin-top:10px;padding:12px 22px;border-radius:12px;background:linear-gradient(135deg,#ff2b2b,#a3080f);color:#fff;font-weight:800;text-decoration:none;letter-spacing:.5px}</style></head><body><div class="wrap"><h1>MRCY EXTERNAL</h1><div class="sub">OFFICIAL IPA DOWNLOADS</div>${rows}<p class="sub" style="margin-top:22px">DUAL PURPOSE • PLAY SMOOTH • STAY SAFE</p></div></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }
  return sendJson(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
      });
      return res.end();
    }
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    await handle(req, res, url);
  } catch (err) {
    if (!res.headersSent) sendJson(res, err.statusCode || 500, { error: err.message || 'Server error' });
    else res.end();
  }
});
server.listen(PORT, () => {
  console.log(`MRCY External backend running: http://localhost:${PORT}`);
  console.log(`Admin dashboard: http://localhost:${PORT}/admin  (password: ${ADMIN_PASSWORD})`);
  console.log('Panels: /e/3105/... (IPA 3105) and /e/3106/... (IPA 3106) • Universal key system active');
});

// Telegram Admin Bot — full admin control through Telegram (token from env/.env).
try {
  require('./telegram').start({
    getDb: () => db,
    saveDb,
    nowIso,
    newId,
    esc,
    normalizeKey,
    generateKey,
    computeKeyStatus,
    publicKey,
    durationSecondsFor,
    DURATION_MS,
    DURATION_DAYS,
    EDITIONS,
    GAMES,
    SECTIONS,
    logActivity,
    logKeyUsage,
    syncSessionsForKey,
    statsSnapshot,
    featureStoredName,
    ipaStoredName,
    safeFileName,
    recordTx,
    FILES_DIR,
    adminPassword: ADMIN_PASSWORD
  });
} catch (err) {
  console.log('[telegram] failed to start: ' + (err && err.message));
}
