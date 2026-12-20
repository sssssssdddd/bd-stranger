// BD Stranger — standalone server. Zero required deps; uses `pg` only if DATABASE_URL is set.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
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
      migrate(); console.log('Using Supabase/Postgres storage');
      return;
    } catch (e) { console.error('Postgres init failed, falling back to file:', e.message); pgPool = null; }
  }
  migrate();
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
  return { username: u.username, emoji: u.emoji, gender: u.gender, lookingFor: u.lookingFor, interests: u.interests, };
}
function auth(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t) return null;
  return Object.values(db.users).find(u => u.token === t) || null;
}
const dayKey = t => new Date(t + 6*3600e3).toISOString().slice(0,10); // Asia/Dhaka
function migrate(){ for(const u of Object.values(db.users)){ u.loginDays=u.loginDays||[]; u.loginCount=u.loginCount||0; u.lastLoginAt=u.lastLoginAt||u.createdAt||now(); u.blocked=u.blocked||[]; u.unpaired=u.unpaired||[]; } db.chats=db.chats||{}; db.reports=db.reports||[]; db.signals=db.signals||[]; }
function touchDay(u){ const d=dayKey(now()); if(!u.loginDays.includes(d)){u.loginDays.push(d); u.loginDays=u.loginDays.slice(-90);} }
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

