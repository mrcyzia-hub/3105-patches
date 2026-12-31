/*
 * MRCY External — Backend (Admin Dashboard + License Key System + Remote Content)
 * Zero npm dependencies. Run:  node server.js   (default http://localhost:8787)
 * Admin panel:  http://localhost:8787/admin   (default password: mrcy-admin)
 *
 * Two independent panels / editions:
 *   /e/3105/...  -> IPA 3105 panel (files, keys, resellers, updates for 3105)
 *   /e/3106/...  -> IPA 3106 panel (files, keys, resellers, updates for 3106)
 * Legacy paths without /e/<edition> use the "3106" edition so existing
 * 3106 builds keep working. Every edition owns its own keys, sessions, content, IPAs,
 * app-update settings, resellers, transactions and pricing.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8787', 10);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'mrcy-admin';
const DATA_DIR = process.env.MRCY_DATA_DIR ? path.resolve(process.env.MRCY_DATA_DIR) : path.join(__dirname, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const GAMES = ['normal', 'max'];
const SECTIONS = ['aim', 'hologram', 'skin'];
const EDITIONS = ['3105', '3106'];
const DEFAULT_EDITION = '3106';
const EDITION_LABELS = {
  '3105': 'IPA 3105',
  '3106': 'IPA 3106'
};
const EDITION_HINTS = {
  '3105': '3105 panel — content, keys, resellers, IPA and updates for the 3105 IPA',
  '3106': '3106 panel — content, keys, resellers, IPA and updates for the 3106 IPA'
};
const MAX_BODY = 80 * 1024 * 1024;

fs.mkdirSync(FILES_DIR, { recursive: true });
const adminTokens = new Map();
const resellerTokens = new Map();

function nowIso() { return new Date().toISOString(); }
function defaultEdition() {
  return {
    games: {
      normal: { title: 'Free Fire Normal', sections: { aim: [], hologram: [], skin: [] } },
      max: { title: 'Free Fire MAX', sections: { aim: [], hologram: [], skin: [] } }
    },
    ipas: { normal: null, max: null },
    appUpdate: { enabled: false, version: '', build: 0, required: false, notes: '', url: '', updatedAt: null },
    keys: [],
    sessions: [],
    resellers: [],
    transactions: [],
    pricing: { hourly: 2, weekly: 8, monthly: 20 },
    updatedAt: nowIso()
  };
}
function defaultDb() {
  return {
    editions: { '3105': defaultEdition(), '3106': defaultEdition() },
    updatedAt: nowIso()
  };
}

const DURATION_MS = { hourly: 3600000, weekly: 7 * 86400000, monthly: 30 * 86400000 };
function expiryFor(rec, from) {
  if (rec.durationType && DURATION_MS[rec.durationType]) return new Date(from + DURATION_MS[rec.durationType]);
  return new Date(from + (Number(rec.durationDays) || 30) * 86400000);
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
    batchLimit: r.batchLimit || 10, status: r.status || 'active', note: r.note || '',
    createdAt: r.createdAt, keysGenerated: r.keysGenerated || 0
  };
}
function recordTx(ed, resellerId, type, amount, balanceAfter, note, actor) {
  const tx = { id: newId('tx'), resellerId, type, amount, balanceAfter, note: note || '', actor: actor || 'admin', createdAt: nowIso() };
  ed.transactions.unshift(tx);
  if (ed.transactions.length > 5000) ed.transactions.length = 5000;
  return tx;
}

function normalizeEdition(src) {
  const base = defaultEdition();
  src = src && typeof src === 'object' ? src : {};
  base.keys = Array.isArray(src.keys) ? src.keys : [];
  base.sessions = Array.isArray(src.sessions) ? src.sessions : [];
  for (const g of GAMES) {
    const gsrc = src.games && src.games[g] ? src.games[g] : {};
    base.games[g].title = gsrc.title || base.games[g].title;
    for (const s of SECTIONS) {
      const list = gsrc.sections && Array.isArray(gsrc.sections[s]) ? gsrc.sections[s] : [];
      base.games[g].sections[s] = list.filter((f) => f && typeof f === 'object').map((f) => ({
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
  }
  const srcIpas = src.ipas && typeof src.ipas === 'object' ? src.ipas : {};
  base.ipas = { normal: srcIpas.normal || null, max: srcIpas.max || null };
  base.appUpdate = Object.assign({ enabled: false, version: '', build: 0, required: false, notes: '', url: '', updatedAt: null }, src.appUpdate && typeof src.appUpdate === 'object' ? src.appUpdate : {});
  base.resellers = Array.isArray(src.resellers) ? src.resellers : [];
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
    } else {
      // Legacy single-panel database -> 3106 panel. Existing 3106 builds
      // (which call the un-prefixed API) keep working against 3106.
      out.editions['3106'] = normalizeEdition(raw);
      out.editions['3105'] = defaultEdition();
    }
    out.updatedAt = (raw && raw.updatedAt) || nowIso();
    // Persist the upgraded shape immediately so both panels exist on disk.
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
    key: k.key, status: computeKeyStatus(k), durationDays: k.durationDays,
    durationType: k.durationType || null, createdBy: k.createdBy || null,
    createdAt: k.createdAt, activatedAt: k.activatedAt || null, expiresAt: k.expiresAt || null,
    deviceId: k.deviceId || null, note: k.note || ''
  };
}
function generateKey() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = () => Array.from({ length: 4 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  return `MRCY-${part()}-${part()}-${part()}`;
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
function publicContent(ed) {
  const out = { updatedAt: ed.updatedAt || db.updatedAt, games: {} };
  for (const g of GAMES) {
    const sections = {};
    for (const s of SECTIONS) {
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
  return safeFileName(edition + '-' + id + '-' + stem) .replace(/\.310[56]$/i, '') + ext.toLowerCase();
}
function ipaStoredName(edition, game, rawName) {
  let name = safeFileName(decodeURIComponent(rawName || ('MRCY-' + edition + '-' + game + '.ipa')));
  if (!/\.ipa$/i.test(name)) name += '.ipa';
  return safeFileName(edition + '-' + game + '-' + name.replace(/^((3105|3106)-(normal|max)-)+/i, ''));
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

  // Public API
  if (pathname === '/api/v1/health') return sendJson(res, 200, { ok: true, service: 'mrcy-external-backend', edition, editions: EDITIONS, time: nowIso() });

  if (pathname === '/api/v1/content' && method === 'GET') {
    return sendJson(res, 200, publicContent(ed));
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

  if (pathname === '/api/v1/licenses/activate' && method === 'POST') {
    const body = await readJson(req);
    const key = normalizeKey(body.key);
    const deviceId = String(body.deviceId || '').trim();
    if (!key) return sendJson(res, 400, { error: 'License key is required.' });
    const record = ed.keys.find((k) => k.key === key);
    if (!record) return sendJson(res, 404, { error: 'Invalid license key.' });
    const status = computeKeyStatus(record);
    if (status === 'disabled') return sendJson(res, 403, { error: 'This license key has been disabled.' });
    if (status === 'expired') return sendJson(res, 403, { error: 'This license key has expired.' });
    if (record.deviceId && deviceId && record.deviceId !== deviceId) {
      return sendJson(res, 403, { error: 'This license key is already activated on another device.' });
    }
    if (!record.activatedAt) {
      record.activatedAt = nowIso();
      record.expiresAt = expiryFor(record, Date.now()).toISOString();
      record.deviceId = deviceId || record.deviceId || '';
    } else if (!record.deviceId && deviceId) {
      record.deviceId = deviceId;
    }
    const token = crypto.randomBytes(24).toString('hex');
    ed.sessions.push({ token, key: record.key, deviceId: record.deviceId || '', expiresAt: record.expiresAt, edition, createdAt: nowIso() });
    ed.sessions = ed.sessions.filter((s) => new Date(s.expiresAt).getTime() > Date.now());
    saveDb();
    return sendJson(res, 200, { ok: true, edition, token, key: record.key, expiresAt: record.expiresAt, durationDays: record.durationDays });
  }

  if (pathname === '/api/v1/licenses/verify' && method === 'POST') {
    const body = await readJson(req);
    const token = String(body.token || '');
    const deviceId = String(body.deviceId || '').trim();
    const session = ed.sessions.find((s) => s.token === token);
    if (!session) return sendJson(res, 401, { error: 'Session not found. Please activate again.' });
    const record = ed.keys.find((k) => k.key === session.key);
    if (!record) return sendJson(res, 403, { error: 'License key no longer exists.' });
    const status = computeKeyStatus(record);
    if (status === 'disabled') return sendJson(res, 403, { error: 'This license key has been disabled.' });
    if (status === 'expired') return sendJson(res, 403, { error: 'This license key has expired.' });
    if (deviceId && record.deviceId && record.deviceId !== deviceId) {
      return sendJson(res, 403, { error: 'License key is bound to another device.' });
    }
    session.expiresAt = record.expiresAt;
    saveDb();
    return sendJson(res, 200, { ok: true, edition, key: record.key, expiresAt: record.expiresAt });
  }

  // Reseller login + reseller dashboard API (per edition)
  if (pathname === '/api/reseller/login' && method === 'POST') {
    const body = await readJson(req);
    const username = String(body.username || '').trim().toLowerCase();
    const pw = String(body.password || '');
    const r = ed.resellers.find((x) => String(x.username).toLowerCase() === username);
    if (!r || !verifyPassword(pw, r.salt, r.passwordHash)) return sendJson(res, 401, { error: 'Invalid username or password.' });
    if ((r.status || 'active') !== 'active') return sendJson(res, 403, { error: 'Your reseller account is disabled.' });
    const token = crypto.randomBytes(24).toString('hex');
    resellerTokens.set(token, { id: r.id, edition, exp: Date.now() + 12 * 3600 * 1000 });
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
      const keys = ed.keys.filter((k) => k.createdBy && k.createdBy.type === 'reseller' && k.createdBy.id === r.id).slice().reverse().map(publicKey);
      return sendJson(res, 200, { keys });
    }
    if (pathname === '/api/reseller/keys' && method === 'POST') {
      const body = await readJson(req);
      const durationType = String(body.durationType || '').toLowerCase();
      const allowed = Array.isArray(r.allowedDurations) ? r.allowedDurations : [];
      if (!DURATION_MS[durationType]) return sendJson(res, 400, { error: 'Choose a valid key duration.' });
      if (!allowed.includes(durationType)) return sendJson(res, 403, { error: 'This key type is not enabled for your account.' });
      const batchLimit = Math.max(1, Number(r.batchLimit) || 10);
      const count = Math.min(batchLimit, Math.max(1, parseInt(body.count || 1, 10) || 1));
      const price = Math.max(0, Number(ed.pricing[durationType]) || 0);
      const total = price * count;
      if ((r.credits || 0) < total) return sendJson(res, 402, { error: 'Not enough credits. Need ' + total + ', available ' + (r.credits || 0) + '.' });
      r.credits = (r.credits || 0) - total;
      r.usedCredits = (r.usedCredits || 0) + total;
      r.keysGenerated = (r.keysGenerated || 0) + count;
      const created = [];
      for (let i = 0; i < count; i++) {
        let key = generateKey();
        while (ed.keys.some((k) => k.key === key)) key = generateKey();
        const rec = {
          key, status: 'active', durationType, edition,
          durationDays: durationType === 'hourly' ? 1 : durationType === 'weekly' ? 7 : 30,
          note: String(body.note || '').slice(0, 80), createdAt: nowIso(), activatedAt: null, expiresAt: null, deviceId: null,
          createdBy: { type: 'reseller', id: r.id, name: r.name || r.username }
        };
        ed.keys.push(rec);
        created.push(publicKey(rec));
      }
      recordTx(ed, r.id, 'key_generate', -total, r.credits, count + ' x ' + durationType + ' key(s) generated', 'reseller:' + r.username);
      saveDb();
      return sendJson(res, 200, { ok: true, keys: created, credits: r.credits, pricing: ed.pricing });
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
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  // Admin login (global for both panels)
  if (pathname === '/api/admin/login' && method === 'POST') {
    const body = await readJson(req);
    if (String(body.password || '') !== ADMIN_PASSWORD) return sendJson(res, 401, { error: 'Wrong admin password.' });
    const token = crypto.randomBytes(20).toString('hex');
    adminTokens.set(token, Date.now() + 12 * 3600 * 1000);
    return sendJson(res, 200, { ok: true, token });
  }

  // Admin API (edition scoped)
  if (pathname.startsWith('/api/admin/')) {
    if (!requireAdmin(req, res)) return;

    if (pathname === '/api/admin/keys' && method === 'GET') {
      return sendJson(res, 200, { edition, keys: ed.keys.slice().reverse().map(publicKey) });
    }
    if (pathname === '/api/admin/keys' && method === 'POST') {
      const body = await readJson(req);
      const count = Math.min(100, Math.max(1, parseInt(body.count || 1, 10) || 1));
      const dtype = DURATION_MS[String(body.durationType || '').toLowerCase()] ? String(body.durationType).toLowerCase() : null;
      const durationDays = dtype ? (dtype === 'hourly' ? 1 : dtype === 'weekly' ? 7 : 30) : Math.min(3650, Math.max(1, parseInt(body.durationDays || 30, 10) || 30));
      const note = String(body.note || '').slice(0, 80);
      const created = [];
      for (let i = 0; i < count; i++) {
        let key = generateKey();
        while (ed.keys.some((k) => k.key === key)) key = generateKey();
        const rec = { key, status: 'active', durationDays, durationType: dtype, edition, note, createdAt: nowIso(), activatedAt: null, expiresAt: null, deviceId: null, createdBy: { type: 'admin', id: 'admin', name: 'Admin' } };
        ed.keys.push(rec);
        created.push(publicKey(rec));
      }
      saveDb();
      return sendJson(res, 200, { ok: true, edition, keys: created });
    }

    // ---- Reseller management (admin only) ----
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
        status: 'active', note: String(body.note || '').slice(0, 120), createdAt: nowIso(), keysGenerated: 0,
        edition
      };
      ed.resellers.push(r);
      if (credits > 0) recordTx(ed, r.id, 'credit_add', credits, credits, 'Initial credits', 'admin');
      saveDb();
      return sendJson(res, 200, { ok: true, edition, reseller: publicReseller(r) });
    }
    let rm = /^\/api\/admin\/resellers\/([^/]+)$/.exec(pathname);
    if (rm && method === 'PUT') {
      const r = ed.resellers.find((x) => x.id === rm[1]);
      if (!r) return sendJson(res, 404, { error: 'Reseller not found.' });
      const body = await readJson(req);
      if (typeof body.name === 'string' && body.name.trim()) r.name = body.name.trim().slice(0, 60);
      if (body.status === 'active' || body.status === 'disabled') r.status = body.status;
      if (Array.isArray(body.allowedDurations)) r.allowedDurations = body.allowedDurations.filter((d) => DURATION_MS[d]);
      if (body.batchLimit != null) r.batchLimit = Math.min(100, Math.max(1, parseInt(body.batchLimit, 10) || 10));
      if (typeof body.note === 'string') r.note = body.note.slice(0, 120);
      if (typeof body.password === 'string' && body.password.length >= 6) { const h = hashPassword(body.password); r.salt = h.salt; r.passwordHash = h.hash; }
      saveDb();
      return sendJson(res, 200, { ok: true, reseller: publicReseller(r) });
    }
    if (rm && method === 'DELETE') {
      const idx = ed.resellers.findIndex((x) => x.id === rm[1]);
      if (idx < 0) return sendJson(res, 404, { error: 'Reseller not found.' });
      ed.resellers.splice(idx, 1);
      for (const [tk, s] of resellerTokens) if (s.id === rm[1] && s.edition === edition) resellerTokens.delete(tk);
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
      saveDb();
      return sendJson(res, 200, { ok: true, pricing: ed.pricing });
    }
    if (pathname === '/api/admin/transactions' && method === 'GET') {
      return sendJson(res, 200, { edition, transactions: ed.transactions.slice(0, 300) });
    }
    let m = /^\/api\/admin\/keys\/([^/]+)\/(disable|enable|reset)$/.exec(pathname);
    if (m && method === 'POST') {
      const key = normalizeKey(decodeURIComponent(m[1]));
      const record = ed.keys.find((k) => k.key === key);
      if (!record) return sendJson(res, 404, { error: 'Key not found.' });
      const action = m[2];
      if (action === 'disable') record.status = 'disabled';
      if (action === 'enable') record.status = 'active';
      if (action === 'reset') {
        record.activatedAt = null; record.expiresAt = null; record.deviceId = null;
        ed.sessions = ed.sessions.filter((s) => s.key !== key);
      }
      saveDb();
      return sendJson(res, 200, { ok: true, key: publicKey(record) });
    }
    m = /^\/api\/admin\/keys\/([^/]+)$/.exec(pathname);
    if (m && method === 'DELETE') {
      const key = normalizeKey(decodeURIComponent(m[1]));
      ed.keys = ed.keys.filter((k) => k.key !== key);
      ed.sessions = ed.sessions.filter((s) => s.key !== key);
      saveDb();
      return sendJson(res, 200, { ok: true });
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
      saveDb();
      return sendJson(res, 200, { ok: true, edition, feature, game, section });
    }
    m = /^\/api\/admin\/content\/feature\/([^/]+)$/.exec(pathname);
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
      saveDb();
      return sendJson(res, 200, { ok: true, edition, feature: f, game: found.game, section: found.section });
    }
    if (m && method === 'DELETE') {
      const found = findFeature(ed, decodeURIComponent(m[1]));
      if (!found) return sendJson(res, 404, { error: 'Feature not found.' });
      found.list.splice(found.idx, 1);
      ed.updatedAt = nowIso();
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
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
      saveDb();
      return sendJson(res, 200, { ok: true, edition, ipa: ed.ipas[game] });
    }
    if (im && method === 'DELETE') {
      ed.ipas[im[1]] = null;
      saveDb();
      return sendJson(res, 200, { ok: true, edition });
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  // Public feature files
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

  // Admin panel page (edition selected in the UI; /e/<edition>/admin opens it directly)
  if (method === 'GET' && (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin.html')) {
    const page = fs.readFileSync(path.join(PUBLIC_DIR, 'admin.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': page.length, 'Cache-Control': 'no-store' });
    res.end(page);
    return;
  }
  // Reseller dashboard page (per edition)
  if (method === 'GET' && (pathname === '/reseller' || pathname === '/reseller/' || pathname === '/reseller.html')) {
    const page = fs.readFileSync(path.join(PUBLIC_DIR, 'reseller.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': page.length, 'Cache-Control': 'no-store' });
    res.end(page);
    return;
  }
  // Public IPA download page — both panels are listed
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
  console.log('Panels: /e/3105/... (IPA 3105) and /e/3106/... (IPA 3106)');
});
