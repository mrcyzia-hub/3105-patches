/*
 * MRCY External — Telegram Admin Board (zero dependencies)
 *
 * Independent VIP Admin Board with its own storage (/opt/mrcy-backend/data/tgboard.json).
 * The web dashboard / existing dashboard database stays untouched.
 *
 * Main dashboard buttons:
 *   Generate Keys | Manage Keys | Manage Slots | Edit Option Names
 *   Download Slot Files | Channel Link | Maintenance Mode | Resellers
 *
 * Key and slot actions work on the real backend — ZYVEX EXTERNAL (3105) only.
 * so changes are immediately visible in the External apps.
 *
 * Secrets are NEVER stored in this file: the bot token comes from TELEGRAM_BOT_TOKEN.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

function start(ctx) {
  const TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!TOKEN) {
    console.log('[telegram] TELEGRAM_BOT_TOKEN not set — Telegram bot disabled');
    return;
  }
  const API_BASE = String(process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
  const IS_CUSTOM_API = API_BASE !== 'https://api.telegram.org';
  const POLL_TIMEOUT = Number(process.env.TELEGRAM_POLL_TIMEOUT || (IS_CUSTOM_API ? 0 : 25));
  const POLL_INTERVAL = Number(process.env.TELEGRAM_POLL_INTERVAL || (IS_CUSTOM_API ? 120 : 150));
  const envAdmins = String(process.env.TELEGRAM_ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const sessions = new Map();
  const testResellerStates = new Map();
  let offset = 0;
  let running = false;
  let botUsername = '';

  const esc = ctx.esc;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Board storage (independent from the dashboard database) ----------
  const DATA_DIR = path.dirname(ctx.FILES_DIR);
  const BOARD_FILE = path.join(DATA_DIR, 'tgboard.json');
  const BANNER_PATH = path.join(__dirname, 'public', 'mrcy-bot-banner.png');
  const DEFAULT_CHANNEL = 'https://whatsapp.com/channel/0029Vb9DUCQ3bbV7Vnf1j21a';
  const DEFAULT_MAINT_MSG = 'ZYVEX EXTERNAL is under maintenance. Please try again shortly.';
  let boardCache = null;

  function loadBoard() {
    if (boardCache) return boardCache;
    let b = null;
    try { b = JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8')); } catch (e) {}
    if (!b || typeof b !== 'object') b = {};
    if (!Array.isArray(b.admins)) b.admins = [];
    // One-time migration of previously paired admins (dashboard DB is only read, never changed).
    try {
      const db = ctx.getDb();
      const legacy = (db.telegram && db.telegram.adminIds) || [];
      if (!b.admins.length && legacy.length) b.admins = legacy.map(String);
    } catch (e) {}
    if (!b.channelLink) b.channelLink = DEFAULT_CHANNEL;
    if (!b.maintenance) b.maintenance = { enabled: false, message: DEFAULT_MAINT_MSG };
    if (!b.maintenance.message) b.maintenance.message = DEFAULT_MAINT_MSG;
    if (!Array.isArray(b.resellers)) b.resellers = [];
    if (!b.keyPrices || typeof b.keyPrices !== 'object') b.keyPrices = {};
    for (const d of RESELLER_DURATIONS) if (typeof b.keyPrices[d.code] !== 'number') b.keyPrices[d.code] = d.defaultPrice;
    if (!b.createdAt) b.createdAt = ctx.nowIso();
    boardCache = b;
    return boardCache;
  }
  function saveBoard() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      loadBoard().updatedAt = ctx.nowIso();
      fs.writeFileSync(BOARD_FILE, JSON.stringify(boardCache, null, 2));
    } catch (e) {
      console.log('[telegram] board save failed: ' + e.message);
    }
  }

  // ---------- Telegram API ----------
  function api(method, params) {
    return new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify(params || {}));
      const url = new URL(API_BASE + '/bot' + TOKEN + '/' + method);
      const lib = url.protocol === 'http:' ? http : https;
      const req = lib.request({
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: url.pathname + url.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length }
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { resolve({ ok: false, description: 'bad json' }); }
        });
      });
      req.setTimeout(45000, () => req.destroy(new Error('telegram timeout')));
      req.on('error', reject);
      req.end(body);
    });
  }
  async function send(chatId, text, keyboard) {
    const params = { chat_id: chatId, text: String(text).slice(0, 4096), parse_mode: 'HTML', disable_web_page_preview: true };
    if (keyboard) params.reply_markup = { inline_keyboard: keyboard };
    return api('sendMessage', params).catch(() => null);
  }
  async function edit(chatId, messageId, text, keyboard) {
    const res = await api('editMessageText', {
      chat_id: chatId, message_id: messageId, text: String(text).slice(0, 4096),
      parse_mode: 'HTML', disable_web_page_preview: true,
      reply_markup: keyboard ? { inline_keyboard: keyboard } : undefined
    }).catch(() => null);
    if (res && res.ok) return res;
    const editDesc = String((res && res.description) || '');
    if (res && !/no text in the message/i.test(editDesc)) return res;
    // Photo card messages: edit the caption instead.
    return api('editMessageCaption', {
      chat_id: chatId, message_id: messageId, caption: String(text).slice(0, 1024),
      parse_mode: 'HTML',
      reply_markup: keyboard ? { inline_keyboard: keyboard } : undefined
    }).catch(() => null);
  }
  async function answer(id, text) { return api('answerCallbackQuery', { callback_query_id: id, text: text || '' }).catch(() => null); }

  function multipartRequest(method, fields, fileField, filePath, fileName) {
    return new Promise((resolve) => {
      try {
        const file = fs.readFileSync(filePath);
        const boundary = '----mrcyBoard' + Date.now().toString(16) + Math.random().toString(16).slice(2);
        const chunks = [];
        for (const key of Object.keys(fields)) {
          if (fields[key] == null) continue;
          chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + key + '"\r\n\r\n' + fields[key] + '\r\n'));
        }
        chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + fileField + '"; filename="' + String(fileName || 'file.bin').replace(/"/g, '') + '"\r\nContent-Type: application/octet-stream\r\n\r\n'));
        chunks.push(file);
        chunks.push(Buffer.from('\r\n--' + boundary + '--\r\n'));
        const body = Buffer.concat(chunks);
        const url = new URL(API_BASE + '/bot' + TOKEN + '/' + method);
        const lib = url.protocol === 'http:' ? http : https;
        const req = lib.request({
          hostname: url.hostname, port: url.port || (url.protocol === 'http:' ? 80 : 443), path: url.pathname + url.search, method: 'POST',
          headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length }
        }, (r) => {
          let data = '';
          r.on('data', (c) => data += c);
          r.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { resolve({ ok: false, description: 'bad json' }); } });
        });
        req.setTimeout(60000, () => req.destroy(new Error('telegram timeout')));
        req.on('error', () => resolve({ ok: false, description: 'network error' }));
        req.end(body);
      } catch (e) {
        resolve({ ok: false, description: e.message });
      }
    });
  }
  async function sendPhoto(chatId, caption, keyboard) {
    if (!fs.existsSync(BANNER_PATH)) return send(chatId, caption, keyboard);
    const fields = { chat_id: String(chatId), caption: String(caption).slice(0, 1024), parse_mode: 'HTML' };
    if (keyboard) fields.reply_markup = JSON.stringify({ inline_keyboard: keyboard });
    const res = await multipartRequest('sendPhoto', fields, 'photo', BANNER_PATH, 'mrcy-banner.png');
    if (res && res.ok) return res;
    return send(chatId, caption, keyboard);
  }
  async function sendDocument(chatId, filePath, fileName, caption) {
    const fields = { chat_id: String(chatId), caption: String(caption || '').slice(0, 1024), parse_mode: 'HTML' };
    return multipartRequest('sendDocument', fields, 'document', filePath, fileName || path.basename(filePath));
  }
  function downloadToFile(filePath, dest) {
    return new Promise((resolve, reject) => {
      const url = new URL(API_BASE + '/file/bot' + TOKEN + '/' + filePath);
      const lib = url.protocol === 'http:' ? http : https;
      const req = lib.get(url, (res) => {
        if (res.statusCode !== 200) { reject(new Error('file http ' + res.statusCode)); res.resume(); return; }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => resolve(fs.statSync(dest).size));
        out.on('error', reject);
      });
      req.setTimeout(120000, () => req.destroy(new Error('download timeout')));
      req.on('error', reject);
    });
  }

  // ---------- Auth & sessions ----------
  function admins() {
    const set = new Set(loadBoard().admins.map(String));
    for (const id of envAdmins) set.add(String(id));
    return set;
  }
  function isAdmin(userId) { return admins().has(String(userId)); }
  function isEnvAdmin(userId) { return envAdmins.includes(String(userId)); }
  function getSession(userId) {
    const key = String(userId);
    const s = sessions.get(key);
    if (s && s.expires > Date.now()) return s;
    sessions.delete(key);
    return null;
  }
  function setSession(userId, flow, step, data) {
    sessions.set(String(userId), { flow, step: step || '', data: data || {}, expires: Date.now() + 15 * 60000 });
  }
  function clearSession(userId) { sessions.delete(String(userId)); }
  function touch(userId) {
    const s = sessions.get(String(userId));
    if (s) s.expires = Date.now() + 15 * 60000;
  }
  function unauthText() {
    return '🔒 <b>Unauthorized</b>\nThis is a private admin board.\nSend <code>/auth &lt;admin password&gt;</code> in this chat to pair your Telegram account.';
  }

  // ---------- Common helpers ----------
  const btn = (text, data) => ({ text, callback_data: String(data).slice(0, 64) });
  const SEP = '━━━━━━━━━━━━━━━━━━━━';
  const CANCEL_ROW = [btn('✖ Cancel', 'c:cancel')];
  const HOME_ROW = [btn('🏠 Main Menu', 'home')];
  const CATEGORIES = [
    { id: 'app', title: 'AIMBOT', icon: '🎯' },
    { id: 'hologram', title: 'HOLOGRAMS', icon: '🔮' },
    { id: 'skin', title: 'MODE SKINS', icon: '👕' },
    { id: 'extras', title: 'ANTENA SLOTS', icon: '⚡' }
  ];
  function catMeta(sec) { return CATEGORIES.find((c) => c.id === sec) || { id: sec, title: sec, icon: '📦' }; }
  // Reseller key durations and default credit prices (editable from the Admin Board).
  const RESELLER_DURATIONS = [
    { code: '1d', label: '1 Day', days: 1, defaultPrice: 2 },
    { code: '3d', label: '3 Days', days: 3, defaultPrice: 5 },
    { code: '7d', label: '7 Days', days: 7, defaultPrice: 8 },
    { code: '15d', label: '15 Days', days: 15, defaultPrice: 15 },
    { code: '30d', label: '30 Days', days: 30, defaultPrice: 20 }
  ];
  function catDefaultIcon(sec) { return sec === 'skin' ? 'tshirt.fill' : sec === 'hologram' ? 'cube.transparent' : 'square.grid.2x2.fill'; }
  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }
  function fmtDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return s + 's';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    const parts = [];
    if (d) parts.push(d + 'd');
    if (h) parts.push(h + 'h');
    if (m && !d) parts.push(m + 'm');
    if (!parts.length) parts.push(Math.floor(s / 60) + 'm');
    return parts.join(' ');
  }
  function findKey(raw) {
    const key = ctx.normalizeKey(raw);
    return ctx.getDb().keys.find((k) => k.key === key) || null;
  }
  function keyCounts() {
    const keys = ctx.getDb().keys;
    const c = { total: keys.length, active: 0, unused: 0, expired: 0, disabled: 0 };
    for (const k of keys) { const st = ctx.computeKeyStatus(k); c[st] = (c[st] || 0) + 1; }
    return c;
  }
  function keyDisplayStatus(k) {
    if (k.status === 'disabled') return { key: 'paused', icon: '⏸', label: 'PAUSED' };
    const st = ctx.computeKeyStatus(k);
    if (st === 'active') return { key: st, icon: '🟢', label: 'ACTIVE' };
    if (st === 'unused') return { key: st, icon: '🟣', label: 'UNUSED' };
    if (st === 'expired') return { key: st, icon: '🟠', label: 'EXPIRED' };
    return { key: st, icon: '🔴', label: String(st || 'unknown').toUpperCase() };
  }
  function findFeatureById(ed, sec, g, fid) {
    if (ed !== '3105') return null;
    const e = ctx.getDb().editions[ed];
    if (!e || !e.games[g] || !e.games[g].sections[sec]) return null;
    return e.games[g].sections[sec].find((x) => x.id === fid) || null;
  }
  function allSlotsFlat() {
    const db = ctx.getDb();
    const out = [];
    for (const ed of ['3105']) {
      for (const g of ctx.GAMES) {
        for (const sec of ctx.SECTIONS) {
          const arr = (db.editions[ed].games[g].sections[sec]) || [];
          for (const f of arr) out.push({ ed, g, sec, f });
        }
      }
    }
    return out;
  }

  // ---------- Main dashboard ----------
  function homeText(userId) {
    const lines = [];
    lines.push('⚡ <b>ZYVEX EXTERNAL — CONTROL PANEL</b> ⚡');
    lines.push(SEP);
    lines.push('👤 <b>User ID:</b> <code>' + esc(userId || '—') + '</code>');
    lines.push('👑 <b>Role:</b> Admin');
    lines.push('📦 <b>Port:</b> 3105');
    lines.push('🖥 <b>System:</b> ZYVEX EXTERNAL (Dedicated)');
    lines.push(SEP);
    lines.push('✨ <i>Please choose an action below:</i>');
    return lines.join('\n');
  }
  function homeKeyboard() {
    return [
      [btn('💜 ZYVEX EXTERNAL', 'm:app'), btn('📦 ZYVEX 3105', 'm:ed')],
      [btn('🔑 Generate Key', 'm:gen'), btn('📋 Manage Keys', 'm:keys')],
      [btn('🎛 Manage Slots', 'm:slots'), btn('🏷 Edit Option Names', 'm:opts')],
      [btn('🛠 Maintenance Mode', 'm:maint'), btn('👥 Resellers', 'm:rsl')],
      [btn('📥 Download Slot Files', 'm:dl'), btn('🔗 Channel Link', 'm:chan')],
      [btn('📊 Server Stats', 'm:stats'), btn('🔄 Reset All HWIDs', 'm:resetall')],
      [btn('🧪 Test Reseller', 'm:testrs')]
    ];
  }
  async function showHome(chatId, messageId, photo, userId) {
    const text = homeText(userId);
    const kb = homeKeyboard();
    if (messageId) { await edit(chatId, messageId, text, kb); return; }
    if (photo) { await sendPhoto(chatId, text, kb); return; }
    await send(chatId, text, kb);
  }

  // ---------- Server Stats / App info ----------
  function serverStatsText() {
    const c = keyCounts();
    const slots = allSlotsFlat();
    const withFile = slots.filter((s) => s.f.fileName).length;
    const b = loadBoard();
    const mem = process.memoryUsage();
    const lines = [];
    lines.push('📊 <b>ZYVEX EXTERNAL — SERVER STATS</b>');
    lines.push(SEP);
    lines.push('🔑 <b>Total Keys:</b> ' + c.total);
    lines.push('🟢 <b>Active:</b> ' + (c.active || 0) + ' • 🟣 <b>Unused:</b> ' + (c.unused || 0));
    lines.push('🟠 <b>Expired:</b> ' + (c.expired || 0) + ' • ⏸ <b>Paused:</b> ' + (c.disabled || 0));
    lines.push('📱 <b>Bound Devices (HWID):</b> ' + boundDeviceCount());
    lines.push('🏪 <b>Resellers:</b> ' + b.resellers.length);
    lines.push('🎛 <b>Slots:</b> ' + slots.length + ' • 📎 <b>With File:</b> ' + withFile);
    lines.push('🛠 <b>Maintenance:</b> ' + (b.maintenance.enabled ? '🔴 ON' : '🟢 OFF'));
    lines.push('⏱ <b>Uptime:</b> ' + fmtDuration(Math.round(process.uptime())));
    lines.push('💾 <b>Memory:</b> ' + (mem.rss / 1024 / 1024).toFixed(1) + ' MB');
    lines.push(SEP);
    lines.push('🕒 <b>Server Time:</b> ' + fmtDate(ctx.nowIso()));
    return lines.join('\n');
  }
  async function showServerStats(chatId, messageId, prefix) {
    const text = (prefix ? prefix + '\n\n' : '') + serverStatsText();
    const kb = [[btn('🔄 Refresh', 'm:stats'), btn('🏠 Main Menu', 'home')]];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  function appInfoText() {
    const c = keyCounts();
    const lines = [];
    lines.push('💜 <b>ZYVEX EXTERNAL</b>');
    lines.push(SEP);
    lines.push('🖥 <b>System:</b> ZYVEX EXTERNAL (Dedicated)');
    lines.push('📦 <b>Edition:</b> 3105 — ZYVEX EXTERNAL only');
    lines.push('🌐 <b>Backend:</b> <code>https://72-60-196-21.sslip.io/e/3105</code>');
    lines.push('🔑 <b>Keys:</b> ' + c.total + ' total • ' + (c.active || 0) + ' active');
    lines.push('🎛 <b>Slots:</b> ' + allSlotsFlat().length);
    lines.push(SEP);
    lines.push('✨ <i>ZYVEX EXTERNAL — Dedicated VIP System</i>');
    return lines.join('\n');
  }
  function resetAllHwids() {
    const db = ctx.getDb();
    let n = 0;
    for (const k of (db.keys || [])) {
      if (k.deviceId || k.activatedAt || k.expiresAt || k.lastUsedAt) {
        k.deviceId = null; k.activatedAt = null; k.expiresAt = null; k.lastUsedAt = null; n++;
      }
    }
    db.sessions = [];
    ctx.logActivity('global', 'admin:telegram', 'reset_all_hwids', 'keys', 'All HWID bindings reset (' + n + ' keys) via Admin Board');
    ctx.saveDb();
    return n;
  }

  // ---------- Generate Keys ----------
  const GEN_DURATIONS = [
    ['🕐 1 Hour', '1h'], ['📅 1 Day', '1d'],
    ['📅 7 Days', '7d'], ['📅 15 Days', '15d'],
    ['📅 3 Days', '3d'], ['📅 30 Days', '30d'],
    ['⏱ Custom Hours', 'ch'], ['📅 Custom Days', 'cd']
  ];
  function genDurationSeconds(code) {
    const fixed = { '1h': 3600, '1d': 86400, '3d': 3 * 86400, '7d': 7 * 86400, '15d': 15 * 86400, '30d': 30 * 86400 };
    return fixed[code] || 0;
  }
  function genDurationKeyboard(custom) {
    const p = custom ? 'gen:cndur' : 'gen:dur';
    const rows = [];
    for (let i = 0; i < GEN_DURATIONS.length; i += 2) {
      rows.push(GEN_DURATIONS.slice(i, i + 2).map((d) => btn(d[0], p + ':' + d[1])));
    }
    if (!custom) rows.push([btn('✏️ Custom Name Key', 'gen:name')]);
    rows.push([btn('◀ Main Menu', 'home')]);
    return rows;
  }
  function genTierLabel(tier) { return tier === 'simple' ? '🔓 Simple Key' : '👑 Pro Key'; }
  function genTypeText() {
    return '🔑 <b>Generate ZYVEX Key</b>\n\nSelect the <b>key type</b>:\n👑 <b>Pro Key</b> — all features unlocked (M-Bot, Hologram, Mod Skin, Extras)\n🔓 <b>Simple Key</b> — only M-Bot (AimBot) options unlocked; Hologram, Mod Skin &amp; Extras locked';
  }
  function genTypeKeyboard() {
    return [
      [btn('👑 Pro Key', 'gen:pick:pro'), btn('🔓 Simple Key', 'gen:pick:simple')],
      [btn('◀ Main Menu', 'home')]
    ];
  }
  function genAskText(customName) {
    return '🔑 <b>Generate ZYVEX Key</b>\n\n' + (customName ? 'Custom key name: <code>' + esc(customName) + '</code>\n\n' : '') + 'Select duration for the new key:';
  }
  function prettyDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s >= 86400 && s % 86400 === 0) { const d = s / 86400; return d + (d === 1 ? ' Day' : ' Days'); }
    if (s >= 3600 && s % 3600 === 0) { const h = s / 3600; return h + (h === 1 ? ' Hour' : ' Hours'); }
    return fmtDuration(s);
  }
  const GEN_BATCH_COUNTS = [1, 5, 10, 20, 30];
  function genQtyText(d) {
    return '🔑 <b>Generate ZYVEX Key</b>\n\n' + genTierLabel(d.tier) + ' • Duration: <b>' + fmtDuration(d.durationSeconds) + '</b>\n\nSelect how many keys to generate:';
  }
  function genQtyKeyboard(code) {
    return [
      [btn('1 Key', 'gen:qty:' + code + ':1'), btn('5 Keys', 'gen:qty:' + code + ':5')],
      [btn('10 Keys', 'gen:qty:' + code + ':10'), btn('20 Keys', 'gen:qty:' + code + ':20')],
      [btn('30 Keys', 'gen:qty:' + code + ':30'), btn('🔢 Custom Count', 'gen:qc:' + code)],
      [btn('◀ Main Menu', 'home')]
    ];
  }
  async function finishGenKeys(chatId, userId, d, count) {
    const db = ctx.getDb();
    const panel = '3105';
    const totalSec = d.durationSeconds;
    const label = prettyDuration(totalSec);
    const created = [];
    const tier = d.tier === 'simple' ? 'simple' : 'pro';
    const dms = ctx.DURATION_MS || {};
    for (let i = 0; i < Math.max(1, count); i++) {
      let key;
      if (d.customName) {
        key = ctx.normalizeKey(count === 1 ? d.customName : d.customName + '-' + (i + 1));
        if (db.keys.some((k) => k.key === key)) continue;
      } else {
        key = ctx.generateKey();
        while (db.keys.some((k) => k.key === key)) key = ctx.generateKey();
      }
      const std = Object.keys(dms).find((tp) => dms[tp] / 1000 === totalSec);
      const rec = {
        key, status: 'active', tier,
        durationDays: Math.round((totalSec / 86400) * 100) / 100,
        durationType: std || null,
        durationSeconds: totalSec,
        edition: panel, origin: panel, note: d.note || '', createdAt: ctx.nowIso(), activatedAt: null, expiresAt: null, deviceId: null,
        createdBy: { type: 'admin', id: 'admin', name: 'Admin (Telegram)' }, usage: []
      };
      ctx.logKeyUsage(rec, 'created', 'Generated via Telegram Admin Board (ZYVEX EXTERNAL / 3105 panel)', 'admin:telegram');
      db.keys.push(rec);
      created.push(rec);
    }
    ctx.logActivity(panel, 'admin:telegram', 'key_generate', created.length + ' key(s)', label + ' • ZYVEX EXTERNAL • ' + genTierLabel(tier) + ' • ' + (d.note || 'no note'));
    ctx.saveDb();
    clearSession(userId);
    const lines = ['✅ <b>Generated ' + created.length + ' ZYVEX key(s)</b> — ' + genTierLabel(tier), 'Duration: <b>' + label + '</b> • ZYVEX EXTERNAL (3105)', ''];
    created.forEach((k) => lines.push('🔑 <code>' + esc(k.key) + '</code> — ' + label));
    if (created.length > 30) lines.push('', '…and ' + (created.length - 30) + ' more keys (saved in database).');
    lines.push('', 'Tap a key below to manage it:');
    const kb = created.slice(0, 30).map((k) => ([btn(k.key, 'kshow:' + k.key)]));
    kb.push([btn('📋 Manage Keys', 'm:keys'), btn('🏠 Main Menu', 'home')]);
    await send(chatId, lines.join('\n').slice(0, 4096), kb);
    return created;
  }

  // ---------- Clients & Usage (device activity) ----------
  const USAGE_PAGE = 8;
  function usageRecords() {
    const db = ctx.getDb();
    const map = (db && db.usage && typeof db.usage === 'object') ? db.usage : {};
    return Object.keys(map).map((k) => map[k]).filter((r) => r && typeof r === 'object')
      .sort((a, b) => Number(b.lastSeen || 0) - Number(a.lastSeen || 0));
  }
  function usageAgo(sec) {
    const d = Math.max(0, Math.floor(Date.now() / 1000) - Number(sec || 0));
    if (d < 60) return d + 's ago';
    if (d < 3600) return Math.floor(d / 60) + 'm ago';
    if (d < 86400) return Math.floor(d / 3600) + 'h ago';
    return Math.floor(d / 86400) + 'd ago';
  }
  function usageDate(sec) {
    const n = Number(sec || 0);
    if (!n) return '—';
    return fmtDate(new Date(n * 1000).toISOString());
  }
  async function showUsageList(chatId, messageId, page, prefix) {
    const all = usageRecords();
    const pages = Math.max(1, Math.ceil(all.length / USAGE_PAGE));
    page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const slice = all.slice(page * USAGE_PAGE, page * USAGE_PAGE + USAGE_PAGE);
    const lines = [];
    lines.push((prefix ? prefix + '\n\n' : '') + '👥 <b>Clients &amp; Usage</b>');
    lines.push('');
    lines.push('Tracked devices: <b>' + all.length + '</b> • Total sessions: <b>' + all.reduce((n, r) => n + (Number(r.sessions) || 0), 0) + '</b>');
    lines.push('');
    if (all.length) {
      slice.forEach((r, i) => {
        const n = page * USAGE_PAGE + i + 1;
        lines.push(n + '. 🔑 <code>' + esc(String(r.key || 'UNKNOWN').slice(0, 30)) + '</code>' + (r.model ? ' • 📱 ' + esc(String(r.model).slice(0, 18)) : ''));
        lines.push('    🆔 <code>' + esc(String(r.device || 'unknown').slice(0, 22)) + '</code> • ⏱ ' + fmtDuration(r.totalSeconds || 0) + ' • ' + usageAgo(r.lastSeen));
      });
      lines.push('');
      lines.push('Page ' + (page + 1) + '/' + pages + ' • Tap a device to open details.');
    } else {
      lines.push('No devices tracked yet. App activate / verify / usage ping hone par yahan show honge.');
    }
    const rows = [];
    slice.forEach((r, i) => {
      const label = (r.model ? String(r.model).slice(0, 12) + ' • ' : '') + String(r.key || r.device || 'device').slice(0, 16) + ' • ' + usageAgo(r.lastSeen);
      rows.push([btn('📱 ' + label, 'uv:' + page + ':' + i)]);
    });
    const nav = [];
    if (page > 0) nav.push(btn('◀ Prev', 'usage:' + (page - 1)));
    if (pages > 1) nav.push(btn((page + 1) + '/' + pages, 'noop'));
    if (page < pages - 1) nav.push(btn('Next ▶', 'usage:' + (page + 1)));
    if (nav.length) rows.push(nav);
    rows.push([btn('🔄 Refresh', 'usage:' + page), btn('🏠 Main Menu', 'home')]);
    const text = lines.join('\n');
    if (messageId) await edit(chatId, messageId, text.slice(0, 4096), rows); else await send(chatId, text, rows);
  }
  async function showUsageClient(chatId, messageId, page, slot) {
    const all = usageRecords();
    const idx = (Number(page) || 0) * USAGE_PAGE + (Number(slot) || 0);
    const r = all[idx];
    if (!r) { await edit(chatId, messageId, 'Client record not found — list updated.', [[btn('◀ Clients & Usage', 'usage:0')], HOME_ROW]); return; }
    const lines = [];
    lines.push('📱 <b>CLIENT / DEVICE DETAILS</b>');
    lines.push('');
    lines.push('🔑 <b>Key:</b> <code>' + esc(r.key || '—') + '</code>');
    lines.push('🆔 <b>Device / HWID:</b> <code>' + esc(r.device || '—') + '</code>');
    lines.push('🌐 <b>IP:</b> ' + esc(r.ip || '—'));
    lines.push('📱 <b>Model:</b> ' + esc(r.model || '—'));
    lines.push('🍏 <b>iOS:</b> ' + esc(r.ios || '—'));
    lines.push('🎮 <b>Game Mode:</b> ' + esc(r.gameMode || '—'));
    lines.push('📦 <b>Version:</b> ' + esc(r.edition || '—'));
    lines.push('🕒 <b>First Seen:</b> ' + esc(usageDate(r.firstSeen)));
    lines.push('🕒 <b>Last Seen:</b> ' + esc(usageDate(r.lastSeen)) + ' (' + usageAgo(r.lastSeen) + ')');
    lines.push('⏱ <b>Total Time:</b> ' + fmtDuration(r.totalSeconds || 0));
    lines.push('🔁 <b>Sessions:</b> ' + (Number(r.sessions) || 0) + ' • Last event: ' + esc(r.lastEvent || 'ping'));
    if (r.key && r.key !== 'UNKNOWN') {
      const k = findKey(r.key);
      lines.push('📌 <b>Key Status:</b> ' + (k ? keyDisplayStatus(k).icon + ' ' + keyDisplayStatus(k).label : 'not found in key DB'));
    }
    await edit(chatId, messageId, lines.join('\n').slice(0, 4096), [[btn('🔄 Refresh', 'uv:' + page + ':' + slot), btn('◀ Clients & Usage', 'usage:' + page)], HOME_ROW]);
  }

  // ---------- Manage Keys ----------
  function keyPanelText(k) {
    const st = keyDisplayStatus(k);
    const keyTier = k.tier === 'simple' ? 'simple' : 'pro';
    const lines = [];
    lines.push('🔑 <b>KEY DETAILS</b>');
    lines.push(SEP);
    lines.push('🔐 <b>Key:</b> <code>' + esc(k.key) + '</code>');
    lines.push(keyTier === 'simple'
      ? '🏷 <b>Type:</b> 🔓 Simple Key — M-Bot (AimBot) unlocked • Hologram / Mod Skin / Extras 🔒 locked'
      : '🏷 <b>Type:</b> 👑 Pro Key — all features unlocked');
    lines.push('⏳ <b>Duration:</b> ' + esc(prettyDuration(ctx.durationSecondsFor(k))));
    let expires = 'Not activated yet';
    if (k.expiresAt && k.activatedAt) {
      const left = new Date(k.expiresAt).getTime() - Date.now();
      expires = esc(fmtDate(k.expiresAt)) + (left > 0 ? ' (' + fmtDuration(left / 1000) + ' left)' : ' (Expired)');
    } else if (ctx.computeKeyStatus(k) === 'expired') expires = 'Expired';
    lines.push('⌛ <b>Expires:</b> ' + expires);
    lines.push('📱 <b>HWID:</b> ' + (k.deviceId ? '<code>' + esc(k.deviceId) + '</code> (Bound)' : '<i>None (Unbound)</i>'));
    const ksNow = ctx.computeKeyStatus(k);
    const statusLabel = k.status === 'disabled' ? '⏸ Paused' : ((ksNow === 'active' || ksNow === 'unused') ? '🟢 Active' : st.icon + ' ' + st.label);
    lines.push('📌 <b>Status:</b> ' + statusLabel);
    if (k.note) lines.push('📝 <b>Note:</b> ' + esc(k.note));
    lines.push(SEP);
    lines.push('⚡ <i>Select an action below:</i>');
    return lines.join('\n');
  }
  function keyPanelKeyboard(k) {
    const key = k.key;
    return [
      [btn('⏸ Pause Key', 'kpause:' + key), btn('▶️ Resume Key', 'kresume:' + key)],
      [btn('➕ Add Time', 'kx:' + key + ':ext'), btn('➖ Cut Time', 'kx:' + key + ':red')],
      [btn('▶️ Use Key', 'kuse:' + key), btn('🔄 Reset HWID', 'kreset:' + key)],
      [btn('❌ Delete Key', 'kdel:' + key), btn('🔍 Search / Manage Key', 'key:search')],
      [btn('🏠 Main Menu', 'home')]
    ];
  }
  function boundDeviceCount() {
    const set = new Set();
    for (const k of (ctx.getDb().keys || [])) if (k.deviceId) set.add(String(k.deviceId));
    return set.size;
  }
  function keysOverviewText() {
    const c = keyCounts();
    const bound = boundDeviceCount();
    const recent = (ctx.getDb().keys || []).slice(-8).reverse();
    const lines = [];
    lines.push('📋 <b>ZYVEX KEYS OVERVIEW</b>');
    lines.push(SEP);
    lines.push('🔑 <b>Total Keys:</b> ' + c.total);
    lines.push('🟢 <b>Active Keys:</b> ' + (c.active || 0));
    lines.push('📱 <b>Bound Devices (HWID):</b> ' + bound);
    lines.push(SEP);
    lines.push('🕒 <b>Recent Keys:</b>');
    if (!recent.length) lines.push('• No keys yet.');
    recent.forEach((k) => {
      let stateMark = '🟢 Fresh';
      if (k.status === 'disabled') stateMark = '⏸ Paused';
      else if (k.deviceId) stateMark = '🔒 Bound';
      else if (ctx.computeKeyStatus(k) === 'expired') stateMark = '🟠 Expired';
      const tierMark = k.tier === 'simple' ? 'Simple' : 'Pro';
      lines.push('• <code>' + esc(k.key) + '</code> (' + prettyDuration(ctx.durationSecondsFor(k)) + ') - ' + stateMark + ' • ' + tierMark);
    });
    return lines.join('\n');
  }
  async function showKeysOverview(chatId, messageId, prefix) {
    const text = (prefix ? prefix + '\n\n' : '') + keysOverviewText();
    const kb = [
      [btn('🔍 Search / Manage Key', 'key:search')],
      [btn('◀ Main Menu', 'home')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showKeyPanel(chatId, messageId, k, prefix) {
    const text = (prefix ? prefix + '\n\n' : '') + keyPanelText(k);
    const kb = keyPanelKeyboard(k);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  function performKeyDuration(k, action, amount, unit) {
    const unitSec = unit === 'seconds' ? 1 : unit === 'minutes' ? 60 : unit === 'hours' ? 3600 : unit === 'weeks' ? 7 * 86400 : unit === 'months' ? 30 * 86400 : 86400;
    const delta = (action === 'reduce' ? -1 : 1) * Math.abs(amount) * unitSec;
    if (k.activatedAt || k.expiresAt) {
      if (!k.expiresAt) k.expiresAt = new Date(Date.now() + ctx.durationSecondsFor(k) * 1000).toISOString();
      const next = new Date(k.expiresAt).getTime() + delta * 1000;
      k.expiresAt = new Date(Math.max(Date.now() + 1000, next)).toISOString();
      ctx.syncSessionsForKey(k);
      const label = (action === 'reduce' ? 'Reduced' : 'Extended') + ' by ' + amount + ' ' + unit + ' → new expiry ' + k.expiresAt.slice(0, 19).replace('T', ' ');
      ctx.logKeyUsage(k, action === 'reduce' ? 'reduced' : 'extended', label, 'admin:telegram');
      ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_' + (action === 'reduce' ? 'reduce' : 'extend'), k.key, label);
    } else {
      const total = ctx.durationSecondsFor(k) + delta;
      if (total < 60) return 'Duration cannot be reduced below 1 minute.';
      k.durationSeconds = Math.round(total);
      const dms = ctx.DURATION_MS || {};
      const std = Object.keys(dms).find((t) => dms[t] / 1000 === k.durationSeconds);
      if (std) { k.durationType = std; k.durationDays = ctx.DURATION_DAYS[std]; }
      else { k.durationType = null; k.durationDays = Math.max(1, Math.round(k.durationSeconds / 86400)); }
      const label = (action === 'reduce' ? 'Reduced' : 'Extended') + ' by ' + amount + ' ' + unit + ' → duration ' + fmtDuration(k.durationSeconds) + ' (before activation)';
      ctx.logKeyUsage(k, action === 'reduce' ? 'reduced' : 'extended', label, 'admin:telegram');
      ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_' + (action === 'reduce' ? 'reduce' : 'extend'), k.key, label);
    }
    ctx.saveDb();
    return null;
  }

  // ---------- Slots ----------
  function slotInfoText(ed, sec, g, f) {
    const meta = catMeta(sec);
    const hasFile = !!(f.fileName && fs.existsSync(path.join(ctx.FILES_DIR, f.fileName)));
    const locked = f.enabled === false;
    const lines = [];
    lines.push('🎛 <b>SLOT MANAGEMENT</b>');
    lines.push(SEP);
    lines.push('🗂 <b>Category:</b> ' + meta.icon + ' ' + meta.title);
    lines.push('🆔 <b>Slot ID:</b> <code>' + esc(f.id) + '</code>');
    lines.push('📌 <b>Slot Name:</b> ' + esc(f.name));
    lines.push('📝 <b>Description:</b> ' + esc(f.subtitle || '—'));
    lines.push('📎 <b>File Information:</b> ' + (f.fileName ? '<code>' + esc(f.fileName) + '</code> • ' + (Number(f.size) / 1024).toFixed(1) + ' KB' : '<i>No file uploaded</i>'));
    lines.push('🌐 <b>File Status:</b> ' + (hasFile ? (locked ? '🔴 Offline (slot locked)' : '🟢 Online') : '🔴 Offline (no file)'));
    lines.push('🔐 <b>Slot Status:</b> ' + (locked ? '🔒 Locked' : '🔓 Unlocked'));
    lines.push('📱 <b>Version:</b> ' + ed + ' • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal'));
    if (f.updatedAt) lines.push('🕒 <b>Last Updated:</b> ' + esc(fmtDate(f.updatedAt)));
    lines.push(SEP);
    lines.push('⚡ <i>Choose an action below — only this slot changes:</i>');
    return lines.join('\n');
  }
  function slotKeyboard(ed, sec, g, f) {
    const base = ':' + ed + ':' + sec + ':' + g + ':' + f.id;
    const locked = f.enabled === false;
    const hasFile = !!f.fileName;
    const fileRow = hasFile
      ? [btn('✏️ Edit File', 'sl:up' + base), btn('🗑 Delete File', 'sl:delfile' + base)]
      : [btn('📤 Add File', 'sl:up' + base)];
    return [
      fileRow,
      [btn('📝 Add Description', 'sl:desc' + base), btn('📋 View Details', 'sl:info' + base)],
      [btn('✏️ Edit Name', 'sl:name' + base), btn(locked ? '🔓 Unlock Slot' : '🔒 Lock Slot', 'sl:lock' + base)],
      [btn('🗑 Delete Slot', 'sl:del' + base)],
      [btn('◀ Back to Slots', 'slc:' + sec)]
    ];
  }
  async function showSlot(chatId, messageId, ed, sec, g, fid, prefix) {
    const f = findFeatureById(ed, sec, g, fid);
    if (!f) { await send(chatId, '❌ Slot not found.', [[btn('◀ Back to Slots', 'm:slots')], HOME_ROW]); return; }
    const text = (prefix ? prefix + '\n\n' : '') + slotInfoText(ed, sec, g, f);
    const kb = slotKeyboard(ed, sec, g, f);
    if (messageId) await edit(chatId, messageId, text.slice(0, 4096), kb); else await send(chatId, text, kb);
  }
  function slotFileRefs(fileName) {
    return allSlotsFlat().filter((s) => s.f.fileName === fileName).length;
  }
  function allSlotsPages(perPage) {
    const all = allSlotsFlat();
    return { all, pages: Math.max(1, Math.ceil(all.length / perPage)) };
  }

  function secSlots(sec) {
    return allSlotsFlat().filter((s) => s.sec === sec);
  }
  async function showSlotCategories(chatId, messageId) {
    const all = allSlotsFlat();
    const lines = ['🎛 <b>ZYVEX MODULE SLOTS</b>', SEP, 'Select a module category to view and edit its slots:', ''];
    CATEGORIES.forEach((c, i) => {
      const count = all.filter((s) => s.sec === c.id).length;
      lines.push((i + 1) + '. ' + c.icon + ' <b>' + c.title + '</b> — ' + count + ' slot' + (count === 1 ? '' : 's'));
    });
    const rows = [];
    for (let i = 0; i < CATEGORIES.length; i += 2) {
      rows.push(CATEGORIES.slice(i, i + 2).map((c, j) => btn(c.icon + ' ' + (i + j + 1) + '. ' + c.title, 'slc:' + c.id)));
    }
    rows.push([btn('◀ Main Menu', 'home')]);
    const text = lines.join('\n');
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }
  async function showCategorySlots(chatId, messageId, sec, page) {
    if (!CATEGORIES.some((c) => c.id === sec)) { await showSlotCategories(chatId, messageId); return; }
    const meta = catMeta(sec);
    const per = 8;
    const all = secSlots(sec);
    const pages = Math.max(1, Math.ceil(all.length / per));
    page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const slice = all.slice(page * per, page * per + per);
    const lines = ['🎛 <b>' + meta.icon + ' ' + meta.title + ' — SLOTS</b>', SEP, 'Select a slot to manage it individually:', ''];
    if (all.length) {
      slice.forEach((s, i) => {
        const n = page * per + i + 1;
        lines.push('Slot ' + n + ': <b>' + esc(s.f.name) + '</b> — ' + s.ed + ' • ' + (s.g === 'max' ? 'Free Fire MAX' : 'Free Fire Normal') + ' • ' + (s.f.fileName ? '📎 ' + esc(s.f.fileName) : 'no file') + (s.f.enabled === false ? ' • 🔒 Locked' : ''));
      });
      lines.push('');
      lines.push('Page ' + (page + 1) + '/' + pages + ' • Total slots: ' + all.length);
    } else {
      lines.push('No slots in this category yet. Tap ➕ Add New Slot to create one.');
    }
    const rows = [];
    slice.forEach((s, i) => {
      const n = page * per + i + 1;
      rows.push([btn((s.f.enabled === false ? '🔒 ' : '') + 'Slot ' + n + ': ' + String(s.f.name).slice(0, 26), 'slot:' + s.ed + ':' + s.sec + ':' + s.g + ':' + s.f.id)]);
    });
    const nav = [];
    if (page > 0) nav.push(btn('◀ Prev', 'slc:' + sec + ':' + (page - 1)));
    if (pages > 1) nav.push(btn((page + 1) + '/' + pages, 'noop'));
    if (page < pages - 1) nav.push(btn('Next ▶', 'slc:' + sec + ':' + (page + 1)));
    if (nav.length) rows.push(nav);
    rows.push([btn('➕ Add New Slot', 'slotnew')]);
    rows.push([btn('◀ Back to Categories', 'm:slots'), btn('🏠 Main Menu', 'home')]);
    const text = lines.join('\n');
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }

  async function showDownloadFiles(chatId, messageId, page) {
    const per = 8;
    const all = allSlotsFlat().filter((s) => s.f.fileName);
    const pages = Math.max(1, Math.ceil(all.length / per));
    page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const slice = all.slice(page * per, page * per + per);
    const lines = ['📥 <b>DOWNLOAD SLOT FILES</b>', SEP, 'Tap a file to download it. Original files are never deleted or modified.', ''];
    if (all.length) {
      slice.forEach((s) => {
        lines.push('📎 <b>' + esc(s.f.name) + '</b> — ' + catMeta(s.sec).title + ' • ' + s.ed + ' ' + (s.g === 'max' ? 'MAX' : 'Normal') + ' • ' + esc(s.f.fileName) + ' • ' + (Number(s.f.size) / 1024).toFixed(1) + ' KB');
      });
      lines.push('');
      lines.push('Page ' + (page + 1) + '/' + pages + ' • Total files: ' + all.length);
    } else {
      lines.push('No uploaded slot files yet.');
    }
    const rows = [];
    slice.forEach((s) => {
      rows.push([btn('📥 ' + String(s.f.name).slice(0, 28) + ' • ' + (Number(s.f.size) / 1024).toFixed(0) + 'KB', 'dl:' + s.ed + ':' + s.sec + ':' + s.g + ':' + s.f.id)]);
    });
    const nav = [];
    if (page > 0) nav.push(btn('◀ Prev', 'm:dl:' + (page - 1)));
    if (pages > 1) nav.push(btn((page + 1) + '/' + pages, 'noop'));
    if (page < pages - 1) nav.push(btn('Next ▶', 'm:dl:' + (page + 1)));
    if (nav.length) rows.push(nav);
    rows.push([btn('◀ Back to Slots', 'm:slots'), btn('🏠 Main Menu', 'home')]);
    const text = lines.join('\n');
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }
  async function sendSlotDocument(chatId, ed, sec, g, fid) {
    const f = findFeatureById(ed, sec, g, fid);
    const meta = catMeta(sec);
    if (!f || !f.fileName) {
      await send(chatId, '❌ No file uploaded for this slot yet.', [[btn('◀ Back to Slot', 'slot:' + ed + ':' + sec + ':' + g + ':' + fid)], HOME_ROW]);
      return;
    }
    const full = path.join(ctx.FILES_DIR, f.fileName);
    if (!fs.existsSync(full)) {
      await send(chatId, '❌ File is missing on the server: <code>' + esc(f.fileName) + '</code>', [[btn('◀ Back to Slot', 'slot:' + ed + ':' + sec + ':' + g + ':' + fid)], HOME_ROW]);
      return;
    }
    const res = await sendDocument(chatId, full, f.fileName, '📎 <b>' + esc(f.name) + '</b>\n' + meta.icon + ' ' + meta.title + ' • Version ' + ed + ' • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal') + '\n📦 ' + (Number(f.size) / 1024).toFixed(1) + ' KB');
    if (!res || !res.ok) await send(chatId, '❌ Could not send the file. Telegram bot limit is 50 MB.', [[btn('◀ Back to Slots', 'm:slots')], HOME_ROW]);
  }

  // ---------- Edit Option Names ----------
  async function showOptionNames(chatId, messageId, page) {
    const per = 8;
    const { all, pages } = allSlotsPages(per);
    page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const slice = all.slice(page * per, page * per + per);
    const lines = ['✏️ <b>EDIT OPTION NAMES</b>', SEP, 'Select an option to change its display name. Only the display name changes — backend functionality and logic stay the same.'];
    if (all.length) {
      lines.push('');
      slice.forEach((s) => lines.push('• <b>' + esc(s.f.name) + '</b> — ' + catMeta(s.sec).title + ' • ' + s.ed + ' ' + (s.g === 'max' ? 'MAX' : 'Normal')));
      lines.push('');
      lines.push('Page ' + (page + 1) + '/' + pages + ' • Total options: ' + all.length);
    } else {
      lines.push('', 'No options found.');
    }
    const rows = [];
    slice.forEach((s) => {
      rows.push([btn('✏️ ' + String(s.f.name).slice(0, 30) + ' • ' + catMeta(s.sec).icon + ' ' + s.ed, 'eop:' + s.ed + ':' + s.sec + ':' + s.g + ':' + s.f.id)]);
    });
    const nav = [];
    if (page > 0) nav.push(btn('◀ Prev', 'm:opts:' + (page - 1)));
    if (pages > 1) nav.push(btn((page + 1) + '/' + pages, 'noop'));
    if (page < pages - 1) nav.push(btn('Next ▶', 'm:opts:' + (page + 1)));
    if (nav.length) rows.push(nav);
    rows.push([btn('🏠 Main Menu', 'home')]);
    const text = lines.join('\n');
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }

  // ---------- Channel Link ----------
  async function showChannel(chatId, messageId, prefix) {
    const b = loadBoard();
    const text = (prefix ? prefix + '\n\n' : '') + '🔗 <b>CHANNEL LINK</b>\n' + SEP + '\n' +
      '📡 <b>Saved Channel Link:</b>\n<code>' + esc(b.channelLink) + '</code>\n' + SEP + '\n' +
      '<i>This link is used by the External app Info section and the Telegram menus. Update it once — the new link is used automatically.</i>';
    const kb = [
      [btn('✏️ Change Link', 'chan:set'), btn('🔄 Refresh', 'm:chan')],
      [btn('🏠 Main Menu', 'home')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }

  // ---------- Maintenance Mode ----------
  async function showMaintenance(chatId, messageId, prefix) {
    const mt = loadBoard().maintenance;
    const text = (prefix ? prefix + '\n\n' : '') + '🛠 <b>MAINTENANCE MODE</b>\n' + SEP + '\n' +
      '📌 <b>Status:</b> ' + (mt.enabled ? '🔴 <b>ON</b> — app access is temporarily disabled for users' : '🟢 <b>OFF</b> — app is live for all users') + '\n' +
      '💬 <b>Message:</b> ' + esc(mt.message) + '\n' + SEP + '\n' +
      '<i>The Admin Board stays accessible while maintenance is ON. Saved in the board database and survives restarts.</i>';
    const kb = [
      [btn(mt.enabled ? '🟢 Turn OFF (Go Live)' : '🛑 Turn ON (Maintenance)', 'maint:tog'), btn('✏️ Change Message', 'maint:msg')],
      [btn('🔄 Refresh', 'm:maint'), btn('🏠 Main Menu', 'home')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }

  // ---------- Resellers (board database) ----------
  function resellerLine(r) {
    return '🆔 <code>' + esc(r.telegramId) + '</code> — 💰 Credits: <b>' + (r.credits || 0) + '</b> • 📅 Day Keys: <b>' + (r.dayKeys || 0) + '</b> • ⏱ Hour Keys: <b>' + (r.hourKeys || 0) + '</b>';
  }
  async function showResellers(chatId, messageId, prefix) {
    const b = loadBoard();
    const text = (prefix ? prefix + '\n\n' : '') + '🏪 <b>RESELLERS MANAGER</b>\n' + SEP + '\n' +
      '👥 Registered resellers: <b>' + b.resellers.length + '</b>\n' +
      '<i>Manage reseller IDs, credits and key allocations. Resellers can only generate keys with their credits and manage their own keys.</i>';
    const kb = [
      [btn('➕ Add Reseller', 'rs:add'), btn('📋 List Resellers', 'rs:list')],
      [btn('📅 Add Day Keys', 'rs:day'), btn('⏱ Add Hour Keys', 'rs:hour')],
      [btn('💰 Add Credits', 'rs:credit'), btn('🗑 Remove Reseller', 'rs:rm')],
      [btn('💳 Key Credit Prices', 'rs:prices')],
      [btn('◀ Back to Admin', 'home')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  function findReseller(tgId) {
    return loadBoard().resellers.find((r) => String(r.telegramId) === String(tgId)) || null;
  }

  // ---------- Limited Key Timing Access (+ optional unlimited key generation) ----------
  function timingUnlimited(userId) {
    const r = findReseller(userId);
    return !!(r && r.unlimitedKeys === true);
  }
  function timingKeyText(k) {
    const st = keyDisplayStatus(k);
    const lines = [];
    lines.push('⏱ <b>KEY TIMING MANAGEMENT</b>');
    lines.push(SEP);
    lines.push('🔐 <b>Key:</b> <code>' + esc(k.key) + '</code>');
    lines.push('📌 <b>Status:</b> ' + st.icon + ' <b>' + st.label + '</b>');
    lines.push('⏳ <b>Key Duration:</b> ' + esc(fmtDuration(ctx.durationSecondsFor(k))));
    let remaining = 'Not activated yet';
    if (k.expiresAt && k.activatedAt) {
      const left = new Date(k.expiresAt).getTime() - Date.now();
      remaining = left > 0 ? fmtDuration(left / 1000) : 'Expired';
    } else if (ctx.computeKeyStatus(k) === 'expired') remaining = 'Expired';
    lines.push('⌛ <b>Remaining Time:</b> ' + remaining);
    lines.push('📅 <b>Expiry Date:</b> ' + (k.expiresAt ? esc(fmtDate(k.expiresAt)) : '<i>Activates on first use</i>'));
    lines.push(SEP);
    lines.push('<i>Limited access: key timing (extend / reduce / pause / resume) and delete key.</i>');
    return lines.join('\n');
  }
  function timingKeyKeyboard(k, unlimited) {
    const key = k.key;
    const paused = k.status === 'disabled';
    const toggleBtn = paused
      ? btn('▶️ Resume Key Timing', 'tm:resume:' + key)
      : btn('⏸ Pause Key Timing', 'tm:pause:' + key);
    const rows = [
      [btn('➕ Extend Key Duration', 'tm:ext:' + key), btn('➖ Reduce Key Duration', 'tm:red:' + key)],
      [toggleBtn, btn('🗑 Delete Key', 'tm:del:' + key)],
      [btn('🔍 Search Another Key', 'tm:search')]
    ];
    if (unlimited) rows.push([btn('🔑 Generate Unlimited Key', 'tm:gen')]);
    return rows;
  }
  async function showTimingKey(chatId, messageId, k, prefix, unlimited) {
    const text = (prefix ? prefix + '\n\n' : '') + timingKeyText(k);
    const kb = timingKeyKeyboard(k, unlimited === true);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  function timingHomeText(unlimited) {
    let text = '⏱ <b>KEY TIMING ACCESS</b>\n\nYour account has limited access — key timing management only:\n➕ Extend Key Duration\n➖ Reduce Key Duration\n⏸ Pause Key Timing\n▶️ Resume Key Timing\n🗑 Delete Key';
    if (unlimited) text += '\n\n🔑 <b>Unlimited Key Generation</b> — generate keys of any duration, no credits limit.';
    text += '\n\nTap 🔍 Search Key and send the license key.';
    return text;
  }
  function timingHomeKeyboard(unlimited) {
    const rows = [];
    if (unlimited) rows.push([btn('🔑 Generate Key (Unlimited)', 'tm:gen')]);
    rows.push([btn('🔍 Search Key', 'tm:search')]);
    return rows;
  }
  async function showTimingHome(chatId, messageId, prefix, unlimited) {
    const text = (prefix ? prefix + '\n\n' : '') + timingHomeText(unlimited === true);
    const kb = timingHomeKeyboard(unlimited === true);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  const TIMING_GEN_DURS = [['1 Day', '1d', 1], ['3 Days', '3d', 3], ['7 Days', '7d', 7], ['15 Days', '15d', 15], ['30 Days', '30d', 30]];
  function timingGenMenuKeyboard() {
    const rows = [];
    for (let i = 0; i < TIMING_GEN_DURS.length; i += 2) {
      rows.push(TIMING_GEN_DURS.slice(i, i + 2).map((d) => btn('📅 ' + d[0], 'tm:gd:' + d[1])));
    }
    rows.push([btn('◀ Back', 'tm:home')]);
    return rows;
  }
  async function handleTimingCallback(chatId, messageId, userId, parts, data) {
    const unlimited = timingUnlimited(userId);
    if (data === 'tm:home') { clearSession(userId); await showTimingHome(chatId, messageId, null, unlimited); return; }
    if (data === 'tm:search') {
      setSession(userId, 'tm_search', '', {});
      await edit(chatId, messageId, '🔍 <b>Search Key</b>\n\nSend the license key you want to manage:', [[btn('✖ Cancel', 'tm:home')]]);
      return;
    }
    if (data === 'tm:gen') {
      if (!unlimited) { await showTimingHome(chatId, messageId, '🔒 Key generation is not enabled for this account.', unlimited); return; }
      clearSession(userId);
      await edit(chatId, messageId, '🔑 <b>Generate Key (Unlimited)</b>\n\nSelect duration for the new key:\n<i>No credits are deducted — unlimited generation.</i>', timingGenMenuKeyboard());
      return;
    }
    if (parts[0] === 'tm' && parts[1] === 'gd') {
      if (!unlimited) { await showTimingHome(chatId, messageId, '🔒 Key generation is not enabled for this account.', unlimited); return; }
      const d = TIMING_GEN_DURS.find((x) => x[1] === parts[2]);
      if (!d) { await showTimingHome(chatId, messageId, null, unlimited); return; }
      const r = findReseller(userId);
      const db = ctx.getDb();
      const days = d[2];
      const totalSec = days * 86400;
      let key = ctx.generateKey();
      while (db.keys.some((k) => k.key === key)) key = ctx.generateKey();
      const rec = {
        key, status: 'active', tier: 'pro', durationDays: days, durationSeconds: totalSec, durationType: null,
        edition: '3105', origin: '3105', note: '', createdAt: ctx.nowIso(), activatedAt: null, expiresAt: null, deviceId: null,
        createdBy: { type: 'reseller', id: 'board:' + r.telegramId, name: 'Reseller' }, usage: []
      };
      db.keys.push(rec);
      r.keysGenerated = (Number(r.keysGenerated) || 0) + 1;
      saveBoard();
      ctx.logKeyUsage(rec, 'created', 'Generated via Telegram unlimited key generation (' + d[0] + ')', 'reseller:tg' + r.telegramId);
      ctx.logActivity('3105', 'reseller:tg' + r.telegramId, 'key_generate', key, d[0] + ' key • unlimited (no credits deducted) • reseller ' + r.telegramId);
      ctx.saveDb();
      await edit(chatId, messageId, '🔑 <code>' + esc(key) + '</code>\n\n📅 Duration: <b>' + d[0] + '</b>\n♾ <b>Unlimited generation</b> — no credits deducted.', [
        [btn('🔑 Generate Another', 'tm:gen')],
        [btn('◀ Back', 'tm:home')]
      ]);
      return;
    }
    if (parts[0] === 'tmu') {
      const unit = parts[parts.length - 1];
      const uact = parts[parts.length - 2];
      const ukey = parts.slice(1, -2).join(':');
      const unitMap = { min: ['minutes', 60], hour: ['hours', 3600], day: ['days', 86400], week: ['weeks', 604800], month: ['months', 2592000] };
      const u = unitMap[unit] || ['days', 86400];
      setSession(userId, 'tm_amount', '', { key: ukey, action: uact === 'red' ? 'reduce' : 'extend', unit: u[0] });
      await edit(chatId, messageId, (uact === 'red' ? '➖ Reduce Key Duration' : '➕ Extend Key Duration') + ' — <code>' + esc(ctx.normalizeKey(ukey)) + '</code>\n\nBy how many <b>' + u[0] + '</b>? Send a number:', [[btn('✖ Cancel', 'tm:home')]]);
      return;
    }
    const act = parts[1];
    const key = parts.slice(2).join(':');
    if (act === 'key') {
      const k = findKey(key);
      if (!k) { await showTimingHome(chatId, messageId, '❌ Key not found.', unlimited); return; }
      await showTimingKey(chatId, messageId, k, null, unlimited);
      return;
    }
    if (act === 'pause' || act === 'resume') {
      const k = findKey(key);
      if (!k) { await showTimingHome(chatId, messageId, '❌ Key not found.', unlimited); return; }
      if (act === 'pause') {
        k.status = 'disabled';
        ctx.logKeyUsage(k, 'paused', 'Key timing paused via Telegram (limited timing access)', 'admin:telegram');
        ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_pause', k.key, 'Paused via limited key-timing access');
        ctx.saveDb();
        await showTimingKey(chatId, messageId, k, '⏸ <b>Key timing paused</b> — key access is suspended.', unlimited);
      } else {
        k.status = 'active';
        ctx.logKeyUsage(k, 'resumed', 'Key timing resumed via Telegram (limited timing access)', 'admin:telegram');
        ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_resume', k.key, 'Resumed via limited key-timing access');
        ctx.saveDb();
        await showTimingKey(chatId, messageId, k, '▶️ <b>Key timing resumed</b> — key access is restored.', unlimited);
      }
      return;
    }
    if (act === 'ext' || act === 'red') {
      const k = findKey(key);
      if (!k) { await showTimingHome(chatId, messageId, '❌ Key not found.', unlimited); return; }
      await edit(chatId, messageId, (act === 'ext' ? '➕ <b>Extend Key Duration</b>' : '➖ <b>Reduce Key Duration</b>') + ' — <code>' + esc(k.key) + '</code>\n\nChoose unit:', [
        [btn('Minutes', 'tmu:' + key + ':' + act + ':min'), btn('Hours', 'tmu:' + key + ':' + act + ':hour')],
        [btn('Days', 'tmu:' + key + ':' + act + ':day'), btn('Weeks', 'tmu:' + key + ':' + act + ':week'), btn('Months', 'tmu:' + key + ':' + act + ':month')],
        [btn('◀ Back', 'tm:key:' + key)]
      ]);
      return;
    }
    if (act === 'del') {
      const k = findKey(key);
      if (!k) { await showTimingHome(chatId, messageId, '❌ Key not found.', unlimited); return; }
      await edit(chatId, messageId, '🗑 <b>Delete Key</b> — <code>' + esc(k.key) + '</code>?\n\nThis permanently deletes the key. Connected devices lose access immediately.', [
        [btn('✅ Yes, delete key', 'tm:delc:' + key), btn('✖ Cancel', 'tm:key:' + key)]
      ]);
      return;
    }
    if (act === 'delc') {
      const db = ctx.getDb();
      const k = findKey(key);
      if (!k) { await showTimingHome(chatId, messageId, '❌ Key not found.', unlimited); return; }
      db.keys = db.keys.filter((x) => x.key !== k.key);
      db.sessions = db.sessions.filter((ss) => ss.key !== k.key);
      ctx.logActivity(k.origin || 'global', 'reseller:tg' + userId, 'key_delete', k.key, 'Deleted via limited timing access');
      ctx.saveDb();
      await edit(chatId, messageId, '🗑 <b>Key deleted permanently</b>\n\n<code>' + esc(k.key) + '</code> was removed. Connected devices lost access immediately.', [
        [btn('🔍 Search Key', 'tm:search')].concat(unlimited ? [btn('🔑 Generate Key', 'tm:gen')] : [])
      ]);
      return;
    }
    await showTimingHome(chatId, messageId, null, unlimited);
  }

  // ---------- Reseller Telegram interface (durations only) ----------
  function resellerPrice(code) {
    const b = loadBoard();
    return Number(b.keyPrices && b.keyPrices[code]) || 0;
  }
  function resellerMenuText(r) {
    const lines = [];
    lines.push('🏪 <b>ZYVEX EXTERNAL — RESELLER PANEL</b>');
    lines.push(SEP);
    lines.push('🆔 <b>Reseller ID:</b> <code>' + esc(r.telegramId) + '</code>');
    lines.push('💰 <b>Your Available Credits:</b> <b>' + (Number(r.credits) || 0) + '</b>');
    lines.push('🔑 <b>Keys Generated:</b> <b>' + (Number(r.keysGenerated) || 0) + '</b>');
    lines.push(SEP);
    lines.push('🔑 <b>Generate Key</b> — select the <b>key type</b> below:');
    lines.push('👑 <b>Pro Key</b> — all features unlocked');
    lines.push('🔓 <b>Simple Key</b> — M-Bot (AimBot) unlocked only');
    lines.push('');
    lines.push('🔍 <b>My Keys</b> — search, reset or delete your own keys');
    return lines.join('\n');
  }
  function resellerMenuKeyboard() {
    return [
      [btn('👑 Pro Key', 'rsgen:pro'), btn('🔓 Simple Key', 'rsgen:simple')],
      [btn('🔍 Search My Key', 'rsk:search')]
    ];
  }
  function resellerTierMenuText(r, tier) {
    const lines = [];
    lines.push('🏪 <b>ZYVEX EXTERNAL — RESELLER PANEL</b>');
    lines.push(SEP);
    lines.push('🆔 <b>Reseller ID:</b> <code>' + esc(r.telegramId) + '</code>');
    lines.push('💰 <b>Your Available Credits:</b> <b>' + (Number(r.credits) || 0) + '</b>');
    lines.push('🏷 <b>Key Type:</b> ' + genTierLabel(tier));
    lines.push(SEP);
    lines.push('📅 Select the key duration to generate:');
    return lines.join('\n');
  }
  function resellerTierKeyboard(tier) {
    const rows = [];
    for (let i = 0; i < RESELLER_DURATIONS.length; i += 2) {
      rows.push(RESELLER_DURATIONS.slice(i, i + 2).map((d) => btn('📅 ' + d.label + ' — ' + resellerPrice(d.code) + ' Credits', 'rsgen:' + tier + ':' + d.code)));
    }
    rows.push([btn('◀ Back', 'rsgen:back')]);
    return rows;
  }
  function resellerOwnsKey(r, k) {
    return !!(r && k && k.createdBy && k.createdBy.type === 'reseller' && String(k.createdBy.id) === 'board:' + r.telegramId);
  }
  function resellerKeyText(k) {
    const st = keyDisplayStatus(k);
    const ks = ctx.computeKeyStatus(k);
    const lines = [];
    lines.push('🔑 <b>MY KEY DETAILS</b>');
    lines.push(SEP);
    lines.push('🔐 <b>Key:</b> <code>' + esc(k.key) + '</code>');
    lines.push('🏷 <b>Type:</b> ' + (k.tier === 'simple' ? '🔓 Simple Key' : '👑 Pro Key'));
    lines.push('⏳ <b>Duration:</b> ' + esc(prettyDuration(ctx.durationSecondsFor(k))));
    let expires = 'Not activated yet';
    if (k.expiresAt && k.activatedAt) {
      const left = new Date(k.expiresAt).getTime() - Date.now();
      expires = esc(fmtDate(k.expiresAt)) + (left > 0 ? ' (' + fmtDuration(left / 1000) + ' left)' : ' (Expired)');
    } else if (ks === 'expired') expires = 'Expired';
    lines.push('⌛ <b>Expires:</b> ' + expires);
    lines.push('📱 <b>HWID:</b> ' + (k.deviceId ? '<code>' + esc(k.deviceId) + '</code> (Bound)' : '<i>None (Unbound)</i>'));
    const statusLabel = k.status === 'disabled' ? '⏸ Paused' : ((ks === 'active' || ks === 'unused') ? '🟢 Active' : st.icon + ' ' + st.label);
    lines.push('📌 <b>Status:</b> ' + statusLabel);
    lines.push(SEP);
    lines.push('⚡ <i>Manage your key below:</i>');
    return lines.join('\n');
  }
  function resellerKeyKeyboard(k) {
    const key = k.key;
    return [
      [btn('🔄 Reset Key', 'rsk:reset:' + key), btn('🗑 Delete Key', 'rsk:del:' + key)],
      [btn('🔍 Search Another Key', 'rsk:search')],
      [btn('◀ Reseller Panel', 'rsk:home')]
    ];
  }
  async function handleResellerKeyCallback(chatId, messageId, userId, r, parts) {
    const act = parts[1];
    const key = parts.slice(2).join(':');
    if (act === 'home') { clearSession(userId); await showResellerPanel(chatId, messageId, r); return; }
    if (act === 'search') {
      setSession(userId, 'rsk_search', '', {});
      await edit(chatId, messageId, '🔍 <b>Search My Key</b>\n\nSend the license key (or part of it) you generated:', [[btn('◀ Reseller Panel', 'rsk:home')]]);
      return;
    }
    if (act === 'view') {
      const k = findKey(key);
      if (!resellerOwnsKey(r, k)) { await edit(chatId, messageId, '❌ <b>Key not found in your keys.</b>', [[btn('🔍 Search My Key', 'rsk:search')], [btn('◀ Reseller Panel', 'rsk:home')]]); return; }
      await edit(chatId, messageId, resellerKeyText(k), resellerKeyKeyboard(k));
      return;
    }
    if (act === 'reset') {
      const k = findKey(key);
      if (!resellerOwnsKey(r, k)) { await edit(chatId, messageId, '❌ <b>Key not found in your keys.</b>', [[btn('🔍 Search My Key', 'rsk:search')], [btn('◀ Reseller Panel', 'rsk:home')]]); return; }
      await edit(chatId, messageId, '🔄 <b>Reset Key</b> — <code>' + esc(k.key) + '</code>?\n\nDevice / HWID binding, activation and expiry will be reset.', [
        [btn('✅ Yes, reset key', 'rsk:resetdo:' + k.key), btn('✖ Cancel', 'rsk:view:' + k.key)]
      ]);
      return;
    }
    if (act === 'resetdo') {
      const k = findKey(key);
      if (!resellerOwnsKey(r, k)) { await edit(chatId, messageId, '❌ <b>Key not found in your keys.</b>', [[btn('🔍 Search My Key', 'rsk:search')], [btn('◀ Reseller Panel', 'rsk:home')]]); return; }
      k.activatedAt = null; k.expiresAt = null; k.deviceId = null; k.lastUsedAt = null;
      ctx.getDb().sessions = ctx.getDb().sessions.filter((ss) => ss.key !== k.key);
      ctx.logKeyUsage(k, 'reset', 'Reset by reseller ' + r.telegramId + ' via Telegram', 'reseller:tg' + r.telegramId);
      ctx.logActivity(k.origin || 'global', 'reseller:tg' + r.telegramId, 'key_reset', k.key, 'Reset by reseller (own key)');
      ctx.saveDb();
      await edit(chatId, messageId, '✅ <b>Key reset</b> — device / HWID binding and activation cleared.\n\n' + resellerKeyText(k), resellerKeyKeyboard(k));
      return;
    }
    if (act === 'del') {
      const k = findKey(key);
      if (!resellerOwnsKey(r, k)) { await edit(chatId, messageId, '❌ <b>Key not found in your keys.</b>', [[btn('🔍 Search My Key', 'rsk:search')], [btn('◀ Reseller Panel', 'rsk:home')]]); return; }
      await edit(chatId, messageId, '🗑 <b>Delete Key</b> — <code>' + esc(k.key) + '</code>?\n\nThis permanently deletes your key. Connected devices lose access immediately.', [
        [btn('✅ Yes, delete key', 'rsk:deldo:' + k.key), btn('✖ Cancel', 'rsk:view:' + k.key)]
      ]);
      return;
    }
    if (act === 'deldo') {
      const k = findKey(key);
      if (!resellerOwnsKey(r, k)) { await edit(chatId, messageId, '❌ <b>Key not found in your keys.</b>', [[btn('🔍 Search My Key', 'rsk:search')], [btn('◀ Reseller Panel', 'rsk:home')]]); return; }
      const db = ctx.getDb();
      db.keys = db.keys.filter((x) => x.key !== k.key);
      db.sessions = db.sessions.filter((ss) => ss.key !== k.key);
      ctx.logActivity(k.origin || 'global', 'reseller:tg' + r.telegramId, 'key_delete', k.key, 'Deleted by reseller (own key)');
      ctx.saveDb();
      await edit(chatId, messageId, '🗑 <b>Key deleted permanently</b>\n\n<code>' + esc(k.key) + '</code> was removed.', [[btn('🔍 Search My Key', 'rsk:search')], [btn('◀ Reseller Panel', 'rsk:home')]]);
      return;
    }
    await showResellerPanel(chatId, messageId, r);
  }
  async function handleResellerKeyInput(chatId, userId, r, text) {
    const rawKey = String(text).trim();
    const exact = findKey(rawKey);
    if (exact) {
      clearSession(userId);
      if (!resellerOwnsKey(r, exact)) {
        await send(chatId, '❌ <b>Key not found in your keys.</b>\n\nYou can only manage keys generated by your own account.', [[btn('🔍 Search My Key', 'rsk:search')], [btn('◀ Reseller Panel', 'rsk:home')]]);
        return true;
      }
      await send(chatId, resellerKeyText(exact), resellerKeyKeyboard(exact));
      return true;
    }
    const needle = rawKey.toUpperCase().replace(/[^A-Z0-9-]/g, '');
    const mine = (ctx.getDb().keys || []).filter((k) => resellerOwnsKey(r, k));
    const matches = needle.length >= 4 ? mine.filter((k) => String(k.key).toUpperCase().includes(needle)).slice(-10).reverse() : [];
    if (matches.length === 1) {
      clearSession(userId);
      await send(chatId, resellerKeyText(matches[0]), resellerKeyKeyboard(matches[0]));
      return true;
    }
    if (matches.length > 1) {
      const rows = matches.map((k) => [btn(k.key + ' • ' + prettyDuration(ctx.durationSecondsFor(k)), 'rsk:view:' + k.key)]);
      rows.push([btn('🔍 Search Again', 'rsk:search')]);
      await send(chatId, '🔎 <b>Your matching keys</b> — select one:', rows);
      return true;
    }
    setSession(userId, 'rsk_search', '', {});
    await send(chatId, '❌ <b>Key Not Found</b>\n\nNo key in your account matches <code>' + esc(ctx.normalizeKey(rawKey) || rawKey) + '</code>.\nSend the key again or go back.', [[btn('✖ Cancel', 'rsk:home')]]);
    return true;
  }
  async function showResellerPanel(chatId, messageId, r) {
    const text = resellerMenuText(r);
    const kb = resellerMenuKeyboard();
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  // ---------- Test Reseller (admin preview mode — isolated from real data) ----------
  function testResellerState(userId) {
    const k = String(userId);
    if (!testResellerStates.has(k)) testResellerStates.set(k, { credits: 100, keysGenerated: 0, keys: [] });
    return testResellerStates.get(k);
  }
  function testResellerReset(userId) {
    testResellerStates.set(String(userId), { credits: 100, keysGenerated: 0, keys: [] });
    return testResellerState(userId);
  }
  function testResellerMenuText(st) {
    const lines = [];
    lines.push('🧪 <b>TEST RESELLER — PREVIEW MODE</b>');
    lines.push(SEP);
    lines.push('🏪 <b>ZYVEX EXTERNAL — RESELLER PANEL</b>');
    lines.push(SEP);
    lines.push('🆔 <b>Reseller ID:</b> <code>TEST-RESELLER</code>');
    lines.push('💰 <b>Your Available Credits:</b> <b>' + st.credits + '</b>');
    lines.push('🔑 <b>Keys Generated:</b> <b>' + st.keysGenerated + '</b>');
    lines.push(SEP);
    lines.push('🔑 <b>Generate Key</b> — select the <b>key type</b> below:');
    lines.push('👑 <b>Pro Key</b> — all features unlocked');
    lines.push('🔓 <b>Simple Key</b> — M-Bot (AimBot) unlocked only');
    lines.push('');
    lines.push('🔍 <b>My Keys</b> — search, reset or delete your own keys');
    lines.push(SEP);
    lines.push('<i>Test preview only — real keys, credits, resellers and board data are never changed.</i>');
    return lines.join('\n');
  }
  function testResellerKeyboard() {
    return [
      [btn('👑 Pro Key', 'trs:type:pro'), btn('🔓 Simple Key', 'trs:type:simple')],
      [btn('🔍 Search My Key', 'trs:search')],
      [btn('🔄 Reset Test Data', 'trs:resetdata'), btn('◀ Exit Test Mode', 'trs:exit')]
    ];
  }
  function testResellerTierMenuText(st, tier) {
    return '🧪 <b>TEST RESELLER — PREVIEW MODE</b>\n' + SEP + '\n🏪 <b>ZYVEX EXTERNAL — RESELLER PANEL</b>\n' + SEP + '\n' +
      '🆔 <b>Reseller ID:</b> <code>TEST-RESELLER</code>\n' +
      '💰 <b>Your Available Credits:</b> <b>' + st.credits + '</b>\n' +
      '🏷 <b>Key Type:</b> ' + genTierLabel(tier) + '\n' + SEP + '\n📅 Select the key duration to generate:';
  }
  function testResellerTierKeyboard(tier) {
    const rows = [];
    for (let i = 0; i < RESELLER_DURATIONS.length; i += 2) {
      rows.push(RESELLER_DURATIONS.slice(i, i + 2).map((d) => btn('📅 ' + d.label + ' — ' + resellerPrice(d.code) + ' Credits', 'trs:gen:' + tier + ':' + d.code)));
    }
    rows.push([btn('◀ Back', 'm:testrs')]);
    return rows;
  }
  function testResellerKeyKeyboard(k) {
    return [
      [btn('🔄 Reset Key', 'trs:reset:' + k.key), btn('🗑 Delete Key', 'trs:del:' + k.key)],
      [btn('🔍 Search Another Key', 'trs:search')],
      [btn('🧪 Test Reseller Panel', 'm:testrs')]
    ];
  }
  async function showTestReseller(chatId, messageId, userId, prefix) {
    const st = testResellerState(userId);
    const text = (prefix ? prefix + '\n\n' : '') + testResellerMenuText(st);
    const kb = testResellerKeyboard();
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function handleTestResellerCallback(chatId, messageId, userId, parts) {
    const st = testResellerState(userId);
    const act = parts[1];
    if (act === 'type') {
      const pickTier = parts[2] === 'simple' ? 'simple' : 'pro';
      await edit(chatId, messageId, testResellerTierMenuText(st, pickTier), testResellerTierKeyboard(pickTier));
      return;
    }
    if (act === 'gen') {
      const genTier = parts.length >= 4 ? (parts[2] === 'simple' ? 'simple' : 'pro') : 'pro';
      const code = parts[parts.length - 1];
      const dur = RESELLER_DURATIONS.find((x) => x.code === code);
      if (!dur) { await showTestReseller(chatId, messageId, userId); return; }
      const price = resellerPrice(code);
      if (st.credits < price) {
        await edit(chatId, messageId, '❌ <b>Insufficient Credits</b>\n\n🏷 <b>Key Type:</b> ' + genTierLabel(genTier) + '\n📅 <b>Duration:</b> ' + dur.label + '\nRequired: <b>' + price + ' Credits</b>\nAvailable: <b>' + st.credits + ' Credits</b>\n\nPlease top up your credits to generate keys.\n\n<i>Test preview — real credits are not affected.</i>', testResellerTierKeyboard(genTier));
        return;
      }
      let key = '';
      do {
        key = 'TEST-' + crypto.randomBytes(2).toString('hex').toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
      } while (st.keys.some((x) => x.key === key));
      const rec = {
        key, status: 'active', tier: genTier, durationDays: dur.days, durationSeconds: dur.days * 86400, durationType: null,
        edition: '3105', origin: '3105', note: 'test-preview', createdAt: ctx.nowIso(), activatedAt: null, expiresAt: null, deviceId: null,
        createdBy: { type: 'reseller', id: 'board:test', name: 'Test Reseller' }, usage: []
      };
      const prev = st.credits;
      st.credits -= price;
      st.keysGenerated += 1;
      st.keys.push(rec);
      await edit(chatId, messageId, '🔑 <code>' + esc(key) + '</code>\n\n🏷 <b>Key Type:</b> ' + genTierLabel(genTier) + '\n📅 <b>Duration:</b> ' + dur.label + '\n💳 <b>Previous Credits:</b> ' + prev + '\n💸 <b>Key Cost:</b> ' + price + '\n💰 <b>Remaining Credits:</b> ' + st.credits + '\n\n🧪 <i>Test preview — no real key was created and no real credits were deducted.</i>', testResellerTierKeyboard(genTier));
      return;
    }
    if (act === 'search') {
      setSession(userId, 'trs_search', '', {});
      await edit(chatId, messageId, '🔍 <b>Search My Key</b> (test preview)\n\nSend the test key (or part of it) you generated:', [[btn('◀ Test Reseller Panel', 'm:testrs')]]);
      return;
    }
    if (act === 'resetdata') {
      testResellerReset(userId);
      clearSession(userId);
      await showTestReseller(chatId, messageId, userId, '🔄 <b>Test data reset</b> — credits back to 100 and all test keys cleared.');
      return;
    }
    if (act === 'exit') { clearSession(userId); await showHome(chatId, messageId, null, userId); return; }
    const tkey = parts.slice(2).join(':');
    const tk = st.keys.find((x) => x.key === tkey) || null;
    if (act === 'view') {
      if (!tk) { await edit(chatId, messageId, '❌ <b>Test key not found.</b>', [[btn('🔍 Search My Key', 'trs:search')], [btn('🧪 Test Reseller Panel', 'm:testrs')]]); return; }
      await edit(chatId, messageId, resellerKeyText(tk), testResellerKeyKeyboard(tk));
      return;
    }
    if (act === 'reset') {
      if (!tk) { await edit(chatId, messageId, '❌ <b>Test key not found.</b>', [[btn('🔍 Search My Key', 'trs:search')], [btn('🧪 Test Reseller Panel', 'm:testrs')]]); return; }
      await edit(chatId, messageId, '🔄 <b>Reset Key</b> — <code>' + esc(tk.key) + '</code>?\n\nDevice / HWID binding, activation and expiry will be reset.\n\n<i>Test preview only.</i>', [
        [btn('✅ Yes, reset key', 'trs:resetdo:' + tk.key), btn('✖ Cancel', 'trs:view:' + tk.key)]
      ]);
      return;
    }
    if (act === 'resetdo') {
      if (!tk) { await edit(chatId, messageId, '❌ <b>Test key not found.</b>', [[btn('🔍 Search My Key', 'trs:search')], [btn('🧪 Test Reseller Panel', 'm:testrs')]]); return; }
      tk.activatedAt = null; tk.expiresAt = null; tk.deviceId = null; tk.lastUsedAt = null;
      await edit(chatId, messageId, '✅ <b>Key reset</b> — device / HWID binding and activation cleared.\n\n<i>Test preview only.</i>\n\n' + resellerKeyText(tk), testResellerKeyKeyboard(tk));
      return;
    }
    if (act === 'del') {
      if (!tk) { await edit(chatId, messageId, '❌ <b>Test key not found.</b>', [[btn('🔍 Search My Key', 'trs:search')], [btn('🧪 Test Reseller Panel', 'm:testrs')]]); return; }
      await edit(chatId, messageId, '🗑 <b>Delete Key</b> — <code>' + esc(tk.key) + '</code>?\n\nThis permanently deletes your test key.\n\n<i>Test preview only.</i>', [
        [btn('✅ Yes, delete key', 'trs:deldo:' + tk.key), btn('✖ Cancel', 'trs:view:' + tk.key)]
      ]);
      return;
    }
    if (act === 'deldo') {
      if (!tk) { await edit(chatId, messageId, '❌ <b>Test key not found.</b>', [[btn('🔍 Search My Key', 'trs:search')], [btn('🧪 Test Reseller Panel', 'm:testrs')]]); return; }
      st.keys = st.keys.filter((x) => x.key !== tk.key);
      await edit(chatId, messageId, '🗑 <b>Key deleted permanently</b>\n\n<code>' + esc(tk.key) + '</code> was removed.\n\n<i>Test preview only.</i>', [[btn('🔍 Search My Key', 'trs:search')], [btn('🧪 Test Reseller Panel', 'm:testrs')]]);
      return;
    }
    await showTestReseller(chatId, messageId, userId);
  }

  async function handleResellerGenerate(chatId, messageId, userId, tier, code) {
    const r = findReseller(userId);
    if (!r) { await edit(chatId, messageId, '🔒 Unauthorized.', null); return; }
    const keyTier = tier === 'simple' ? 'simple' : 'pro';
    const dur = RESELLER_DURATIONS.find((x) => x.code === code);
    if (!dur) { await showResellerPanel(chatId, messageId, r); return; }
    const price = resellerPrice(code);
    const credits = Number(r.credits) || 0;
    if (credits < price) {
      await edit(chatId, messageId, '❌ <b>Insufficient Credits</b>\n\n🏷 <b>Key Type:</b> ' + genTierLabel(keyTier) + '\n📅 <b>Duration:</b> ' + dur.label + '\nRequired: <b>' + price + ' Credits</b>\nAvailable: <b>' + credits + ' Credits</b>\n\nPlease top up your credits to generate keys.', resellerTierKeyboard(keyTier));
      return;
    }
    const db = ctx.getDb();
    const totalSec = dur.days * 86400;
    let key = ctx.generateKey();
    while (db.keys.some((k) => k.key === key)) key = ctx.generateKey();
    const rec = {
      key, status: 'active', tier: keyTier, durationDays: dur.days, durationSeconds: totalSec, durationType: null,
      edition: '3105', origin: '3105', note: '', createdAt: ctx.nowIso(), activatedAt: null, expiresAt: null, deviceId: null,
      createdBy: { type: 'reseller', id: 'board:' + r.telegramId, name: 'Reseller' }, usage: []
    };
    // One atomic transaction: deduct credits + create key + records. Roll back everything on any failure.
    const prevCredits = r.credits;
    const prevGenerated = r.keysGenerated;
    const prevHistory = Array.isArray(r.history) ? r.history.slice() : null;
    try {
      db.keys.push(rec);
      r.credits = credits - price;
      r.keysGenerated = (Number(r.keysGenerated) || 0) + 1;
      if (!Array.isArray(r.history)) r.history = [];
      r.history.push({ at: ctx.nowIso(), type: 'key_generate', key, tier: keyTier, duration: dur.label, days: dur.days, credits: price, balanceAfter: r.credits });
      if (r.history.length > 300) r.history = r.history.slice(-300);
      saveBoard();
      ctx.logKeyUsage(rec, 'created', 'Generated by reseller via Telegram (' + genTierLabel(keyTier) + ', ' + dur.label + ', ' + price + ' credits)', 'reseller:tg' + r.telegramId);
      ctx.logActivity('3105', 'reseller:tg' + r.telegramId, 'key_generate', key, genTierLabel(keyTier) + ' ' + dur.label + ' key • -' + price + ' credits • balance ' + r.credits);
      try {
        if (ctx.recordTx && db.editions['3105']) ctx.recordTx(db.editions['3105'], 'board:' + r.telegramId, 'key_generate', -price, r.credits, genTierLabel(keyTier) + ' ' + dur.label + ' key generated from Telegram reseller bot', 'reseller:tg' + r.telegramId);
      } catch (e) {}
      ctx.saveDb();
    } catch (err) {
      // Roll back: no credits deducted, no key stored, nothing recorded.
      const idx = db.keys.indexOf(rec);
      if (idx >= 0) db.keys.splice(idx, 1);
      r.credits = prevCredits;
      r.keysGenerated = prevGenerated;
      if (prevHistory) r.history = prevHistory;
      try { saveBoard(); } catch (e) {}
      try { ctx.saveDb(); } catch (e) {}
      await edit(chatId, messageId, '⚠️ <b>Generation failed</b> — no credits were deducted. Please try again.', resellerTierKeyboard(keyTier));
      return;
    }
    // Reseller receives the generated license key + type + credit breakdown (never any reseller name / identity).
    await edit(chatId, messageId, '🔑 <code>' + esc(key) + '</code>\n\n🏷 <b>Key Type:</b> ' + genTierLabel(keyTier) + '\n📅 <b>Duration:</b> ' + dur.label + '\n💳 <b>Previous Credits:</b> ' + credits + '\n💸 <b>Key Cost:</b> ' + price + '\n💰 <b>Remaining Credits:</b> ' + r.credits, resellerTierKeyboard(keyTier));
  }

  // ---------- Reseller key credit prices (admin) ----------
  async function showResellerPrices(chatId, messageId, prefix) {
    const lines = [(prefix ? prefix + '\n\n' : '') + '💳 <b>Reseller Key Credit Prices</b>', '', 'Tap a duration to change how many credits a reseller pays for that key:', ''];
    RESELLER_DURATIONS.forEach((d) => lines.push('📅 <b>' + d.label + '</b> — ' + resellerPrice(d.code) + ' Credits'));
    const rows = [];
    for (let i = 0; i < RESELLER_DURATIONS.length; i += 2) {
      rows.push(RESELLER_DURATIONS.slice(i, i + 2).map((d) => btn('✏️ ' + d.label + ' — ' + resellerPrice(d.code) + ' Credits', 'rspr:' + d.code)));
    }
    rows.push([btn('◀ Back to Resellers', 'm:rsl'), btn('🏠 Main Menu', 'home')]);
    const text = lines.join('\n');
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }

  // ---------- Update handlers ----------
  async function handleMessage(msg) {
    const chat = msg.chat;
    const from = msg.from;
    if (!chat || !from || chat.type !== 'private') return;
    const userId = String(from.id);
    const chatId = chat.id;
    const raw = (msg.text || msg.caption || '').trim();
    const lowered = raw.toLowerCase();
    const command = lowered.startsWith('/') ? lowered.split(/\s+/)[0].split('@')[0] : '';

    if (command === '/id') {
      await send(chatId, 'Your Telegram ID: <code>' + esc(userId) + '</code>\nChat ID: <code>' + esc(chatId) + '</code>');
      return;
    }
    if (command === '/auth') {
      const pass = raw.split(/\s+/).slice(1).join(' ').trim();
      if (!pass) { await send(chatId, 'Usage: <code>/auth &lt;admin password&gt;</code>'); return; }
      if (pass !== ctx.adminPassword) {
        await send(chatId, '❌ Wrong admin password.');
        ctx.logActivity('global', 'telegram:' + userId, 'tg_auth_fail', 'telegram', 'Wrong admin password');
        ctx.saveDb();
        return;
      }
      const b = loadBoard();
      if (!b.admins.map(String).includes(userId)) b.admins.push(userId);
      saveBoard();
      ctx.logActivity('global', 'admin:telegram', 'tg_admin_auth', 'telegram:' + userId, 'Telegram admin paired via /auth (Admin Board)');
      ctx.saveDb();
      await send(chatId, '✅ <b>Authenticated</b> — welcome to the ZYVEX EXTERNAL Control Panel.');
      await showHome(chatId, null, true, userId);
      return;
    }
    if (!isAdmin(userId)) {
      const r = findReseller(userId);
      if (r) {
        if (r.timingManager === true) {
          // Limited account: ONLY key timing management (extend / reduce / pause / resume).
          if (msg.document) { await send(chatId, '📎 File actions are not available for this account.', [[btn('🔍 Search Key', 'tm:search')]]); return; }
          const ts = getSession(userId);
          if (ts && (ts.flow === 'tm_search' || ts.flow === 'tm_amount')) {
            touch(userId);
            if (await handleSessionInput(ts, chatId, userId, raw)) return;
          }
          clearSession(userId);
          await showTimingHome(chatId, null, null, r.unlimitedKeys === true);
          return;
        }
        // Reseller account: generate keys with credits + manage ONLY own keys.
        const rs = getSession(userId);
        if (rs && rs.flow === 'rsk_search') {
          touch(userId);
          if (msg.document) { await send(chatId, 'Send the license key as text.', [[btn('✖ Cancel', 'rsk:home')]]); return; }
          if (await handleResellerKeyInput(chatId, userId, r, raw)) return;
        }
        clearSession(userId);
        if (msg.document) { await send(chatId, 'Use the duration buttons to generate a key.', resellerMenuKeyboard()); return; }
        await showResellerPanel(chatId, null, r);
        return;
      }
      if (command === '/start' || command === '/help' || command === '/menu' || command) await send(chatId, unauthText());
      return;
    }
    if (command === '/logout' || command === '/unauth') {
      if (isEnvAdmin(userId)) { await send(chatId, 'This account is fixed via TELEGRAM_ADMIN_IDS (env) and cannot be removed here.'); return; }
      const b = loadBoard();
      b.admins = b.admins.map(String).filter((x) => x !== userId);
      saveBoard();
      ctx.logActivity('global', 'admin:telegram', 'tg_admin_logout', 'telegram:' + userId, 'Telegram admin unpaired (Admin Board)');
      ctx.saveDb();
      clearSession(userId);
      await send(chatId, '✅ This Telegram account has been unpaired from the admin board.');
      return;
    }
    if (command === '/cancel') {
      clearSession(userId);
      await send(chatId, 'Cancelled.', HOME_ROW);
      return;
    }
    if (command === '/start' || command === '/menu' || command === '/help') {
      clearSession(userId);
      if (command === '/help') {
        await send(chatId, '⚡ <b>ZYVEX EXTERNAL — Control Panel</b>\n\n/start — open admin dashboard\n/gen — generate keys\n/keys — manage keys\n/slots — manage slots\n/options — edit option names\n/downloads — download slot files\n/channel — channel link\n/maintenance — maintenance mode\n/resellers — resellers manager\n/stats — server stats\n/gen /keys /slots — quick admin shortcuts\n/clients — clients &amp; usage tracking\n/auth &lt;password&gt; — pair this account\n/logout — unpair this account\n/cancel — cancel current input\n/id — show your Telegram ID');
        return;
      }
      await showHome(chatId, null, true, userId);
      return;
    }
    if (command === '/gen') { clearSession(userId); setSession(userId, 'gen', 'menu', {}); await send(chatId, genTypeText(), genTypeKeyboard()); return; }
    if (command === '/keys') { clearSession(userId); await showKeysOverview(chatId, null); return; }
    if (command === '/stats') { clearSession(userId); await showServerStats(chatId, null); return; }
    if (command === '/slots') { clearSession(userId); await showSlotCategories(chatId, null); return; }
    if (command === '/options' || command === '/content') { clearSession(userId); await showOptionNames(chatId, null, 0); return; }
    if (command === '/downloads') { clearSession(userId); await showDownloadFiles(chatId, null, 0); return; }
    if (command === '/channel') { clearSession(userId); await showChannel(chatId, null); return; }
    if (command === '/maintenance') { clearSession(userId); await showMaintenance(chatId, null); return; }
    if (command === '/resellers') { clearSession(userId); await showResellers(chatId, null); return; }
    if (command === '/clients' || command === '/usage') { clearSession(userId); await showUsageList(chatId, null, 0); return; }

    // Active session input?
    const s = getSession(userId);
    if (s) {
      touch(userId);
      if (msg.document) { if (await handleDocument(msg, s, chatId, userId)) return; }
      else if (await handleSessionInput(s, chatId, userId, raw)) return;
    }
    if (msg.document) {
      await send(chatId, '📎 No upload is in progress.\nOpen a slot and tap <b>📤 Upload File</b> first.', HOME_ROW);
      return;
    }
    if (raw.startsWith('/')) { await send(chatId, 'Unknown command. Use /menu.'); return; }
    await send(chatId, 'Use /menu to open the Admin Dashboard.', HOME_ROW);
  }

  async function handleDocument(msg, s, chatId, userId) {
    const doc = msg.document;
    const fileSize = Number(doc.file_size) || 0;
    if (s.flow !== 'slot_upload') {
      if (s.flow === 'slot_new' || s.flow === 'slot_edit') {
        await send(chatId, 'Please send text, not a file.', [CANCEL_ROW]);
        return true;
      }
      return false;
    }
    if (fileSize > 20 * 1024 * 1024) {
      await send(chatId, '❌ File is larger than the 20 MB Telegram bot download limit.', [CANCEL_ROW]);
      return true;
    }
    const d = s.data;
    const f = findFeatureById(d.ed, d.sec, d.g, d.fid);
    if (!f) { clearSession(userId); await send(chatId, '❌ Slot not found. It may have been deleted.', [[btn('📂 Manage Slots', 'm:slots')], HOME_ROW]); return true; }
    try {
      await send(chatId, '📥 Uploading slot file…');
      const gf = await api('getFile', { file_id: doc.file_id });
      if (!gf.ok) throw new Error(gf.description || 'getFile failed');
      const oldFile = f.fileName;
      const origName = String(doc.file_name || 'slot.bin');
      const fileName = ctx.featureStoredName(d.ed, f.id, origName);
      const size = await downloadToFile(gf.result.file_path, path.join(ctx.FILES_DIR, fileName));
      f.fileName = fileName;
      f.size = size;
      f.updatedAt = ctx.nowIso();
      ctx.getDb().editions[d.ed].updatedAt = ctx.nowIso();
      if (oldFile && oldFile !== fileName && slotFileRefs(oldFile) === 1) {
        try { fs.unlinkSync(path.join(ctx.FILES_DIR, oldFile)); } catch (e) {}
      }
      ctx.logActivity(d.ed, 'admin:telegram', 'feature_update', f.name, d.g + '/' + d.sec + ' • file uploaded ' + fileName + ' (' + (size / 1024).toFixed(1) + ' KB)');
      ctx.saveDb();
      clearSession(userId);
      await showSlot(chatId, null, d.ed, d.sec, d.g, f.id, '✅ <b>File uploaded</b> — ' + (size / 1024).toFixed(1) + ' KB');
    } catch (err) {
      clearSession(userId);
      await send(chatId, '❌ Upload failed: ' + esc(err.message || 'error'), [[btn('◀ Back to Slots', 'm:slots')], HOME_ROW]);
    }
    return true;
  }

  async function handleSessionInput(s, chatId, userId, text) {
    if (!text || text.startsWith('/')) return false;
    const d = s.data;
    const db = ctx.getDb();
    const bad = async (msg) => { await send(chatId, msg, [CANCEL_ROW]); return true; };

    // ----- Limited key timing access: key search -----
    if (s.flow === 'tm_search') {
      const rawKey = String(text).trim();
      const k = findKey(rawKey);
      clearSession(userId);
      if (!k) {
        setSession(userId, 'tm_search', '', {});
        await send(chatId, '❌ <b>Key Not Found</b>\n\nNo key matches <code>' + esc(ctx.normalizeKey(rawKey) || rawKey) + '</code>. Send the key again or cancel.', [[btn('✖ Cancel', 'tm:home')]]);
        return true;
      }
      await send(chatId, timingKeyText(k), timingKeyKeyboard(k, timingUnlimited(userId)));
      return true;
    }
    if (s.flow === 'tm_amount') {
      const amt = parseInt(text, 10);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 100000) { await send(chatId, 'Enter a valid positive number.', [[btn('✖ Cancel', 'tm:home')]]); return true; }
      const k = findKey(d.key);
      clearSession(userId);
      if (!k) { await send(chatId, '❌ Key Not Found.', [[btn('🔍 Search Key', 'tm:search')]]); return true; }
      const err = performKeyDuration(k, d.action, amt, d.unit);
      if (err) { await send(chatId, '⚠️ ' + esc(err), [[btn('🔍 Search Key', 'tm:search')]]); return true; }
      await send(chatId, '✅ <b>Key ' + (d.action === 'reduce' ? 'duration reduced' : 'duration extended') + '</b> by ' + amt + ' ' + esc(d.unit) + '.\n\n' + timingKeyText(k), timingKeyKeyboard(k, timingUnlimited(userId)));
      return true;
    }

    // ----- Test Reseller (preview): key search -----
    if (s.flow === 'trs_search') {
      const st = testResellerState(userId);
      const rawKey = String(text).trim().toUpperCase();
      const exact = st.keys.find((k) => k.key === rawKey);
      clearSession(userId);
      if (exact) { await send(chatId, resellerKeyText(exact), testResellerKeyKeyboard(exact)); return true; }
      const matches = rawKey.length >= 3 ? st.keys.filter((k) => k.key.includes(rawKey)) : [];
      if (matches.length === 1) { await send(chatId, resellerKeyText(matches[0]), testResellerKeyKeyboard(matches[0])); return true; }
      if (matches.length > 1) {
        const rows = matches.map((k) => [btn(k.key + ' • ' + prettyDuration(ctx.durationSecondsFor(k)), 'trs:view:' + k.key)]);
        rows.push([btn('🔍 Search Again', 'trs:search'), btn('🧪 Test Reseller Panel', 'm:testrs')]);
        await send(chatId, '🔎 <b>Your matching test keys</b> — select one:', rows);
        return true;
      }
      await send(chatId, '❌ <b>Key Not Found</b>\n\nNo test key matches <code>' + esc(rawKey) + '</code>.', [[btn('🔍 Search Again', 'trs:search')], [btn('🧪 Test Reseller Panel', 'm:testrs')]]);
      return true;
    }

    // ----- Manage Keys: search -----
    if (s.flow === 'key_search') {
      const rawKey = String(text).trim();
      const exact = findKey(rawKey);
      clearSession(userId);
      if (exact) { await send(chatId, keyPanelText(exact), keyPanelKeyboard(exact)); return true; }
      const needle = rawKey.toUpperCase().replace(/[^A-Z0-9-]/g, '');
      const matches = needle.length >= 4 ? (ctx.getDb().keys || []).filter((k) => String(k.key).toUpperCase().includes(needle)).slice(-10).reverse() : [];
      if (matches.length === 1) { await send(chatId, keyPanelText(matches[0]), keyPanelKeyboard(matches[0])); return true; }
      if (matches.length > 1) {
        const rows = matches.map((k) => [btn(k.key + ' • ' + prettyDuration(ctx.durationSecondsFor(k)), 'kshow:' + k.key)]);
        rows.push([btn('🔍 Search Again', 'key:search')]);
        await send(chatId, '🔎 <b>Multiple keys found</b> — select one:', rows);
        return true;
      }
      await send(chatId, '❌ <b>Key Not Found</b>\n\nNo key matches <code>' + esc(ctx.normalizeKey(rawKey) || rawKey) + '</code> in the database.\nCheck the key and try again.', [
        [btn('🔍 Search Again', 'key:search')],
        HOME_ROW
      ]);
      return true;
    }

    // ----- Manage Keys: plus / reduce time amount -----
    if (s.flow === 'key_amount') {
      const amt = parseInt(text, 10);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 100000) return bad('Enter a valid positive number.');
      const k = findKey(d.key);
      clearSession(userId);
      if (!k) { await send(chatId, '❌ Key Not Found.', HOME_ROW); return true; }
      const err = performKeyDuration(k, d.action, amt, d.unit);
      if (err) { await send(chatId, '⚠️ ' + esc(err), HOME_ROW); return true; }
      await send(chatId, '✅ <b>Key ' + (d.action === 'reduce' ? 'reduced' : 'extended') + '</b> by ' + amt + ' ' + esc(d.unit) + '.\n\n' + keyPanelText(k), keyPanelKeyboard(k));
      return true;
    }

    // ----- Generate keys -----
    if (s.flow === 'gen') {
      if (s.step === 'custom_name') {
        const custom = String(ctx.normalizeKey(text) || '').trim();
        if (!/^[A-Z0-9][A-Z0-9._-]{3,39}$/.test(custom)) return bad('Send a valid key name (4–40 chars: letters, numbers, . _ - only).\nExample: <code>VIP-2026-KEY</code>');
        if (/MRCY|MERCY/i.test(custom)) return bad('Key name must not contain MRCY or MERCY branding. Send a completely random key name:');
        if (db.keys.some((k) => k.key === custom)) return bad('This key name already exists. Send a different name.');
        d.customName = custom;
        await send(chatId, genAskText(custom), genDurationKeyboard(true));
        return true;
      }
      if (s.step === 'hours' || s.step === 'days') {
        const value = parseFloat(text);
        const isHours = s.step === 'hours';
        const max = isHours ? 24 * 365 : 3650;
        if (!Number.isFinite(value) || value <= 0 || value > max) return bad(isHours ? 'Enter custom hours between 0.1 and 8760.' : 'Enter custom days between 0.1 and 3650.');
        d.durationSeconds = Math.round(value * (isHours ? 3600 : 86400));
        d.code = 'custom';
        if (d.customName) { await finishGenKeys(chatId, userId, d, 1); return true; }
        s.step = 'qty';
        await send(chatId, genQtyText(d), genQtyKeyboard('custom'));
        return true;
      }
      if (s.step === 'count') {
        const count = parseInt(text, 10);
        if (!Number.isFinite(count) || count < 1 || count > 100) return bad('Enter a number between 1 and 100.');
        await finishGenKeys(chatId, userId, d, count);
        return true;
      }
      return false;
    }

    // ----- Add New Slot: slot name -----
    if (s.flow === 'slot_new' && s.step === 'name') {
      if (text.length < 2) return bad('Slot name is too short. Send the Slot Name:');
      d.name = text.slice(0, 60);
      s.step = 'category';
      await send(chatId, '➕ <b>Add New Slot</b>\n\n📌 Slot Name: <b>' + esc(d.name) + '</b>\n\n🗂 Step 2/3 — Select the <b>Category</b>:', [
        [btn('🎯 AimBot', 'sncat:app'), btn('🔮 Holograms', 'sncat:hologram')],
        [btn('👕 Mode Skin', 'sncat:skin'), btn('⚡ Extras', 'sncat:extras')],
        CANCEL_ROW
      ]);
      return true;
    }

    // ----- Slot: edit name / description -----
    if (s.flow === 'slot_edit') {
      const f = findFeatureById(d.ed, d.sec, d.g, d.fid);
      clearSession(userId);
      if (!f) { await send(chatId, '❌ Slot not found.', [[btn('📂 Manage Slots', 'm:slots')], HOME_ROW]); return true; }
      if (d.field === 'name') {
        if (text.length < 2) { await send(chatId, 'Slot name is too short. Tap ✏️ Edit Name again.', [[btn('◀ Back to Slot', 'slot:' + d.ed + ':' + d.sec + ':' + d.g + ':' + f.id)], HOME_ROW]); return true; }
        const oldName = f.name;
        f.name = text.slice(0, 60);
        f.updatedAt = ctx.nowIso();
        const n = 1; // each slot keeps its own independent name (no cross-slot rename)
        ctx.getDb().editions[d.ed].updatedAt = ctx.nowIso();
        ctx.logActivity(d.ed, 'admin:telegram', 'feature_update', f.name, d.g + '/' + d.sec + ' • renamed from ' + oldName + (n > 1 ? ' • synced ' + n + ' records' : ''));
      } else {
        f.subtitle = text === '-' ? '' : text.slice(0, 300);
        f.updatedAt = ctx.nowIso();
        ctx.getDb().editions[d.ed].updatedAt = ctx.nowIso();
        ctx.logActivity(d.ed, 'admin:telegram', 'feature_update', f.name, d.g + '/' + d.sec + ' • description updated');
      }
      ctx.saveDb();
      await showSlot(chatId, null, d.ed, d.sec, d.g, f.id, '✅ <b>Slot updated</b>');
      return true;
    }

    if (s.flow === 'slot_upload') {
      await send(chatId, '📎 Please upload the slot file as a Telegram document (max 20 MB).', [CANCEL_ROW]);
      return true;
    }

    // ----- Edit Option Names -----
    if (s.flow === 'opt_rename') {
      const f = findFeatureById(d.ed, d.sec, d.g, d.fid);
      clearSession(userId);
      if (!f) { await send(chatId, '❌ Option not found.', [[btn('✏️ Edit Option Names', 'm:opts')], HOME_ROW]); return true; }
      if (text.length < 2) { await send(chatId, 'Name is too short. Tap the option again from ✏️ Edit Option Names.', [[btn('✏️ Edit Option Names', 'm:opts')], HOME_ROW]); return true; }
      const oldName = f.name;
      f.name = text.slice(0, 60);
      f.updatedAt = ctx.nowIso();
      const n = 1; // each slot keeps its own independent name (no cross-slot rename)
      ctx.getDb().editions[d.ed].updatedAt = ctx.nowIso();
      ctx.logActivity(d.ed, 'admin:telegram', 'feature_update', f.name, d.g + '/' + d.sec + ' • option name ' + oldName + ' → ' + f.name + (n > 1 ? ' • synced ' + n : ''));
      ctx.saveDb();
      await send(chatId, '✅ <b>Option name updated</b>\n\n' + esc(oldName) + ' → <b>' + esc(f.name) + '</b>\n' + catMeta(d.sec).icon + ' ' + catMeta(d.sec).title + ' • Version ' + d.ed + ' • ' + (d.g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal') + (n > 1 ? '\n🔁 Updated in ' + n + ' related menu slots automatically.' : ''), [
        [btn('✏️ Edit Option Names', 'm:opts'), btn('🏠 Main Menu', 'home')]
      ]);
      return true;
    }

    // ----- Channel Link -----
    if (s.flow === 'channel_set') {
      const link = text.trim();
      if (!/^https?:\/\/\S+$/i.test(link) || link.length > 400) return bad('Send a valid channel link starting with http:// or https://');
      const b = loadBoard();
      const old = b.channelLink;
      b.channelLink = link;
      saveBoard();
      ctx.logActivity('global', 'admin:telegram', 'board_channel', 'channel', 'Channel link updated: ' + link);
      ctx.saveDb();
      clearSession(userId);
      await showChannel(chatId, null, '✅ <b>Channel link updated</b>\nOld: <code>' + esc(old) + '</code>');
      return true;
    }

    // ----- Maintenance message -----
    if (s.flow === 'maint_msg') {
      const b = loadBoard();
      b.maintenance.message = text === '-' ? DEFAULT_MAINT_MSG : text.slice(0, 300);
      saveBoard();
      ctx.logActivity('global', 'admin:telegram', 'board_maintenance', 'maintenance', 'Maintenance message updated');
      ctx.saveDb();
      clearSession(userId);
      await showMaintenance(chatId, null, '✅ <b>Maintenance message updated</b>');
      return true;
    }

    // ----- Resellers board flows -----
    if (s.flow === 'rs_board') {
      const b = loadBoard();
      if (s.step === 'add_id') {
        const id = text.trim();
        if (!/^\d{5,15}$/.test(id)) return bad('Send a valid numeric Telegram User ID.');
        if (findReseller(id)) return bad('A reseller with this Telegram ID already exists.');
        const r = { id: 'r_' + crypto.randomBytes(4).toString('hex'), telegramId: id, name: 'Reseller ' + id.slice(-4), credits: 0, dayKeys: 0, hourKeys: 0, createdAt: ctx.nowIso() };
        b.resellers.push(r);
        saveBoard();
        ctx.logActivity('global', 'admin:telegram', 'reseller_board_add', id, 'Reseller added to Admin Board');
        ctx.saveDb();
        clearSession(userId);
        await send(chatId, '✅ <b>Reseller added</b>\n\n' + resellerLine(r), [[btn('🏪 Resellers', 'm:rsl')], HOME_ROW]);
        return true;
      }
      if (s.step === 'target') {
        const id = text.trim();
        const r = findReseller(id);
        if (!r) return bad('Reseller not found. Send a registered Telegram User ID:');
        s.step = 'amount';
        s.data.rid = r.telegramId;
        const label = s.data.field === 'dayKeys' ? 'Day Keys' : s.data.field === 'hourKeys' ? 'Hour Keys' : 'Credits';
        await send(chatId, '🆔 Reseller: <code>' + esc(r.telegramId) + '</code>\n\nHow many <b>' + label + '</b> do you want to add? Send a number (1–100000):', [CANCEL_ROW]);
        return true;
      }
      if (s.step === 'amount') {
        const amt = parseInt(text, 10);
        if (!Number.isFinite(amt) || amt < 1 || amt > 100000) return bad('Enter a number between 1 and 100000.');
        const r = findReseller(s.data.rid);
        clearSession(userId);
        if (!r) { await send(chatId, '❌ Reseller not found.', [[btn('🏪 Resellers', 'm:rsl')], HOME_ROW]); return true; }
        r[s.data.field] = (Number(r[s.data.field]) || 0) + amt;
        if (!Array.isArray(r.history)) r.history = [];
        r.history.push({ at: ctx.nowIso(), type: 'admin_' + s.data.field, field: s.data.field, amount: amt, balanceAfter: Number(r.credits) || 0 });
        if (r.history.length > 300) r.history = r.history.slice(-300);
        saveBoard();
        const label = s.data.field === 'dayKeys' ? 'Day Keys' : s.data.field === 'hourKeys' ? 'Hour Keys' : 'Credits';
        ctx.logActivity('global', 'admin:telegram', 'reseller_board_update', r.telegramId, '+' + amt + ' ' + label);
        ctx.saveDb();
        await send(chatId, '✅ <b>' + amt + ' ' + label + ' added</b>\n\n' + resellerLine(r), [[btn('🏪 Resellers', 'm:rsl')], HOME_ROW]);
        return true;
      }
      if (s.step === 'rm_id') {
        const id = text.trim();
        const r = findReseller(id);
        clearSession(userId);
        if (!r) { await send(chatId, '❌ Reseller not found.', [[btn('🏪 Resellers', 'm:rsl')], HOME_ROW]); return true; }
        await send(chatId, '🗑 <b>Remove Reseller</b>\n\n' + resellerLine(r) + '\n\nRemove this reseller permanently?', [
          [btn('✅ Yes, remove', 'rs:rmc:' + r.telegramId), btn('✖ Cancel', 'm:rsl')]
        ]);
        return true;
      }
      return false;
    }

    // ----- Reseller key credit price -----
    if (s.flow === 'rs_price') {
      const n = parseInt(text, 10);
      if (!Number.isFinite(n) || n < 0 || n > 100000) return bad('Enter a valid price between 0 and 100000.');
      const dur = RESELLER_DURATIONS.find((x) => x.code === d.code);
      if (!dur) { clearSession(userId); return bad('Session expired. Open 💳 Key Credit Prices again.'); }
      const b = loadBoard();
      b.keyPrices[dur.code] = n;
      saveBoard();
      ctx.logActivity('global', 'admin:telegram', 'reseller_price', dur.label, 'Credit price set to ' + n);
      ctx.saveDb();
      clearSession(userId);
      await showResellerPrices(chatId, null, '✅ <b>Price updated</b> — ' + dur.label + ' = ' + n + ' Credits');
      return true;
    }
    return false;
  }

  async function handleCallback(q) {
    const from = q.from;
    const msg = q.message;
    if (!from || !msg || !msg.chat || msg.chat.type !== 'private') { await answer(q.id, ''); return; }
    const userId = String(from.id);
    const chatId = msg.chat.id;
    const messageId = msg.message_id;
    const data = String(q.data || '');
    const parts = data.split(':');

    if (data === 'noop') { await answer(q.id, ''); return; }
    // Reseller interface: only duration → key generation is allowed.
    if (!isAdmin(userId)) {
      const r = findReseller(userId);
      if (r) {
        if (r.timingManager === true) {
          const timingFlow = parts[0] === 'tm' || parts[0] === 'tmu';
          if (!timingFlow) {
            clearSession(userId);
            await answer(q.id, 'Key timing access only');
            await showTimingHome(chatId, messageId, null, r.unlimitedKeys === true);
            return;
          }
          await answer(q.id, '');
          try { await handleTimingCallback(chatId, messageId, userId, parts, data); }
          catch (e) { await send(chatId, '⚠️ Error: ' + esc(e.message || 'unknown')); }
          return;
        }
        if (parts[0] === 'rsgen' || parts[0] === 'rsk') {
          await answer(q.id, '');
          try {
            if (parts[0] === 'rsgen') {
              const a = parts[1] || '';
              if (a === 'back') {
                await showResellerPanel(chatId, messageId, r);
              } else if (parts.length === 2 && (a === 'pro' || a === 'simple')) {
                await edit(chatId, messageId, resellerTierMenuText(r, a), resellerTierKeyboard(a));
              } else if (parts.length >= 3) {
                const tierPick = a === 'simple' ? 'simple' : 'pro';
                await handleResellerGenerate(chatId, messageId, userId, tierPick, parts[2]);
              } else {
                // Legacy buttons (rsgen:<duration>) default to Pro.
                await handleResellerGenerate(chatId, messageId, userId, 'pro', a);
              }
            } else {
              await handleResellerKeyCallback(chatId, messageId, userId, r, parts);
            }
          } catch (e) { await send(chatId, '⚠️ Error: ' + esc(e.message || 'unknown')); }
        } else {
          clearSession(userId);
          await answer(q.id, 'Reseller access only');
          await send(chatId, resellerMenuText(r), resellerMenuKeyboard());
        }
        return;
      }
      await answer(q.id, 'Unauthorized');
      await send(chatId, unauthText());
      return;
    }
    if (data === 'c:cancel') { clearSession(userId); await answer(q.id, 'Cancelled'); await showHome(chatId, messageId, null, userId); return; }
    await answer(q.id, '');

    try {
      // ----- Navigation -----
      if (data === 'home') { clearSession(userId); await showHome(chatId, messageId, null, userId); return; }
      if (data === 'm:gen') { clearSession(userId); setSession(userId, 'gen', 'menu', {}); await edit(chatId, messageId, genTypeText(), genTypeKeyboard()); return; }
      if (data === 'm:keys') { clearSession(userId); await showKeysOverview(chatId, messageId); return; }
      if (data === 'key:search') { clearSession(userId); setSession(userId, 'key_search', '', {}); await edit(chatId, messageId, '🔍 <b>Search / Manage Key</b>\n\nSend the license key (or part of it) you want to manage:', [[btn('◀ Back', 'm:keys')]]); return; }
      if (data === 'm:stats') { clearSession(userId); await showServerStats(chatId, messageId); return; }
      if (data === 'm:app') { clearSession(userId); await edit(chatId, messageId, appInfoText(), [[btn('🏠 Main Menu', 'home')]]); return; }
      if (data === 'm:ed') {
        clearSession(userId);
        const slots = allSlotsFlat();
        const withFile = slots.filter((s) => s.f.fileName).length;
        const lines = ['📦 <b>ZYVEX EXTERNAL — 3105</b>', SEP, '📦 <b>Edition:</b> 3105 (exclusive)', '🔑 <b>Key System:</b> ZYVEX EXTERNAL keys', '🖥 <b>System:</b> ZYVEX EXTERNAL (Dedicated)', '🎛 <b>Slots:</b> ' + slots.length + ' • 📎 <b>With File:</b> ' + withFile];
        await edit(chatId, messageId, lines.join('\n'), [[btn('🎛 Manage Slots', 'm:slots')], [btn('🏠 Main Menu', 'home')]]);
        return;
      }
      if (data === 'm:resetall') {
        clearSession(userId);
        await edit(chatId, messageId, '🔄 <b>Reset All HWIDs</b>\n\nThis removes the device / HWID binding, activation and expiry from <b>ALL keys</b> and signs out every device.\n\nContinue?', [
          [btn('✅ Yes, reset all HWIDs', 'reset:allc'), btn('✖ Cancel', 'home')]
        ]);
        return;
      }
      if (data === 'reset:allc') {
        const n = resetAllHwids();
        await edit(chatId, messageId, '✅ <b>All HWIDs reset</b> — ' + n + ' key(s) unbound. Every device must activate again.', [[btn('🏠 Main Menu', 'home')]]);
        return;
      }
      if (data === 'm:slots') { clearSession(userId); await showSlotCategories(chatId, messageId); return; }
      if (parts[0] === 'slc') { clearSession(userId); await showCategorySlots(chatId, messageId, parts[1], parts[2]); return; }
      if (data === 'm:dl') { clearSession(userId); await showDownloadFiles(chatId, messageId, 0); return; }
      if (parts[0] === 'm' && parts[1] === 'dl' && parts[2] != null) { clearSession(userId); await showDownloadFiles(chatId, messageId, parts[2]); return; }
      if (data === 'm:opts') { clearSession(userId); await showOptionNames(chatId, messageId, 0); return; }
      if (parts[0] === 'm' && parts[1] === 'opts' && parts[2] != null) { clearSession(userId); await showOptionNames(chatId, messageId, parts[2]); return; }
      if (data === 'm:chan') { clearSession(userId); await showChannel(chatId, messageId); return; }
      if (data === 'm:maint') { clearSession(userId); await showMaintenance(chatId, messageId); return; }
      if (data === 'm:rsl') { clearSession(userId); await showResellers(chatId, messageId); return; }
      // ----- Test Reseller (preview only) -----
      if (data === 'm:testrs') { clearSession(userId); await showTestReseller(chatId, messageId, userId); return; }
      if (parts[0] === 'trs') { await handleTestResellerCallback(chatId, messageId, userId, parts); return; }
      // ----- Clients & Usage -----
      if (data === 'm:usage') { clearSession(userId); await showUsageList(chatId, messageId, 0); return; }
      if (parts[0] === 'usage') { clearSession(userId); await showUsageList(chatId, messageId, parts[1]); return; }
      if (parts[0] === 'uv') { clearSession(userId); await showUsageClient(chatId, messageId, parts[1], parts[2]); return; }

      // ----- Generate Keys -----
      if (parts[0] === 'gen') {
        if (parts[1] === 'start') {
          clearSession(userId);
          setSession(userId, 'gen', 'menu', {});
          await edit(chatId, messageId, genTypeText(), genTypeKeyboard());
          return;
        }
        if (parts[1] === 'pick') {
          const tierPick = parts[2] === 'simple' ? 'simple' : 'pro';
          setSession(userId, 'gen', 'menu', { tier: tierPick });
          await edit(chatId, messageId, '🔑 <b>Generate ZYVEX Key</b> — ' + genTierLabel(tierPick) + '\n\nSelect duration for the new key:', genDurationKeyboard(false));
          return;
        }
        if (parts[1] === 'name') {
          const curName = getSession(userId);
          setSession(userId, 'gen', 'custom_name', { tier: curName && curName.data && curName.data.tier === 'simple' ? 'simple' : 'pro' });
          await edit(chatId, messageId, '✏️ <b>Custom Name Key</b>\n\nSend the custom key name (4–40 chars: letters, numbers, . _ -).\nExample: <code>VIP-2026-KEY</code>\n<i>No MRCY / MERCY branding allowed.</i>', [CANCEL_ROW]);
          return;
        }
        if (parts[1] === 'dur') {
          let code = parts[2];
          if (parts.length >= 4) {
            const legacy = { hourly: '1h', weekly: '7d', monthly: '30d', custom: 'cd' };
            code = legacy[parts[3]] || '1d';
          }
          const curDur = getSession(userId);
          const tierDur = curDur && curDur.data && curDur.data.tier === 'simple' ? 'simple' : 'pro';
          if (code === 'ch' || code === 'cd') {
            setSession(userId, 'gen', code === 'ch' ? 'hours' : 'days', { tier: tierDur });
            await edit(chatId, messageId, code === 'ch' ? '⏱ Send custom duration in <b>hours</b> (e.g. 2 or 12):' : '📅 Send custom duration in <b>days</b> (e.g. 5 or 45):', [CANCEL_ROW]);
            return;
          }
          const sec = genDurationSeconds(code);
          if (!sec) { await edit(chatId, messageId, genAskText(''), genDurationKeyboard(false)); return; }
          setSession(userId, 'gen', 'qty', { panel: '3105', durationSeconds: sec, customName: null, tier: tierDur, code });
          await edit(chatId, messageId, genQtyText({ tier: tierDur, durationSeconds: sec }), genQtyKeyboard(code));
          return;
        }
        if (parts[1] === 'qty') {
          const code = parts[2];
          const n = parseInt(parts[3], 10);
          const gs = getSession(userId);
          const ddata = gs && gs.flow === 'gen' ? gs.data : {};
          const tierQ = ddata.tier === 'simple' ? 'simple' : 'pro';
          let sec = ddata.durationSeconds;
          if (code !== 'custom') { const fs2 = genDurationSeconds(code); if (fs2) sec = fs2; }
          if (!sec || !Number.isFinite(n) || n < 1 || n > 100) {
            await edit(chatId, messageId, genTypeText(), genTypeKeyboard());
            return;
          }
          await finishGenKeys(chatId, userId, { panel: '3105', durationSeconds: sec, customName: null, tier: tierQ, note: '' }, n);
          return;
        }
        if (parts[1] === 'qc') {
          const code = parts[2];
          const gs = getSession(userId);
          const ddata = gs && gs.flow === 'gen' ? gs.data : {};
          const tierQ = ddata.tier === 'simple' ? 'simple' : 'pro';
          const fixedSec = code !== 'custom' ? genDurationSeconds(code) : 0;
          const sec = fixedSec || ddata.durationSeconds;
          if (!sec) { await edit(chatId, messageId, genTypeText(), genTypeKeyboard()); return; }
          setSession(userId, 'gen', 'count', { panel: '3105', durationSeconds: sec, customName: null, tier: tierQ, code });
          await edit(chatId, messageId, genQtyText({ tier: tierQ, durationSeconds: sec }) + '\n\nSend the number of keys (1–100):', [CANCEL_ROW]);
          return;
        }
        if (parts[1] === 'cndur') {
          const code = parts[2];
          const s = getSession(userId);
          if (!s || s.flow !== 'gen' || !s.data.customName) {
            await edit(chatId, messageId, 'Session expired. Tap ✏️ Custom Name Key again or open /gen.', [[btn('🔑 Generate Keys', 'm:gen')], HOME_ROW]);
            return;
          }
          if (code === 'ch' || code === 'cd') {
            s.step = code === 'ch' ? 'hours' : 'days';
            await edit(chatId, messageId, code === 'ch' ? '⏱ Send custom duration in <b>hours</b> (e.g. 2 or 12):' : '📅 Send custom duration in <b>days</b> (e.g. 5 or 45):', [CANCEL_ROW]);
            return;
          }
          const sec = genDurationSeconds(code);
          if (!sec) return;
          s.data.durationSeconds = sec;
          await finishGenKeys(chatId, userId, s.data, 1);
          return;
        }
        await edit(chatId, messageId, genAskText(''), genDurationKeyboard(false));
        return;
      }

      // ----- Manage Keys -----
      if (parts[0] === 'kshow') {
        const k = findKey(parts.slice(1).join(':'));
        if (!k) { await edit(chatId, messageId, '❌ <b>Key Not Found</b>', [[btn('🔍 Search Again', 'm:keys')], HOME_ROW]); return; }
        await edit(chatId, messageId, keyPanelText(k), keyPanelKeyboard(k));
        return;
      }
      if (parts[0] === 'kx') {
        const act = parts[parts.length - 1];
        const key = parts.slice(1, -1).join(':');
        const k = findKey(key);
        if (!k) { await edit(chatId, messageId, '❌ <b>Key Not Found</b>', [[btn('🔍 Search Again', 'm:keys')], HOME_ROW]); return; }
        if (act === 'ext' || act === 'red') {
          await edit(chatId, messageId, (act === 'ext' ? '➕ <b>ADD TIME</b>' : '➖ <b>CUT TIME</b>') + '\n' + SEP + '\n🔐 <b>Key:</b> <code>' + esc(k.key) + '</code>\n\n⚡ <b>Quick presets</b> — or choose a custom unit below:', [
            [btn('⚡ 1 Day', 'kq:' + key + ':' + act + ':day:1'), btn('⚡ 7 Days', 'kq:' + key + ':' + act + ':day:7'), btn('⚡ 30 Days', 'kq:' + key + ':' + act + ':day:30')],
            [btn('⏱ Minutes', 'ku:' + key + ':' + act + ':min'), btn('🕐 Hours', 'ku:' + key + ':' + act + ':hour')],
            [btn('📅 Days', 'ku:' + key + ':' + act + ':day'), btn('🗓 Weeks', 'ku:' + key + ':' + act + ':week'), btn('📆 Months', 'ku:' + key + ':' + act + ':month')],
            [btn('◀ Back to Key', 'kshow:' + key), btn('🏠 Main Menu', 'home')]
          ]);
          return;
        }
        return;
      }
      if (parts[0] === 'kq') {
        const qamt = parseInt(parts[parts.length - 1], 10);
        const qact = parts[parts.length - 2];
        const qkey = parts.slice(1, -2).join(':');
        const k = findKey(qkey);
        if (!k) { await edit(chatId, messageId, '❌ <b>Key Not Found</b>', [[btn('🔍 Search / Manage Key', 'key:search')], HOME_ROW]); return; }
        const qerr = performKeyDuration(k, qact === 'red' ? 'reduce' : 'extend', qamt, 'days');
        await showKeyPanel(chatId, messageId, k, qerr ? '⚠️ ' + esc(qerr) : (qact === 'red' ? '➖ <b>Cut Time</b> — ' : '➕ <b>Add Time</b> — ') + '<b>' + qamt + ' day(s)</b> applied.');
        return;
      }
      if (parts[0] === 'ku') {
        const unit = parts[parts.length - 1];
        const act = parts[parts.length - 2];
        const key = parts.slice(1, -2).join(':');
        const unitMap = { min: ['minutes', 60], hour: ['hours', 3600], day: ['days', 86400], week: ['weeks', 604800], month: ['months', 2592000] };
        const u = unitMap[unit] || ['days', 86400];
        setSession(userId, 'key_amount', '', { key, action: act === 'red' ? 'reduce' : 'extend', unit: u[0] });
        await edit(chatId, messageId, (act === 'red' ? '➖ Cut Time' : '➕ Add Time') + ' — <code>' + esc(ctx.normalizeKey(key)) + '</code>\n\nBy how many <b>' + u[0] + '</b>? Send a number:', [CANCEL_ROW]);
        return;
      }
      if (parts[0] === 'kuse') {
        const k = findKey(parts.slice(1).join(':'));
        if (!k) { await edit(chatId, messageId, '❌ <b>Key Not Found</b>', [[btn('🔍 Search Again', 'm:keys')], HOME_ROW]); return; }
        const wasDisabled = k.status === 'disabled';
        if (wasDisabled) k.status = 'active';
        let prefix = '';
        const st = ctx.computeKeyStatus(k);
        if (st === 'expired') {
          prefix = '⌛ <b>Key is expired.</b> Use ➕ Plus Time to extend it first.';
        } else if (st === 'unused') {
          k.activatedAt = ctx.nowIso();
          if (!k.expiresAt) k.expiresAt = new Date(Date.now() + ctx.durationSecondsFor(k) * 1000).toISOString();
          k.lastUsedAt = ctx.nowIso();
          k.status = 'active';
          ctx.logKeyUsage(k, 'activated', 'Activated via Telegram (Use Key)', 'admin:telegram');
          ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_use', k.key, 'Key activated via Use Key');
          prefix = '✅ <b>Key activated</b> — you can use it now.';
        } else {
          prefix = wasDisabled ? '▶️ <b>Key enabled</b> — it is active again.' : 'ℹ️ <b>Key is already active.</b>';
        }
        ctx.saveDb();
        await showKeyPanel(chatId, messageId, k, prefix);
        return;
      }
      if (parts[0] === 'kpause' || parts[0] === 'kresume') {
        const k = findKey(parts.slice(1).join(':'));
        if (!k) { await edit(chatId, messageId, '❌ <b>Key Not Found</b>', [[btn('🔍 Search / Manage Key', 'key:search')], HOME_ROW]); return; }
        const wantPause = parts[0] === 'kpause';
        if (wantPause) {
          k.status = 'disabled';
        } else {
          k.status = 'active';
          if (ctx.computeKeyStatus(k) === 'expired') {
            await showKeyPanel(chatId, messageId, k, '⌛ <b>Key is expired.</b> Use ➕ Add Time to extend it first.');
            return;
          }
        }
        ctx.logKeyUsage(k, wantPause ? 'paused' : 'resumed', wantPause ? 'Paused via Telegram (Admin Board)' : 'Resumed via Telegram (Admin Board)', 'admin:telegram');
        ctx.logActivity(k.origin || 'global', 'admin:telegram', wantPause ? 'key_pause' : 'key_resume', k.key, wantPause ? 'Key paused via Admin Board' : 'Key resumed via Admin Board');
        ctx.saveDb();
        await showKeyPanel(chatId, messageId, k, wantPause ? '⏸ <b>Key paused</b> — key access is suspended until resumed.' : '▶️ <b>Key resumed</b> — key access is active again.');
        return;
      }
      if (parts[0] === 'kreset') {
        const k = findKey(parts.slice(1).join(':'));
        if (!k) { await edit(chatId, messageId, '❌ <b>Key Not Found</b>', [[btn('🔍 Search Again', 'm:keys')], HOME_ROW]); return; }
        await edit(chatId, messageId, '🔄 <b>Reset Key</b> — <code>' + esc(k.key) + '</code>?\n\nDevice / HWID binding, activation and expiry will be reset.', [
          [btn('✅ Yes, reset key', 'kdo:reset:' + k.key), btn('✖ Cancel', 'kshow:' + k.key)]
        ]);
        return;
      }
      if (parts[0] === 'kdel') {
        const k = findKey(parts.slice(1).join(':'));
        if (!k) { await edit(chatId, messageId, '❌ <b>Key Not Found</b>', [[btn('🔍 Search Again', 'm:keys')], HOME_ROW]); return; }
        await edit(chatId, messageId, '🗑 <b>Delete Key</b> — <code>' + esc(k.key) + '</code>?\n\nThis permanently deletes the key. Connected devices lose access immediately.', [
          [btn('✅ Yes, delete key', 'kdo:delete:' + k.key), btn('✖ Cancel', 'kshow:' + k.key)]
        ]);
        return;
      }
      if (parts[0] === 'kdo') {
        const act = parts[1];
        const k = findKey(parts.slice(2).join(':'));
        if (!k) { await edit(chatId, messageId, '❌ <b>Key Not Found</b>', [[btn('🔍 Search Again', 'm:keys')], HOME_ROW]); return; }
        if (act === 'reset') {
          k.activatedAt = null; k.expiresAt = null; k.deviceId = null; k.lastUsedAt = null;
          ctx.getDb().sessions = ctx.getDb().sessions.filter((ss) => ss.key !== k.key);
          ctx.logKeyUsage(k, 'reset', 'Reset via Telegram (Admin Board): device/HWID binding, activation and expiry cleared', 'admin:telegram');
          ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_reset', k.key, 'Reset via Admin Board');
          ctx.saveDb();
          await showKeyPanel(chatId, messageId, k, '✅ <b>Key reset</b> — device / HWID binding and activation cleared.');
          return;
        }
        if (act === 'delete') {
          ctx.getDb().keys = ctx.getDb().keys.filter((x) => x.key !== k.key);
          ctx.getDb().sessions = ctx.getDb().sessions.filter((ss) => ss.key !== k.key);
          ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_delete', k.key, 'Deleted via Admin Board');
          ctx.saveDb();
          await edit(chatId, messageId, '🗑 <b>Key deleted permanently</b>\n\n<code>' + esc(k.key) + '</code> was removed. Connected devices lost access immediately.', [
            [btn('🔍 Manage Keys', 'm:keys'), btn('🏠 Main Menu', 'home')]
          ]);
          return;
        }
        return;
      }

      // ----- Slots -----
      if (data === 'slotnew') {
        clearSession(userId);
        setSession(userId, 'slot_new', 'name', {});
        await edit(chatId, messageId, '➕ <b>Add New Slot</b>\n\nStep 1/3 — Send the <b>Slot Name</b>:', [CANCEL_ROW]);
        return;
      }
      if (parts[0] === 'sncat') {
        const s = getSession(userId);
        if (!s || s.flow !== 'slot_new' || !s.data.name) { await edit(chatId, messageId, 'Session expired. Tap ➕ Add New again.', [[btn('🎛 Manage Slots', 'm:slots')], HOME_ROW]); return; }
        if (!CATEGORIES.some((c) => c.id === parts[1])) return;
        s.data.sec = parts[1];
        s.data.ed = '3105';
        s.step = 'game';
        const meta = catMeta(parts[1]);
        await edit(chatId, messageId, '➕ <b>Add New Slot</b>\n\n📌 Slot Name: <b>' + esc(s.data.name) + '</b>\n' + meta.icon + ' Category: <b>' + meta.title + '</b> • 📦 3105\n\n🎮 Step 3/3 — Select the <b>Game Version</b>:', [
          [btn('🔥 Free Fire Normal', 'sng:normal'), btn('👑 Free Fire MAX', 'sng:max')],
          [btn('✖ Cancel', 'c:cancel')]
        ]);
        return;
      }
      if (parts[0] === 'sng') {
        const s = getSession(userId);
        if (!s || s.flow !== 'slot_new' || !s.data.ed) { await edit(chatId, messageId, 'Session expired. Tap ➕ Add New again.', [[btn('📂 Manage Slots', 'm:slots')], HOME_ROW]); return; }
        const g = parts[1] === 'max' ? 'max' : 'normal';
        const d = s.data;
        d.ed = '3105';
        const db = ctx.getDb();
        const e = db.editions[d.ed];
        const id = 'f_' + crypto.randomBytes(6).toString('hex');
        const feature = { id, name: d.name, subtitle: '', icon: catDefaultIcon(d.sec), fileName: '', size: 0, enabled: true, updatedAt: ctx.nowIso() };
        const list = e.games[g].sections[d.sec] || (e.games[g].sections[d.sec] = []);
        list.push(feature);
        e.updatedAt = ctx.nowIso();
        ctx.logActivity(d.ed, 'admin:telegram', 'feature_add', feature.name, g + '/' + d.sec + ' • slot created');
        ctx.saveDb();
        clearSession(userId);
        await showSlot(chatId, messageId, d.ed, d.sec, g, id, '✅ <b>Slot created</b> — now upload a file for this slot.');
        return;
      }
      if (parts[0] === 'slot') {
        const [_, ed, sec, g, fid] = parts;
        clearSession(userId);
        await showSlot(chatId, messageId, ed, sec, g, fid);
        return;
      }
      if (parts[0] === 'sl') {
        const act = parts[1];
        const [ed, sec, g, fid] = parts.slice(2);
        const f = findFeatureById(ed, sec, g, fid);
        if (!f) { await edit(chatId, messageId, '❌ Slot not found.', [[btn('📂 Manage Slots', 'm:slots')], HOME_ROW]); return; }
        if (act === 'name' || act === 'desc') {
          setSession(userId, 'slot_edit', act, { ed, sec, g, fid, field: act });
          await edit(chatId, messageId, act === 'name'
            ? '✏️ <b>Edit Slot Name</b> — <b>' + esc(f.name) + '</b>\n\nSend the new slot name:'
            : '✏️ <b>Edit Slot Description</b> — <b>' + esc(f.name) + '</b>\n\nSend the new description (or <code>-</code> to clear):', [CANCEL_ROW]);
          return;
        }
        if (act === 'up') {
          setSession(userId, 'slot_upload', 'file', { ed, sec, g, fid });
          await edit(chatId, messageId, '📤 <b>Upload Slot File</b> — <b>' + esc(f.name) + '</b>\n\nSend the file as a Telegram document (any file, max 20 MB).\n' + (f.fileName ? '♻️ The existing file will be replaced.' : 'This file will appear in the External app automatically.'), [CANCEL_ROW]);
          return;
        }
        if (act === 'dl') { await sendSlotDocument(chatId, ed, sec, g, fid); return; }
        if (act === 'info') {
          const hasFile = !!(f.fileName && fs.existsSync(path.join(ctx.FILES_DIR, f.fileName)));
          const extra = [
            '',
            '📋 <b>FILE DETAILS</b>',
            '📎 <b>Stored File:</b> ' + (f.fileName ? '<code>' + esc(f.fileName) + '</code>' : '<i>No file uploaded</i>'),
            '📦 <b>Size:</b> ' + (f.fileName ? (Number(f.size) / 1024).toFixed(1) + ' KB' : '—'),
            '💾 <b>On Server:</b> ' + (f.fileName ? (hasFile ? '✅ Present' : '❌ Missing') : '—'),
            '🎯 <b>Section:</b> ' + sec + ' • <b>Game:</b> ' + (g === 'max' ? 'Free Fire MAX' : 'Free Fire Normal') + ' • <b>Version:</b> ' + ed,
            '🔐 <b>Lock State:</b> ' + (f.enabled === false ? '🔒 Locked' : '🔓 Unlocked'),
            '🕒 <b>Last Updated:</b> ' + esc(fmtDate(f.updatedAt || ''))
          ].join('\n');
          await edit(chatId, messageId, slotInfoText(ed, sec, g, f) + extra, [
            [btn(f.fileName ? '✏️ Edit File' : '📤 Add File', 'sl:up:' + ed + ':' + sec + ':' + g + ':' + fid), btn('📝 Add Description', 'sl:desc:' + ed + ':' + sec + ':' + g + ':' + fid)],
            [btn('◀ Back to Slot', 'slot:' + ed + ':' + sec + ':' + g + ':' + fid), btn('🎛 Slots', 'm:slots')]
          ]);
          return;
        }
        if (act === 'delfile') {
          if (!f.fileName) { await showSlot(chatId, messageId, ed, sec, g, fid, 'ℹ️ This slot has no file to delete.'); return; }
          await edit(chatId, messageId, '🗑 <b>Delete File</b> — <code>' + esc(f.fileName) + '</code>?\n\nSlot: <b>' + esc(f.name) + '</b>\n' + catMeta(sec).icon + ' ' + catMeta(sec).title + ' • Version ' + ed + ' • ' + (g === 'max' ? 'Free Fire MAX' : 'Free Fire Normal') + '\n\nOnly this slot is changed. Other slots are not affected.', [
            [btn('✅ Yes, delete file', 'sl:delfilec:' + ed + ':' + sec + ':' + g + ':' + fid), btn('✖ Cancel', 'slot:' + ed + ':' + sec + ':' + g + ':' + fid)]
          ]);
          return;
        }
        if (act === 'delfilec') {
          clearSession(userId);
          const removedFile = f.fileName;
          if (removedFile) {
            const shared = slotFileRefs(removedFile) - 1;
            f.fileName = '';
            f.size = 0;
            f.updatedAt = ctx.nowIso();
            ctx.getDb().editions[ed].updatedAt = ctx.nowIso();
            if (shared <= 0) {
              try { fs.unlinkSync(path.join(ctx.FILES_DIR, removedFile)); } catch (err) {}
            }
            ctx.logActivity(ed, 'admin:telegram', 'feature_update', f.name, g + '/' + sec + ' • file deleted (' + removedFile + ') • only this slot' + (shared > 0 ? ' • shared by ' + shared + ' other slot(s)' : ''));
            ctx.saveDb();
          }
          await showSlot(chatId, messageId, ed, sec, g, fid, '🗑 <b>File deleted</b> — this slot has no file now. Other slots are unchanged.');
          return;
        }
        if (act === 'lock') {
          // Per-slot lock only: changing this slot never touches any other slot.
          f.enabled = f.enabled === false;
          f.updatedAt = ctx.nowIso();
          const lockedNow = f.enabled === false;
          ctx.getDb().editions[ed].updatedAt = ctx.nowIso();
          ctx.logActivity(ed, 'admin:telegram', 'feature_update', f.name, g + '/' + sec + ' • ' + (lockedNow ? 'LOCKED (hidden from app)' : 'UNLOCKED (visible in app)') + ' • only this slot');
          ctx.saveDb();
          await showSlot(chatId, messageId, ed, sec, g, fid, lockedNow ? '🔒 <b>Slot locked</b> — hidden from the External app. File and description are kept.' : '🔓 <b>Slot unlocked</b> — visible in the External app again.');
          return;
        }
        if (act === 'del') {
          await edit(chatId, messageId, '🗑 <b>Delete Slot</b> — <b>' + esc(f.name) + '</b>?\n\nCategory: ' + catMeta(sec).title + ' • Version ' + ed + ' • ' + (g === 'max' ? 'Free Fire MAX' : 'Free Fire Normal') + '\nThe slot and its uploaded file will be permanently removed from the app.', [
            [btn('✅ Yes, delete slot', 'sl:delc:' + ed + ':' + sec + ':' + g + ':' + fid), btn('✖ Cancel', 'slot:' + ed + ':' + sec + ':' + g + ':' + fid)]
          ]);
          return;
        }
        if (act === 'delc') {
          const e = ctx.getDb().editions[ed];
          const list = e.games[g].sections[sec] || [];
          const idx = list.findIndex((x) => x.id === fid);
          if (idx >= 0) {
            const removed = list.splice(idx, 1)[0];
            e.updatedAt = ctx.nowIso();
            if (removed.fileName && slotFileRefs(removed.fileName) === 0) {
              try { fs.unlinkSync(path.join(ctx.FILES_DIR, removed.fileName)); } catch (err) {}
            }
            ctx.logActivity(ed, 'admin:telegram', 'feature_delete', removed.name, g + '/' + sec + ' • slot deleted via Admin Board');
            ctx.saveDb();
          }
          await edit(chatId, messageId, '🗑 <b>Slot deleted permanently</b>.\n\nReturning to slots list…', [[btn('📂 Manage Slots', 'm:slots')], HOME_ROW]);
          return;
        }
        return;
      }
      if (parts[0] === 'dl') {
        const [ed, sec, g, fid] = parts.slice(1);
        await sendSlotDocument(chatId, ed, sec, g, fid);
        return;
      }

      // ----- Edit Option Names -----
      if (parts[0] === 'eop') {
        const [ed, sec, g, fid] = parts.slice(1);
        const f = findFeatureById(ed, sec, g, fid);
        if (!f) { await edit(chatId, messageId, '❌ Option not found.', [[btn('✏️ Edit Option Names', 'm:opts')], HOME_ROW]); return; }
        setSession(userId, 'opt_rename', '', { ed, sec, g, fid });
        await edit(chatId, messageId, '✏️ <b>Edit Option Name</b>\n\nCurrent name: <b>' + esc(f.name) + '</b>\n' + catMeta(sec).icon + ' ' + catMeta(sec).title + ' • Version ' + ed + ' • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal') + '\n\nSend the new display name:', [CANCEL_ROW]);
        return;
      }

      // ----- Channel Link -----
      if (data === 'chan:set') {
        setSession(userId, 'channel_set', '', {});
        await edit(chatId, messageId, '📢 <b>Channel Link</b>\n\nSend the new channel link (must start with http:// or https://):\n\nCurrent: <code>' + esc(loadBoard().channelLink) + '</code>', [CANCEL_ROW]);
        return;
      }

      // ----- Maintenance Mode -----
      if (data === 'maint:tog') {
        const b = loadBoard();
        b.maintenance.enabled = !b.maintenance.enabled;
        saveBoard();
        ctx.logActivity('global', 'admin:telegram', 'board_maintenance', 'maintenance', 'Maintenance mode ' + (b.maintenance.enabled ? 'ON' : 'OFF'));
        ctx.saveDb();
        await showMaintenance(chatId, messageId, b.maintenance.enabled ? '🛑 <b>Maintenance mode turned ON</b> — app access disabled for normal users.' : '🟢 <b>Maintenance mode turned OFF</b> — app access restored.');
        return;
      }
      if (data === 'maint:msg') {
        setSession(userId, 'maint_msg', '', {});
        await edit(chatId, messageId, '💬 <b>Maintenance Message</b>\n\nSend the message users will see while maintenance mode is ON (or send <code>-</code> to reset default):', [CANCEL_ROW]);
        return;
      }

      // ----- Reseller key credit prices -----
      if (parts[0] === 'rspr') {
        const dur = RESELLER_DURATIONS.find((x) => x.code === parts[1]);
        if (!dur) { await edit(chatId, messageId, 'Session expired.', [[btn('💳 Key Credit Prices', 'rs:prices')], HOME_ROW]); return; }
        setSession(userId, 'rs_price', '', { code: dur.code });
        await edit(chatId, messageId, '💳 <b>Key Credit Price</b> — ' + dur.label + '\n\nCurrent: <b>' + resellerPrice(dur.code) + ' Credits</b>\n\nSend the new credit price (0–100000):', [CANCEL_ROW]);
        return;
      }

      // ----- Resellers -----
      if (parts[0] === 'rs') {
        const act = parts[1];
        if (act === 'add') {
          setSession(userId, 'rs_board', 'add_id', {});
          await edit(chatId, messageId, '➕ <b>Add Reseller</b>\n\nSend the reseller <b>Telegram User ID</b> (numeric).', [CANCEL_ROW]);
          return;
        }
        if (act === 'list') {
          const b = loadBoard();
          const lines = ['📋 <b>List Resellers</b>', ''];
          if (!b.resellers.length) lines.push('No resellers registered yet.');
          else b.resellers.forEach((r, i) => { lines.push((i + 1) + '. ' + resellerLine(r)); });
          lines.push('', 'Total: <b>' + b.resellers.length + '</b>');
          const rows = b.resellers.slice(0, 12).map((r) => [btn('📜 ' + r.telegramId + ' • ' + (Number(r.credits) || 0) + ' Credits', 'rs:view:' + r.telegramId)]);
          rows.push([btn('➕ Add Reseller', 'rs:add'), btn('🔄 Refresh', 'rs:list')]);
          rows.push([btn('🏪 Resellers', 'm:rsl'), btn('🏠 Main Menu', 'home')]);
          await edit(chatId, messageId, lines.join('\n'), rows);
          return;
        }
        if (act === 'view') {
          const r = findReseller(parts[2]);
          if (!r) { await edit(chatId, messageId, '❌ Reseller not found.', [[btn('📋 List Resellers', 'rs:list')], HOME_ROW]); return; }
          const lines = [];
          lines.push('📜 <b>Reseller Details &amp; Credit History</b>');
          lines.push('');
          lines.push('🆔 Telegram ID: <code>' + esc(r.telegramId) + '</code>');
          lines.push('💰 Credit Balance: <b>' + (Number(r.credits) || 0) + '</b>');
          lines.push('📅 Day Keys Allowed: <b>' + (Number(r.dayKeys) || 0) + '</b> • ⏱ Hour Keys Allowed: <b>' + (Number(r.hourKeys) || 0) + '</b>');
          lines.push('🔑 Keys Generated: <b>' + (Number(r.keysGenerated) || 0) + '</b>');
          lines.push('');
          const hist = Array.isArray(r.history) ? r.history.slice(-12).reverse() : [];
          if (hist.length) {
            lines.push('🧾 <b>Transactions:</b>');
            hist.forEach((h) => {
              if (h.type === 'key_generate') {
                lines.push('• 🔑 <code>' + esc(h.key) + '</code> — ' + esc(h.duration) + ' • -' + h.credits + ' Credits • Balance: ' + h.balanceAfter + ' <i>' + esc(fmtDate(h.at)) + '</i>');
              } else if (h.type === 'admin_dayKeys' || h.type === 'admin_hourKeys' || h.type === 'admin_credits') {
                const lbl = h.type === 'admin_dayKeys' ? 'Day Keys' : h.type === 'admin_hourKeys' ? 'Hour Keys' : 'Credits';
                lines.push('• ➕ +' + h.amount + ' ' + lbl + ' • Balance: ' + h.balanceAfter + ' <i>' + esc(fmtDate(h.at)) + '</i>');
              } else {
                lines.push('• ' + esc(String(h.type || 'record')) + ' <i>' + esc(fmtDate(h.at)) + '</i>');
              }
            });
          } else lines.push('No transactions yet.');
          await edit(chatId, messageId, lines.join('\n').slice(0, 4096), [[btn('🔄 Refresh', 'rs:view:' + r.telegramId), btn('📋 List Resellers', 'rs:list')], [btn('🏪 Resellers', 'm:rsl'), btn('🏠 Main Menu', 'home')]]);
          return;
        }
        if (act === 'day' || act === 'hour' || act === 'credit') {
          const field = act === 'day' ? 'dayKeys' : act === 'hour' ? 'hourKeys' : 'credits';
          const label = act === 'day' ? 'Day Keys' : act === 'hour' ? 'Hour Keys' : 'Credits';
          setSession(userId, 'rs_board', 'target', { field });
          await edit(chatId, messageId, (act === 'day' ? '📅 <b>Add Day Keys</b>' : act === 'hour' ? '⏱ <b>Add Hour Keys</b>' : '💰 <b>Add Credits</b>') + '\n\nSend the reseller <b>Telegram User ID</b>:', [CANCEL_ROW]);
          void label;
          return;
        }
        if (act === 'rm') {
          setSession(userId, 'rs_board', 'rm_id', {});
          await edit(chatId, messageId, '🗑 <b>Remove Reseller</b>\n\nSend the reseller <b>Telegram User ID</b>:', [CANCEL_ROW]);
          return;
        }
        if (act === 'rmc') {
          const b = loadBoard();
          const r = findReseller(parts[2]);
          if (r) {
            b.resellers = b.resellers.filter((x) => String(x.telegramId) !== String(r.telegramId));
            saveBoard();
            ctx.logActivity('global', 'admin:telegram', 'reseller_board_remove', r.telegramId, 'Reseller removed from Admin Board');
            ctx.saveDb();
          }
          await edit(chatId, messageId, '🗑 <b>Reseller removed</b>' + (r ? '\n\n<code>' + esc(r.telegramId) + '</code> was removed from the board database.' : ''), [[btn('🏪 Resellers', 'm:rsl')], HOME_ROW]);
          return;
        }
        if (act === 'prices') { clearSession(userId); await showResellerPrices(chatId, messageId); return; }
      }
    } catch (err) {
      await send(chatId, '⚠️ Error: ' + esc(err.message || 'unknown'));
    }
  }

  async function handleUpdate(update) {
    if (update.message) await handleMessage(update.message);
    else if (update.callback_query) await handleCallback(update.callback_query);
  }

  // ---------- Polling loop ----------
  async function pollOnce() {
    const res = await api('getUpdates', { offset, timeout: POLL_TIMEOUT, allowed_updates: ['message', 'callback_query'] }).catch(() => null);
    if (!res || !res.ok || !Array.isArray(res.result)) return;
    for (const update of res.result) {
      offset = update.update_id + 1;
      try { await handleUpdate(update); } catch (e) { console.log('[telegram] update error: ' + (e && e.message)); }
    }
  }
  async function loop() {
    running = true;
    const me = await api('getMe', {}).catch(() => null);
    if (me && me.ok) {
      botUsername = (me.result && me.result.username) || '';
      console.log('[telegram] bot connected as @' + botUsername + ' (Admin Board)');
    } else {
      console.log('[telegram] getMe failed — check TELEGRAM_BOT_TOKEN');
    }
    try { await api('deleteWebhook', { allowed_updates: ['message', 'callback_query'] }); } catch (e) {}
    while (running) {
      try { await pollOnce(); } catch (e) {}
      await sleep(POLL_INTERVAL);
    }
  }

  loadBoard();
  console.log('[telegram] Admin Board storage: ' + BOARD_FILE);
  loop().catch((e) => console.log('[telegram] loop crashed: ' + (e && e.message)));
}

module.exports = { start };
