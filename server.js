// BD Stranger — standalone server. Zero required deps; uses `pg` only if DATABASE_URL is set.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_CODE = process.env.ADMIN_CODE || '';
const EMOJIS = ['🦊','🐼','🌸','🎮','🐯','🦁','🐸','🦋','🌻','⭐','🍀','🎧','📚','⚽','🎨','🚀','🐰','🦉','🌙','🔥'];

// ---------- state ----------
let db = { users: {}, chats: {}, reports: [], signals: [], seq: 1 };
const DATA_FILE = path.join(__dirname, 'data.json');
let pgPool = null, saveTimer = null;

async function initDb() {
  if (process.env.DATABASE_URL) {
    try {
      const { Pool } = require('pg');
      pgPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
      await pgPool.query('CREATE TABLE IF NOT EXISTS bd_stranger_state (id int PRIMARY KEY, data jsonb)');
      const r = await pgPool.query('SELECT data FROM bd_stranger_state WHERE id=1');
      if (r.rows[0]) db = r.rows[0].data;
      console.log('Using Supabase/Postgres storage');
      return;
    } catch (e) { console.error('Postgres init failed, falling back to file:', e.message); pgPool = null; }
  }
  try { if (fs.existsSync(DATA_FILE)) db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch {}
  console.log('Using local file storage (data.json)');
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    if (pgPool) {
      try { await pgPool.query('INSERT INTO bd_stranger_state(id,data) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET data=$1', [JSON.stringify(db)]); }
      catch (e) { console.error('save failed', e.message); }
    } else {
      try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch {}
    }
  }, 300);
}

// ---------- helpers ----------
const id = () => (db.seq++).toString(36) + crypto.randomBytes(4).toString('hex');
const now = () => Date.now();
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }
function emojiFor(username) {
  let h = 5381; for (const c of username) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
  h = (h ^ (h >> 13)) >>> 0;
  return EMOJIS[h % EMOJIS.length];
}
function publicUser(u) {
  return { username: u.username, emoji: u.emoji, gender: u.gender, lookingFor: u.lookingFor, interests: u.interests, isAdmin: !!u.isAdmin };
}
function auth(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t) return null;
  return Object.values(db.users).find(u => u.token === t) || null;
}
function onlineCount() { return Object.values(db.users).filter(u => now() - u.lastSeen < 20000).length; }
function chatOf(userId) {
  return Object.values(db.chats).find(c => c.active && c.users.includes(userId)) || null;
}
function favoritesOf(userId) {
  return Object.values(db.chats)
    .filter(c => c.favorite && c.users.includes(userId))
    .map(c => {
      const other = db.users[c.users.find(x => x !== userId)];
      const last = c.messages[c.messages.length - 1];
      return { chatId: c.id, username: other.username, emoji: other.emoji,
        online: now() - other.lastSeen < 20000,
        lastMessage: last ? last.text : '', lastAt: last ? last.at : c.createdAt,
        unread: c.messages.filter(m => m.from !== userId && !m.readBy.includes(userId)).length };
    }).sort((a, b) => b.lastAt - a.lastAt);
}
function compatible(a, b) {
  const ok = (x, y) => x.lookingFor === 'any' || x.lookingFor === y.gender;
  return ok(a, b) && ok(b, a);
}
function bannedPair(a, b) {
  return (a.blocked || []).includes(b.id) || (b.blocked || []).includes(a.id) ||
         (a.unpaired || []).includes(b.id) || (b.unpaired || []).includes(a.id);
}
function tryMatch(me) {
  const waiting = Object.values(db.users).filter(u =>
    u.id !== me.id && u.waiting && now() - u.lastSeen < 20000 &&
    compatible(me, u) && !bannedPair(me, u) && !chatOf(u.id));
  if (!waiting.length) return null;
  waiting.sort((x, y) => {
    const score = u => u.interests.filter(i => me.interests.includes(i)).length;
    return score(y) - score(x) || x.waitingSince - y.waitingSince;
  });
  const other = waiting[0];
  const common = other.interests.filter(i => me.interests.includes(i));
  const chat = { id: id(), users: [me.id, other.id], messages: [], favBy: [], favorite: false,
    active: true, createdAt: now(), commonInterests: common, typing: {} };
  db.chats[chat.id] = chat;
  me.waiting = other.waiting = false;
  save();
  return chat;
}
function chatView(chat, me) {
  const other = db.users[chat.users.find(x => x !== me.id)];
  chat.messages.forEach(m => { if (m.from !== me.id && !m.readBy.includes(me.id)) m.readBy.push(me.id); });
  return { chatId: chat.id, favorite: chat.favorite, favByMe: chat.favBy.includes(me.id),
    commonInterests: chat.commonInterests,
    partner: chat.favorite ? { username: other.username, emoji: other.emoji } : { username: 'স্ট্রেঞ্জার', emoji: other.emoji },
    partnerOnline: now() - other.lastSeen < 20000,
    partnerTyping: !!(chat.typing[other.id] && now() - chat.typing[other.id] < 4000),
    messages: chat.messages.map(m => ({ id: m.id, mine: m.from === me.id, text: m.text, at: m.at })) };
}

