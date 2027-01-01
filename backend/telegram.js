/*
 * MRCY / Demon External — Telegram Admin Bot (zero dependencies)
 *
 * Full admin control through Telegram:
 *   - Secure pairing: /auth <ADMIN_PASSWORD> binds the Telegram user as admin
 *   - Universal keys: generate, list/filter, details, history, extend, reduce,
 *     change expiry, enable/disable, reset device, delete
 *   - Users & Devices: activated keys, device binding, duration, permissions
 *   - Resellers: create/edit, credits +/-, durations, batch/key limits,
 *     reset password, suspend/activate, activity, delete
 *   - Content: per panel (3105/3106) game/section features, visibility toggle,
 *     delete, add feature (.3105/.3106 upload)
 *   - IPAs & app updates: upload IPA (document or URL), delete, update settings
 *   - Pricing per panel, Activity log, Admin management
 *
 * Secrets are NEVER stored in this file: the bot token is read from the
 * TELEGRAM_BOT_TOKEN environment variable (or /opt/mrcy-backend/.env).
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

function start(ctx) {
  const TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!TOKEN) {
    console.log('[telegram] TELEGRAM_BOT_TOKEN not set — Telegram bot disabled');
    return;
  }
  const API_BASE = String(process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
  const IS_CUSTOM_API = API_BASE !== 'https://api.telegram.org';
  const POLL_TIMEOUT = Number(process.env.TELEGRAM_POLL_TIMEOUT || (IS_CUSTOM_API ? 0 : 25));
  const POLL_INTERVAL = Number(process.env.TELEGRAM_POLL_INTERVAL || (IS_CUSTOM_API ? 300 : 800));
  const envAdmins = String(process.env.TELEGRAM_ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const sessions = new Map(); // userId -> { flow, step, data, expires }
  let offset = 0;
  let running = false;
  let botUsername = '';

  const esc = ctx.esc;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Telegram API ----------
  function api(method, params) {
    return new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify(params || {}));
      const url = new URL(`${API_BASE}/bot${TOKEN}/${method}`);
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
    // Photo/VIP card message: edit its caption instead of text.
    return api('editMessageCaption', {
      chat_id: chatId, message_id: messageId, caption: String(text).slice(0, 1024),
      parse_mode: 'HTML',
      reply_markup: keyboard ? { inline_keyboard: keyboard } : undefined
    }).catch(() => null);
  }
  const BANNER_PATH = path.join(__dirname, 'public', 'mrcy-bot-banner.png');
  async function sendPhoto(chatId, caption, keyboard) {
    try {
      if (!fs.existsSync(BANNER_PATH)) return send(chatId, caption, keyboard);
      const file = fs.readFileSync(BANNER_PATH);
      const boundary = '----mrcyBot' + Date.now().toString(16) + Math.random().toString(16).slice(2);
      const chunks = [];
      const field = (name, value) => chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n'));
      field('chat_id', String(chatId));
      field('caption', String(caption).slice(0, 1024));
      field('parse_mode', 'HTML');
      if (keyboard) field('reply_markup', JSON.stringify({ inline_keyboard: keyboard }));
      chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="photo"; filename="mrcy-banner.png"\r\nContent-Type: image/png\r\n\r\n'));
      chunks.push(file);
      chunks.push(Buffer.from('\r\n--' + boundary + '--\r\n'));
      const body = Buffer.concat(chunks);
      const url = new URL(API_BASE + '/bot' + TOKEN + '/sendPhoto');
      const lib = url.protocol === 'http:' ? http : https;
      const res = await new Promise((resolve, reject) => {
        const req = lib.request({
          hostname: url.hostname, port: url.port || (url.protocol === 'http:' ? 80 : 443), path: url.pathname + url.search, method: 'POST',
          headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length }
        }, (r) => {
          let data = ''; r.on('data', (c) => data += c); r.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { resolve({ ok: false }); } });
        });
        req.setTimeout(45000, () => req.destroy(new Error('telegram timeout')));
        req.on('error', reject);
        req.end(body);
      });
      if (res && res.ok) return res;
    } catch (e) {}
    return send(chatId, caption, keyboard);
  }
  async function answer(id, text) { return api('answerCallbackQuery', { callback_query_id: id, text: text || '' }).catch(() => null); }
  function downloadToFile(filePath, dest) {
    return new Promise((resolve, reject) => {
      const url = new URL(`${API_BASE}/file/bot${TOKEN}/${filePath}`);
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
  function downloadURLToFile(urlString, dest, maxBytes) {
    return new Promise((resolve, reject) => {
      let url;
      try { url = new URL(urlString); } catch (e) { reject(new Error('Invalid URL')); return; }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') { reject(new Error('Only http/https URLs supported')); return; }
      const lib = url.protocol === 'http:' ? http : https;
      const req = lib.get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          downloadURLToFile(new URL(res.headers.location, url).toString(), dest, maxBytes).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) { reject(new Error('HTTP ' + res.statusCode)); res.resume(); return; }
        let total = 0;
        const out = fs.createWriteStream(dest);
        res.on('data', (c) => {
          total += c.length;
          if (maxBytes && total > maxBytes) { req.destroy(new Error('File too large')); res.destroy(); out.destroy(); }
        });
        res.pipe(out);
        out.on('finish', () => resolve(fs.statSync(dest).size));
        out.on('error', reject);
      });
      req.setTimeout(180000, () => req.destroy(new Error('Download timeout')));
      req.on('error', reject);
    });
  }

  // ---------- Auth & sessions ----------
  function admins() {
    const db = ctx.getDb();
    if (!db.telegram) db.telegram = { adminIds: [] };
    const set = new Set((db.telegram.adminIds || []).map(String));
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

  // ---------- Keyboards ----------
  const btn = (text, data) => ({ text, callback_data: String(data).slice(0, 64) });
  const CANCEL_ROW = [btn('✖ Cancel', 'c:cancel')];

  const CATEGORIES = [
    { id: 'app', title: 'App', icon: '📱' },
    { id: 'hologram', title: 'Hologram', icon: '💠' },
    { id: 'skin', title: 'Mod Skin', icon: '👕' },
    { id: 'extras', title: 'Extras', icon: '🧩' }
  ];
  function catMeta(sec) { return CATEGORIES.find((c) => c.id === sec) || { id: sec, title: sec, icon: '📦' }; }
  function catDefaultIcon(sec) { return sec === 'skin' ? 'tshirt.fill' : sec === 'hologram' ? 'cube.transparent' : 'square.grid.2x2.fill'; }
  function versionsKeyboard() {
    return [
      [btn('📱 3105', 'v:3105'), btn('📱 3106', 'v:3106')],
      [btn('📊 Stats', 'menu:stats'), btn('🔑 Keys', 'keys:all:0')],
      [btn('🔄 Refresh', 'menu:main')]
    ];
  }

  // ---------- Formatting helpers ----------
  function fmtDate(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
  }
  function fmtDuration(sec) {
    sec = Math.round(Number(sec) || 0);
    if (sec % 86400 === 0 && sec >= 86400) { const d = sec / 86400; return d + ' day' + (d === 1 ? '' : 's'); }
    if (sec % 3600 === 0 && sec >= 3600) { const h = sec / 3600; return h + ' hour' + (h === 1 ? '' : 's'); }
    if (sec % 60 === 0 && sec >= 60) return (sec / 60) + ' min';
    return sec + ' sec';
  }
  function findKey(raw) {
    const key = ctx.normalizeKey(raw);
    return ctx.getDb().keys.find((k) => k.key === key) || null;
  }
  function statusBadge(k) {
    const st = ctx.computeKeyStatus(k);
    const icon = st === 'active' ? '🟢' : st === 'unused' ? '🟣' : st === 'expired' ? '🟠' : '🔴';
    return icon + ' ' + st.toUpperCase();
  }
  function statsText() {
    const db = ctx.getDb();
    const s5 = ctx.statsSnapshot('3105');
    const s6 = ctx.statsSnapshot('3106');
    const k = s6.keys;
    const lines = [];
    lines.push('🛡 <b>DEMON EXTERNAL — CONTROL CENTER</b>');
    lines.push('');
    lines.push('🔑 <b>Universal Keys</b> (work on 3105 + 3106)');
    lines.push(`• Total: <b>${k.total}</b>  • Active: <b>${k.active}</b>  • Unused: <b>${k.unused}</b>`);
    lines.push(`• Expired: <b>${k.expired}</b>  • Disabled: <b>${k.disabled}</b>  • Expiring &lt;24h: <b>${k.expiringSoon}</b>`);
    lines.push('');
    for (const [label, s] of [['3105 Panel', s5], ['3106 Panel', s6]]) {
      lines.push(`📱 <b>${label}</b>`);
      lines.push(`• Resellers: ${s.resellers.total} (active ${s.resellers.active}, suspended ${s.resellers.suspended})`);
      lines.push(`• Credits added: ${s.revenue.creditsAdded} • spent: ${s.revenue.creditsSpent} • remaining: ${s.revenue.creditsRemaining}`);
      lines.push(`• Transactions: ${s.revenue.transactions}`);
    }
    lines.push('');
    lines.push(`🕒 ${fmtDate(ctx.nowIso())}`);
    return lines.join('\n');
  }

  // ---------- Stats ----------
  async function showStats(chatId, messageId) {
    const text = statsText();
    const kb = [[btn('🔄 Refresh', 'menu:stats'), btn('🔑 Keys', 'menu:keys')], [btn('🏠 Main Menu', 'menu:main')]];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }

  // ---------- Keys list/detail ----------
  function keyListText() {
    const keys = ctx.getDb().keys;
    const s = { total: keys.length, active: 0, unused: 0, expired: 0, disabled: 0, expiringSoon: 0 };
    for (const k of keys) {
      const st = ctx.computeKeyStatus(k);
      s[st] = (s[st] || 0) + 1;
      if (st === 'active' && k.expiresAt) {
        const left = new Date(k.expiresAt).getTime() - Date.now();
        if (left > 0 && left <= 86400000) s.expiringSoon++;
      }
    }
    return `🔑 <b>Universal License Keys</b>\nTotal ${s.total} • 🟢 ${s.active} active • 🟣 ${s.unused} unused • 🟠 ${s.expired} expired • 🔴 ${s.disabled} disabled • ⏳ ${s.expiringSoon} expiring &lt;24h\n\nKeys generated from any panel work on both 3105 and 3106 apps.`;
  }
  async function showKeys(chatId, messageId, filter, page) {
    const keys = ctx.getDb().keys;
    filter = filter || 'all';
    const perPage = 8;
    let list = keys.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    if (filter === 'expiring') {
      list = list.filter((k) => {
        if (ctx.computeKeyStatus(k) !== 'active' || !k.expiresAt) return false;
        const left = new Date(k.expiresAt).getTime() - Date.now();
        return left > 0 && left <= 86400000;
      });
    } else if (filter !== 'all') {
      list = list.filter((k) => ctx.computeKeyStatus(k) === filter);
    }
    const pages = Math.max(1, Math.ceil(list.length / perPage));
    page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const slice = list.slice(page * perPage, page * perPage + perPage);
    const rows = [];
    slice.forEach((k) => {
      const st = ctx.computeKeyStatus(k);
      const icon = st === 'active' ? '🟢' : st === 'unused' ? '🟣' : st === 'expired' ? '🟠' : '🔴';
      rows.push([btn(`${icon} ${k.key} · ${fmtDuration(ctx.durationSecondsFor(k))}`, `key:${k.key}`)]);
    });
    rows.push([
      btn((filter === 'all' ? '• ' : '') + 'All', 'keys:all:0'),
      btn((filter === 'active' ? '• ' : '') + 'Active', 'keys:active:0'),
      btn((filter === 'unused' ? '• ' : '') + 'Unused', 'keys:unused:0')
    ]);
    rows.push([
      btn((filter === 'expired' ? '• ' : '') + 'Expired', 'keys:expired:0'),
      btn((filter === 'disabled' ? '• ' : '') + 'Disabled', 'keys:disabled:0'),
      btn((filter === 'expiring' ? '• ' : '') + 'Expiring', 'keys:expiring:0')
    ]);
    const nav = [];
    if (page > 0) nav.push(btn('◀ Prev', `keys:${filter}:${page - 1}`));
    nav.push(btn(`${page + 1}/${pages}`, 'noop'));
    if (page < pages - 1) nav.push(btn('Next ▶', `keys:${filter}:${page + 1}`));
    rows.push(nav);
    rows.push([btn('➕ Generate Keys', 'gen:start'), btn('🔄 Refresh', `keys:${filter}:${page}`)]);
    rows.push([btn('🏠 Main Menu', 'menu:main')]);
    const text = keyListText() + (list.length ? `\n\nShowing ${page * perPage + 1}–${Math.min(list.length, page * perPage + perPage)} of ${list.length}` : '\n\nNo keys in this filter.');
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }
  function keyDetailText(k) {
    const st = ctx.computeKeyStatus(k);
    const lines = [];
    lines.push(`🔑 <b>${esc(k.key)}</b>`);
    lines.push(`${statusBadge(k)}${k.createdBy && k.createdBy.type === 'reseller' ? '  •  🏪 ' + esc(k.createdBy.name || 'reseller') : '  •  👑 Admin'}`);
    lines.push(`⏳ Duration: <b>${esc(fmtDuration(ctx.durationSecondsFor(k)))}</b>${k.durationType ? ' (' + esc(k.durationType) + ')' : ''}`);
    lines.push(`📅 Created: ${esc(fmtDate(k.createdAt))}`);
    lines.push(`🔓 Activated: ${esc(fmtDate(k.activatedAt))}${k.deviceId ? '\n📱 Device: <code>' + esc(k.deviceId) + '</code>' : ''}`);
    lines.push(`⌛ Expires: ${esc(fmtDate(k.expiresAt))}`);
    if (k.expiresAt) {
      const left = new Date(k.expiresAt).getTime() - Date.now();
      lines.push(left > 0 ? `⏱ Time left: <b>${esc(fmtDuration(left / 1000))}</b>` : '⛔️ Expired');
    }
    if (k.note) lines.push(`📝 Note: ${esc(k.note)}`);
    const usage = (k.usage || []).slice(-5).reverse();
    if (usage.length) {
      lines.push('\n📜 <b>Recent usage</b>');
      usage.forEach((u) => lines.push(`• ${esc(u.action)} — ${esc(u.details || '')} <i>(${esc(fmtDate(u.at))})</i>`));
    }
    return lines.join('\n');
  }
  function keyDetailKeyboard(k) {
    const st = ctx.computeKeyStatus(k);
    const id = k.key;
    return [
      [btn('➕ Extend', `kx:${id}:ext`), btn('➖ Reduce', `kx:${id}:red`), btn('🗓 Expiry', `kx:${id}:exp`)],
      [btn(st === 'disabled' ? '✅ Enable' : '🚫 Disable', `kx:${id}:${st === 'disabled' ? 'enable' : 'disable'}`), btn('🔄 Reset Device', `kxc:${id}:reset`)],
      [btn('❌ Delete Key', `kxc:${id}:delete`)],
      [btn('🔄 Refresh', `key:${id}`), btn('◀ Keys', 'keys:all:0'), btn('🏠 Menu', 'menu:main')]
    ];
  }
  async function showKey(chatId, messageId, key) {
    const k = findKey(key);
    if (!k) { await answer('', 'Key not found'); return; }
    const text = keyDetailText(k);
    const kb = keyDetailKeyboard(k);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }

  // ---------- Users & devices ----------
  async function showUsers(chatId, messageId, page) {
    const db = ctx.getDb();
    const perPage = 8;
    const list = db.keys.filter((k) => k.activatedAt).sort((a, b) => String(b.lastUsedAt || b.activatedAt).localeCompare(String(a.lastUsedAt || a.activatedAt)));
    const pages = Math.max(1, Math.ceil(list.length / perPage));
    page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const slice = list.slice(page * perPage, page * perPage + perPage);
    const rows = [];
    slice.forEach((k) => {
      const st = ctx.computeKeyStatus(k);
      const icon = st === 'active' ? '🟢' : st === 'expired' ? '🟠' : st === 'disabled' ? '🔴' : '🟣';
      rows.push([btn(`${icon} ${k.key} · ${k.deviceId ? k.deviceId.slice(0, 10) + '…' : 'no device'}`, `usr:${k.key}`)]);
    });
    const nav = [];
    if (page > 0) nav.push(btn('◀ Prev', `users:${page - 1}`));
    nav.push(btn(`${page + 1}/${pages}`, 'noop'));
    if (page < pages - 1) nav.push(btn('Next ▶', `users:${page + 1}`));
    rows.push(nav);
    rows.push([btn('🔄 Refresh', `users:${page}`), btn('🏠 Main Menu', 'menu:main')]);
    const text = `👥 <b>Users &amp; Devices</b>\nActivated keys with device binding, access duration and permissions. Total activated: <b>${list.length}</b>${list.length ? '' : '\n\nNo activated users yet.'}`;
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }

  // ---------- Resellers ----------
  function resellerSummary(r) {
    return `🏪 <b>${esc(r.name || r.username)}</b> <code>@${esc(r.username)}</code>\n` +
      `${(r.status || 'active') === 'active' ? '🟢 ACTIVE' : '🔴 SUSPENDED'}\n` +
      `💰 Credits: <b>${r.credits || 0}</b> (used ${r.usedCredits || 0})\n` +
      `🔑 Keys generated: ${r.keysGenerated || 0}${Number(r.maxKeys) > 0 ? ' / limit ' + r.maxKeys : ' / no limit'}\n` +
      `📦 Max per batch: ${r.batchLimit || 10}\n` +
      `⏳ Allowed durations: ${esc((r.allowedDurations || []).join(', ') || '-')}\n` +
      `📝 Note: ${esc(r.note || '-')}\n` +
      `📅 Created: ${esc(fmtDate(r.createdAt))}`;
  }
  async function showResellersPanel(chatId, messageId) {
    const kb = [
      [btn('📱 3105 Panel', 'rs:panel:3105')],
      [btn('📱 3106 Panel', 'rs:panel:3106')],
      [btn('🏠 Main Menu', 'menu:main')]
    ];
    const text = '🏪 <b>Resellers</b>\nChoose the dashboard panel:';
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showResellersList(chatId, messageId, ed, page) {
    const e = ctx.getDb().editions[ed];
    const perPage = 6;
    const list = e.resellers;
    const pages = Math.max(1, Math.ceil(list.length / perPage));
    page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const slice = list.slice(page * perPage, page * perPage + perPage);
    const rows = [];
    slice.forEach((r) => rows.push([btn(`${(r.status || 'active') === 'active' ? '🟢' : '🔴'} ${r.name || r.username} (@${r.username}) · ${r.credits || 0} cr`, `rs:${ed}:${r.id}`)]));
    const nav = [];
    if (page > 0) nav.push(btn('◀ Prev', `rsl:${ed}:${page - 1}`));
    nav.push(btn(`${page + 1}/${pages}`, 'noop'));
    if (page < pages - 1) nav.push(btn('Next ▶', `rsl:${ed}:${page + 1}`));
    rows.push(nav);
    rows.push([btn('➕ New Reseller', `rsnew:${ed}`), btn('🔄 Refresh', `rsl:${ed}:${page}`)]);
    rows.push([btn('◀ Panels', 'menu:resellers'), btn('🏠 Menu', 'menu:main')]);
    const text = `🏪 <b>Resellers — ${ed} Panel</b>\nTotal: ${list.length} accounts${list.length ? '' : '\n\nNo resellers yet. Tap ➕ New Reseller.'}`;
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }
  async function showReseller(chatId, messageId, ed, id) {
    const e = ctx.getDb().editions[ed];
    const r = e.resellers.find((x) => x.id === id);
    if (!r) { await answer('', 'Reseller not found'); return; }
    const active = (r.status || 'active') === 'active';
    const kb = [
      [btn('✏️ Name', `rse:${ed}:${id}:name`), btn('🔤 Username', `rse:${ed}:${id}:user`)],
      [btn('➕ Add Credits', `rse:${ed}:${id}:add`), btn('➖ Deduct Credits', `rse:${ed}:${id}:sub`)],
      [btn('⏳ Durations', `rse:${ed}:${id}:dur`), btn('📦 Batch Limit', `rse:${ed}:${id}:batch`), btn('🔑 Key Limit', `rse:${ed}:${id}:max`)],
      [btn('🔐 Reset Password', `rse:${ed}:${id}:pass`), btn('📝 Note', `rse:${ed}:${id}:note`)],
      [btn('📊 Activity', `rsa:${ed}:${id}`)],
      [btn(active ? '⛔️ Suspend' : '✅ Activate', `rst:${ed}:${id}`), btn('🗑 Delete', `rsdc:${ed}:${id}`)],
      [btn('◀ Back', `rsl:${ed}:0`), btn('🔄 Refresh', `rs:${ed}:${id}`), btn('🏠 Menu', 'menu:main')]
    ];
    const text = `${resellerSummary(r)}\n\n<i>Panel: ${ed}</i>`;
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showResellerActivity(chatId, messageId, ed, id) {
    const e = ctx.getDb().editions[ed];
    const r = e.resellers.find((x) => x.id === id);
    if (!r) return;
    const keys = ctx.getDb().keys.filter((k) => k.createdBy && k.createdBy.type === 'reseller' && k.createdBy.id === r.id);
    const txs = e.transactions.filter((t) => t.resellerId === r.id).slice(0, 8);
    const uname = '@' + String(r.username).toLowerCase();
    const log = ctx.getDb().activityLog.filter((a) => String(a.actor).toLowerCase().includes(uname) || String(a.target).toLowerCase().includes(String(r.username).toLowerCase())).slice(0, 8);
    const lines = [];
    lines.push(`📊 <b>Reseller Activity — ${esc(r.name || r.username)}</b> <code>@${esc(r.username)}</code>`);
    lines.push(`🔑 Keys generated: <b>${keys.length}</b>`);
    lines.push('');
    lines.push('🧾 <b>Recent transactions</b>');
    if (!txs.length) lines.push('• none');
    txs.forEach((t) => lines.push(`• ${t.amount > 0 ? '+' : ''}${t.amount} — ${esc(t.note || t.type)} <i>(${esc(fmtDate(t.createdAt))})</i>`));
    lines.push('');
    lines.push('🔑 <b>Recent keys</b>');
    if (!keys.length) lines.push('• none');
    keys.slice(-6).reverse().forEach((k) => lines.push(`• <code>${esc(k.key)}</code> — ${statusBadge(k)}`));
    lines.push('');
    lines.push('📜 <b>Recent log</b>');
    if (!log.length) lines.push('• none');
    log.forEach((a) => lines.push(`• ${esc(a.action)} — ${esc(a.details || a.target || '')} <i>(${esc(fmtDate(a.at))})</i>`));
    const kb = [[btn('◀ Back', `rs:${ed}:${id}`), btn('🏠 Menu', 'menu:main')]];
    if (messageId) await edit(chatId, messageId, lines.join('\n'), kb); else await send(chatId, lines.join('\n'), kb);
  }

  // ---------- Content (Version → Category → Import / Add New Feature) ----------
  function featureCount(e, sec, g) { return ((e.games[g] && e.games[g].sections[sec]) || []).length; }
  function versionHomeText(ed) {
    const e = ctx.getDb().editions[ed];
    const lines = [];
    lines.push('⚙️ <b>Edit Options — Version ' + ed + '</b>');
    lines.push('');
    lines.push('Choose a category to add new options, edit names &amp; descriptions, or delete unwanted options. Changes go live in the External app instantly.');
    lines.push('');
    for (const c of CATEGORIES) {
      lines.push(c.icon + ' <b>' + c.title + '</b> — 🔥 Normal: ' + featureCount(e, c.id, 'normal') + ' • 👑 MAX: ' + featureCount(e, c.id, 'max'));
    }
    return lines.join('\n');
  }
  function versionHomeKeyboard(ed) {
    return [
      [btn('📱 App', 'cat:' + ed + ':app'), btn('💠 Hologram', 'cat:' + ed + ':hologram')],
      [btn('👕 Mod Skin', 'cat:' + ed + ':skin'), btn('🧩 Extras', 'cat:' + ed + ':extras')],
      [btn('📂 Manage Slots', 'main:slots'), btn('🔑 Generate Keys', 'main:gen')],
      [btn('◀ Edit Options', 'main:opts'), btn('🏠 Main Menu', 'menu:main')]
    ];
  }
  async function showVersionHome(chatId, messageId, ed) {
    const text = versionHomeText(ed);
    const kb = versionHomeKeyboard(ed);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showOptionsVersions(chatId, messageId) {
    const text = '⚙️ <b>Edit Options</b>\n\nChoose a version panel:\n\n📱 <b>3105</b> — App / Hologram / Mod Skin / Extras\n📱 <b>3106</b> — App / Hologram / Mod Skin / Extras\n\n➕ Add new options • ✏️ Update feature names &amp; descriptions • 🗑 Delete unwanted options.\nEverything stays synchronized with the External app.';
    const kb = [
      [btn('📱 3105 Options', 'v:3105'), btn('📱 3106 Options', 'v:3106')],
      [btn('🏠 Main Menu', 'menu:main')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  // ---------- Manage Slots (category → slot panel → add / edit / lock / preview) ----------
  const SLOT_CATS = [
    { id: 'app', label: '🎯 1. Aimbot', short: 'Aimbot' },
    { id: 'hologram', label: '🔮 2. Hologram', short: 'Hologram' },
    { id: 'skin', label: '👕 3. Mode Skin', short: 'Mode Skin' },
    { id: 'extras', label: '⚡ 4. Extras', short: 'Extras' }
  ];
  function slotCatTitle(sec) {
    const c = SLOT_CATS.find((x) => x.id === sec);
    return c ? c.short : (catMeta(sec).title || sec);
  }
  async function showSlotCategories(chatId, messageId) {
    const text = '⚙️ <b>MRCY Module Slots</b>\n\nSelect a module category to view and edit its slots:';
    const kb = [
      [btn('🎯 1. Aimbot', 'sc:app'), btn('🔮 2. Holograms', 'sc:hologram')],
      [btn('👕 3. Mode Skin', 'sc:skin'), btn('⚡ 4. Extras', 'sc:extras')],
      [btn('🏠 Main Menu', 'menu:main')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  function slotPanelText(ed, sec, g) {
    const e = ctx.getDb().editions[ed];
    const list = (e.games[g] && e.games[g].sections[sec]) || [];
    const locked = list.filter((x) => x.enabled === false).length;
    const total = list.reduce((a, x) => a + (Number(x.size) || 0), 0);
    const lines = [];
    lines.push('📂 <b>Module Slot — ' + slotCatTitle(sec) + '</b>');
    lines.push('');
    lines.push('📦 <b>Slot:</b> Version <b>' + ed + '</b> • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal'));
    lines.push('🗂 <b>Features:</b> ' + list.length + ' • 🔒 Locked: ' + locked + ' • 💾 Size: ' + (total / 1024).toFixed(1) + ' KB');
    lines.push('');
    lines.push('Choose an action below. Changes are saved directly to the backend and synced with the External app.');
    return lines.join('\n');
  }
  function slotPanelKeyboard(ed, sec, g) {
    const mark = (e, gg) => (e === ed && gg === g ? '• ' : '');
    return [
      [btn(mark('3105', 'normal') + '3105 🔥 Normal', 'sc:' + sec + ':3105:normal'), btn(mark('3105', 'max') + '3105 👑 MAX', 'sc:' + sec + ':3105:max')],
      [btn(mark('3106', 'normal') + '3106 🔥 Normal', 'sc:' + sec + ':3106:normal'), btn(mark('3106', 'max') + '3106 👑 MAX', 'sc:' + sec + ':3106:max')],
      [btn('➕ Add New Feature', 'addf:' + ed + ':' + sec + ':' + g)],
      [btn('✏️ Edit Old Feature', 'flist:' + ed + ':' + sec + ':' + g), btn('📋 Manage Existing Features', 'flist:' + ed + ':' + sec + ':' + g)],
      [btn('🖼 Preview Slot', 'sl:' + ed + ':' + sec + ':' + g), btn('◀ Categories', 'main:slots')],
      [btn('🏠 Main Menu', 'menu:main')]
    ];
  }
  async function showSlotPanel(chatId, messageId, sec, ed, g) {
    if (!SLOT_CATS.some((x) => x.id === sec)) sec = 'app';
    if (!ctx.getDb().editions[ed]) ed = '3106';
    if (g !== 'max') g = 'normal';
    const text = slotPanelText(ed, sec, g);
    const kb = slotPanelKeyboard(ed, sec, g);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showFeatureList(chatId, messageId, ed, sec, g) {
    const e = ctx.getDb().editions[ed];
    const list = (e.games[g] && e.games[g].sections[sec]) || [];
    const lines = [];
    lines.push('✏️ <b>Edit Old Feature — ' + slotCatTitle(sec) + '</b>');
    lines.push('');
    lines.push('📦 Version <b>' + ed + '</b> • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal') + ' • Features: <b>' + list.length + '</b>');
    lines.push('');
    if (list.length) {
      list.slice(0, 10).forEach((x) => lines.push((x.enabled === false ? '🔒' : '🔓') + ' <b>' + esc(x.name) + '</b> — ' + (Number(x.size) / 1024).toFixed(1) + ' KB • ' + (x.enabled === false ? 'Locked' : 'Unlocked')));
      if (list.length > 10) lines.push('…and ' + (list.length - 10) + ' more');
      lines.push('');
      lines.push('Tap a feature to open its preview and management options.');
    } else {
      lines.push('No features in this slot yet. Tap ➕ Add New Feature to create the first one.');
    }
    const rows = [];
    list.slice(0, 12).forEach((x) => {
      rows.push([btn((x.enabled === false ? '🔒' : '🔓') + ' ' + String(x.name).slice(0, 34) + ' • ' + (Number(x.size) / 1024).toFixed(0) + 'KB', 'catf:' + ed + ':' + sec + ':' + g + ':' + x.id)]);
    });
    rows.push([btn('➕ Add New Feature', 'addf:' + ed + ':' + sec + ':' + g)]);
    rows.push([btn('◀ Slot Panel', 'sc:' + sec + ':' + ed + ':' + g), btn('🏠 Main Menu', 'menu:main')]);
    const text = lines.join('\n');
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }
  async function sendSlotPreview(chatId, ed, sec, g) {
    const e = ctx.getDb().editions[ed];
    const list = (e.games[g] && e.games[g].sections[sec]) || [];
    const total = list.reduce((a, x) => a + (Number(x.size) || 0), 0);
    await sendPhoto(chatId, '🖼 <b>SLOT PREVIEW</b>\n📂 <b>' + slotCatTitle(sec) + '</b> • Version <b>' + ed + '</b> • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal') + '\n📦 Files: <b>' + list.length + '</b> • ' + (total / 1024).toFixed(1) + ' KB\n\n⚡ MRCY External • Premium VIP Slot', null);
  }
  async function sendFeaturePreview(chatId, fx, ed, sec, g) {
    const meta = catMeta(sec);
    await sendPhoto(chatId, '🖼 <b>FEATURE PREVIEW</b>\n' + meta.icon + ' <b>' + esc(fx.name) + '</b>\nVersion <b>' + ed + '</b> • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal') + ' • ' + meta.title + '\n📎 ' + esc(fx.fileName) + ' • ' + (Number(fx.size) / 1024).toFixed(1) + ' KB\n' + (fx.enabled !== false ? '🔓 Unlocked — visible in app' : '🔒 Locked — hidden from app') + ' • ⚡ MRCY External', null);
  }
  function categoryText(ed, sec, g) {
    const e = ctx.getDb().editions[ed];
    const list = (e.games[g].sections[sec]) || [];
    return '📂 <b>' + slotCatTitle(sec) + ' — Version ' + ed + '</b>\nGame: ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal') + '\nFeatures: <b>' + list.length + '</b>\n\nTap a feature to open its preview and management options, or tap ➕ Add New Feature to upload a new file into this slot.';
  }
  function categoryKeyboard(ed, sec, g) {
    const e = ctx.getDb().editions[ed];
    const na = featureCount(e, sec, 'normal'), ma = featureCount(e, sec, 'max');
    const list = (e.games[g].sections[sec]) || [];
    const rows = [];
    rows.push([
      btn((g === 'normal' ? '• ' : '') + '🔥 Normal (' + na + ')', 'catg:' + ed + ':' + sec + ':normal'),
      btn((g === 'max' ? '• ' : '') + '👑 MAX (' + ma + ')', 'catg:' + ed + ':' + sec + ':max')
    ]);
    list.slice(0, 12).forEach((fx) => {
      rows.push([btn((fx.enabled === false ? '🔒' : '🔓') + ' ' + String(fx.name).slice(0, 32) + ' • ' + (Number(fx.size) / 1024).toFixed(0) + 'KB', 'catf:' + ed + ':' + sec + ':' + g + ':' + fx.id)]);
    });
    rows.push([btn('➕ Add New Feature', 'addf:' + ed + ':' + sec + ':' + g), btn('🖼 Preview Slot', 'sl:' + ed + ':' + sec + ':' + g)]);
    rows.push([btn('◀ Slot Panel', 'sc:' + sec + ':' + ed + ':' + g), btn('🏠 Main Menu', 'menu:main')]);
    return { text: categoryText(ed, sec, g), kb: rows };
  }
  async function showCategory(chatId, messageId, ed, sec, g) {
    const { text, kb } = categoryKeyboard(ed, sec, g);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showImport(chatId, messageId, ed, sec, g) {
    const meta = catMeta(sec);
    const text = '📥 <b>Import — ' + meta.icon + ' ' + meta.title + '</b>\nVersion <b>' + ed + '</b> • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal') + '\n\nUpload a new file into this slot. It will appear automatically in the External app.';
    const kb = [
      [btn('➕ Add New Option', 'addf:' + ed + ':' + sec + ':' + g)],
      [btn('◀ Back to Slot', 'catg:' + ed + ':' + sec + ':' + g), btn('📂 Manage Slots', 'main:slots')],
      [btn('🏠 Main Menu', 'menu:main')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  function findFeatureById(ed, sec, g, fid) {
    const e = ctx.getDb().editions[ed];
    return ((e.games[g].sections[sec]) || []).find((x) => x.id === fid) || null;
  }
  function applyFeatureLock(f, sec) {
    const db = ctx.getDb();
    const now = ctx.nowIso();
    const cname = String(f.name || '').trim().toLowerCase();
    const touched = new Set();
    for (const edKey of Object.keys(db.editions)) {
      const e = db.editions[edKey];
      for (const gk of ['normal', 'max']) {
        const secs = (e.games[gk] && e.games[gk].sections) || {};
        for (const secKey of Object.keys(secs)) {
          for (const x of (secs[secKey] || [])) {
            if (x === f) continue;
            if (x.id === f.id || (secKey === sec && String(x.name || '').trim().toLowerCase() === cname)) {
              x.enabled = f.enabled;
              x.updatedAt = now;
              touched.add(edKey);
            }
          }
        }
      }
    }
    return Array.from(touched);
  }
  function featureDetailText(f, ed, sec, g) {
    const meta = catMeta(sec);
    const locked = f.enabled === false;
    const lines = [];
    lines.push('🖼 <b>FEATURE PREVIEW</b>');
    lines.push('');
    lines.push('📌 <b>Name:</b> ' + esc(f.name));
    lines.push('📝 <b>Description:</b> ' + esc(f.subtitle || '(no description)'));
    lines.push('📂 <b>Slot:</b> ' + meta.icon + ' ' + meta.title + ' • Version ' + ed + ' • ' + (g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal'));
    lines.push('📎 <b>Uploaded File:</b> ' + (f.fileName ? '✅ Uploaded • <code>' + esc(f.fileName) + '</code> • ' + (Number(f.size) / 1024).toFixed(1) + ' KB' : '❌ No file'));
    lines.push(locked ? '🔒 <b>Status:</b> Locked — hidden from External app' : '🔓 <b>Status:</b> Unlocked — visible in External app');
    lines.push('🕒 Updated: ' + esc(fmtDate(f.updatedAt)));
    return lines.join('\n');
  }
  function featureDetailKeyboard(ed, sec, g, fid) {
    const f = findFeatureById(ed, sec, g, fid);
    const locked = f ? f.enabled === false : false;
    const base = ':' + ed + ':' + sec + ':' + g + ':' + fid;
    return [
      [btn('✏️ Change Feature Name', 'ef' + base + ':name'), btn('✏️ Edit Description', 'ef' + base + ':desc')],
      [btn('📎 Replace Uploaded File', 'ef' + base + ':file'), btn('💾 Save Changes', 'fsave' + base)],
      [btn(locked ? '🔓 Unlock Feature' : '🔒 Lock Feature', 'ftog' + base)],
      [btn(g === 'normal' ? '🔁 Move to Free Fire MAX' : '🔁 Move to Free Fire Normal', 'fg' + base)],
      [btn('🗑 Delete Feature', 'fdelc' + base)],
      [btn('◀ Feature List', 'flist:' + ed + ':' + sec + ':' + g), btn('🏠 Main Menu', 'menu:main')]
    ];
  }
  async function showFeatureDetail(chatId, messageId, ed, sec, g, fid, preview) {
    const f = findFeatureById(ed, sec, g, fid);
    if (!f) { await send(chatId, 'Feature not found.', [[btn('◀ Back', `catg:${ed}:${sec}:${g}`)]]); return; }
    if (preview) await sendFeaturePreview(chatId, f, ed, sec, g);
    const text = featureDetailText(f, ed, sec, g);
    const kb = featureDetailKeyboard(ed, sec, g, fid);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }

  // ---------- IPAs & Updates ----------
  function ipaText(ed) {
    const e = ctx.getDb().editions[ed];
    const lines = [`📱 <b>IPAs — ${ed} Panel</b>`];
    for (const g of ['normal', 'max']) {
      const ipa = e.ipas && e.ipas[g];
      if (!ipa) lines.push(`• ${g === 'max' ? 'Free Fire MAX' : 'Free Fire Normal'}: <i>not uploaded</i>`);
      else lines.push(`• ${g === 'max' ? 'Free Fire MAX' : 'Free Fire Normal'}: <b>v${esc(ipa.version || '-')}</b> • ${(Number(ipa.size) / 1048576).toFixed(2)} MB • <code>${esc(ipa.fileName)}</code>`);
    }
    const au = e.appUpdate || {};
    lines.push('');
    lines.push(`⬆️ <b>App Update</b>: ${au.enabled ? '🟢 enabled' : '🔴 disabled'} • version <b>${esc(au.version || '-')}</b> • build <b>${Number(au.build) || 0}</b>${au.required ? ' • REQUIRED' : ''}`);
    if (au.notes) lines.push(`📝 ${esc(au.notes)}`);
    return lines.join('\n');
  }
  async function showIpas(chatId, messageId, ed) {
    const kb = [
      [btn('📤 Upload Normal IPA', `ipa:up:${ed}:normal`), btn('📤 Upload MAX IPA', `ipa:up:${ed}:max`)],
      [btn('⬆️ App Update Settings', `au:panel:${ed}`)],
      [btn('🗑 Delete Normal IPA', `ipa:delc:${ed}:normal`), btn('🗑 Delete MAX IPA', `ipa:delc:${ed}:max`)],
      [btn('◀ Panels', 'menu:ipas'), btn('🔄 Refresh', `ipa:panel:${ed}`), btn('🏠 Menu', 'menu:main')]
    ];
    const text = ipaText(ed);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showIpaPanels(chatId, messageId) {
    const kb = [[btn('📱 3105 Panel', 'ipa:panel:3105')], [btn('📱 3106 Panel', 'ipa:panel:3106')], [btn('🏠 Main Menu', 'menu:main')]];
    const text = '📱 <b>IPAs &amp; Updates</b>\nChoose a panel:';
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showAppUpdate(chatId, messageId, ed) {
    const e = ctx.getDb().editions[ed];
    const au = e.appUpdate || {};
    const text = `⬆️ <b>App Update — ${ed} Panel</b>\n` +
      `Status: ${au.enabled ? '🟢 Enabled' : '🔴 Disabled'}\n` +
      `Version: <b>${esc(au.version || '-')}</b>  •  Build: <b>${Number(au.build) || 0}</b>\n` +
      `Required: ${au.required ? 'YES' : 'no'}\n` +
      `Notes: ${esc(au.notes || '-')}\n` +
      `URL: ${esc(au.url || '(hosted IPA / default)')}`;
    const kb = [
      [btn(au.enabled ? '🔴 Disable' : '🟢 Enable', `au:tog:${ed}`), btn(au.required ? 'Make Optional' : 'Mark Required', `au:req:${ed}`)],
      [btn('✏️ Version', `au:set:${ed}:version`), btn('✏️ Build', `au:set:${ed}:build`)],
      [btn('✏️ Notes', `au:set:${ed}:notes`), btn('✏️ URL', `au:set:${ed}:url`)],
      [btn('◀ Back', `ipa:panel:${ed}`), btn('🔄 Refresh', `au:panel:${ed}`), btn('🏠 Menu', 'menu:main')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }

  // ---------- Pricing ----------
  async function showPricingPanel(chatId, messageId) {
    const kb = [[btn('📱 3105 Panel', 'pr:panel:3105')], [btn('📱 3106 Panel', 'pr:panel:3106')], [btn('🏠 Main Menu', 'menu:main')]];
    const text = '💰 <b>Credit Pricing</b>\nChoose a panel:';
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  async function showPricing(chatId, messageId, ed) {
    const e = ctx.getDb().editions[ed];
    const p = e.pricing;
    const text = `💰 <b>Pricing — ${ed} Panel</b>\n• Hourly: <b>${p.hourly}</b> credits\n• Weekly: <b>${p.weekly}</b> credits\n• Monthly: <b>${p.monthly}</b> credits`;
    const kb = [
      [btn('✏️ Hourly', `pr:set:${ed}:hourly`), btn('✏️ Weekly', `pr:set:${ed}:weekly`), btn('✏️ Monthly', `pr:set:${ed}:monthly`)],
      [btn('◀ Back', 'pricing:start'), btn('🔄 Refresh', `pr:panel:${ed}`), btn('🏠 Menu', 'menu:main')]
    ];
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }

  // ---------- Activity ----------
  async function showActivity(chatId, messageId, page) {
    const db = ctx.getDb();
    const perPage = 15;
    const list = db.activityLog;
    const pages = Math.max(1, Math.ceil(list.length / perPage));
    page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const slice = list.slice(page * perPage, page * perPage + perPage);
    const lines = [`📜 <b>Activity Log</b> (${list.length} entries)`];
    slice.forEach((a) => {
      const tag = a.edition === 'global' ? '' : `[${a.edition}] `;
      lines.push(`• ${tag}<b>${esc(String(a.action || '').replace(/_/g, ' '))}</b> ${esc(a.target || '')} — ${esc(a.details || '')} <i>${esc(a.actor || '')} · ${esc(fmtDate(a.at))}</i>`);
    });
    if (!slice.length) lines.push('No activity yet.');
    const nav = [];
    if (page > 0) nav.push(btn('◀ Prev', `activity:${page - 1}`));
    nav.push(btn(`${page + 1}/${pages}`, 'noop'));
    if (page < pages - 1) nav.push(btn('Next ▶', `activity:${page + 1}`));
    const kb = [nav, [btn('🔄 Refresh', `activity:${page}`), btn('🏠 Menu', 'menu:main')]];
    const text = lines.join('\n').slice(0, 4096);
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }

  // ---------- Admins ----------
  async function showAdmins(chatId, messageId, userId) {
    const ids = Array.from(admins());
    const rows = [];
    ids.forEach((id) => {
      const env = isEnvAdmin(id) ? ' (env)' : '';
      if (!isEnvAdmin(id)) rows.push([btn(`🗑 Remove ${id}${env}`, `adm:rmc:${id}`)]);
    });
    rows.push([btn('➕ Add Admin (by Telegram ID)', 'adm:add')]);
    rows.push([btn('🔄 Refresh', 'menu:admins'), btn('🏠 Menu', 'menu:main')]);
    const lines = ['🛡 <b>Bot Admins</b>', 'Only these Telegram user IDs can control the bot.', ''];
    ids.forEach((id) => lines.push(`• <code>${esc(id)}</code>${isEnvAdmin(id) ? ' <i>(from env)</i>' : ''}${String(id) === String(userId) ? ' ← you' : ''}`));
    lines.push('', `Your Telegram ID: <code>${esc(userId)}</code>`);
    const text = lines.join('\n');
    if (messageId) await edit(chatId, messageId, text, rows); else await send(chatId, text, rows);
  }

  // ---------- Key actions ----------
  function performKeyDuration(k, action, amount, unit) {
    const unitSec = unit === 'seconds' ? 1 : unit === 'minutes' ? 60 : unit === 'hours' ? 3600 : unit === 'weeks' ? 7 * 86400 : unit === 'months' ? 30 * 86400 : 86400;
    const delta = (action === 'reduce' ? -1 : 1) * Math.abs(amount) * unitSec;
    const db = ctx.getDb();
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
      const std = Object.keys(ctx.DURATION_MS).find((t) => ctx.DURATION_MS[t] / 1000 === k.durationSeconds);
      if (std) { k.durationType = std; k.durationDays = ctx.DURATION_DAYS[std]; }
      else { k.durationType = null; k.durationDays = Math.max(1, Math.round(k.durationSeconds / 86400)); }
      const label = (action === 'reduce' ? 'Reduced' : 'Extended') + ' by ' + amount + ' ' + unit + ' → duration ' + fmtDuration(k.durationSeconds) + ' (before activation)';
      ctx.logKeyUsage(k, action === 'reduce' ? 'reduced' : 'extended', label, 'admin:telegram');
      ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_' + (action === 'reduce' ? 'reduce' : 'extend'), k.key, label);
    }
    ctx.saveDb();
    return null;
  }

  // ---------- Main menu (VIP control panel: Generate Keys / Edit Options / Manage Slots) ----------
  function keyCounts() {
    const keys = ctx.getDb().keys;
    const c = { total: keys.length, active: 0, unused: 0, expired: 0, disabled: 0 };
    for (const k of keys) { const st = ctx.computeKeyStatus(k); c[st] = (c[st] || 0) + 1; }
    return c;
  }
  function mainMenuText() {
    const c = keyCounts();
    const lines = [];
    lines.push('⚡ <b>MRCY EXTERNAL — CONTROL PANEL</b> ⚡');
    lines.push('');
    lines.push('👑 Role: <b>Admin</b>');
    lines.push('🖥 System: <b>MRCY EXTERNAL (Dedicated)</b>');
    lines.push('📦 Panels: <b>3105 &amp; 3106</b> • 🔑 Universal Keys');
    lines.push('🔑 Keys: <b>' + c.total + '</b> total • 🟢 <b>' + c.active + '</b> active • 🟣 <b>' + c.unused + '</b> unused');
    lines.push('');
    lines.push('Please choose an action below:');
    return lines.join('\n');
  }
  function mainMenuKeyboard() {
    return [
      [btn('🔑 Generate Keys', 'main:gen')],
      [btn('⚙️ Edit Options', 'main:opts')],
      [btn('📂 Manage Slots', 'main:slots')]
    ];
  }
  async function showMain(chatId, messageId, withPhoto) {
    const text = mainMenuText();
    const kb = mainMenuKeyboard();
    if (messageId) { await edit(chatId, messageId, text, kb); return; }
    if (withPhoto) { await sendPhoto(chatId, text, kb); return; }
    await send(chatId, text, kb);
  }

  // ---------- Generate Keys hub / duration picker ----------
  function genHubText() {
    const c = keyCounts();
    return '🔑 <b>Generate Keys</b>\n\n' +
      'Total: <b>' + c.total + '</b> • 🟢 Active: <b>' + c.active + '</b> • 🟣 Unused: <b>' + c.unused + '</b>\n' +
      '🟠 Expired: <b>' + c.expired + '</b> • 🔴 Disabled: <b>' + c.disabled + '</b>\n\n' +
      'Generate new universal access keys (work on both 3105 &amp; 3106 apps), choose their duration, or manage the keys you already generated.';
  }
  function genHubKeyboard() {
    return [
      [btn('➕ Generate New Key', 'gen:start'), btn('🗂 Manage Keys', 'mkeys')],
      [btn('🏠 Main Menu', 'menu:main')]
    ];
  }
  async function showGenHub(chatId, messageId) {
    const text = genHubText();
    const kb = genHubKeyboard();
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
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
    rows.push([btn('🏠 Main Menu', 'menu:main')]);
    return rows;
  }
  function genAskDurationText(customName) {
    return '🔑 <b>Generate MRCY Key</b>\n\n' + (customName ? 'Custom key name: <code>' + esc(customName) + '</code>\n\n' : '') + 'Select duration for the new key:';
  }
  async function finishGenKeys(chatId, userId, d, count) {
    const db = ctx.getDb();
    const panel = d.panel || '3106';
    const totalSec = d.durationSeconds;
    const label = fmtDuration(totalSec);
    const created = [];
    for (let i = 0; i < Math.max(1, count); i++) {
      let key;
      if (d.customName) {
        key = ctx.normalizeKey(count === 1 ? d.customName : d.customName + '-' + (i + 1));
        if (db.keys.some((k) => k.key === key)) continue;
      } else {
        key = ctx.generateKey();
        while (db.keys.some((k) => k.key === key)) key = ctx.generateKey();
      }
      const std = Object.keys(ctx.DURATION_MS).find((tp) => ctx.DURATION_MS[tp] / 1000 === totalSec);
      const rec = {
        key, status: 'active',
        durationDays: Math.round((totalSec / 86400) * 100) / 100,
        durationType: std || null,
        durationSeconds: totalSec,
        edition: panel, origin: panel, note: d.note || '', createdAt: ctx.nowIso(), activatedAt: null, expiresAt: null, deviceId: null,
        createdBy: { type: 'admin', id: 'admin', name: 'Admin (Telegram)' }, usage: []
      };
      ctx.logKeyUsage(rec, 'created', 'Generated via Telegram bot (' + panel + ' panel, universal key)', 'admin:telegram');
      db.keys.push(rec); created.push(rec);
    }
    ctx.logActivity(panel, 'admin:telegram', 'key_generate', created.length + ' key(s)', label + ' • universal • ' + (d.note || 'no note'));
    ctx.saveDb(); clearSession(userId);
    const lines = ['✅ <b>Generated ' + created.length + ' universal key(s)</b>', 'Works on both 3105 and 3106 apps.', ''];
    created.forEach((k) => lines.push('🔑 <code>' + esc(k.key) + '</code> — ' + label));
    lines.push('', 'Tap a key below to manage it:');
    const kb = created.slice(0, 10).map((k) => ([btn(k.key, 'key:' + k.key)]));
    kb.push([btn('🗂 Manage Keys', 'mkeys'), btn('🏠 Main Menu', 'menu:main')]);
    await send(chatId, lines.join('\n').slice(0, 4096), kb);
  }
  // ---------- Manage Keys (search → key management: Reset / Delete / Pause / Resume) ----------
  function keyDisplayStatus(k) {
    if (k.status === 'disabled') return { key: 'paused', icon: '⏸', label: 'PAUSED' };
    const st = ctx.computeKeyStatus(k);
    if (st === 'active') return { key: st, icon: '🟢', label: 'ACTIVE' };
    if (st === 'unused') return { key: st, icon: '🟣', label: 'UNUSED' };
    if (st === 'expired') return { key: st, icon: '🟠', label: 'EXPIRED' };
    return { key: st, icon: '🔴', label: String(st || 'unknown').toUpperCase() };
  }
  function keyMgmtText(k) {
    const st = keyDisplayStatus(k);
    const verRaw = String(k.edition || k.origin || '3106');
    const verLabel = (verRaw === '3105' || verRaw === '3106') ? verRaw + ' panel (universal — works on 3105 &amp; 3106)' : 'Universal (3105 &amp; 3106)';
    const lines = [];
    lines.push('🔑 <b>KEY MANAGEMENT</b>');
    lines.push('');
    lines.push('🔐 <b>Key:</b> <code>' + esc(k.key) + '</code>');
    lines.push('📌 <b>Key Status:</b> ' + st.icon + ' <b>' + st.label + '</b>');
    lines.push('⏳ <b>Key Duration:</b> ' + esc(fmtDuration(ctx.durationSecondsFor(k))) + (k.durationType ? ' (' + esc(k.durationType) + ')' : ''));
    lines.push('📅 <b>Activation Date:</b> ' + (k.activatedAt ? esc(fmtDate(k.activatedAt)) : '<i>not activated yet</i>'));
    lines.push('🗓 <b>Expiry Date:</b> ' + (k.expiresAt ? esc(fmtDate(k.expiresAt)) + (new Date(k.expiresAt).getTime() <= Date.now() ? ' <i>(expired)</i>' : '') : '<i>activates on first use</i>'));
    lines.push('📱 <b>Connected Device:</b> ' + (k.deviceId ? '<code>' + esc(k.deviceId) + '</code>' : '<i>not connected</i>'));
    lines.push('📦 <b>Selected Version:</b> ' + verLabel);
    if (k.note) lines.push('📝 <b>Note:</b> ' + esc(k.note));
    return lines.join('\n');
  }
  function keyMgmtKeyboard(k) {
    const paused = k.status === 'disabled';
    const key = k.key;
    return [
      [btn('🔄 Reset Key', 'km:reset:' + key), btn('🗑 Delete Key', 'km:delete:' + key)],
      [btn(paused ? '▶️ Resume Key' : '⏸ Pause Key', 'km:' + (paused ? 'resume' : 'pause') + ':' + key)],
      [btn('➕ Extend', 'kx:' + key + ':ext'), btn('➖ Reduce', 'kx:' + key + ':red'), btn('🗓 Expiry', 'kx:' + key + ':exp')],
      [btn('🔍 Search Another Key', 'mkeys:search')],
      [btn('🏠 Main Menu', 'menu:main')]
    ];
  }
  function manageKeysText() {
    const db = ctx.getDb();
    const c = keyCounts();
    const bound = db.keys.filter((k) => k.deviceId).length;
    const recent = db.keys.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 6);
    const lines = [];
    lines.push('🗝 <b>Manage Keys</b>');
    lines.push('');
    lines.push('🟢 Active Keys: <b>' + c.active + '</b>');
    lines.push('📱 Bound Devices (HWID): <b>' + bound + '</b>');
    lines.push('🟣 Unused: <b>' + c.unused + '</b> • 🟠 Expired: <b>' + c.expired + '</b> • ⏸ Paused: <b>' + c.disabled + '</b>');
    lines.push('');
    if (recent.length) {
      lines.push('🕒 <b>Recent Keys:</b>');
      recent.forEach((k) => {
        const st = keyDisplayStatus(k);
        lines.push('• <code>' + esc(k.key) + '</code> (' + fmtDuration(ctx.durationSecondsFor(k)) + ') — ' + st.icon + ' ' + st.label + (k.deviceId ? ' • 🔗 Bound' : ' • ⚪ Unbound'));
      });
    } else {
      lines.push('No keys yet. Generate your first key.');
    }
    return lines.join('\n');
  }
  function manageKeysKeyboard() {
    return [
      [btn('🔍 Search / Manage Key', 'mkeys:search')],
      [btn('➕ Generate New Key', 'gen:start'), btn('🏠 Main Menu', 'menu:main')]
    ];
  }
  async function showManageKeys(chatId, messageId) {
    const text = manageKeysText();
    const kb = manageKeysKeyboard();
    if (messageId) await edit(chatId, messageId, text, kb); else await send(chatId, text, kb);
  }
  function unauthText() {
    return '🔒 <b>Unauthorized</b>\nThis is a private admin bot.\nSend <code>/auth &lt;admin password&gt;</code> in this chat to pair your Telegram account.';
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

    if (command === '/id') { await send(chatId, `Your Telegram ID: <code>${esc(userId)}</code>\nChat ID: <code>${esc(chatId)}</code>`); return; }
    if (command === '/auth') {
      const pass = raw.split(/\s+/).slice(1).join(' ').trim();
      if (!pass) { await send(chatId, 'Usage: <code>/auth &lt;admin password&gt;</code>'); return; }
      if (pass !== ctx.adminPassword) {
        await send(chatId, '❌ Wrong admin password.');
        ctx.logActivity('global', 'telegram:' + userId, 'tg_auth_fail', 'telegram', 'Wrong admin password');
        ctx.saveDb();
        return;
      }
      const db = ctx.getDb();
      if (!db.telegram) db.telegram = { adminIds: [] };
      if (!db.telegram.adminIds.map(String).includes(userId)) db.telegram.adminIds.push(userId);
      ctx.logActivity('global', 'admin:telegram', 'tg_admin_auth', 'telegram:' + userId, 'Telegram admin paired via /auth');
      ctx.saveDb();
      await send(chatId, '✅ <b>Authenticated</b> — you are now an admin of this bot.');
      await showMain(chatId, null, true);
      return;
    }
    if (!isAdmin(userId)) {
      if (command === '/start' || command === '/help' || command === '/menu' || command) await send(chatId, unauthText());
      return;
    }
    if (command === '/logout' || command === '/unauth') {
      const db = ctx.getDb();
      if (isEnvAdmin(userId)) { await send(chatId, 'This account is fixed via TELEGRAM_ADMIN_IDS (env) and cannot be unbound here.'); return; }
      if (db.telegram) db.telegram.adminIds = (db.telegram.adminIds || []).filter((x) => String(x) !== userId);
      ctx.logActivity('global', 'admin:telegram', 'tg_admin_logout', 'telegram:' + userId, 'Telegram admin unpaired');
      ctx.saveDb();
      clearSession(userId);
      await send(chatId, '✅ This Telegram account has been unpaired from the bot.');
      return;
    }
    if (command === '/cancel') { clearSession(userId); await send(chatId, 'Cancelled.', [[btn('🏠 Main Menu', 'menu:main')]]); return; }
    if (command === '/start' || command === '/menu' || command === '/help') {
      clearSession(userId);
      if (command === '/help') {
        await send(chatId, '⚡ <b>MRCY EXTERNAL — CONTROL PANEL</b>\n\n/start — open main menu\n/gen — generate keys\n/keys — manage keys\n/options — edit options\n/slots — manage slots\n/auth &lt;password&gt; — pair this account\n/logout — unpair this account\n/cancel — cancel current input\n/id — show your Telegram ID');
        return;
      }
      await showMain(chatId, null, true);
      return;
    }
    if (command === '/stats') { clearSession(userId); await showStats(chatId, null); return; }
    if (command === '/keys') { clearSession(userId); await showKeys(chatId, null, 'all', 0); return; }
    if (command === '/users' || command === '/devices') { clearSession(userId); await showUsers(chatId, null, 0); return; }
    if (command === '/resellers') { clearSession(userId); await showResellersPanel(chatId, null); return; }
    if (command === '/content' || command === '/options' || command === '/editoptions') { clearSession(userId); await showOptionsVersions(chatId, null); return; }
    if (command === '/ipas') { clearSession(userId); await showIpaPanels(chatId, null); return; }
    if (command === '/activity') { clearSession(userId); await showActivity(chatId, null, 0); return; }
    if (command === '/admins') { clearSession(userId); await showAdmins(chatId, null, userId); return; }
    if (command === '/gen') { clearSession(userId); await showGenHub(chatId, null); return; }
    if (command === '/slots') { clearSession(userId); await showSlotCategories(chatId, null); return; }
    if (command === '/newreseller') { clearSession(userId); await send(chatId, 'Choose panel for the new reseller:', [[btn('📱 3105 Panel', 'rsnew:3105'), btn('📱 3106 Panel', 'rsnew:3106')], CANCEL_ROW]); return; }
    if (command === '/pricing') { clearSession(userId); await showPricingPanel(chatId, null); return; }
    if (command === '/key') {
      const arg = raw.split(/\s+/)[1] || '';
      if (!arg) { await send(chatId, 'Usage: <code>/key &lt;LICENSE-KEY&gt;</code>'); return; }
      await showKey(chatId, null, arg);
      return;
    }

    // Active session input?
    const s = getSession(userId);
    if (s) { touch(userId); if (await handleSessionInput(msg, s, chatId, userId)) return; }
    if (raw.startsWith('/')) { await send(chatId, 'Unknown command. Use /menu.'); return; }
    await send(chatId, 'Use /menu to open the control center.', [[btn('🏠 Main Menu', 'menu:main')]]);
  }

  async function handleDocument(msg, s, chatId, userId) {
    const doc = msg.document;
    const fileSize = Number(doc.file_size) || 0;
    if (s.flow === 'feat_add') {
      if (s.step !== 'file') return false;
      if (fileSize > 20 * 1024 * 1024) { await send(chatId, '❌ File is larger than the 20 MB Telegram bot limit.', [[btn('✖ Cancel', 'c:cancel')]]); return true; }
      try {
        await send(chatId, '📥 Downloading feature file…');
        const gf = await api('getFile', { file_id: doc.file_id });
        if (!gf.ok) throw new Error(gf.description || 'getFile failed');
        const id = 'f_' + require('crypto').randomBytes(6).toString('hex');
        const origName = String(doc.file_name || 'feature.3105');
        const fileName = ctx.featureStoredName(s.data.ed, id, origName);
        const size = await downloadToFile(gf.result.file_path, path.join(ctx.FILES_DIR, fileName));
        s.data.fid = id; s.data.fileName = fileName; s.data.size = size; s.step = 'desc';
        const meta = catMeta(s.data.sec);
        await send(chatId, '✅ File uploaded (' + (size / 1024).toFixed(1) + ' KB)\n📎 <code>' + esc(fileName) + '</code>\n\n📝 Step 3/4 — Send the <b>Feature Description</b> (or <code>-</code> to skip):\n' + meta.icon + ' ' + meta.title + ' • Version ' + s.data.ed + ' • ' + (s.data.g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal'), [CANCEL_ROW]);
      } catch (err) { clearSession(userId); await send(chatId, '❌ Upload failed: ' + esc(err.message || 'error'), [[btn('🏠 Main Menu', 'menu:main')]]); }
      return true;
    }
    if (s.flow === 'feat_edit') {
      if (s.step !== 'file') return false;
      if (fileSize > 20 * 1024 * 1024) { await send(chatId, '❌ File is larger than the 20 MB Telegram bot limit.', [[btn('✖ Cancel', 'c:cancel')]]); return true; }
      try {
        const d = s.data;
        const f = findFeatureById(d.ed, d.sec, d.g, d.fid);
        if (!f) { clearSession(userId); await send(chatId, 'Feature not found.'); return true; }
        await send(chatId, '📥 Downloading new file…');
        const gf = await api('getFile', { file_id: doc.file_id });
        if (!gf.ok) throw new Error(gf.description || 'getFile failed');
        const fileName = ctx.featureStoredName(d.ed, f.id, String(doc.file_name || f.fileName || 'feature.3105'));
        const size = await downloadToFile(gf.result.file_path, path.join(ctx.FILES_DIR, fileName));
        f.fileName = fileName; f.size = size; f.updatedAt = ctx.nowIso();
        ctx.getDb().editions[d.ed].updatedAt = ctx.nowIso();
        ctx.logActivity(d.ed, 'admin:telegram', 'feature_update', f.name, `${d.g}/${d.sec} • file replaced ${fileName}`);
        ctx.saveDb(); clearSession(userId);
        await send(chatId, '✅ File replaced.\n\n' + featureDetailText(f, d.ed, d.sec, d.g), featureDetailKeyboard(d.ed, d.sec, d.g, f.id));
      } catch (err) { clearSession(userId); await send(chatId, '❌ Upload failed: ' + esc(err.message || 'error'), [[btn('🏠 Main Menu', 'menu:main')]]); }
      return true;
    }
    if (s.flow === 'ipa_upload') {
      if (!/\.ipa$/i.test(doc.file_name || '')) { await send(chatId, '❌ File must be an .ipa.', [[btn('✖ Cancel', 'c:cancel')]]); return true; }
      if (fileSize > 20 * 1024 * 1024) { await send(chatId, '❌ Telegram Bot API only lets bots download files up to 20 MB.\nSend a direct http(s) URL to the .ipa instead (I will fetch it server-side).', [[btn('✖ Cancel', 'c:cancel')]]); return true; }
      try {
        await send(chatId, '📥 Downloading IPA…');
        const gf = await api('getFile', { file_id: doc.file_id });
        if (!gf.ok) throw new Error(gf.description || 'getFile failed');
        const { ed, g, version, notes } = s.data;
        const fileName = ctx.ipaStoredName(ed, g, doc.file_name || ('MRCY-' + ed + '-' + g + '.ipa'));
        const size = await downloadToFile(gf.result.file_path, path.join(ctx.FILES_DIR, fileName));
        const e = ctx.getDb().editions[ed];
        e.ipas[g] = { game: g, fileName, version, notes, size, enabled: true, updatedAt: ctx.nowIso() };
        ctx.logActivity(ed, 'admin:telegram', 'ipa_upload', ed + '/' + g, `${fileName} • v${version} • ${(size / 1048576).toFixed(1)} MB`);
        ctx.saveDb(); clearSession(userId);
        await send(chatId, `✅ IPA uploaded to ${ed} panel (${g}).`, [[btn('📱 IPA Panel', `ipa:panel:${ed}`), btn('🏠 Main Menu', 'menu:main')]]);
      } catch (err) { clearSession(userId); await send(chatId, '❌ Upload failed: ' + esc(err.message || 'error'), [[btn('🏠 Main Menu', 'menu:main')]]); }
      return true;
    }
    return false;
  }

  async function handleSessionInput(msg, s, chatId, userId) {
    if (msg.document) return handleDocument(msg, s, chatId, userId);
    const text = (msg.text || '').trim();
    if (!text || text.startsWith('/')) return false;
    const d = s.data;
    const db = ctx.getDb();
    const bad = async (text) => { await send(chatId, text, [[btn('✖ Cancel', 'c:cancel')]]); return true; };

    // ----- Manage Keys: search by key -----
    if (s.flow === 'key_search') {
      const rawKey = String(text || '').trim();
      if (!rawKey) return bad('Send the license key to search:');
      const k = findKey(rawKey);
      clearSession(userId);
      if (!k) {
        await send(chatId, '❌ <b>Key not found</b>\n\nNo key matches <code>' + esc(ctx.normalizeKey(rawKey) || rawKey) + '</code> in the database.\nCheck the key and try again.', [
          [btn('🔍 Search Again', 'mkeys:search')],
          [btn('🗂 Manage Keys', 'mkeys'), btn('🏠 Main Menu', 'menu:main')]
        ]);
        return true;
      }
      await send(chatId, keyMgmtText(k), keyMgmtKeyboard(k));
      return true;
    }

    // ----- Generate keys (duration → count → note, or custom name → duration) -----
    if (s.flow === 'gen') {
      if (s.step === 'custom_name') {
        const custom = String(ctx.normalizeKey(text) || '').trim();
        if (!/^[A-Z0-9][A-Z0-9._-]{3,39}$/.test(custom)) return bad('Send a valid key name (4–40 chars: letters, numbers, . _ - only).\nExample: <code>MRCY-VIP-2026</code>');
        if (db.keys.some((k) => k.key === custom)) return bad('This key name already exists. Send a different name.');
        d.customName = custom;
        await send(chatId, genAskDurationText(custom), genDurationKeyboard(true));
        return true;
      }
      if (s.step === 'hours' || s.step === 'days') {
        const value = parseFloat(text);
        const isHours = s.step === 'hours';
        const max = isHours ? 24 * 365 : 3650;
        if (!Number.isFinite(value) || value <= 0 || value > max) return bad(isHours ? 'Enter custom hours between 0.1 and 8760.' : 'Enter custom days between 0.1 and 3650.');
        d.durationSeconds = Math.round(value * (isHours ? 3600 : 86400));
        if (d.customName) { await finishGenKeys(chatId, userId, d, 1); return true; }
        s.step = 'count';
        await send(chatId, 'Duration: <b>' + fmtDuration(d.durationSeconds) + '</b>\nHow many keys? Send a number (1–50):', [CANCEL_ROW]);
        return true;
      }
      if (s.step === 'count') {
        const count = parseInt(text, 10);
        if (!Number.isFinite(count) || count < 1 || count > 50) return bad('Enter a number between 1 and 50.');
        d.count = count; s.step = 'note';
        await send(chatId, 'Send a note for these keys (or send <code>-</code> to skip):', [CANCEL_ROW]);
        return true;
      }
      if (s.step === 'note') {
        d.note = text === '-' ? '' : text.slice(0, 80);
        await finishGenKeys(chatId, userId, d, d.count || 1);
        return true;
      }
      return false;
    }
    // ----- Key amount (extend / reduce) -----
    if (s.flow === 'key_amount') {
      const amt = parseInt(text, 10);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 100000) return bad('Enter a valid positive number.');
      const k = findKey(d.key);
      if (!k) { clearSession(userId); await send(chatId, 'Key not found.', [[btn('🏠 Main Menu', 'menu:main')]]); return true; }
      const err = performKeyDuration(k, d.action, amt, d.unit);
      clearSession(userId);
      if (err) { await send(chatId, '❌ ' + esc(err), [[btn('🏠 Main Menu', 'menu:main')]]); return true; }
      await send(chatId, `✅ Key ${d.action === 'reduce' ? 'reduced' : 'extended'}.\n\n${keyDetailText(k)}`, keyDetailKeyboard(k));
      return true;
    }

    // ----- Key expiry custom days -----
    if (s.flow === 'key_expiry') {
      const k = findKey(d.key);
      if (!k) { clearSession(userId); await send(chatId, 'Key not found.'); return true; }
      let nextIso;
      if (text.toLowerCase() === 'expire now' || text === '0') nextIso = new Date(Date.now() - 5000).toISOString();
      else {
        const days = parseFloat(text);
        if (!Number.isFinite(days)) return bad('Send number of days (e.g. 7 or 0.5), or "0" to expire now.');
        nextIso = new Date(Date.now() + days * 86400000).toISOString();
      }
      k.expiresAt = nextIso;
      ctx.syncSessionsForKey(k);
      ctx.logKeyUsage(k, 'expiry_changed', 'Expiry set via Telegram to ' + nextIso.slice(0, 19).replace('T', ' '), 'admin:telegram');
      ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_expiry', k.key, 'Expiry changed to ' + nextIso);
      ctx.saveDb(); clearSession(userId);
      await send(chatId, '✅ Expiry updated.\n\n' + keyDetailText(k), keyDetailKeyboard(k));
      return true;
    }

    // ----- Reseller create -----
    if (s.flow === 'rsnew') {
      const step = s.step;
      if (step === 'username') {
        const u = text.trim().toLowerCase();
        if (!/^[a-z0-9_.-]{3,32}$/.test(u)) return bad('Username must be 3–32 chars: a-z, 0-9, . _ -');
        const e = db.editions[d.ed];
        if (e.resellers.some((r) => String(r.username).toLowerCase() === u)) return bad('Username already exists.');
        d.username = u; s.step = 'password';
        await send(chatId, 'Send a password (min 6 chars):'); return true;
      }
      if (step === 'password') {
        if (text.length < 6) return bad('Password must be at least 6 characters.');
        d.password = text; s.step = 'name';
        await send(chatId, 'Send display name:'); return true;
      }
      if (step === 'name') {
        d.name = text.slice(0, 60); s.step = 'credits';
        await send(chatId, 'Starting credits? (e.g. 50)'); return true;
      }
      if (step === 'credits') {
        const c = parseInt(text, 10);
        if (!Number.isFinite(c) || c < 0) return bad('Enter a non-negative number.');
        d.credits = c; s.step = 'durations';
        await send(chatId, 'Allowed durations? (e.g. <code>hourly,weekly,monthly</code>):'); return true;
      }
      if (step === 'durations') {
        const allowed = text.split(',').map((x) => x.trim().toLowerCase()).filter((x) => ['hourly', 'weekly', 'monthly'].includes(x));
        if (!allowed.length) return bad('Use hourly, weekly and/or monthly.');
        d.allowedDurations = allowed; s.step = 'batch';
        await send(chatId, 'Max keys per batch? (1–100, default 10)'); return true;
      }
      if (step === 'batch') {
        const b = parseInt(text, 10);
        if (!Number.isFinite(b) || b < 1 || b > 100) return bad('Enter 1–100.');
        d.batchLimit = b; s.step = 'maxKeys';
        await send(chatId, 'Total key limit for this reseller? (0 = unlimited)'); return true;
      }
      if (step === 'maxKeys') {
        const m = parseInt(text, 10);
        if (!Number.isFinite(m) || m < 0) return bad('Enter 0 or a positive number.');
        d.maxKeys = m; s.step = 'note';
        await send(chatId, 'Note (optional, send <code>-</code> to skip):'); return true;
      }
      if (step === 'note') {
        const crypto = require('crypto');
        const e = db.editions[d.ed];
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.scryptSync(d.password, salt, 32).toString('hex');
        const r = {
          id: ctx.newId('rs'), username: d.username, name: d.name || d.username, salt, passwordHash: hash,
          credits: d.credits, usedCredits: 0, allowedDurations: d.allowedDurations, batchLimit: d.batchLimit, maxKeys: d.maxKeys,
          status: 'active', note: text === '-' ? '' : text.slice(0, 120), createdAt: ctx.nowIso(), keysGenerated: 0, edition: d.ed
        };
        e.resellers.push(r);
        if (r.credits > 0 && typeof ctx.recordTx === 'function') ctx.recordTx(e, r.id, 'credit_add', r.credits, r.credits, 'Initial credits', 'admin:telegram');
        ctx.logActivity(d.ed, 'admin:telegram', 'reseller_create', r.username, `Created reseller • ${r.credits} credits • maxKeys ${r.maxKeys}`);
        ctx.saveDb(); clearSession(userId);
        await send(chatId, `✅ Reseller created.\n\n${resellerSummary(r)}`, [[btn('🏪 Resellers', `rsl:${d.ed}:0`), btn('🏠 Main Menu', 'menu:main')]]);
        return true;
      }
      return false;
    }

    // ----- Reseller field edit -----
    if (s.flow === 'rs_input') {
      const e = db.editions[d.ed];
      const r = e.resellers.find((x) => x.id === d.id);
      if (!r) { clearSession(userId); await send(chatId, 'Reseller not found.'); return true; }
      const field = d.field;
      let err = null;
      if (field === 'name') r.name = text.slice(0, 60);
      else if (field === 'user') {
        const u = text.trim().toLowerCase();
        if (!/^[a-z0-9_.-]{3,32}$/.test(u)) err = 'Username must be 3–32 chars: a-z, 0-9, . _ -';
        else if (e.resellers.some((x) => x.id !== r.id && String(x.username).toLowerCase() === u)) err = 'Username already exists.';
        else r.username = u;
      } else if (field === 'note') r.note = text === '-' ? '' : text.slice(0, 120);
      else if (field === 'add' || field === 'sub') {
        const amt = Math.abs(parseInt(text, 10));
        if (!Number.isFinite(amt) || amt <= 0) err = 'Enter a positive number.';
        else if (field === 'sub' && (r.credits || 0) - amt < 0) err = 'Not enough credits to deduct.';
        else {
          const signed = field === 'add' ? amt : -amt;
          r.credits = (r.credits || 0) + signed;
          ctx.recordTx(e, r.id, signed > 0 ? 'credit_add' : 'credit_remove', signed, r.credits, 'Telegram ' + (signed > 0 ? 'top-up' : 'deduction'), 'admin:telegram');
          ctx.logActivity(d.ed, 'admin:telegram', signed > 0 ? 'reseller_credit_add' : 'reseller_credit_remove', r.username, (signed > 0 ? '+' : '') + signed + ' credits • balance ' + r.credits);
        }
      } else if (field === 'dur') {
        const arr = text.split(',').map((x) => x.trim().toLowerCase()).filter((x) => ['hourly', 'weekly', 'monthly'].includes(x));
        if (!arr.length) err = 'Use hourly, weekly and/or monthly.';
        else r.allowedDurations = arr;
      } else if (field === 'batch') {
        const b = parseInt(text, 10);
        if (!Number.isFinite(b) || b < 1 || b > 100) err = 'Enter 1–100.';
        else r.batchLimit = b;
      } else if (field === 'max') {
        const m = parseInt(text, 10);
        if (!Number.isFinite(m) || m < 0) err = 'Enter 0 (unlimited) or positive number.';
        else r.maxKeys = m;
      } else if (field === 'pass') {
        if (text.length < 6) err = 'Password must be at least 6 characters.';
        else {
          const crypto = require('crypto');
          const salt = crypto.randomBytes(16).toString('hex');
          r.salt = salt; r.passwordHash = crypto.scryptSync(text, salt, 32).toString('hex');
        }
      }
      if (err) return bad(err);
      ctx.logActivity(d.ed, 'admin:telegram', 'reseller_update', r.username, 'Updated ' + field);
      ctx.saveDb(); clearSession(userId);
      await send(chatId, `✅ Reseller updated.\n\n${resellerSummary(r)}`, [[btn('◀ Reseller', `rs:${d.ed}:${r.id}`), btn('🏠 Main Menu', 'menu:main')]]);
      return true;
    }

    // ----- New feature: 1. Name → 2. File → 3. Description → 4. Confirm & Save -----
    if (s.flow === 'feat_add') {
      if (s.step === 'name') {
        if (text.length < 2) return bad('Feature name is too short. Send the Feature Name:');
        d.name = text.slice(0, 80); s.step = 'file';
        await send(chatId, '📎 Step 2/4 — Upload the <b>Feature File</b> as a Telegram document (any file, max 20 MB):\n' + catMeta(d.sec).icon + ' ' + catMeta(d.sec).title + ' • Version ' + d.ed + ' • ' + (d.g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal'), [CANCEL_ROW]);
        return true;
      }
      if (s.step === 'file') { await send(chatId, 'Please upload the Feature File as a Telegram document.', [CANCEL_ROW]); return true; }
      if (s.step === 'desc') {
        d.desc = text === '-' ? '' : text.slice(0, 300); s.step = 'confirm';
        const meta = catMeta(d.sec);
        const lines = ['📋 <b>Feature Preview — Confirm &amp; Save</b>', ''];
        lines.push('📌 <b>Name:</b> ' + esc(d.name));
        lines.push('📝 <b>Description:</b> ' + esc(d.desc || '(no description)'));
        lines.push('📎 <b>File:</b> ✅ Uploaded • <code>' + esc(d.fileName) + '</code> • ' + (Number(d.size) / 1024).toFixed(1) + ' KB');
        lines.push('📂 <b>Slot:</b> ' + meta.icon + ' ' + meta.title + ' • Version ' + d.ed + ' • ' + (d.g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal'));
        lines.push('🔓 <b>Status:</b> Unlocked — visible in External app');
        lines.push('', 'Press <b>✅ Confirm &amp; Save</b> to publish this feature, or ✖ Cancel.');
        await send(chatId, lines.join('\n'), [
          [btn('✅ Confirm & Save', 'faddsave:' + d.ed + ':' + d.sec + ':' + d.g)],
          [CANCEL_ROW]
        ]);
        return true;
      }
      if (s.step === 'confirm') { await send(chatId, 'Press ✅ Confirm & Save to publish, or ✖ Cancel.', [[btn('✅ Confirm & Save', 'faddsave:' + d.ed + ':' + d.sec + ':' + d.g)], CANCEL_ROW]); return true; }
      return false;
    }
    if (s.flow === 'feat_edit') {
      const f = findFeatureById(d.ed, d.sec, d.g, d.fid);
      if (!f) { clearSession(userId); await send(chatId, 'Feature not found.'); return true; }
      if (s.step === 'name') { f.name = text.slice(0, 80); }
      else if (s.step === 'desc') { f.subtitle = text === '-' ? '' : text.slice(0, 300); }
      else if (s.step === 'file') { await send(chatId, 'Please send the new file as a Telegram document.', [CANCEL_ROW]); return true; }
      else return false;
      f.updatedAt = ctx.nowIso();
      ctx.getDb().editions[d.ed].updatedAt = ctx.nowIso();
      ctx.logActivity(d.ed, 'admin:telegram', 'feature_update', f.name, `${d.g}/${d.sec} • edited ${s.step}`);
      ctx.saveDb(); clearSession(userId);
      await send(chatId, '✅ Feature updated.\n\n' + featureDetailText(f, d.ed, d.sec, d.g), featureDetailKeyboard(d.ed, d.sec, d.g, f.id));
      return true;
    }

    // ----- IPA upload (version → notes → document/url) -----
    if (s.flow === 'ipa_upload') {
      if (s.step === 'version') { d.version = text.slice(0, 30); s.step = 'notes'; await send(chatId, 'Send release notes (or <code>-</code> to skip):'); return true; }
      if (s.step === 'notes') { d.notes = text === '-' ? '' : text.slice(0, 300); s.step = 'file'; await send(chatId, 'Now send the .ipa as a document (≤20 MB) or paste a direct http(s) URL to the .ipa:'); return true; }
      if (s.step === 'file') {
        if (!/^https?:\/\//i.test(text)) { await send(chatId, 'Please send an .ipa document or a direct http(s) URL.'); return true; }
        try {
          await send(chatId, '📥 Downloading IPA on the server…');
          const { ed, g, version, notes } = d;
          const fileName = ctx.ipaStoredName(ed, g, decodeURIComponent(text.split('?')[0].split('/').pop() || ('MRCY-' + ed + '-' + g + '.ipa')));
          const finalPath = path.join(ctx.FILES_DIR, fileName);
          const tmp = finalPath + '.part';
          const size = await downloadURLToFile(text, tmp, 300 * 1024 * 1024);
          fs.renameSync(tmp, finalPath);
          const e = db.editions[ed];
          e.ipas[g] = { game: g, fileName, version, notes, size, enabled: true, updatedAt: ctx.nowIso() };
          ctx.logActivity(ed, 'admin:telegram', 'ipa_upload', ed + '/' + g, `${fileName} • v${version} • ${(size / 1048576).toFixed(1)} MB (URL)`);
          ctx.saveDb(); clearSession(userId);
          await send(chatId, `✅ IPA uploaded to ${ed} panel (${g}) from URL.`, [[btn('📱 IPA Panel', `ipa:panel:${ed}`), btn('🏠 Main Menu', 'menu:main')]]);
        } catch (err) { clearSession(userId); await send(chatId, '❌ Upload failed: ' + esc(err.message || 'error'), [[btn('🏠 Main Menu', 'menu:main')]]); }
        return true;
      }
      return false;
    }

    // ----- App update field -----
    if (s.flow === 'au_input') {
      const e = db.editions[d.ed];
      const au = e.appUpdate || (e.appUpdate = { enabled: false, version: '', build: 0, required: false, notes: '', url: '', updatedAt: null });
      const f = d.field;
      let err = null;
      if (f === 'version') au.version = text.slice(0, 20);
      else if (f === 'build') { const b = parseInt(text, 10); if (!Number.isFinite(b) || b < 0) err = 'Enter a non-negative build number.'; else au.build = b; }
      else if (f === 'notes') au.notes = text === '-' ? '' : text.slice(0, 300);
      else if (f === 'url') au.url = text === '-' ? '' : text.slice(0, 400);
      if (err) return bad(err);
      au.updatedAt = ctx.nowIso();
      ctx.logActivity(d.ed, 'admin:telegram', 'app_update_save', d.ed, 'v' + au.version + ' build ' + au.build + (au.enabled ? ' • enabled' : ' • disabled'));
      ctx.saveDb(); clearSession(userId);
      await send(chatId, '✅ App update setting saved.', [[btn('⬆️ Update Settings', `au:panel:${d.ed}`), btn('🏠 Main Menu', 'menu:main')]]);
      return true;
    }

    // ----- Pricing field -----
    if (s.flow === 'price_input') {
      const v = parseInt(text, 10);
      if (!Number.isFinite(v) || v < 0) return bad('Enter a non-negative number.');
      const e = db.editions[d.ed];
      e.pricing[d.field] = v;
      ctx.logActivity(d.ed, 'admin:telegram', 'pricing_update', d.ed, 'hourly ' + e.pricing.hourly + ' • weekly ' + e.pricing.weekly + ' • monthly ' + e.pricing.monthly);
      ctx.saveDb(); clearSession(userId);
      await send(chatId, `✅ Pricing updated.\n\n💰 <b>${d.ed} Panel</b>\n• Hourly: ${e.pricing.hourly}\n• Weekly: ${e.pricing.weekly}\n• Monthly: ${e.pricing.monthly}`, [[btn('◀ Pricing', `pr:panel:${d.ed}`), btn('🏠 Main Menu', 'menu:main')]]);
      return true;
    }

    // ----- Add admin by id -----
    if (s.flow === 'admin_add') {
      const id = text.replace(/[^0-9]/g, '');
      if (!id) return bad('Send a numeric Telegram user ID.');
      if (!db.telegram) db.telegram = { adminIds: [] };
      if (!db.telegram.adminIds.map(String).includes(id)) db.telegram.adminIds.push(id);
      ctx.logActivity('global', 'admin:telegram', 'tg_admin_add', 'telegram:' + id, 'Admin added via Telegram');
      ctx.saveDb(); clearSession(userId);
      await send(chatId, `✅ Admin <code>${esc(id)}</code> added. They can now use the bot (or send /auth &lt;password&gt;).`, [[btn('🛡 Admins', 'menu:admins'), btn('🏠 Main Menu', 'menu:main')]]);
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

    if (data === 'c:cancel') { const _s = getSession(userId); if (_s && _s.flow === 'feat_add' && _s.data && _s.data.fileName) { try { fs.unlinkSync(path.join(ctx.FILES_DIR, _s.data.fileName)); } catch (e) {} } clearSession(userId); await answer(q.id, 'Cancelled'); await showMain(chatId, messageId); return; }
    if (data === 'noop') { await answer(q.id, ''); return; }
    if (!isAdmin(userId)) { await answer(q.id, 'Unauthorized'); await send(chatId, unauthText()); return; }
    await answer(q.id, '');

    try {
      if (data === 'menu:main') { clearSession(userId); await showMain(chatId, messageId); return; }
      if (data === 'main:gen') { clearSession(userId); await showGenHub(chatId, messageId); return; }
      if (data === 'main:opts') { clearSession(userId); await showOptionsVersions(chatId, messageId); return; }
      if (data === 'main:slots') { clearSession(userId); await showSlotCategories(chatId, messageId); return; }
      if (parts[0] === 'sc') { clearSession(userId); await showSlotPanel(chatId, messageId, parts[1], parts[2] || '3106', parts[3] || 'normal'); return; }
      if (parts[0] === 'flist') { clearSession(userId); await showFeatureList(chatId, messageId, parts[1], parts[2], parts[3]); return; }
      if (parts[0] === 'fsave') { ctx.saveDb(); await showFeatureDetail(chatId, messageId, parts[1], parts[2], parts[3], parts[4]); return; }
      if (data === 'mkeys') { clearSession(userId); await showManageKeys(chatId, messageId); return; }
      if (data === 'mkeys:search') { clearSession(userId); setSession(userId, 'key_search', '', {}); await edit(chatId, messageId, '🔍 <b>Search / Manage Key</b>\n\nSend or paste the license key you want to manage:\n<code>MRCY-XXXX-XXXX-XXXX</code>', [CANCEL_ROW]); return; }
      if (parts[0] === 'sl' && parts[1] && parts[2] && parts[3]) { clearSession(userId); await sendSlotPreview(chatId, parts[1], parts[2], parts[3]); await showCategory(chatId, messageId, parts[1], parts[2], parts[3]); return; }
      if (data === 'menu:stats') { await showStats(chatId, messageId); return; }
      if (parts[0] === 'km' || parts[0] === 'kmd') {
        const isConfirm = parts[0] === 'kmd';
        const act = parts[1];
        const key = parts.slice(2).join(':');
        const k = findKey(key);
        if (!k) { await edit(chatId, messageId, '❌ <b>Key not found</b>\n\nNo matching key in the database. Tap 🔍 Search / Manage Key to try again.', [[btn('🔍 Search / Manage Key', 'mkeys:search')], [btn('🏠 Main Menu', 'menu:main')]]); return; }
        if (!isConfirm) {
          if (act === 'show') { await edit(chatId, messageId, keyMgmtText(k), keyMgmtKeyboard(k)); return; }
          if (act === 'pause') {
            k.status = 'disabled';
            ctx.logKeyUsage(k, 'paused', 'Key paused via Telegram (access suspended)', 'admin:telegram');
            ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_pause', k.key, 'Paused — access suspended via Manage Keys');
            ctx.saveDb();
            await edit(chatId, messageId, '⏸ <b>Key paused</b> — access suspended on 3105 &amp; 3106.\n\n' + keyMgmtText(k), keyMgmtKeyboard(k));
            return;
          }
          if (act === 'resume') {
            k.status = 'active';
            ctx.logKeyUsage(k, 'resumed', 'Key resumed via Telegram (access restored)', 'admin:telegram');
            ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_resume', k.key, 'Resumed — access restored via Manage Keys');
            ctx.saveDb();
            await edit(chatId, messageId, '▶️ <b>Key resumed</b> — access restored on 3105 &amp; 3106.\n\n' + keyMgmtText(k), keyMgmtKeyboard(k));
            return;
          }
          if (act === 'reset' || act === 'delete') {
            const isReset = act === 'reset';
            await edit(chatId, messageId,
              (isReset ? '🔄 <b>Reset Key</b>' : '🗑 <b>Delete Key</b>') + ' — <code>' + esc(k.key) + '</code>?\n\n' +
              (isReset ? 'Device binding (HWID), activation and expiry will be cleared. The key can be activated again on any device.' : 'This permanently deletes the key. Any connected device loses access immediately.'),
              [[btn(isReset ? '✅ Yes, reset key' : '✅ Yes, delete key', 'kmd:' + act + ':' + k.key), btn('✖ Cancel', 'km:show:' + k.key)]]);
            return;
          }
          return;
        }
        if (act === 'reset') {
          k.activatedAt = null; k.expiresAt = null; k.deviceId = null; k.lastUsedAt = null;
          ctx.getDb().sessions = ctx.getDb().sessions.filter((ss) => ss.key !== k.key);
          ctx.logKeyUsage(k, 'reset', 'Reset via Telegram (Manage Keys): device binding & expiry cleared', 'admin:telegram');
          ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_reset', k.key, 'Reset via Manage Keys — device binding & expiry cleared');
          ctx.saveDb();
          await edit(chatId, messageId, '✅ <b>Key reset</b> — device binding, activation and expiry cleared.\n\n' + keyMgmtText(k), keyMgmtKeyboard(k));
          return;
        }
        if (act === 'delete') {
          ctx.getDb().keys = ctx.getDb().keys.filter((x) => x.key !== k.key);
          ctx.getDb().sessions = ctx.getDb().sessions.filter((ss) => ss.key !== k.key);
          ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_delete', k.key, 'Deleted via Manage Keys');
          ctx.saveDb();
          await edit(chatId, messageId, '🗑 Key <code>' + esc(k.key) + '</code> deleted permanently.\n\nConnected devices lost access immediately.', [
            [btn('🔍 Search Another Key', 'mkeys:search'), btn('🗂 Manage Keys', 'mkeys')],
            [btn('🏠 Main Menu', 'menu:main')]
          ]);
          return;
        }
        return;
      }
      if (data === 'menu:keys' || parts[0] === 'keys') { await showKeys(chatId, messageId, parts[0] === 'keys' ? (parts[1] || 'all') : 'all', parts[0] === 'keys' ? parts[2] : 0); return; }
      if (parts[0] === 'key') { await showKey(chatId, messageId, parts.slice(1).join(':')); return; }
      if (data === 'menu:users' || parts[0] === 'users') { await showUsers(chatId, messageId, parts[0] === 'users' ? parts[1] : 0); return; }
      if (parts[0] === 'usr') { const k = findKey(parts.slice(1).join(':')); if (!k) return; await edit(chatId, messageId, '👤 <b>User / Device</b>\n\n' + keyDetailText(k), keyDetailKeyboard(k)); return; }

      // Keys generation (duration picker: 1h / 1d / 7d / 15d / 3d / 30d / custom hours / custom days / custom name)
      if (parts[0] === 'gen') {
        if (parts[1] === 'start') {
          clearSession(userId);
          await edit(chatId, messageId, genAskDurationText(''), genDurationKeyboard(false));
          return;
        }
        if (parts[1] === 'name') {
          setSession(userId, 'gen', 'custom_name', {});
          await edit(chatId, messageId, '✏️ <b>Custom Name Key</b>\n\nSend the custom key name (4–40 chars: letters, numbers, . _ -).\nExample: <code>MRCY-VIP-2026</code>', [CANCEL_ROW]);
          return;
        }
        if (parts[1] === 'dur') {
          let code = parts[2];
          if (parts.length >= 4) {
            const legacy = { hourly: '1h', weekly: '7d', monthly: '30d', custom: 'cd' };
            code = legacy[parts[3]] || '1d';
          }
          if (code === 'ch' || code === 'cd') {
            setSession(userId, 'gen', code === 'ch' ? 'hours' : 'days', {});
            await edit(chatId, messageId, code === 'ch' ? '⏱ Send custom duration in <b>hours</b> (e.g. 2 or 12):' : '📅 Send custom duration in <b>days</b> (e.g. 5 or 45):', [CANCEL_ROW]);
            return;
          }
          const sec = genDurationSeconds(code);
          if (!sec) { await edit(chatId, messageId, genAskDurationText(''), genDurationKeyboard(false)); return; }
          setSession(userId, 'gen', 'count', { panel: '3106', durationSeconds: sec, customName: null });
          await edit(chatId, messageId, '🔑 <b>Generate MRCY Key</b>\n\nDuration: <b>' + fmtDuration(sec) + '</b>\nHow many keys? Send a number (1–50):', [CANCEL_ROW]);
          return;
        }
        if (parts[1] === 'cndur') {
          const code = parts[2];
          const s = getSession(userId);
          if (!s || s.flow !== 'gen' || !s.data.customName) {
            await edit(chatId, messageId, 'Session expired. Tap ✏️ Custom Name Key again.', [[btn('🔑 Generate Keys', 'gen:start')], [btn('🏠 Main Menu', 'menu:main')]]);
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
        await edit(chatId, messageId, genAskDurationText(''), genDurationKeyboard(false));
        return;
      }
      // Key actions
      if (parts[0] === 'kx') {
        const key = parts.slice(1, -1).join(':');
        const act = parts[parts.length - 1];
        const k = findKey(key);
        if (!k) return;
        if (act === 'ext' || act === 'red') {
          await edit(chatId, messageId, `${act === 'ext' ? '➕ Extend' : '➖ Reduce'} <code>${esc(k.key)}</code>\nChoose unit:`, [
            [btn('Minutes', `ku:${key}:${act}:min`), btn('Hours', `ku:${key}:${act}:hour`)],
            [btn('Days', `ku:${key}:${act}:day`), btn('Weeks', `ku:${key}:${act}:week`), btn('Months', `ku:${key}:${act}:month`)],
            [btn('◀ Back', `key:${key}`), btn('✖ Cancel', 'c:cancel')]
          ]);
          return;
        }
        if (act === 'exp') {
          await edit(chatId, messageId, `🗓 <b>Change expiry</b> — <code>${esc(k.key)}</code>\nCurrent: ${esc(fmtDate(k.expiresAt))}\nChoose a quick option or send custom days:`, [
            [btn('+1 Hour', `kp:${key}:h1`), btn('+1 Day', `kp:${key}:d1`), btn('+7 Days', `kp:${key}:d7`), btn('+30 Days', `kp:${key}:d30`)],
            [btn('✏️ Custom days', `kp:${key}:custom`), btn('⛔️ Expire now', `kp:${key}:zero`)],
            [btn('◀ Back', `key:${key}`), btn('✖ Cancel', 'c:cancel')]
          ]);
          return;
        }
        if (act === 'enable' || act === 'disable') {
          if (act === 'disable') { k.status = 'disabled'; ctx.logKeyUsage(k, 'disabled', 'Disabled via Telegram', 'admin:telegram'); ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_disable', k.key, 'Disabled'); }
          else { k.status = 'active'; ctx.logKeyUsage(k, 'enabled', 'Enabled via Telegram', 'admin:telegram'); ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_enable', k.key, 'Enabled'); }
          ctx.saveDb();
          await edit(chatId, messageId, keyDetailText(k), keyDetailKeyboard(k));
          return;
        }
        return;
      }
      if (parts[0] === 'ku') {
        // ku:<KEY>:<action>:<unit>
        const unit = parts[parts.length - 1];
        const act = parts[parts.length - 2];
        const key = parts.slice(1, -2).join(':');
        const unitMap = { min: ['minutes', 60], hour: ['hours', 3600], day: ['days', 86400], week: ['weeks', 604800], month: ['months', 2592000] };
        const u = unitMap[unit] || ['days', 86400];
        setSession(userId, 'key_amount', '', { key, action: act === 'red' ? 'reduce' : 'extend', unit: u[0] });
        await edit(chatId, messageId, `${act === 'red' ? '➖ Reduce' : '➕ Extend'} <code>${esc(ctx.normalizeKey(key))}</code> by how many <b>${u[0]}</b>? Send a number:`, [CANCEL_ROW]);
        return;
      }
      if (parts[0] === 'kp') {
        const mode = parts[parts.length - 1];
        const key = parts.slice(1, -1).join(':');
        const k = findKey(key);
        if (!k) return;
        if (mode === 'custom') {
          setSession(userId, 'key_expiry', '', { key: k.key });
          await edit(chatId, messageId, `🗓 <b>Change expiry</b> — <code>${esc(k.key)}</code>\nSend number of days from now (e.g. <code>7</code> or <code>0.5</code>), or <code>0</code> to expire now:`, [CANCEL_ROW]);
          return;
        }
        const map = { h1: 3600000, d1: 86400000, d7: 7 * 86400000, d30: 30 * 86400000, zero: -600000 };
        const add = map[mode];
        if (add != null) {
          if (k.expiresAt && k.activatedAt) {
            const base = Math.max(Date.now(), new Date(k.expiresAt).getTime());
            k.expiresAt = new Date(base + add).toISOString();
          } else {
            k.expiresAt = new Date(Date.now() + add).toISOString();
          }
          ctx.syncSessionsForKey(k);
          ctx.logKeyUsage(k, 'expiry_changed', 'Expiry set via Telegram to ' + k.expiresAt.slice(0, 19).replace('T', ' '), 'admin:telegram');
          ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_expiry', k.key, 'Expiry changed to ' + k.expiresAt);
          ctx.saveDb();
          await edit(chatId, messageId, keyDetailText(k), keyDetailKeyboard(k));
        }
        return;
      }
      if (parts[0] === 'kxc') {
        const action = parts[parts.length - 1];
        const key = parts.slice(1, -1).join(':');
        const k = findKey(key);
        if (!k) return;
        if (action === 'reset') {
          await edit(chatId, messageId, `🔄 Reset activation for <code>${esc(k.key)}</code>?\nDevice binding and expiry will be cleared.`, [
            [btn('✅ Yes, reset', `kxd:${k.key}:reset`), btn('✖ Cancel', `key:${k.key}`)]
          ]);
          return;
        }
        if (action === 'delete') {
          await edit(chatId, messageId, `❌ Delete key <code>${esc(k.key)}</code> permanently?`, [
            [btn('✅ Yes, delete', `kxd:${k.key}:delete`), btn('✖ Cancel', `key:${k.key}`)]
          ]);
          return;
        }
        return;
      }
      if (parts[0] === 'kxd') {
        const action = parts[parts.length - 1];
        const key = parts.slice(1, -1).join(':');
        const k = findKey(key);
        if (!k) return;
        if (action === 'reset') {
          k.activatedAt = null; k.expiresAt = null; k.deviceId = null; k.lastUsedAt = null;
          ctx.getDb().sessions = ctx.getDb().sessions.filter((s) => s.key !== k.key);
          ctx.logKeyUsage(k, 'reset', 'Activation reset via Telegram', 'admin:telegram');
          ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_reset', k.key, 'Device binding and expiry cleared');
          ctx.saveDb();
          await edit(chatId, messageId, keyDetailText(k), keyDetailKeyboard(k));
        } else if (action === 'delete') {
          ctx.getDb().keys = ctx.getDb().keys.filter((x) => x.key !== k.key);
          ctx.getDb().sessions = ctx.getDb().sessions.filter((s) => s.key !== k.key);
          ctx.logActivity(k.origin || 'global', 'admin:telegram', 'key_delete', k.key, 'Universal key deleted via Telegram');
          ctx.saveDb();
          await edit(chatId, messageId, `🗑 Key <code>${esc(k.key)}</code> deleted.`, [[btn('🔑 Keys', 'keys:all:0'), btn('🏠 Main Menu', 'menu:main')]]);
        }
        return;
      }

      // Resellers
      if (data === 'menu:resellers') { await showResellersPanel(chatId, messageId); return; }
      if (parts[0] === 'rs' && parts[1] === 'panel') { await showResellersList(chatId, messageId, parts[2], 0); return; }
      if (parts[0] === 'rsl') { await showResellersList(chatId, messageId, parts[1], parts[2]); return; }
      if (parts[0] === 'rs' && parts[1] !== 'panel') { await showReseller(chatId, messageId, parts[1], parts[2]); return; }
      if (parts[0] === 'rsa') { await showResellerActivity(chatId, messageId, parts[1], parts[2]); return; }
      if (parts[0] === 'rst') {
        const e = ctx.getDb().editions[parts[1]];
        const r = e.resellers.find((x) => x.id === parts[2]);
        if (!r) return;
        r.status = (r.status || 'active') === 'active' ? 'disabled' : 'active';
        ctx.logActivity(parts[1], 'admin:telegram', 'reseller_update', r.username, 'Status ' + r.status);
        ctx.saveDb();
        await showReseller(chatId, messageId, parts[1], r.id);
        return;
      }
      if (parts[0] === 'rsdc') {
        await edit(chatId, messageId, `🗑 Delete reseller <code>@${esc(parts[2])}</code>?\nGenerated keys stay valid on both apps.`, [
          [btn('✅ Yes, delete', `rsd:${parts[1]}:${parts[2]}`), btn('✖ Cancel', `rs:${parts[1]}:${parts[2]}`)]
        ]);
        return;
      }
      if (parts[0] === 'rsd') {
        const e = ctx.getDb().editions[parts[1]];
        const idx = e.resellers.findIndex((x) => x.id === parts[2]);
        if (idx >= 0) {
          const removed = e.resellers[idx];
          e.resellers.splice(idx, 1);
          ctx.logActivity(parts[1], 'admin:telegram', 'reseller_delete', removed.username, 'Reseller deleted via Telegram');
          ctx.saveDb();
        }
        await showResellersList(chatId, messageId, parts[1], 0);
        return;
      }
      if (parts[0] === 'rse') {
        const [_, ed, id, field] = parts;
        const prompts = {
          name: 'Send new display name:', user: 'Send new username (a-z, 0-9, . _ -):', note: 'Send note (or <code>-</code> to clear):',
          add: 'How many credits to ADD?', sub: 'How many credits to DEDUCT?', dur: 'Send allowed durations (e.g. <code>hourly,weekly,monthly</code>):',
          batch: 'Send max keys per batch (1–100):', max: 'Send total key limit (0 = unlimited):', pass: 'Send new password (min 6 chars):'
        };
        setSession(userId, 'rs_input', '', { ed, id, field });
        await edit(chatId, messageId, prompts[field] || 'Send value:', [CANCEL_ROW]);
        return;
      }
      if (parts[0] === 'rsnew') {
        setSession(userId, 'rsnew', 'username', { ed: parts[1] });
        await edit(chatId, messageId, `🏪 <b>New Reseller — ${parts[1]} Panel</b>\nSend <b>username</b> (3–32 chars, a-z 0-9 . _ -):`, [CANCEL_ROW]);
        return;
      }

      // ----- Version / Category content management -----
      if (parts[0] === 'v') { clearSession(userId); await showVersionHome(chatId, messageId, parts[1]); return; }
      if (parts[0] === 'cat') { clearSession(userId); await showCategory(chatId, messageId, parts[1], parts[2], 'normal'); return; }
      if (parts[0] === 'catg') { clearSession(userId); await showCategory(chatId, messageId, parts[1], parts[2], parts[3]); return; }
      if (parts[0] === 'imp') { clearSession(userId); await showImport(chatId, messageId, parts[1], parts[2], parts[3]); return; }
      if (parts[0] === 'addf') {
        clearSession(userId);
        setSession(userId, 'feat_add', 'name', { ed: parts[1], sec: parts[2], g: parts[3] });
        const meta = catMeta(parts[2]);
        await edit(chatId, messageId, `➕ <b>Add New Feature</b>\n${meta.icon} ${meta.title} • Version ${parts[1]} • ${parts[3] === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal'}\n\n📝 Step 1/4 — Send the <b>Feature Name</b>:`, [CANCEL_ROW]);
        return;
      }
      if (parts[0] === 'faddg') {
        const s = getSession(userId);
        if (!s || s.flow !== 'feat_add' || s.step !== 'game') { await edit(chatId, messageId, 'Session expired. Start again from 📥 Import.', [[btn('🏠 Main Menu', 'menu:main')]]); return; }
        const g = parts[1] === 'max' ? 'max' : 'normal';
        const d = s.data;
        const db = ctx.getDb();
        const e = db.editions[d.ed];
        const feature = { id: d.fid, name: d.name, subtitle: d.desc || '', icon: catDefaultIcon(d.sec), fileName: d.fileName, size: d.size, enabled: true, updatedAt: ctx.nowIso() };
        const list = e.games[g].sections[d.sec] || (e.games[g].sections[d.sec] = []);
        list.push(feature);
        e.updatedAt = ctx.nowIso();
        ctx.logActivity(d.ed, 'admin:telegram', 'feature_add', feature.name, `${g}/${d.sec} • ${feature.fileName}`);
        ctx.saveDb(); clearSession(userId);
        const meta = catMeta(d.sec);
        await edit(chatId, messageId, `✅ <b>Feature added!</b>\n\n${meta.icon} ${meta.title} • Version ${d.ed} • ${g === 'max' ? '👑 Free Fire MAX' : '🔥 Free Fire Normal'}\n\n${featureDetailText(feature, d.ed, d.sec, g)}`, [
          [btn('📂 Open Slot', `catg:${d.ed}:${d.sec}:${g}`), btn('➕ Add Another', `addf:${d.ed}:${d.sec}:${g}`)],
          [btn('🏠 Main Menu', 'menu:main')]
        ]);
        return;
      }
      if (parts[0] === 'faddsave') {
        const s = getSession(userId);
        if (!s || s.flow !== 'feat_add' || s.step !== 'confirm') { await edit(chatId, messageId, 'Session expired. Start again from ➕ Add New Feature.', [[btn('📂 Manage Slots', 'main:slots')], [btn('🏠 Main Menu', 'menu:main')]]); return; }
        const d = s.data;
        const db = ctx.getDb();
        const e = db.editions[d.ed];
        const feature = { id: d.fid, name: d.name, subtitle: d.desc || '', icon: catDefaultIcon(d.sec), fileName: d.fileName, size: d.size, enabled: true, updatedAt: ctx.nowIso() };
        const list = e.games[d.g].sections[d.sec] || (e.games[d.g].sections[d.sec] = []);
        list.push(feature);
        e.updatedAt = ctx.nowIso();
        ctx.logActivity(d.ed, 'admin:telegram', 'feature_add', feature.name, d.g + '/' + d.sec + ' • ' + feature.fileName);
        ctx.saveDb(); clearSession(userId);
        await sendFeaturePreview(chatId, feature, d.ed, d.sec, d.g);
        await edit(chatId, messageId, '✅ <b>Feature saved &amp; published!</b>\n\n' + featureDetailText(feature, d.ed, d.sec, d.g), featureDetailKeyboard(d.ed, d.sec, d.g, feature.id));
        return;
      }
      if (parts[0] === 'catf') { clearSession(userId); await showFeatureDetail(chatId, messageId, parts[1], parts[2], parts[3], parts[4], true); return; }
      if (parts[0] === 'ef') {
        const [_, ed, sec, g, fid, field] = parts;
        const f = findFeatureById(ed, sec, g, fid);
        if (!f) return;
        clearSession(userId);
        setSession(userId, 'feat_edit', field, { ed, sec, g, fid });
        const prompts = { name: 'Enter the new <b>Feature Name</b>:', desc: 'Enter the new <b>Description</b> (or <code>-</code> to clear):', file: 'Send the new <b>file</b> as a Telegram document (max 20 MB):' };
        const label = field === 'desc' ? 'Description' : field === 'file' ? 'File' : 'Name';
        await edit(chatId, messageId, `✏️ <b>Edit ${label}</b> — <b>${esc(f.name)}</b>\n\n${prompts[field] || 'Send value:'}`, [CANCEL_ROW]);
        return;
      }
      if (parts[0] === 'ftog') {
        const [_, ed, sec, g, fid] = parts;
        const f = findFeatureById(ed, sec, g, fid);
        if (f) {
          f.enabled = f.enabled === false;
          f.updatedAt = ctx.nowIso();
          const lockedNow = f.enabled === false;
          const touched = applyFeatureLock(f, sec);
          const edKeys = new Set([ed].concat(touched));
          for (const k of edKeys) { if (ctx.getDb().editions[k]) ctx.getDb().editions[k].updatedAt = ctx.nowIso(); }
          ctx.logActivity(ed, 'admin:telegram', 'feature_update', f.name, g + '/' + sec + ' • ' + (lockedNow ? 'LOCKED (hidden from app)' : 'UNLOCKED (visible in app)') + (touched.length ? ' • synced: ' + touched.join(',') : ''));
          ctx.saveDb();
          await showFeatureDetail(chatId, messageId, ed, sec, g, fid);
        }
        return;
      }
      if (parts[0] === 'fg') {
        const [_, ed, sec, g, fid] = parts;
        const e = ctx.getDb().editions[ed];
        const from = e.games[g].sections[sec] || [];
        const idx = from.findIndex((x) => x.id === fid);
        if (idx >= 0) {
          const f = from.splice(idx, 1)[0];
          f.updatedAt = ctx.nowIso();
          const other = g === 'normal' ? 'max' : 'normal';
          const target = e.games[other].sections[sec] || (e.games[other].sections[sec] = []);
          target.push(f);
          e.updatedAt = ctx.nowIso();
          ctx.logActivity(ed, 'admin:telegram', 'feature_update', f.name, `moved to ${other}/${sec}`);
          ctx.saveDb();
          await showFeatureDetail(chatId, messageId, ed, sec, other, fid);
        }
        return;
      }
      if (parts[0] === 'fdelc') {
        const [_, ed, sec, g, fid] = parts;
        const f = findFeatureById(ed, sec, g, fid);
        if (!f) return;
        await edit(chatId, messageId, `🗑 Delete <b>${esc(f.name)}</b> from Version ${ed} • ${catMeta(sec).title} • ${g === 'max' ? 'Free Fire MAX' : 'Free Fire Normal'}?`, [
          [btn('✅ Yes, delete', `fdel:${ed}:${sec}:${g}:${fid}`), btn('✖ Cancel', `catf:${ed}:${sec}:${g}:${fid}`)]
        ]);
        return;
      }
      if (parts[0] === 'fdel') {
        const [_, ed, sec, g, fid] = parts;
        const e = ctx.getDb().editions[ed];
        const list = e.games[g].sections[sec] || [];
        const idx = list.findIndex((x) => x.id === fid);
        if (idx >= 0) {
          const removed = list.splice(idx, 1)[0];
          e.updatedAt = ctx.nowIso();
          ctx.logActivity(ed, 'admin:telegram', 'feature_delete', removed.name, `${g}/${sec}`);
          ctx.saveDb();
        }
        await showCategory(chatId, messageId, ed, sec, g);
        return;
      }

      // IPAs & updates
      if (data === 'menu:ipas') { await showIpaPanels(chatId, messageId); return; }
      if (parts[0] === 'ipa' && parts[1] === 'panel') { await showIpas(chatId, messageId, parts[2]); return; }
      if (parts[0] === 'ipa' && parts[1] === 'up') {
        setSession(userId, 'ipa_upload', 'version', { ed: parts[2], g: parts[3] });
        await edit(chatId, messageId, `📤 Upload IPA — ${parts[2]} panel / ${parts[3]}\nSend <b>version</b> (e.g. 1.0):`, [CANCEL_ROW]);
        return;
      }
      if (parts[0] === 'ipa' && parts[1] === 'delc') {
        await edit(chatId, messageId, `🗑 Remove ${parts[2]} panel ${parts[3]} IPA from downloads?`, [
          [btn('✅ Yes, remove', `ipa:del:${parts[2]}:${parts[3]}`), btn('✖ Cancel', `ipa:panel:${parts[2]}`)]
        ]);
        return;
      }
      if (parts[0] === 'ipa' && parts[1] === 'del') {
        const e = ctx.getDb().editions[parts[2]];
        e.ipas[parts[3]] = null;
        ctx.logActivity(parts[2], 'admin:telegram', 'ipa_delete', parts[2] + '/' + parts[3], 'IPA removed via Telegram');
        ctx.saveDb();
        await showIpas(chatId, messageId, parts[2]);
        return;
      }
      if (parts[0] === 'au' && parts[1] === 'panel') { await showAppUpdate(chatId, messageId, parts[2]); return; }
      if (parts[0] === 'au' && (parts[1] === 'tog' || parts[1] === 'req')) {
        const e = ctx.getDb().editions[parts[2]];
        const au = e.appUpdate || (e.appUpdate = { enabled: false, version: '', build: 0, required: false, notes: '', url: '', updatedAt: null });
        if (parts[1] === 'tog') au.enabled = !au.enabled; else au.required = !au.required;
        au.updatedAt = ctx.nowIso();
        ctx.logActivity(parts[2], 'admin:telegram', 'app_update_save', parts[2], 'v' + au.version + ' build ' + au.build + (au.enabled ? ' • enabled' : ' • disabled') + (au.required ? ' • required' : ''));
        ctx.saveDb();
        await showAppUpdate(chatId, messageId, parts[2]);
        return;
      }
      if (parts[0] === 'au' && parts[1] === 'set') {
        const ed = parts[2], field = parts[3];
        setSession(userId, 'au_input', '', { ed, field });
        const prompts = { version: 'Send update version (e.g. 2.0):', build: 'Send build number (integer):', notes: 'Send release notes (or <code>-</code> to clear):', url: 'Send download URL (or <code>-</code> to use hosted IPA):' };
        await edit(chatId, messageId, `⬆️ <b>App Update — ${ed} Panel</b>\n${prompts[field] || 'Send value:'}`, [CANCEL_ROW]);
        return;
      }

      // Pricing
      if (data === 'pricing:start') { await showPricingPanel(chatId, messageId); return; }
      if (parts[0] === 'pr' && parts[1] === 'panel') { await showPricing(chatId, messageId, parts[2]); return; }
      if (parts[0] === 'pr' && parts[1] === 'set') {
        setSession(userId, 'price_input', '', { ed: parts[2], field: parts[3] });
        await edit(chatId, messageId, `💰 Send new <b>${parts[3]}</b> price in credits for ${parts[2]} panel:`, [CANCEL_ROW]);
        return;
      }

      // Activity
      if (parts[0] === 'activity') { await showActivity(chatId, messageId, parts[1]); return; }

      // Admins
      if (data === 'menu:admins') { await showAdmins(chatId, messageId, userId); return; }
      if (parts[0] === 'adm' && parts[1] === 'add') {
        setSession(userId, 'admin_add', '', {});
        await edit(chatId, messageId, '🛡 Send the Telegram user ID to add as admin (numeric).\nThey can get it by sending /id to the bot:', [CANCEL_ROW]);
        return;
      }
      if (parts[0] === 'adm' && parts[1] === 'rmc') {
        const target = parts[2];
        if (isEnvAdmin(target)) return;
        const db = ctx.getDb();
        const others = admins();
        if (others.size <= 1) { await answer(q.id, 'Cannot remove the last admin'); return; }
        await edit(chatId, messageId, `Remove admin <code>${esc(target)}</code>?`, [
          [btn('✅ Yes, remove', `adm:rm:${target}`), btn('✖ Cancel', 'menu:admins')]
        ]);
        return;
      }
      if (parts[0] === 'adm' && parts[1] === 'rm') {
        const target = parts[2];
        if (isEnvAdmin(target)) return;
        const db = ctx.getDb();
        if (db.telegram) db.telegram.adminIds = (db.telegram.adminIds || []).filter((x) => String(x) !== String(target));
        ctx.logActivity('global', 'admin:telegram', 'tg_admin_remove', 'telegram:' + target, 'Admin removed via Telegram');
        ctx.saveDb();
        if (String(target) === userId) { await edit(chatId, messageId, 'You removed yourself from admins. Access revoked.', null); return; }
        await showAdmins(chatId, messageId, userId);
        return;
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
    const res = await api('getUpdates', { offset, timeout: POLL_TIMEOUT, allowed_updates: ['message', 'callback_query'] });
    if (res && res.ok && Array.isArray(res.result) && res.result.length) {
      for (const upd of res.result) {
        offset = Math.max(offset, upd.update_id + 1);
        try { await handleUpdate(upd); } catch (err) { console.log('[telegram] update error:', err.message); }
      }
    }
  }
  async function loop() {
    if (running) return;
    running = true;
    try {
      const me = await api('getMe', {});
      if (me && me.ok && me.result) { botUsername = me.result.username || ''; console.log('[telegram] bot connected as @' + botUsername); }
      else console.log('[telegram] getMe failed — check token');
    } catch (e) {}
    while (running) {
      try { await pollOnce(); } catch (err) { console.log('[telegram] poll error:', err.message); await sleep(3000); }
      await sleep(POLL_INTERVAL);
    }
  }
  loop();
  console.log('[telegram] bot polling started (token from env)');
}

module.exports = { start };