const STOP=new Set('আমি তুমি সে তিনি আমরা তোমরা তারা এটা ওটা এই ওই কি কী কেন কেমন আছো আছি আছে ছিল হবে হয় না নাই নেই আর এবং ও কিন্তু তো রে যে যা যার আমার তোমার তার আমাদের থেকে জন্য সাথে কাছে মধ্যে উপর নিচে আগে পরে এখন তখন আজ কাল হ্যাঁ আচ্ছা ওকে ok the a an and or to of in is are you i me my your hi hello'.split(' '));
function analytics(){
  const users=Object.values(db.users), chats=Object.values(db.chats);
  const today=dayKey(now());
  const msgs=chats.flatMap(c=>c.messages.map(m=>({...m,chat:c})));
  const days=[...Array(14)].map((_,i)=>{const t=now()-(13-i)*86400e3;const d=dayKey(t);return{date:d,
    newUsers:users.filter(u=>dayKey(u.createdAt)===d).length,
    messages:msgs.filter(m=>dayKey(m.at)===d).length,
    activeUsers:users.filter(u=>(u.loginDays||[]).includes(d)).length};});
  const words={},emojis={},hours=Array(24).fill(0);let totalLen=0,emojiMsgs=0;
  const emojiRe=/\p{Extended_Pictographic}/gu;
  for(const m of msgs){ totalLen+=m.text.length;
    hours[new Date(m.at+6*3600e3).getUTCHours()]++;
    const es=m.text.match(emojiRe)||[]; if(es.length)emojiMsgs++;
    es.forEach(e=>emojis[e]=(emojis[e]||0)+1);
    m.text.toLowerCase().replace(emojiRe,' ').split(/[^\p{L}\p{N}]+/u).forEach(w=>{ if(w.length>1&&!STOP.has(w))words[w]=(words[w]||0)+1; });}
  const top=o=>Object.entries(o).sort((a,b)=>b[1]-a[1]).slice(0,15).map(([word,count])=>({word,count}));
  const interests={}; users.forEach(u=>(u.interests||[]).forEach(i=>interests[i]=(interests[i]||0)+1));
  const sentBy={}; msgs.forEach(m=>sentBy[m.from]=(sentBy[m.from]||0)+1);
  return { today, newToday:users.filter(u=>dayKey(u.createdAt)===today).length,
    returningToday:users.filter(u=>dayKey(u.createdAt)!==today&&(u.loginDays||[]).includes(today)).length,
    activeToday:users.filter(u=>(u.loginDays||[]).includes(today)).length,
    messagesToday:msgs.filter(m=>dayKey(m.at)===today).length,
    chatsToday:chats.filter(c=>dayKey(c.createdAt)===today).length,
    growth:days, topWords:top(words), topEmojis:top(emojis), topInterests:top(interests),
    avgMessageLength:msgs.length?Math.round(totalLen/msgs.length*10)/10:0,
    emojiMessagePct:msgs.length?Math.round(emojiMsgs/msgs.length*100):0,
    peakHours:hours, peakHour:hours.indexOf(Math.max(...hours)),
    gender:{male:users.filter(u=>u.gender==='male').length,female:users.filter(u=>u.gender==='female').length},
    mostActive:Object.entries(sentBy).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([uid,count])=>({username:db.users[uid]?.username||'?',emoji:db.users[uid]?.emoji||'',messages:count})) };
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

  if (p === '/' || p === '/index.html' || p === '/admin-boss') {
    const file = p === '/admin-boss' ? 'admin.html' : 'index.html';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', file)));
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
      interests: (Array.isArray(body.interests) ? body.interests : []).map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 20),
      emoji: emojiFor(username), token: crypto.randomBytes(24).toString('hex'),
      waiting: false, waitingSince: 0, lastSeen: now(), blocked: [], unpaired: [], isAdmin: false, createdAt: now(), loginDays: [dayKey(now())], loginCount: 1, lastLoginAt: now() };
    db.users[u.id] = u; save();
    return send(res, 200, { token: u.token, me: publicUser(u) });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const u = Object.values(db.users).find(x => x.username.toLowerCase() === String(body.username || '').trim().toLowerCase());
    if (!u || hashPw(String(body.password || ''), u.salt) !== u.pw)
      return send(res, 401, { error: 'ইউজারনেম বা পাসওয়ার্ড ভুল হয়েছে।' });
    u.token = crypto.randomBytes(24).toString('hex'); u.lastSeen = now(); u.loginCount=(u.loginCount||0)+1; u.lastLoginAt=now(); migrate(); touchDay(u); save();
    return send(res, 200, { token: u.token, me: publicUser(u) });
  }

  if (p === '/api/admin/login' && req.method === 'POST') {
    const pw = String(body.password || '');
    let admin = Object.values(db.users).find(u => u.isAdmin);
    const envOk = ADMIN_PASSWORD && pw.length === ADMIN_PASSWORD.length &&
      crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(ADMIN_PASSWORD));
    const hashOk = admin && hashPw(pw, admin.salt) === admin.pw;
    if (!envOk && !hashOk) return send(res, 401, { error: 'পাসওয়ার্ড ভুল হয়েছে।' });
    if (!admin) { // env password set but no admin user yet: create owner account
      const salt = crypto.randomBytes(8).toString('hex');
      admin = { id: id(), username: 'boss', salt, pw: hashPw(pw, salt), gender: 'male', lookingFor: 'any',
        interests: [], emoji: '👑', token: '', waiting: false, waitingSince: 0, lastSeen: now(),
        blocked: [], unpaired: [], isAdmin: true, createdAt: now(), loginDays: [dayKey(now())], loginCount: 0, lastLoginAt: now() };
      db.users[admin.id] = admin;
    }
    admin.token = crypto.randomBytes(24).toString('hex');
    admin.lastSeen = now(); admin.loginCount = (admin.loginCount||0)+1; admin.lastLoginAt = now(); migrate(); touchDay(admin); save();
    return send(res, 200, { token: admin.token, me: { username: admin.username, emoji: admin.emoji } });
  }

  const me = auth(req);
  if (!me) return send(res, 401, { error: 'আগে লগইন করো।' });
  me.lastSeen = now(); touchDay(me);

  if (p === '/api/profile' && req.method === 'POST') {
    if (['male','female'].includes(body.gender)) me.gender = body.gender;
    if (['male','female','any'].includes(body.lookingFor)) me.lookingFor = body.lookingFor;
    if (Array.isArray(body.interests))
      me.interests = body.interests.map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 20);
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
        users: Object.values(db.users).map(u => ({ ...publicUser(u), isAdmin: !!u.isAdmin, online: now() - u.lastSeen < 20000, createdAt: u.createdAt, lastSeen: u.lastSeen, lastLoginAt: u.lastLoginAt, loginCount: u.loginCount||0, activeDays:(u.loginDays||[]).length, isNewToday: dayKey(u.createdAt)===dayKey(now()), chattingWith:(chatOf(u.id)?.users.filter(x=>x!==u.id).map(x=>db.users[x].username)||[]) })),
        chats: chats.sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(c => ({
          chatId: c.id, favorite: c.favorite, createdAt: c.createdAt,
          users: c.users.map(x => db.users[x].username), active: !!c.active, lastAt: c.messages.length?c.messages[c.messages.length-1].at:c.createdAt,
          messageCount: c.messages.length,
          lastMessage: c.messages.length ? c.messages[c.messages.length - 1].text : '' })),
        reports: db.reports.slice().reverse(),
        analytics: analytics() });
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