// ---------- http ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
  }
  if (!p.startsWith('/api/')) { res.writeHead(404); return res.end('Not found'); }

  const body = req.method === 'POST' ? await readBody(req) : {};

  // --- auth ---
  if (p === '/api/register' && req.method === 'POST') {
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (username.length < 3 || password.length < 4)
      return send(res, 400, { error: 'ইউজারনেম কমপক্ষে ৩ অক্ষর আর পাসওয়ার্ড কমপক্ষে ৪ অক্ষর হতে হবে।' });
    if (Object.values(db.users).some(u => u.username.toLowerCase() === username.toLowerCase()))
      return send(res, 400, { error: 'এই ইউজারনেমটা আগেই নেওয়া হয়ে গেছে, অন্য একটা দাও।' });
    const salt = crypto.randomBytes(8).toString('hex');
    const u = { id: id(), username, salt, pw: hashPw(password, salt),
      gender: ['male','female'].includes(body.gender) ? body.gender : 'male',
      lookingFor: ['male','female','any'].includes(body.lookingFor) ? body.lookingFor : 'any',
      interests: (Array.isArray(body.interests) ? body.interests : []).map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 10),
      emoji: emojiFor(username), token: crypto.randomBytes(24).toString('hex'),
      waiting: false, waitingSince: 0, lastSeen: now(), blocked: [], unpaired: [], isAdmin: false, createdAt: now() };
    db.users[u.id] = u; save();
    return send(res, 200, { token: u.token, me: publicUser(u) });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const u = Object.values(db.users).find(x => x.username.toLowerCase() === String(body.username || '').trim().toLowerCase());
    if (!u || hashPw(String(body.password || ''), u.salt) !== u.pw)
      return send(res, 401, { error: 'ইউজারনেম বা পাসওয়ার্ড ভুল হয়েছে।' });
    u.token = crypto.randomBytes(24).toString('hex'); u.lastSeen = now(); save();
    return send(res, 200, { token: u.token, me: publicUser(u) });
  }

  const me = auth(req);
  if (!me) return send(res, 401, { error: 'আগে লগইন করো।' });
  me.lastSeen = now();

  if (p === '/api/profile' && req.method === 'POST') {
    if (['male','female'].includes(body.gender)) me.gender = body.gender;
    if (['male','female','any'].includes(body.lookingFor)) me.lookingFor = body.lookingFor;
    if (Array.isArray(body.interests))
      me.interests = body.interests.map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 10);
    save(); return send(res, 200, { me: publicUser(me) });
  }

  if (p === '/api/queue' && req.method === 'POST') {
    let chat = chatOf(me.id);
    if (!chat) {
      me.waiting = true; me.waitingSince = now();
      chat = tryMatch(me);
    }
    save();
    return send(res, 200, { matched: !!chat, chat: chat ? chatView(chat, me) : null, online: onlineCount() });
  }
  if (p === '/api/queue/cancel' && req.method === 'POST') {
    me.waiting = false; save(); return send(res, 200, { ok: true });
  }

  if (p === '/api/poll') {
    let chat = chatOf(me.id);
    if (!chat && me.waiting) chat = tryMatch(me);
    const signals = db.signals.filter(s => s.to === me.id);
    db.signals = db.signals.filter(s => s.to !== me.id && now() - s.at < 60000);
    save();
    return send(res, 200, { online: onlineCount(), me: publicUser(me),
      chat: chat ? chatView(chat, me) : null, waiting: !!me.waiting,
      favorites: favoritesOf(me.id), signals });
  }

  if (p === '/api/open' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'চ্যাট পাওয়া যায়নি।' });
    chat.active = true; save();
    return send(res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/message' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'চ্যাট পাওয়া যায়নি।' });
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) return send(res, 400, { error: 'খালি মেসেজ পাঠানো যাবে না।' });
    chat.messages.push({ id: id(), from: me.id, text, at: now(), readBy: [me.id] });
    chat.active = true; save();
    return send(res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/typing' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (chat && chat.users.includes(me.id)) { chat.typing[me.id] = now(); }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/favorite' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'চ্যাট পাওয়া যায়নি।' });
    if (!chat.favBy.includes(me.id)) chat.favBy.push(me.id);
    if (chat.users.every(u => chat.favBy.includes(u))) chat.favorite = true;
    save();
    return send(res, 200, { mutual: chat.favorite, chat: chatView(chat, me) });
  }
  if (p === '/api/unpair' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'চ্যাট পাওয়া যায়নি।' });
    const otherId = chat.users.find(x => x !== me.id);
    const other = db.users[otherId];
    if (!me.unpaired.includes(otherId)) me.unpaired.push(otherId);
    if (other && !other.unpaired.includes(me.id)) other.unpaired.push(me.id);
    delete db.chats[chat.id]; save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/next' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (chat && chat.users.includes(me.id) && !chat.favorite) { chat.active = false; }
    me.waiting = true; me.waitingSince = now();
    const next = tryMatch(me); save();
    return send(res, 200, { matched: !!next, chat: next ? chatView(next, me) : null });
  }
  if (p === '/api/block' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'চ্যাট পাওয়া যায়নি।' });
    const otherId = chat.users.find(x => x !== me.id);
    if (!me.blocked.includes(otherId)) me.blocked.push(otherId);
    delete db.chats[chat.id]; save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/report' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'চ্যাট পাওয়া যায়নি।' });
    db.reports.push({ id: id(), chatId: chat.id, by: me.username,
      against: db.users[chat.users.find(x => x !== me.id)].username,
      reason: String(body.reason || '').slice(0, 500), at: now(),
      snapshot: chat.messages.slice(-50).map(m => ({ from: db.users[m.from].username, text: m.text, at: m.at })) });
    save(); return send(res, 200, { ok: true });
  }
  // WebRTC signaling relay (images go peer-to-peer, never stored)
  if (p === '/api/signal' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'চ্যাট পাওয়া যায়নি।' });
    db.signals.push({ to: chat.users.find(x => x !== me.id), from: me.id, chatId: chat.id, data: body.data, at: now() });
    return send(res, 200, { ok: true });
  }

  // --- admin ---
  if (p === '/api/admin/claim' && req.method === 'POST') {
    if (!ADMIN_CODE) return send(res, 400, { error: 'সার্ভারে ADMIN_CODE সেট করা নেই।' });
    if (Object.values(db.users).some(u => u.isAdmin)) return send(res, 400, { error: 'অ্যাডমিন আগেই সেট করা আছে।' });
    if (String(body.code || '') !== ADMIN_CODE) return send(res, 401, { error: 'কোড ভুল হয়েছে।' });
    me.isAdmin = true; save();
    return send(res, 200, { me: publicUser(me) });
  }
  if (p.startsWith('/api/admin/')) {
    if (!me.isAdmin) return send(res, 403, { error: 'শুধু অ্যাডমিনের জন্য।' });
    if (p === '/api/admin/overview') {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const chats = Object.values(db.chats);
      return send(res, 200, {
        stats: { users: Object.keys(db.users).length, online: onlineCount(),
          chats: chats.length, messages: chats.reduce((n, c) => n + c.messages.length, 0),
          reports: db.reports.length,
          newToday: Object.values(db.users).filter(u => u.createdAt >= today.getTime()).length,
          favoritePairs: chats.filter(c => c.favorite).length,
          waiting: Object.values(db.users).filter(u => u.waiting).length },
        users: Object.values(db.users).map(u => ({ ...publicUser(u), online: now() - u.lastSeen < 20000, createdAt: u.createdAt })),
        chats: chats.sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(c => ({
          chatId: c.id, favorite: c.favorite, createdAt: c.createdAt,
          users: c.users.map(x => db.users[x].username),
          messageCount: c.messages.length,
          lastMessage: c.messages.length ? c.messages[c.messages.length - 1].text : '' })),
        reports: db.reports.slice().reverse() });
    }
    if (p === '/api/admin/chat') {
      const chat = db.chats[url.searchParams.get('id')];
      if (!chat) return send(res, 404, { error: 'চ্যাট পাওয়া যায়নি।' });
      return send(res, 200, { users: chat.users.map(x => db.users[x].username),
        messages: chat.messages.map(m => ({ from: db.users[m.from].username, text: m.text, at: m.at })) });
    }
  }

  return send(res, 404, { error: 'Not found' });
});

initDb().then(() => server.listen(PORT, () => console.log('BD Stranger running on port', PORT)));
