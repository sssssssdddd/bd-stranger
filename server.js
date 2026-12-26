// BD Stranger — standalone server. Zero required deps; uses `pg` only if DATABASE_URL is set.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const HOST_ID='bd-stranger-host';
const HOST_WAIT_MS=Number(process.env.HOST_WAIT_MS||700); // search for a human ~0.7s, then labeled AI host connects
// Typing time grows with message length: short ~1.5-2s, long 4-6s.
function hostTypingMs(text){ const len=String(text||'').length;
  return Math.min(6000, Math.max(1500, 1200+len*40+Math.floor(Math.random()*400))); }
const HOST_NUDGE_MS=Number(process.env.HOST_NUDGE_MS||45000); // one light nudge if guest goes silent after a host message
const HOST_AUTO_NEXT_AFTER=()=>10+Math.floor(Math.random()*3); // host auto-Next after at least 10 host messages (random 10-12)
const HOST_AUTO_NEXT_MS=Number(process.env.HOST_AUTO_NEXT_MS||1500); // grace so guest sees the last reply
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// --- DeepSeek host-reply engine (optional, env-gated) ---
// Dedicated ONLY to generating host chat replies. Set DEEPSEEK_API_KEY in
// Render env to enable; no key => current local host replies, unchanged.
// Safety/abuse/bot-sequence intents are always answered locally first and
// never sent to DeepSeek. Any DeepSeek failure/timeout falls back to the
// local reply. The key is read from env only and never logged.
const DEEPSEEK_KEY=process.env.DEEPSEEK_API_KEY||'';
const DEEPSEEK_MODEL=process.env.DEEPSEEK_MODEL||'deepseek-chat';
const DEEPSEEK_BASE=(process.env.DEEPSEEK_BASE_URL||'https://api.deepseek.com').replace(/\/$/,'');
const DEEPSEEK_TIMEOUT_MS=Number(process.env.DEEPSEEK_TIMEOUT_MS||6000);
// --- Apinator realtime push (optional, env-gated) ---
// Server stays source of truth: messages persist here first (admin sees
// all, link block enforced), Apinator only carries a tiny "update" hint
// {type,chatId,rev} on each user's private channel; client then does one
// delta poll. No message text travels via Apinator, no client events
// (disable client events in Apinator console so nobody can bypass the
// link block phone-to-phone). Missing env/SDK => pure polling, unchanged.
const RT={appId:process.env.APINATOR_APP_ID||'',key:process.env.APINATOR_KEY||'',
  secret:process.env.APINATOR_SECRET||'',cluster:process.env.APINATOR_CLUSTER||'us'};
let rtClient=null, rtTried=false;
function realtime(){
  if(rtTried) return rtClient; rtTried=true;
  if(!(RT.appId&&RT.key&&RT.secret)) return null;
  try{ const {Apinator}=require('@apinator/server');
    rtClient=new Apinator({appId:RT.appId,key:RT.key,secret:RT.secret,cluster:RT.cluster});
    console.log('Apinator realtime enabled, cluster',RT.cluster);
  }catch(e){ console.error('Apinator SDK unavailable, polling only:',e.message); rtClient=null; }
  return rtClient;
}
const rtChannel=userId=>'private-user-'+userId;
function notifyUser(userId,type,chat){
  const c=realtime(); if(!c||!userId||userId===HOST_ID) return;
  // Fire-and-forget: a realtime failure must never break chat/polling.
  Promise.resolve(c.trigger({name:'update',channel:rtChannel(userId),
    data:JSON.stringify({type,chatId:chat?chat.id:null,rev:chat?(chat.rev||0):null,at:now()})}))
    .catch(e=>console.error('realtime publish failed:',e.message));
}
function notifyChat(chat,type,exceptId){
  if(!chat) return;
  for(const u of chat.users) if(u!==exceptId) notifyUser(u,type,chat);
}
const typingNotified=new Map();
function notifyTyping(chat,meId){
  const k=chat.id+':'+meId, t=now();
  if(t-(typingNotified.get(k)||0)<3000) return; // quota: max 1/3s
  typingNotified.set(k,t); notifyChat(chat,'typing',meId);
}
const EMOJIS = ['🦊','🐼','🌸','🎮','🐯','🦁','🐸','🦋','🌻','⭐','🍀','🎧','📚','⚽','🎨','🚀','🐰','🦉','🌙','🔥'];
const MOODS = ['😊 Happy','😌 Chill','🤪 Fun','😴 Sleepy','💭 Deep talk','🎮 Gaming','☕ Adda','🎵 Music mood'];
const REACTIONS = ['❤️','😂','😮','😢','👍','🔥'];
const ICEBREAKERS = {
  fun: ['তোমার জীবনের সবচেয়ে মজার ঘটনা কোনটা? 😄','চা নাকি কফি — কোনটা ছাড়া দিন চলে না? ☕','যদি একদিনের জন্য অদৃশ্য হতে পারতে, প্রথমে কী করতে? 👀','তোমার ফোনের সবচেয়ে বেশি ব্যবহৃত অ্যাপ কোনটা? 📱','বৃষ্টির দিনে তোমার প্রিয় কাজ কী? 🌧️','একটা সুপারপাওয়ার পেলে কোনটা নেবে? ⚡','শেষ কবে হাসতে হাসতে পেট ব্যথা হয়েছে? 😂','তোমার প্রিয় খাবার কোনটা, আর কেন? 🍔','ঘুম থেকে উঠে প্রথমে কী করো? 🌅','যদি লটারি জিততে, প্রথম খরচটা কী হতো? 💸'],
  truth: ['সত্যি বলো — শেষ কবে মিথ্যা বলেছো? 🤔','তোমার সবচেয়ে বড় ভয় কোনটা? 😬','কোন অভ্যাসটা ছাড়তে চাও কিন্তু পারো না? 🙈','সবচেয়ে বিব্রতকর মুহূর্ত কোনটা ছিল? 😳','কাকে সবচেয়ে বেশি মিস করো? 💭','তোমার জীবনের সবচেয়ে বড় আফসোস কী?','গোপনে কোন গানটা বারবার শোনো? 🎧','সবচেয়ে বেশি কার উপর রাগ ওঠে, কেন?'],
  dare: ['Dare: পরের মেসেজটা শুধু ইমোজি দিয়ে লেখো! 😀🔥','Dare: নিজের নামটা উল্টো করে লেখো! 🙃','Dare: ৩০ সেকেন্ডে নিজের সম্পর্কে ৫টা কথা লেখো! ⏱️','Dare: প্রিয় গানের প্রথম লাইনটা লেখো! 🎤','Dare: একটা মজার জোক বলো, হাসাতেই হবে! 😂','Dare: আজকের দিনটা এক লাইনে কবিতা করে বলো! ✍️','Dare: নিজেকে একটা মজার ডাকনাম দাও! 🤪']
};
function cleanMood(v){ return MOODS.includes(v) ? v : ''; }
function cleanBio(v){ const t=String(v||'').trim().replace(/\s+/g,' ').slice(0,80); return blockedShare(t) ? '' : t; }

// ---------- state ----------
let db = { users: {}, chats: {}, reports: [], visits: [], deletedUsers: {}, seq: 1, settings:{hostEnabled:true,announcement:''}, stats:{nextCount:0,queueCount:0,matchCount:0,hostChatCount:0,favoriteTaps:0,callCount:0,callAccepted:0,callEnded:0,videoCallCount:0,videoConnected:0,connectedCount:0}, callEvents:[], contactMessages:[] };
const DATA_FILE = path.join(__dirname, 'data.json');
let pgPool = null, saveTimer = null, loadedRev = 0, lastSnapshotAt = 0;

// --- Persistence fix (20 Dec 2026 rollback 11->8 users) ---
// Root cause: whole state is one JSON blob, last writer wins. During
// Render deploys old+new instances overlap; the outgoing instance's
// SIGTERM flush (or a new instance that loaded an older blob because
// the old instance's writes had been failing silently) overwrote the
// newer state, deleting users registered since that snapshot.
// Fixes: (1) versioned conditional writes — a stale instance can no
// longer overwrite; on conflict it reloads and MERGES (union of
// users/chats/messages) then retries. (2) If DATABASE_URL is set we
// NEVER fall back to the ephemeral local file: retry, then exit so
// Render restarts us instead of serving an empty state. (3) Failed
// saves stay dirty and retry with backoff instead of being dropped.
// (4) SIGTERM waits for any in-flight save before the final flush.
// (5) A snapshot row (id=2) is refreshed at most every 10 min.
function mergeStates(remote) {
  if (!remote || typeof remote !== 'object') return;
  // Deletion tombstones union first: a stale instance must never
  // resurrect a deleted demo/test account (or its chats) via merge.
  db.deletedUsers = db.deletedUsers || {};
  for (const [uid, t] of Object.entries(remote.deletedUsers || {}))
    if (!db.deletedUsers[uid]) db.deletedUsers[uid] = t;
  for (const uid of Object.keys(db.deletedUsers)) delete db.users[uid];
  for (const [cid, c] of Object.entries(db.chats || {}))
    if ((c.users || []).some(u => db.deletedUsers[u])) delete db.chats[cid];
  const ru = remote.users || {}, rc = remote.chats || {};
  for (const [uid, u] of Object.entries(ru)) {
    if (db.deletedUsers[uid]) continue;
    const mine = db.users[uid];
    if (!mine) { db.users[uid] = u; continue; }
    const newer = (u.lastSeen || 0) > (mine.lastSeen || 0) ? u : mine;
    const older = newer === u ? mine : u;
    const merged = { ...older, ...newer };
    merged.tokens = [...new Set([...(mine.tokens || []), ...(u.tokens || []), mine.token, u.token].filter(Boolean))].slice(-8);
    merged.blocked = [...new Set([...(mine.blocked || []), ...(u.blocked || [])])];
    merged.unpaired = [...new Set([...(mine.unpaired || []), ...(u.unpaired || [])])];
    merged.loginDays = [...new Set([...(mine.loginDays || []), ...(u.loginDays || [])])].sort().slice(-90);
    merged.loginCount = Math.max(mine.loginCount || 0, u.loginCount || 0);
    const notifById = new Map(); for (const n of [...(mine.notifications||[]), ...(u.notifications||[])]) notifById.set(n.id, n);
    merged.notifications = [...notifById.values()].sort((a,b)=>(a.at||0)-(b.at||0)).slice(-50);
    merged.lastSeen = Math.max(mine.lastSeen || 0, u.lastSeen || 0);
    const avoid = [mine, u].filter(x => x.nextAvoidId && (x.nextAvoidUntil || 0) > now())
      .sort((a, b) => (b.nextAvoidUntil || 0) - (a.nextAvoidUntil || 0))[0];
    if (avoid) { merged.nextAvoidId = avoid.nextAvoidId; merged.nextAvoidUntil = avoid.nextAvoidUntil; }
    // Guest->account upgrade must never revert via a stale guest copy.
    const acct = (!mine.isGuest && mine.pw) ? mine : ((!u.isGuest && u.pw) ? u : null);
    if (acct) { merged.isGuest=false; merged.username=acct.username; merged.salt=acct.salt; merged.pw=acct.pw; merged.upgradedAt=acct.upgradedAt||merged.upgradedAt||null; merged.contact=acct.contact||merged.contact||''; merged.phone=acct.phone||merged.phone||''; merged.email=acct.email||merged.email||''; }
    db.users[uid] = merged;
  }
  for (const [cid, c] of Object.entries(rc)) {
    if ((c.users || []).some(u => db.deletedUsers[u])) continue;
    const mine = db.chats[cid];
    if (!mine) { db.chats[cid] = c; continue; }
    const byId = new Map();
    for (const m of [...(mine.messages || []), ...(c.messages || [])]) byId.set(m.id, m);
    const base = (c.messages || []).length > (mine.messages || []).length ? c : mine;
    const merged = { ...base };
    merged.messages = [...byId.values()].sort((a, b) => (a.at || 0) - (b.at || 0));
    merged.favorite = !!(mine.favorite || c.favorite);
    merged.favBy = [...new Set([...(mine.favBy || []), ...(c.favBy || [])])];
    if (merged.users && merged.users.every(x => merged.favBy.includes(x))) merged.favorite = true;
    merged.leftBy = [...new Set([...(mine.leftBy || []), ...(c.leftBy || [])])];
    merged.rev = Math.max(mine.rev || 0, c.rev || 0);
    merged.game = ((mine.game&&mine.game.rev)||0) >= ((c.game&&c.game.rev)||0) ? (mine.game||c.game||null) : c.game;
    merged.hadGame = !!(mine.hadGame || c.hadGame || merged.game);
    merged.gameKinds = [...new Set([...(mine.gameKinds||[]), ...(c.gameKinds||[]), ...(merged.game?[merged.game.kind]:[])])];
    merged.hadAudioCall = !!(mine.hadAudioCall || c.hadAudioCall);
    merged.hadVideoCall = !!(mine.hadVideoCall || c.hadVideoCall);
    db.chats[cid] = merged;
  }
  db.callEvents = db.callEvents || [];
  db.contactMessages = db.contactMessages || [];
  const cmIds = new Set(db.contactMessages.map(m => m.id));
  for (const m of (remote.contactMessages || [])) if (!cmIds.has(m.id)) db.contactMessages.push(m);
  db.contactMessages.sort((a,b)=>(a.at||0)-(b.at||0)); db.contactMessages = db.contactMessages.slice(-500);
  const callEvIds = new Set(db.callEvents.map(e => e.id));
  for (const e of (remote.callEvents || [])) if (!callEvIds.has(e.id)) db.callEvents.push(e);
  db.callEvents.sort((a,b)=>(a.at||0)-(b.at||0)); db.callEvents = db.callEvents.slice(-200);
  const repIds = new Set((db.reports || []).map(r => r.id));
  for (const r of (remote.reports || [])) if (!repIds.has(r.id)) db.reports.push(r);
  const visKey = v => (v.at || 0) + '|' + (v.source || '') + '|' + (v.path || '');
  const visIds = new Set((db.visits || []).map(visKey));
  for (const v of (remote.visits || [])) if (!visIds.has(visKey(v))) db.visits.push(v);
  db.visits.sort((a, b) => (a.at || 0) - (b.at || 0));
  db.seq = Math.max(db.seq || 1, remote.seq || 1);
  db.stats = db.stats || {};
  for (const k of Object.keys(remote.stats || {})) db.stats[k] = Math.max(db.stats[k] || 0, remote.stats[k] || 0);
  migrate();
  try { rebuildUserIndexes(); } catch {}
}

async function initDb() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    let lastErr = null;
    for (let attempt = 1; attempt <= 12; attempt++) {
      try {
        pgPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false },
          max: 3, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000, query_timeout: 15000 });
        pgPool.on('error', e => console.error('pg pool error:', e.message));
        await pgPool.query('CREATE TABLE IF NOT EXISTS bd_stranger_state (id int PRIMARY KEY, data jsonb)');
        await pgPool.query('ALTER TABLE bd_stranger_state ADD COLUMN IF NOT EXISTS rev bigint NOT NULL DEFAULT 0');
        await pgPool.query('ALTER TABLE bd_stranger_state ADD COLUMN IF NOT EXISTS updated_at timestamptz');
        const r = await pgPool.query('SELECT data, rev FROM bd_stranger_state WHERE id=1');
        if (r.rows[0]) { db = r.rows[0].data; loadedRev = Number(r.rows[0].rev) || 0; }
        migrate(); console.log('Using Supabase/Postgres storage, rev', loadedRev,
          'users', Object.keys(db.users).length);
        return;
      } catch (e) {
        lastErr = e; console.error('Postgres init attempt', attempt, 'failed:', e.message);
        try { if (pgPool) await pgPool.end(); } catch {}
        pgPool = null;
        await sleep(Math.min(1000 * attempt, 5000));
      }
    }
    // Never serve an empty/ephemeral state over real data.
    throw new Error('Postgres unreachable after retries: ' + (lastErr && lastErr.message));
  }
  try { if (fs.existsSync(DATA_FILE)) db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch {}
  migrate();
  console.log('Using local file storage (data.json)');
}
// Save coalescing: first call schedules one write 1s later, later
// calls in that window just mark dirty; a write in flight queues at
// most one follow-up. Writes are conditional on loadedRev.
let saveDirty = false, saving = false, saveFailures = 0;
async function writeStateOnce() {
  if (!pgPool) { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); return; }
  for (let i = 0; i < 6; i++) {
    const r = await pgPool.query(
      'UPDATE bd_stranger_state SET data=$1, rev=rev+1, updated_at=now() WHERE id=1 AND rev=$2 RETURNING rev',
      [JSON.stringify(db), loadedRev]);
    if (r.rows[0]) { loadedRev = Number(r.rows[0].rev); break; }
    const cur = await pgPool.query('SELECT data, rev FROM bd_stranger_state WHERE id=1');
    if (!cur.rows[0]) {
      const ins = await pgPool.query(
        'INSERT INTO bd_stranger_state(id,data,rev,updated_at) VALUES(1,$1,1,now()) ON CONFLICT(id) DO NOTHING RETURNING rev',
        [JSON.stringify(db)]);
      if (ins.rows[0]) { loadedRev = 1; break; }
      continue; // someone inserted first; loop to merge
    }
    console.error('save conflict: remote rev', cur.rows[0].rev, 'mine', loadedRev, '— merging');
    mergeStates(cur.rows[0].data);
    loadedRev = Number(cur.rows[0].rev) || 0;
    if (i === 5) throw new Error('save conflict unresolved');
  }
  if (Date.now() - lastSnapshotAt > 10 * 60 * 1000) {
    lastSnapshotAt = Date.now();
    pgPool.query('INSERT INTO bd_stranger_state(id,data,rev,updated_at) VALUES(2,$1,$2,now()) ON CONFLICT(id) DO UPDATE SET data=$1, rev=$2, updated_at=now()',
      [JSON.stringify(db), loadedRev]).catch(e => console.error('snapshot failed', e.message));
  }
}
async function flushSave() {
  if (saving) { saveDirty = true; return; }
  saving = true; saveDirty = false;
  try {
    await writeStateOnce();
    saveFailures = 0;
  } catch (e) {
    saveFailures++;
    console.error('save failed (attempt', saveFailures + '), will retry:', e.message);
    saveDirty = true; // never drop a failed write
  }
  saving = false;
  if (saveDirty) {
    saveDirty = false;
    const delay = saveFailures ? Math.min(1000 * 2 ** saveFailures, 30000) : 1000;
    saveTimer = setTimeout(() => { saveTimer = null; flushSave(); }, delay);
  }
}
function save() {
  if (saveTimer || saving) { saveDirty = true; return; }
  saveTimer = setTimeout(() => { saveTimer = null; flushSave(); }, 1000);
}
let shuttingDown = false;
for (const sig of ['SIGTERM','SIGINT']) process.on(sig, async () => {
  if (shuttingDown) return; shuttingDown = true;
  try {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    while (saving) await sleep(100); // let in-flight write finish first
    await flushSave();
    while (saving) await sleep(100);
  } catch {}
  process.exit(0);
});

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
  return { username: u.username, emoji: u.emoji, gender: u.gender, lookingFor: u.lookingFor, interests: u.interests, mood: u.mood||'', bio: u.bio||'', voiceCall: !!u.voiceCall, videoCall: !!u.videoCall, isGuest: !!u.isGuest, quickMessages: Array.isArray(u.quickMessages)?u.quickMessages.slice(0,4):[], callReady: callReady(u), hasPhone: !!u.phone, hasEmail: !!u.email };
}
// Optional phone/email at registration: blank is fine; if given, light
// format check only. Stored on the user record, shown to admin only —
// never in publicUser, so other guests never see it.
function cleanContact(v) {
  const c = String(v == null ? '' : v).trim().slice(0, 120);
  if (!c) return { value: '' };
  if (c.includes('@')) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(c)) return { error: 'Enter a valid phone number or email, or leave it blank.' };
    return { value: c.toLowerCase() };
  }
  const digits = c.replace(/\D/g, '');
  if (!/^[+()\-\s\d]+$/.test(c) || digits.length < 7 || digits.length > 15)
    return { error: 'Enter a valid phone number or email, or leave it blank.' };
  return { value: c };
}
// ---------- calling registration (boss rule, 22 Dec 2026) ----------
// Text chat stays guest. Voice/video calling requires a registered
// account with BOTH phone + email (+password), then login. No verification.
// Phone/email are admin-only, never in publicUser/chat partner views.
function cleanPhone(v){ const c=String(v==null?'':v).trim().slice(0,32);
  const d=c.replace(/\D/g,'');
  if(!/^[+()\-\s\d]+$/.test(c)||d.length<7||d.length>15) return {error:'Enter a valid phone number.'};
  return {value:c}; }
function cleanEmail(v){ const c=String(v==null?'':v).trim().toLowerCase().slice(0,120);
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(c)) return {error:'Enter a valid email address.'};
  return {value:c}; }
function callReady(u){ return !!u && !u.isGuest && !u.isHost && !!u.phone && !!u.email; }
function findByEmail(email){ const e=String(email||'').trim().toLowerCase();
  return Object.values(db.users).find(u=>u.email&&u.email===e&&!u.isHost)||null; }
function findByPhone(phone){ const d=String(phone||'').replace(/\D/g,'');
  if(!d) return null;
  return Object.values(db.users).find(u=>u.phone&&u.phone.replace(/\D/g,'')===d&&!u.isHost)||null; }
// Lookup indexes (scale): auth/username/chat lookups were linear scans
// over every user/chat on every request. Maps are validated on hit and
// rebuilt on miss, so token rotation / new users stay correct.
const tokenIndex = new Map(), usernameIndex = new Map(), chatIndex = new Map();
function rebuildUserIndexes() {
  tokenIndex.clear(); usernameIndex.clear();
  for (const u of Object.values(db.users)) {
    if (u.token) tokenIndex.set(u.token, u.id);
    // Extra sessions (admin on phone + PC at once): each login used to
    // rotate the single token and kick every other dashboard to the gate.
    for (const t of (u.tokens || [])) if (t) tokenIndex.set(t, u.id);
    usernameIndex.set(u.username.toLowerCase(), u.id);
  }
}
function tokenOk(u, t) { return !!u && !!t && (u.token === t || (u.tokens || []).includes(t)); }
function auth(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t) return null;
  let u = db.users[tokenIndex.get(t)];
  if (!tokenOk(u, t)) { rebuildUserIndexes(); u = db.users[tokenIndex.get(t)]; }
  return tokenOk(u, t) ? u : null;
}
function userByUsername(name) {
  const key = String(name || '').trim().toLowerCase();
  let u = db.users[usernameIndex.get(key)];
  if (!u || u.username.toLowerCase() !== key) { rebuildUserIndexes(); u = db.users[usernameIndex.get(key)]; }
  return (u && u.username.toLowerCase() === key) ? u : null;
}
const dayKey = t => new Date(t + 6*3600e3).toISOString().slice(0,10); // Asia/Dhaka
function ensureHost(){ if(db.users[HOST_ID]) db.users[HOST_ID].username='BD Stranger'; if(!db.users[HOST_ID]) db.users[HOST_ID]={id:HOST_ID,username:'BD Stranger',salt:'',pw:'',gender:'any',lookingFor:'any',interests:[],emoji:'🤖',token:'',waiting:false,waitingSince:0,lastSeen:0,blocked:[],unpaired:[],isAdmin:false,isHost:true,createdAt:now(),loginDays:[],loginCount:0,lastLoginAt:0}; }
// Admin/owner account must NEVER enter random stranger matching: during
// host tests demo_boss sits waiting=true while chatting with the host, so
// a real guest arriving then got matched person-to-person with the idle
// admin tab instead of the host, got no reply, and left (nrjr, 20 Dec
// 23:09). Admin queueing goes straight to the host (host test still works).
function isAdminAccount(u){ return !!u && (!!u.isAdmin || String(u.username||'').toLowerCase()==='demo_boss'); }
function migrate(){ ensureHost(); for(const u of Object.values(db.users)) if(isAdminAccount(u)||u.isHost) u.waiting=false; db.settings=db.settings||{}; if(db.settings.hostEnabled===undefined)db.settings.hostEnabled=true; db.settings.announcement=db.settings.announcement||''; db.stats=db.stats||{}; for(const k of ['nextCount','queueCount','matchCount','hostChatCount','favoriteTaps','callCount','callAccepted','callEnded','videoCallCount','videoConnected','connectedCount'])db.stats[k]=db.stats[k]||0; db.callEvents=db.callEvents||[]; for(const u of Object.values(db.users)){ u.loginDays=u.loginDays||[]; u.loginCount=u.loginCount||0; u.lastLoginAt=u.lastLoginAt||u.createdAt||now(); u.blocked=u.blocked||[]; u.unpaired=u.unpaired||[]; u.banned=!!u.banned; u.mood=u.mood||''; u.bio=u.bio||''; u.voiceCall=!!u.voiceCall; u.videoCall=!!u.videoCall; u.favOnlineSeen=u.favOnlineSeen||null; u.isGuest=!!u.isGuest; u.pendingFavoriteChatId=u.pendingFavoriteChatId||null; u.phone=u.phone||''; u.email=u.email||''; delete u.emailVerifiedAt; delete u.verifyTokenHash; delete u.verifyExpiresAt; delete u.emailStatus; delete u.emailSentAt; } db.chats=db.chats||{}; db.deletedUsers=db.deletedUsers||{}; db.reports=db.reports||[]; db.visits=db.visits||[]; db.contactMessages=db.contactMessages||[]; for(const u of Object.values(db.users)) u.notifications=Array.isArray(u.notifications)?u.notifications.slice(-50):[]; for(const u of Object.values(db.users)){u.source=u.source||'Direct / Unknown'; u.lastSource=u.lastSource||u.source;} db.reports.forEach(r=>r.status=r.status||'open'); delete db.signals; }
function touchDay(u){ const d=dayKey(now()); if(!u.loginDays.includes(d)){u.loginDays.push(d); u.loginDays=u.loginDays.slice(-90);} }
function isOnlineUser(u) { return !!u && !u.isHost && !u.banned && now() - u.lastSeen < 20000; }
const MF=v=>v==='male'||v==='female';
function genderPairError(body){if(!MF(body&&body.gender))return 'Please select I am Male or Female.';if(body.lookingFor!==undefined&&!['any','male','female'].includes(body.lookingFor))return 'Looking for must be Anyone, Male or Female.';return null;}
const lookOf=b=>['any','male','female'].includes(b&&b.lookingFor)?b.lookingFor:'any';
function adminParticipant(id){const u=db.users[id];if(!u||u.isHost)return{username:'BD Stranger',emoji:'🤖',isGuest:false,isHost:true,online:true,banned:false};return{username:u.username,emoji:u.emoji||'',isGuest:!!u.isGuest,isHost:false,online:isOnlineUser(u),banned:!!u.banned};}
let onlineCache = { at: 0, n: 0 };
function onlineCount() { // cached 2s: called by every poll + /api/active
  if (now() - onlineCache.at < 2000) return onlineCache.n;
  onlineCache = { at: now(), n: Object.values(db.users).filter(isOnlineUser).length };
  return onlineCache.n;
}
// Admin gender breakdown: total male/female + who is online right now.
// Online uses the exact same definition as onlineCount() (host and banned
// excluded, seen in the last 20s) so the numbers always add up.
function genderBreakdown() {
  const users = Object.values(db.users).filter(u => !u.isHost);
  const male = users.filter(u => u.gender === 'male');
  const female = users.filter(u => u.gender === 'female');
  const onlineMale = male.filter(isOnlineUser).length;
  const onlineFemale = female.filter(isOnlineUser).length;
  const pct = (a, b) => b ? Math.round(a / b * 1000) / 10 : 0;
  return { male: male.length, female: female.length,
    totalMale: male.length, totalFemale: female.length,
    onlineMale, onlineFemale,
    offlineMale: male.length - onlineMale, offlineFemale: female.length - onlineFemale,
    online: onlineMale + onlineFemale,
    maleShare: pct(male.length, users.length), femaleShare: pct(female.length, users.length),
    onlineMaleShare: pct(onlineMale, onlineMale + onlineFemale),
    onlineFemaleShare: pct(onlineFemale, onlineMale + onlineFemale) };
}
// Public header count: real active strangers only, and only once strictly
// above 1000. At 1000 or below the public API returns null so the header
// shows nothing (no fake/rounded-up number, exact low count not exposed).
const ACTIVE_DISPLAY_THRESHOLD = 1000;
function displayActiveCount() { const n = onlineCount(); return n > ACTIVE_DISPLAY_THRESHOLD ? n : null; }
function nextAvoided(a, b) {
  // After a Next, the same pair must not instantly re-match while both
  // are searching again (the leaver is waiting-in-host-chat and the
  // partner is requeued waiting, so tryMatch would pair them at once).
  return !!a && !!b && ((a.nextAvoidId === b.id && (a.nextAvoidUntil || 0) > now()) ||
    (b.nextAvoidId === a.id && (b.nextAvoidUntil || 0) > now()));
}
function chatOf(userId) {
  // Per-user leave marks leftBy so a favorite chat stays saved in the
  // list without pulling a leaver back in via queue/poll. /api/open
  // clears leftBy to return. Next ends the chat for BOTH sides (see
  // /api/next): the partner is requeued searching, not left behind.
  const cached = db.chats[chatIndex.get(userId)];
  if (cached && cached.active && cached.users.includes(userId) && !(cached.leftBy||[]).includes(userId)) return cached;
  const found = Object.values(db.chats).find(c => c.active && c.users.includes(userId) && !(c.leftBy||[]).includes(userId)) || null;
  if (found) chatIndex.set(userId, found.id); else chatIndex.delete(userId);
  return found;
}
function leaveChat(chat, userId){
  if(!chat) return;
  endCallForChat(chat,'chat-ended');
  chat.leftBy = chat.leftBy || [];
  if(!chat.leftBy.includes(userId)) chat.leftBy.push(userId);
  if(chat.users.every(u => chat.leftBy.includes(u))){ chat.active = false; chat.endedAt = chat.endedAt || now(); }
}
function archiveChat(chat){ if(chat){ endCallForChat(chat,'chat-ended'); chat.active=false; chat.archived=true; chat.endedAt=now(); if(chat.isHost) materializeHost(chat,true); } }
// Boss 24 Dec: admin showed 85 LIVE chats, none actually live. Guests
// closing the tab never end their chat, so active stayed true forever.
// A chat is LIVE only while a human participant was seen in the last
// 60s (clients poll every ~2s in chat). Stale chats auto-end at their
// last activity; not archived, so favorites can still reopen.
const CHAT_LIVE_MS = 60000;
function chatLastActivity(chat){
  const lastMsg = chat.messages && chat.messages.length ? chat.messages[chat.messages.length-1].at : 0;
  const seen = Math.max(0, ...chat.users.map(u=>{ const x=db.users[u]; return x && !x.isHost ? (x.lastSeen||0) : 0; }));
  return Math.max(chat.createdAt||0, lastMsg||0, seen);
}
function sweepStaleChats(){
  let changed=false;
  for(const chat of Object.values(db.chats)){
    if(!chat.active) continue;
    const humans = chat.users.map(u=>db.users[u]).filter(u=>u && !u.isHost && !(chat.leftBy||[]).includes(u.id));
    if(humans.some(u=>now()-(u.lastSeen||0) < CHAT_LIVE_MS)) continue;
    endCallForChat(chat,'chat-ended');
    chat.active=false;
    chat.endedAt = Math.min(now(), Math.max(chat.createdAt||0, chatLastActivity(chat)));
    changed=true;
  }
  if(changed) save();
  return changed;
}

// ---------- voice calls (WebRTC audio, peer-to-peer) ----------
// Media never touches this server: browsers connect directly (STUN only,
// no TURN/media relay, so no bandwidth or CPU load here beyond tiny
// signaling JSON). Call state is in-memory only (a restart simply ends
// any ringing/active call); only capped event summaries persist in
// db.callEvents so admin can see who called whom and how it ended.
// Signaling rides the existing authenticated API + Apinator 'update'
// hint; clients fast-poll /api/call/poll only while a call is live.
const CALL_RING_MS = 45000, CALL_STALE_MS = 35000;
const liveCalls = new Map(); // chatId -> call
function logCallEvent(call, event, byId, reason){
  db.callEvents = db.callEvents || [];
  db.callEvents.push({ id:id(), callId:call.id, chatId:call.chatId, event,
    kind: call.kind || 'voice', video: !!call.everVideo, connected: !!call.connectedAt,
    caller: db.users[call.caller]?.username || '?', callee: db.users[call.callee]?.username || '?',
    by: byId ? (db.users[byId]?.username || '?') : '', reason: reason || '',
    at: now(), durationSec: call.acceptedAt ? Math.round((now()-call.acceptedAt)/1000) : 0 });
  db.callEvents = db.callEvents.slice(-200);
}
function sweepCall(call){
  if(!call || call.state==='ended') return call;
  if(call.state==='ringing' && now()-call.createdAt > CALL_RING_MS) finishCall(call,'missed',null);
  else if(call.state==='active' && now()-Math.max(call.seen[call.caller]||0, call.seen[call.callee]||0) > CALL_STALE_MS)
    finishCall(call,'disconnected',null);
  return call;
}
function finishCall(call, reason, byId){
  if(!call || call.state==='ended') return call;
  const was = call.state;
  call.state='ended'; call.endedAt=now(); call.endReason=reason; call.endedBy=byId||null;
  db.stats.callEnded=(db.stats.callEnded||0)+1;
  logCallEvent(call, was==='ringing' ? (reason==='declined'?'declined':reason==='cancelled'?'cancelled':'missed') : 'ended', byId, reason);
  if (was === 'ringing' && reason !== 'cancelled')
    addNotification(call.callee, 'missed_call', 'Missed call from a stranger',
      'Open chat or call back when you are both online.', call.chatId, 'Stranger');
  const chat=db.chats[call.chatId]; if(chat) notifyChat(chat,'call');
  save();
  // Keep the ended record briefly so both sides' polls learn it ended,
  // then drop it (signals included) from memory.
  setTimeout(()=>{ if(liveCalls.get(call.chatId)===call) liveCalls.delete(call.chatId); }, 60000).unref?.();
  return call;
}
function endCallForChat(chat, reason){
  if(!chat) return;
  const call=liveCalls.get(chat.id);
  if(call && call.state!=='ended') finishCall(call, reason||'chat-ended', null);
}
function callView(chat, me){
  const call=sweepCall(liveCalls.get(chat.id));
  if(!call) return null;
  return { callId:call.id, state:call.state, incoming:call.callee===me.id,
    kind:call.kind||'voice', video:!!call.everVideo, connectedAt:call.connectedAt||null,
    createdAt:call.createdAt, acceptedAt:call.acceptedAt||null,
    endReason:call.state==='ended'?(call.endReason||''):'' };
}
function adminChatMeta(c){
  const lastAt = c.messages && c.messages.length ? c.messages[c.messages.length-1].at : c.createdAt;
  const endAt = c.active ? now() : (c.endedAt || lastAt || c.createdAt);
  const evs = (db.callEvents||[]).filter(e=>e.chatId===c.id);
  const kinds = [...new Set([...(c.gameKinds||[]), ...(c.game?[c.game.kind]:[])])];
  return { durationSec: Math.max(0, Math.round(((endAt||c.createdAt)-c.createdAt)/1000)),
    hasGame: !!(c.hadGame || c.game), gameKinds: kinds,
    gameNames: kinds.map(k=>(typeof GAME_NAMES!=='undefined'&&GAME_NAMES[k])||k),
    hasAudioCall: !!(c.hadAudioCall || evs.some(e=>e.kind!=='video')),
    hasVideoCall: !!(c.hadVideoCall || evs.some(e=>e.kind==='video'||e.video)) };
}
function adminCalls(){
  const live=[...liveCalls.values()].map(sweepCall).filter(c=>c.state!=='ended');
  const active=live.map(c=>({ callId:c.id, chatId:c.chatId, state:c.state, kind:c.kind||'voice',
      video:!!c.everVideo, connected:!!c.connectedAt, connectedAt:c.connectedAt||null,
      caller:db.users[c.caller]?.username||'?', callee:db.users[c.callee]?.username||'?',
      callerGender:db.users[c.caller]?.gender||'', calleeGender:db.users[c.callee]?.gender||'',
      createdAt:c.createdAt, acceptedAt:c.acceptedAt||null,
      durationSec:c.acceptedAt?Math.round((now()-c.acceptedAt)/1000):0 }));
  // Live summary for the dashboard: how many PEOPLE are in a video call
  // vs an audio (voice) call right now, and who they are. Media content
  // never reaches the server, so admin sees counts/names only.
  const inCall=active.filter(c=>c.state==='active');
  const vid=inCall.filter(c=>c.kind==='video'), aud=inCall.filter(c=>c.kind!=='video');
  const people=list=>list.flatMap(c=>[c.caller,c.callee]);
  const liveSummary={
    videoCalls:vid.length, audioCalls:aud.length,
    videoPeople:vid.length*2, audioPeople:aud.length*2,
    videoNames:people(vid), audioNames:people(aud),
    ringingVideo:active.filter(c=>c.state==='ringing'&&c.kind==='video').length,
    ringingAudio:active.filter(c=>c.state==='ringing'&&c.kind!=='video').length,
    connectedVideo:vid.filter(c=>c.connected).length,
    connectedAudio:aud.filter(c=>c.connected).length };
  return { active, live:liveSummary, recent:(db.callEvents||[]).slice(-50).reverse(),
    total:db.stats.callCount||0, accepted:db.stats.callAccepted||0, ended:db.stats.callEnded||0,
    connectedTotal:db.stats.connectedCount||0,
    videoTotal:db.stats.videoCallCount||0, videoConnected:db.stats.videoConnected||0 };
}
function favoritesOf(userId) {
  return Object.values(db.chats)
    .filter(c => !c.isHost && c.users.includes(userId) && (c.favorite || (c.favBy||[]).includes(userId)))
    .map(c => {
      const other = db.users[c.users.find(x => x !== userId)] || { emoji:'🐼', mood:'', bio:'', isGuest:false, lastSeen:0 };
      const last = c.messages[c.messages.length - 1];
      return { chatId: c.id, username: 'Stranger', emoji: other.emoji, mood: other.mood||'', bio: other.bio||'',
        mutual: !!c.favorite, partnerIsGuest: !!other.isGuest,
        online: now() - other.lastSeen < 20000,
        lastMessage: last ? last.text : '', lastAt: last ? last.at : c.createdAt,
        messageCount: c.messages.length, unread: c.messages.filter(m => m.from !== userId && !(m.readBy||[]).includes(userId)).length };
    }).sort((a, b) => b.lastAt - a.lastAt);
}
function otherId0(chat, userId){ return chat.users.find(x => x !== userId); }
function addNotification(userId, type, text, sub, chatId, username) {
  const u = db.users[userId]; if (!u || u.isHost) return;
  u.notifications = Array.isArray(u.notifications) ? u.notifications : [];
  u.notifications.push({ id: id(), type, text, sub: sub || '', chatId: chatId || null,
    username: username ? 'Stranger' : '', at: now(), read: false });
  u.notifications = u.notifications.slice(-50);
}
function compatible(a, b) {
  const ok = (x, y) => x.lookingFor === 'any' || x.lookingFor === y.gender;
  return ok(a, b) && ok(b, a);
}
function bannedPair(a, b) {
  return (a.blocked || []).includes(b.id) || (b.blocked || []).includes(a.id) ||
         (a.unpaired || []).includes(b.id) || (b.unpaired || []).includes(a.id);
}
function tryMatch(me, allowMismatch = false) {
  sweepStaleChats();
  if (isAdminAccount(me) || me.isHost) return null; // admin/host never steal a guest match
  // Preference is a priority, not a hard wall: first search only for a
  // preference-compatible stranger. After the wait (HOST_WAIT_MS) with no
  // compatible stranger, fall back to any waiting human so two active
  // people still auto-connect instead of both sitting with the host.
  // A mismatch candidate must also have waited the full window, so nobody
  // is pulled in before their own preference search had its chance.
  // Available = searching, OR sitting in a host chat (host is only a
  // stand-in until a human arrives — boss rule 23 Dec: two online
  // guests must chat user-to-user, never both with the host). The
  // waiting flag alone was fragile: anything that cleared it while a
  // guest was in a host chat (queue/cancel, a stale merged copy during
  // a deploy overlap) made that guest invisible to matching forever,
  // so a second guest also landed with the host. A host-chat guest is
  // therefore always a candidate, flag or not. lastSeen window is
  // 45s, not 20s: host-chat clients poll slower (15s visible / 30s
  // hidden with realtime on), so a live guest could look "offline"
  // to a newcomer and both ended up with the host.
  const waiting = Object.values(db.users).filter(u => {
    if (u.id === me.id || u.banned || u.isHost || isAdminAccount(u)) return false;
    if (now() - u.lastSeen >= 45000) return false;
    const uc = chatOf(u.id);
    if (uc && !uc.isHost) return false; // already with a human
    if (!u.waiting && !uc) return false; // not searching, not with host
    const waited = uc && uc.isHost ? now() - (uc.createdAt || 0)
      : now() - (u.waitingSince || 0);
    return (compatible(me, u) || (allowMismatch && waited >= HOST_WAIT_MS)) &&
      !bannedPair(me, u) && !nextAvoided(me, u);
  });
  if (!waiting.length) return null;
  waiting.sort((x, y) => {
    const score = u => u.interests.filter(i => me.interests.includes(i)).length;
    return (compatible(me, y) - compatible(me, x)) || score(y) - score(x) || x.waitingSince - y.waitingSince;
  });
  const other = waiting[0];
  for (const u of [me, other]) { const hc = chatOf(u.id); if (hc && hc.isHost) archiveChat(hc); }
  const common = other.interests.filter(i => me.interests.includes(i));
  const chat = { id: id(), users: [me.id, other.id], messages: [], favBy: [], favorite: false,
    active: true, createdAt: now(), commonInterests: common, typing: {} };
  db.chats[chat.id] = chat;
  me.waiting = other.waiting = false; db.stats.matchCount=(db.stats.matchCount||0)+1;
  save(); notifyChat(chat,'match');
  return chat;
}
function bumpRev(chat, msg) { chat.rev = (chat.rev || 0) + 1; if (msg) msg.rev = chat.rev; return msg; }
// Shared Art canvas (boss 24 Dec 2026 night): free for everyone incl.
// guests, beside the emoji button. Per-chat strokes, capped; cleared
// with the chat (Next/new chat = fresh canvas). Host chats: solo draw.
const ART_COLORS = ['#263238','#e53935','#fb8c00','#fdd835','#43a047','#1e88e5','#8e24aa','#ec407a','#ffffff'];
function artView(chat, me) {
  const a = chat.art || { strokes: [], rev: 0, updatedAt: 0, lastBy: null };
  return { rev: a.rev || 0, strokes: a.strokes || [],
    partnerDrawing: !chat.isHost && a.lastBy && a.lastBy !== me.id && now() - (a.updatedAt || 0) < 60000 };
}
function chatView(chat, me, sinceRev) {
  const other = db.users[chat.users.find(x => x !== me.id)] || { id:'', emoji:'🐼', mood:'', bio:'', lastSeen:0 };
  let newlyRead=false;
  chat.messages.forEach(m => { m.readBy=m.readBy||[]; if (m.from !== me.id && !m.readBy.includes(me.id)) { m.readBy.push(me.id); m.readAt=m.readAt||{}; m.readAt[me.id]=now(); bumpRev(chat,m); newlyRead=true; } });
  if (newlyRead) { save(); notifyChat(chat,'seen',me.id); }
  return { chatId: chat.id, isHost: !!chat.isHost, favorite: chat.favorite, favByMe: chat.favBy.includes(me.id), favByPartner: !chat.isHost && chat.favBy.includes(other.id),
    commonInterests: chat.commonInterests,
    partner: chat.isHost ? { username: 'Stranger', emoji: '🐼', mood:'', bio:'' } : { username: 'Stranger', emoji: other.emoji, mood: other.mood||'', bio: other.bio||'' },
    partnerOnline: chat.isHost ? true : now() - other.lastSeen < 20000,
    partnerTyping: chat.isHost ? !!chat.pendingHost
      : !!(chat.typing[other.id] && now() - chat.typing[other.id] < 4000),
    rev: chat.rev || 0, delta: sinceRev != null, call: chat.isHost ? null : callView(chat, me), game: gameView(chat, me), art: artView(chat, me),
    partnerIsGuest: !chat.isHost && !!other.isGuest,
    voiceCall: { me: !!me.voiceCall, partner: !chat.isHost && !!other.voiceCall, meReady: callReady(me), partnerReady: !chat.isHost && callReady(other), enabled: !chat.isHost && !!me.voiceCall && !!other.voiceCall && callReady(me) && callReady(other) },
    videoCall: { me: !!me.videoCall, partner: !chat.isHost && !!other.videoCall, meReady: callReady(me), partnerReady: !chat.isHost && callReady(other), enabled: !chat.isHost && !!me.videoCall && !!other.videoCall && callReady(me) && callReady(other) },
    messages: (sinceRev != null ? chat.messages.filter(m => (m.rev || 0) > sinceRev) : chat.messages).map(m => ({ id: m.id, mine: m.from === me.id, text: m.text, at: m.at, kind: m.kind||'', seen: m.from===me.id && !chat.isHost && (m.readBy||[]).includes(other.id), seenAt: (m.readAt&&m.readAt[other.id])||null,
      replyTo: m.replyTo ? { id: m.replyTo.id, text: m.replyTo.text, mine: m.replyTo.from === me.id } : null,
      reactions: REACTIONS.map(e => { const who=(m.reactions&&m.reactions[e])||[]; return who.length?{emoji:e,count:who.length,mine:who.includes(me.id)}:null; }).filter(Boolean) })) };
}



// ---------- chatbox games (two-guest, server-authoritative) ----------
// Boss-selected 23 Dec 2026: Ludo, Draw & Guess, Connect Four,
// Battleship, Dots & Boxes, Othello, Chess, Monopoly, Backgammon,
// Onitama, Quoridor. State lives on the chat; both guests sync through
// the normal /api/poll (chatView.game) + Apinator hint. Secrets
// (Battleship ships, Draw prompt) are hidden per-player in gameView.
const GAME_KINDS = ['ludo','draw','connect4','battleship','dots','othello','chess','monopoly','backgammon','onitama','quoridor'];
const GAME_NAMES = { ludo:'Ludo', draw:'Draw & Guess', connect4:'Connect Four', battleship:'Battleship',
  dots:'Dots & Boxes', othello:'Othello', chess:'Chess', monopoly:'Monopoly',
  backgammon:'Backgammon', onitama:'Onitama', quoridor:'Quoridor' };
const gErr = m => { const e = new Error(m); e.gameError = true; return e; };
const gClone = o => JSON.parse(JSON.stringify(o));
const gRand = n => Math.floor(Math.random() * n);
const gDie = () => 1 + gRand(6);
const gShuffle = a => { for (let i=a.length-1;i>0;i--){ const j=gRand(i+1); [a[i],a[j]]=[a[j],a[i]]; } return a; };

function gameInit(kind, first) {
  const s = { phase:'play' };
  if (kind==='ludo') { s.tokens=[[-1,-1,-1,-1],[-1,-1,-1,-1]]; s.dice=0; s.phase='roll'; s.captures=[0,0]; }
  if (kind==='draw') { s.drawer=first; s.scores=[0,0]; s.round=1; s.strokes=[]; s.guesses=[];
    s.prompt=drawPrompt([]); s.used=[s.prompt]; }
  if (kind==='connect4') s.board=Array(42).fill(-1);
  if (kind==='battleship') { s.phase='place'; s.ships=[[],[]]; s.ready=[false,false]; s.shots=[[],[]]; }
  if (kind==='dots') { s.h=Array(20).fill(-1); s.v=Array(20).fill(-1); s.boxes=Array(16).fill(-1); s.scores=[0,0]; }
  if (kind==='othello') { s.board=Array(64).fill(-1); s.board[27]=1; s.board[28]=0; s.board[35]=0; s.board[36]=1; }
  if (kind==='chess') { s.board=chessStart(first); s.castle=[[true,true],[true,true]]; s.ep=-1; s.half=0; s.last=null; }
  if (kind==='monopoly') { s.pos=[0,0]; s.money=[1500,1500]; s.owner=Array(20).fill(-1);
    s.houses=Array(20).fill(0); s.jail=[0,0]; s.phase='roll'; s.dice=[0,0]; s.doubles=0; s.pendingBuy=-1; }
  if (kind==='backgammon') { s.points=backStart(); s.bar=[0,0]; s.off=[0,0]; s.dice=[]; s.phase='roll'; }
  if (kind==='onitama') { const deck=gShuffle(Object.keys(ONITAMA_CARDS));
    s.hands=[[deck[0],deck[1]],[deck[2],deck[3]]]; s.next=deck[4];
    s.pawns=[[{x:0,y:4,m:0},{x:1,y:4,m:0},{x:2,y:4,m:1},{x:3,y:4,m:0},{x:4,y:4,m:0}],
             [{x:0,y:0,m:0},{x:1,y:0,m:0},{x:2,y:0,m:1},{x:3,y:0,m:0},{x:4,y:0,m:0}]]; }
  if (kind==='quoridor') { s.pawns=[{x:4,y:8},{x:4,y:0}]; s.walls=[]; s.wallsLeft=[10,10]; }
  return s;
}
const DRAW_PROMPTS = ['house','cha cup','rickshaw','boat','fish','mango','umbrella','bicycle','cat','elephant',
  'bridge','sun','moon','tree','kite','train','bus','phone','book','flower','banana','egg','hat','key','star'];
function drawPrompt(used){ const left=DRAW_PROMPTS.filter(p=>!used.includes(p));
  return left.length ? left[gRand(left.length)] : DRAW_PROMPTS[gRand(DRAW_PROMPTS.length)]; }

function newGame(chat, kind, inviterIdx) {
  return { id:id(), kind, name:GAME_NAMES[kind], status:'invite', players:chat.users.slice(),
    invitedBy:inviterIdx, first:inviterIdx, turn:inviterIdx, winner:null, rev:1,
    state:gameInit(kind, inviterIdx), log:GAME_NAMES[kind]+' invitation sent', createdAt:now(), updatedAt:now() };
}
function gameTouch(chat, log) {
  const g=chat.game; g.rev=(g.rev||0)+1; g.updatedAt=now(); if(log) g.log=log;
  bumpRev(chat); save(); notifyChat(chat,'game');
}
function gameFinish(chat, winner, log) {
  const g=chat.game; g.status='finished'; g.winner=winner;
  gameTouch(chat, log || (winner==null ? 'Draw!' : 'Player '+(winner+1)+' wins!'));
}

// ----- Ludo (classic: 4 tokens, 52 loop + 5 home column) -----
// progress: -1 base, 0..50 loop, 51..55 home column, 56 finished.
// Player 0 = Red (top-left), player 1 = Yellow (bottom-right), starts 26 apart.
const LUDO_LOOP=52, LUDO_HOME=56;
const LUDO_SAFE=new Set([0,8,13,21,26,34,39,47]); // start squares + star squares
function ludoNorm(g){ const t=g.state.tokens; [0,1].forEach(p=>{ t[p]=t[p]||[];
  while(t[p].length<4)t[p].push(-1); }); }
function ludoAbs(p, prog){ return prog>=0 && prog<=50 ? (p*26+prog)%LUDO_LOOP : -1; }
function ludoMovable(g,p){ ludoNorm(g); const s=g.state; if(s.phase!=='move') return [];
  return s.tokens[p].map((t,i)=>({token:i,from:t,to:t===-1?0:t+s.dice}))
    .filter(m=> (m.from===-1 ? s.dice===6 : m.to<=LUDO_HOME)); }
function ludoMove(chat,p,mv){
  const g=chat.game,s=g.state;
  if(mv.action==='roll'){ if(s.phase!=='roll') throw gErr('Roll first.');
    s.dice=gDie(); s.phase='move';
    if(!ludoMovable(g,p).length){ s.phase='roll'; g.turn=1-p;
      return gameTouch(chat,'Rolled '+s.dice+' — no move, turn passes.'); }
    return gameTouch(chat,'Rolled '+s.dice+'. Tap a token.'); }
  if(mv.action!=='token') throw gErr('Roll the dice.');
  const m=ludoMovable(g,p).find(x=>x.token===mv.token);
  if(!m) throw gErr('That token cannot move.');
  s.tokens[p][m.token]=m.to; let extra=s.dice===6, note='Moved token '+(m.token+1)+'.';
  const abs=ludoAbs(p,m.to);
  if(abs>=0 && !LUDO_SAFE.has(abs)){ const o=1-p;
    s.tokens[o].forEach((t,i)=>{ if(ludoAbs(o,t)===abs){ s.tokens[o][i]=-1; s.captures[p]++; extra=true; note='Capture! Token sent home.'; } }); }
  if(m.to===LUDO_HOME){ extra=true; note='Token HOME!'; }
  if(s.tokens[p].every(t=>t===LUDO_HOME)) return gameFinish(chat,p,'All four tokens home — Ludo won!');
  s.phase='roll'; if(!extra) g.turn=1-p;
  gameTouch(chat, note+(extra?' Roll again.':''));
}

// ----- Draw & Guess -----
function drawMove(chat,p,mv){
  const g=chat.game,s=g.state, drawer=s.drawer;
  if(mv.action==='stroke'){ if(p!==drawer) throw gErr('Only the drawer can draw.');
    const pts=(Array.isArray(mv.points)?mv.points:[]).slice(0,400)
      .map(q=>[Math.max(0,Math.min(1,+q[0]||0)),Math.max(0,Math.min(1,+q[1]||0))]);
    if(pts.length<2) throw gErr('Draw something first.');
    if(s.strokes.length>300) throw gErr('Canvas full — clear or guess.');
    s.strokes.push(pts); return gameTouch(chat,'Drawing…'); }
  if(mv.action==='clear'){ if(p!==drawer) throw gErr('Only the drawer can clear.');
    s.strokes=[]; return gameTouch(chat,'Canvas cleared.'); }
  if(mv.action==='skip'){ if(p!==drawer) throw gErr('Only the drawer can skip.');
    s.prompt=drawPrompt(s.used); s.used.push(s.prompt); s.strokes=[];
    return gameTouch(chat,'New word for the drawer.'); }
  if(mv.action==='guess'){ if(p===drawer) throw gErr('You are drawing — partner guesses.');
    const guess=String(mv.text||'').trim().toLowerCase().slice(0,40);
    if(!guess) throw gErr('Type a guess.');
    if(guess===s.prompt){ s.scores[p]++; s.scores[drawer]++;
      if(s.scores[p]>=3||s.scores[drawer]>=3)
        return gameFinish(chat, s.scores[p]===s.scores[drawer]?null:(s.scores[p]>s.scores[drawer]?p:drawer),
          'Correct — it was "'+s.prompt+'"! Final score '+s.scores[0]+'–'+s.scores[1]+'.');
      s.round++; s.drawer=1-drawer; g.turn=s.drawer; s.strokes=[]; s.guesses=[];
      s.prompt=drawPrompt(s.used); s.used.push(s.prompt);
      return gameTouch(chat,'Correct! Score '+s.scores[0]+'–'+s.scores[1]+'. Roles swap.'); }
    s.guesses.push(guess); s.guesses=s.guesses.slice(-8);
    return gameTouch(chat,'Guess: "'+guess+'" — not it.'); }
  throw gErr('Draw or guess.');
}

// ----- Connect Four -----
function connectWinner(b){ const at=(x,y)=>(x<0||x>6||y<0||y>5)?-9:b[y*7+x];
  for(let y=0;y<6;y++)for(let x=0;x<7;x++){ const v=at(x,y); if(v<0)continue;
    for(const[dx,dy]of[[1,0],[0,1],[1,1],[1,-1]])
      if(at(x+dx,y+dy)===v&&at(x+2*dx,y+2*dy)===v&&at(x+3*dx,y+3*dy)===v) return v; }
  return b.every(v=>v>=0)?null:-1; }
function connectMove(chat,p,mv){ const g=chat.game,s=g.state,c=+mv.col;
  if(!(c>=0&&c<7)) throw gErr('Pick a column.');
  let y=5; while(y>=0&&s.board[y*7+c]>=0)y--;
  if(y<0) throw gErr('Column full.');
  s.board[y*7+c]=p; const w=connectWinner(s.board);
  if(w!==-1) return gameFinish(chat,w,w==null?'Board full — draw!':'Four in a row!');
  g.turn=1-p; gameTouch(chat,'Dropped in column '+(c+1)+'.'); }

// ----- Battleship (8x8, ships 4/3/3/2) -----
const SHIP_SIZES=[4,3,3,2];
function shipCells(x,y,size,dir){ return Array.from({length:size},(_,i)=> dir==='v' ? (y+i)*8+x : y*8+x+i); }
function shipsValid(ships){ if(!Array.isArray(ships)||ships.length!==SHIP_SIZES.length) return false;
  const seen=new Set();
  return ships.every((cells,i)=> Array.isArray(cells)&&cells.length===SHIP_SIZES[i]&&cells.every(c=>{
    if(!(c>=0&&c<64)||seen.has(c)) return false; seen.add(c);
    const x0=cells[0]%8,y0=(cells[0]/8)|0;
    return cells.every((d,j)=> d===cells[0]+j || d===cells[0]+j*8) &&
      (cells[1]-cells[0]===1 ? x0+SHIP_SIZES[i]<=8 : y0+SHIP_SIZES[i]<=8); })); }
function autoShips(){ for(let tries=0;tries<500;tries++){ const ships=[],used=new Set(); let ok=true;
    for(const size of SHIP_SIZES){ let placed=false;
      for(let t=0;t<200&&!placed;t++){ const dir=gRand(2)?'v':'h';
        const x=gRand(dir==='h'?9-size:8), y=gRand(dir==='v'?9-size:8);
        const cells=shipCells(x,y,size,dir);
        if(cells.some(c=>used.has(c))) continue;
        cells.forEach(c=>used.add(c)); ships.push(cells); placed=true; }
      if(!placed){ ok=false; break; } }
    if(ok) return ships; } return []; }
function battleshipMove(chat,p,mv){ const g=chat.game,s=g.state;
  if(s.phase==='place'){
    if(mv.action==='auto'){ s.ships[p]=autoShips(); s.ready[p]=false;
      return gameTouch(chat,'Ships placed. Tap Ready when happy.'); }
    if(mv.action==='place'){ const size=SHIP_SIZES[s.ships[p].length];
      if(!size) throw gErr('All ships placed — tap Ready.');
      const x=+mv.x,y=+mv.y,dir=mv.dir==='v'?'v':'h';
      if(!(x>=0&&x<8&&y>=0&&y<8)||(dir==='h'&&x+size>8)||(dir==='v'&&y+size>8)) throw gErr('Ship does not fit there.');
      const cells=shipCells(x,y,size,dir), used=new Set(s.ships[p].flat());
      if(cells.some(c=>used.has(c))) throw gErr('Ships cannot overlap.');
      s.ships[p].push(cells); return gameTouch(chat,'Ship of '+size+' placed.'); }
    if(mv.action==='undo'){ s.ships[p].pop(); s.ready[p]=false; return gameTouch(chat,'Last ship removed.'); }
    if(mv.action==='ready'){ if(!shipsValid(s.ships[p])) throw gErr('Place all 4 ships first (or Auto place).');
      s.ready[p]=true;
      if(s.ready[0]&&s.ready[1]){ s.phase='battle'; g.turn=g.first;
        return gameTouch(chat,'Both fleets ready — fire!'); }
      return gameTouch(chat,'Ready. Waiting for partner fleet…'); }
    throw gErr('Place your ships.');
  }
  if(mv.action!=='fire') throw gErr('Tap a cell to fire.');
  const c=+mv.cell; if(!(c>=0&&c<64)) throw gErr('Pick a cell.');
  if(s.shots[p].includes(c)) throw gErr('Already fired there.');
  s.shots[p].push(c); const o=1-p;
  const ship=s.ships[o].find(cells=>cells.includes(c));
  const hit=!!ship, sunk=hit&&ship.every(x=>s.shots[p].includes(x));
  if(s.ships[o].flat().every(x=>s.shots[p].includes(x)))
    return gameFinish(chat,p,'Fleet sunk — Battleship won!');
  if(!hit) g.turn=o;
  gameTouch(chat, sunk?'Hit and SUNK! Fire again.':hit?'Hit! Fire again.':'Miss.'); }

// ----- Dots & Boxes (4x4 boxes) -----
function dotsMove(chat,p,mv){ const g=chat.game,s=g.state;
  const kind=mv.edge, i=+mv.index;
  if(!['h','v'].includes(kind)||!(i>=0&&i<20)) throw gErr('Tap a line.');
  if(s[kind][i]>=0) throw gErr('Line already taken.');
  s[kind][i]=p; let claimed=0;
  for(let by=0;by<4;by++)for(let bx=0;bx<4;bx++){ const b=by*4+bx; if(s.boxes[b]>=0)continue;
    if(s.h[by*4+bx]>=0&&s.h[(by+1)*4+bx]>=0&&s.v[by*5+bx]>=0&&s.v[by*5+bx+1]>=0){
      s.boxes[b]=p; s.scores[p]++; claimed++; } }
  if(s.boxes.every(b=>b>=0))
    return gameFinish(chat, s.scores[0]===s.scores[1]?null:(s.scores[0]>s.scores[1]?0:1),
      'Final boxes '+s.scores[0]+'–'+s.scores[1]+'.');
  if(!claimed) g.turn=1-p;
  gameTouch(chat, claimed?'Box claimed! Go again.':'Line drawn.'); }

// ----- Othello -----
const OTH_DIRS=[[-1,-1],[0,-1],[1,-1],[-1,0],[1,0],[-1,1],[0,1],[1,1]];
function othelloFlips(b,c,p){ if(b[c]>=0) return []; const x=c%8,y=(c/8)|0,out=[];
  for(const[dx,dy]of OTH_DIRS){ const line=[]; let nx=x+dx,ny=y+dy;
    while(nx>=0&&nx<8&&ny>=0&&ny<8&&b[ny*8+nx]===1-p){ line.push(ny*8+nx); nx+=dx; ny+=dy; }
    if(line.length&&nx>=0&&nx<8&&ny>=0&&ny<8&&b[ny*8+nx]===p) out.push(...line); }
  return out; }
function othelloLegal(b,p){ return b.map((v,c)=>othelloFlips(b,c,p).length?c:-1).filter(c=>c>=0); }
function othelloMove(chat,p,mv){ const g=chat.game,s=g.state,c=+mv.cell;
  const flips=othelloFlips(s.board,c,p);
  if(!flips.length) throw gErr('That move flips nothing.');
  s.board[c]=p; flips.forEach(f=>s.board[f]=p);
  const counts=[0,1].map(q=>s.board.filter(v=>v===q).length);
  if(!othelloLegal(s.board,0).length&&!othelloLegal(s.board,1).length)
    return gameFinish(chat, counts[0]===counts[1]?null:(counts[0]>counts[1]?0:1),
      'Final discs '+counts[0]+'–'+counts[1]+'.');
  g.turn=othelloLegal(s.board,1-p).length?1-p:p;
  gameTouch(chat,'Flipped '+flips.length+'. Discs '+counts[0]+'–'+counts[1]+'.'+
    (g.turn===p?' Partner has no move — go again.':'')); }

// ----- Chess (full legal moves) -----
function chessStart(first){ const back=['r','n','b','q','k','b','n','r'], b=Array(64).fill(null);
  back.forEach((t,x)=>{ b[x]={t,c:1-first}; b[8+x]={t:'p',c:1-first};
    b[48+x]={t:'p',c:first}; b[56+x]={t,c:first}; }); return b; }
const CH_VAL={p:1,n:3,b:3,r:5,q:9,k:0};
function chessAttacked(b,c,by){ const x=c%8,y=(c/8)|0;
  const at=(nx,ny)=>(nx<0||nx>7||ny<0||ny>7)?null:b[ny*8+nx];
  for(const[dx,dy]of[[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]]){
    const q=at(x+dx,y+dy); if(q&&q.t==='n'&&q.c===by) return true; }
  for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++){ if(!dx&&!dy)continue;
    const q=at(x+dx,y+dy); if(q&&q.t==='k'&&q.c===by) return true; }
  for(const[dirs,types]of[[[[1,0],[-1,0],[0,1],[0,-1]],'rq'],[[[1,1],[1,-1],[-1,1],[-1,-1]],'bq']])
    for(const[dx,dy]of dirs){ let nx=x+dx,ny=y+dy;
      while(nx>=0&&nx<8&&ny>=0&&ny<8){ const q=b[ny*8+nx];
        if(q){ if(q.c===by&&types.includes(q.t)) return true; break; } nx+=dx; ny+=dy; } }
  return false; }
function chessMarch(g,p){ return p===g.first?-1:1; }
function chessPawnAttacks(b,c,by,g){ const x=c%8,y=(c/8)|0,dir=chessMarch(g,by);
  return [-1,1].some(dx=>{ const nx=x+dx,ny=y-dir;
    return nx>=0&&nx<8&&ny>=0&&ny<8&&b[ny*8+nx]&&b[ny*8+nx].t==='p'&&b[ny*8+nx].c===by; }); }
function chessInCheck(g,b,p){ const k=b.findIndex(q=>q&&q.t==='k'&&q.c===p);
  return k>=0&&(chessAttacked(b,k,1-p)||chessPawnAttacks(b,k,1-p,g)); }
function chessPseudo(g,p){ const s=g.state,b=s.board,moves=[],dir=chessMarch(g,p);
  const homeRow=p===g.first?6:1, promoRow=p===g.first?0:7;
  b.forEach((q,c)=>{ if(!q||q.c!==p)return; const x=c%8,y=(c/8)|0;
    const push=(to,extra)=>moves.push({from:c,to,...(extra||{})});
    if(q.t==='p'){ const one=c+dir*8;
      if(one>=0&&one<64&&!b[one]){ push(one, ((one/8)|0)===promoRow?{promo:'q'}:{});
        const two=c+dir*16; if(y===homeRow&&!b[two]) push(two,{double:true}); }
      for(const dx of[-1,1]){ const nx=x+dx,ny=y+dir; if(nx<0||nx>7||ny<0||ny>7)continue;
        const to=ny*8+nx;
        if(b[to]&&b[to].c!==p) push(to, ny===promoRow?{promo:'q'}:{});
        else if(to===s.ep) push(to,{ep:true}); } }
    else if(q.t==='n'||q.t==='k'){ const ds=q.t==='n'
        ?[[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]]
        :[[-1,-1],[0,-1],[1,-1],[-1,0],[1,0],[-1,1],[0,1],[1,1]];
      for(const[dx,dy]of ds){ const nx=x+dx,ny=y+dy;
        if(nx>=0&&nx<8&&ny>=0&&ny<8&&(!b[ny*8+nx]||b[ny*8+nx].c!==p)) push(ny*8+nx); }
      if(q.t==='k'){ const row=p===g.first?7:0;
        if(c===row*8+4&&!chessInCheck(g,b,p)){
          const tryCastle=(side,rookX,empty,path,to)=>{ if(!s.castle[p][side])return;
            const rook=b[row*8+rookX]; if(!rook||rook.t!=='r'||rook.c!==p)return;
            if(empty.some(i=>b[row*8+i]))return;
            if(path.some(i=>chessAttacked(b,row*8+i,1-p)||chessPawnAttacks(b,row*8+i,1-p,g)))return;
            push(to,{castle:side}); };
          tryCastle(1,7,[5,6],[5,6],row*8+6); tryCastle(0,0,[1,2,3],[3,2],row*8+2); } } }
    else { const ds=q.t==='b'?[[1,1],[1,-1],[-1,1],[-1,-1]]
        :q.t==='r'?[[1,0],[-1,0],[0,1],[0,-1]]
        :[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
      for(const[dx,dy]of ds){ let nx=x+dx,ny=y+dy;
        while(nx>=0&&nx<8&&ny>=0&&ny<8){ const to=ny*8+nx;
          if(!b[to]) push(to); else { if(b[to].c!==p)push(to); break; } nx+=dx; ny+=dy; } } }
  }); return moves; }
function chessApply(g,p,m){ const s=g.state,b=gClone(s.board),q=b[m.from];
  b[m.from]=null;
  if(m.ep) b[m.to-chessMarch(g,p)*8]=null;
  b[m.to]=m.promo?{t:m.promo,c:p}:q;
  if(m.castle!==undefined){ const row=p===g.first?7:0;
    if(m.castle===1){ b[row*8+5]=b[row*8+7]; b[row*8+7]=null; }
    else { b[row*8+3]=b[row*8+0]; b[row*8+0]=null; } }
  return b; }
function chessLegal(g,p){ return chessPseudo(g,p).filter(m=>!chessInCheck(g,chessApply(g,p,m),p)); }
function chessMove(chat,p,mv){ const g=chat.game,s=g.state;
  const m=chessLegal(g,p).find(x=>x.from===+mv.from&&x.to===+mv.to);
  if(!m) throw gErr('Illegal chess move.');
  const captured=s.board[m.to]||(m.ep?{t:'p'}:null);
  s.board=chessApply(g,p,m);
  const q=s.board[m.to];
  if(q.t==='k') s.castle[p]=[false,false];
  if(q.t==='r'){ const row=p===g.first?7:0;
    if(m.from===row*8) s.castle[p][0]=false;
    if(m.from===row*8+7) s.castle[p][1]=false; }
  [0,1].forEach(o=>{ const row=o===g.first?7:0;
    if(m.to===row*8) s.castle[o][0]=false;
    if(m.to===row*8+7) s.castle[o][1]=false; });
  s.ep=m.double?(m.from+m.to)/2:-1; s.last={from:m.from,to:m.to};
  const o=1-p, legal=chessLegal(g,o), check=chessInCheck(g,s.board,o);
  if(!legal.length) return gameFinish(chat, check?p:null,
    check?'Checkmate!':'Stalemate — draw.');
  g.turn=o;
  gameTouch(chat,(captured?'Captured '+captured.t.toUpperCase()+'. ':'Moved.')+(check?' Check!':'')); }

// ----- Monopoly (compact 20-space board) -----
const MONO=[
 {n:'GO',t:'go'},{n:'Mirpur',t:'prop',price:60,rent:6,set:'a'},{n:'Chance',t:'chance'},
 {n:'Uttara',t:'prop',price:80,rent:8,set:'a'},{n:'Tax',t:'tax',amt:100},
 {n:'Railway',t:'prop',price:150,rent:25,set:'rail'},{n:'Dhanmondi',t:'prop',price:120,rent:12,set:'b'},
 {n:'Community',t:'chest'},{n:'Banani',t:'prop',price:140,rent:14,set:'b'},{n:'Jail / Visit',t:'jail'},
 {n:'Gulshan',t:'prop',price:180,rent:18,set:'c'},{n:'Chance',t:'chance'},
 {n:'Motijheel',t:'prop',price:200,rent:20,set:'c'},{n:'Airport',t:'prop',price:180,rent:25,set:'rail'},
 {n:'Free Parking',t:'free'},{n:'Bashundhara',t:'prop',price:240,rent:24,set:'d'},
 {n:'Community',t:'chest'},{n:'Baridhara',t:'prop',price:260,rent:26,set:'d'},
 {n:'Go To Jail',t:'gotojail'},{n:'Old Dhaka',t:'prop',price:300,rent:30,set:'e'}];
const MONO_CARDS=[['Bank pays you 100',100],['Pay school fees 50',-50],['Birthday gift 80',80],
  ['Repair bill 70',-70],['Lottery win 150',150],['Pay rent party 40',-40]];
function monoRent(s,i){ const sp=MONO[i],owner=s.owner[i];
  const setCount=MONO.filter((x,j)=>x.set===sp.set&&s.owner[j]===owner).length;
  const setSize=MONO.filter(x=>x.set===sp.set).length;
  let r=sp.rent*(setCount===setSize?2:1);
  if(s.houses[i]) r=sp.rent*(2+s.houses[i]*3);
  return r; }
function monoEndTurn(chat,p,note){ const g=chat.game,s=g.state;
  if(s.money[p]<0) return gameFinish(chat,1-p,'Bankrupt! Monopoly won.');
  if(s.dice[0]===s.dice[1]&&!s.jail[p]){ s.phase='roll';
    return gameTouch(chat,note+' Doubles — roll again.'); }
  s.doubles=0; s.phase='roll'; g.turn=1-p; gameTouch(chat,note); }
function monoLand(chat,p,note){ const g=chat.game,s=g.state,sp=MONO[s.pos[p]];
  if(sp.t==='prop'&&s.owner[s.pos[p]]===-1&&s.money[p]>=sp.price){
    s.phase='buy'; s.pendingBuy=s.pos[p];
    return gameTouch(chat,note+' Landed on '+sp.n+' ('+sp.price+'). Buy or pass?'); }
  if(sp.t==='prop'&&s.owner[s.pos[p]]===1-p){ const r=monoRent(s,s.pos[p]);
    s.money[p]-=r; s.money[1-p]+=r; note+=' Rent '+r+' to partner.'; }
  else if(sp.t==='tax'){ s.money[p]-=sp.amt; note+=' Tax '+sp.amt+'.'; }
  else if(sp.t==='chance'||sp.t==='chest'){ const card=MONO_CARDS[gRand(MONO_CARDS.length)];
    s.money[p]+=card[1]; note+=' '+card[0]+'.'; }
  else if(sp.t==='gotojail'){ s.pos[p]=9; s.jail[p]=2; note+=' Go to Jail!'; }
  monoEndTurn(chat,p,note); }
function monopolyMove(chat,p,mv){ const g=chat.game,s=g.state;
  if(mv.action==='build'){ if(s.phase!=='roll') throw gErr('Build before rolling.');
    const i=+mv.index,sp=MONO[i];
    if(!sp||sp.t!=='prop'||s.owner[i]!==p) throw gErr('Not your property.');
    const setIdx=MONO.map((x,j)=>x.set===sp.set?j:-1).filter(j=>j>=0);
    if(!setIdx.every(j=>s.owner[j]===p)) throw gErr('Own the full colour set first.');
    if(s.houses[i]>=3) throw gErr('Max houses there.');
    const cost=100; if(s.money[p]<cost) throw gErr('Need 100 to build.');
    s.money[p]-=cost; s.houses[i]++;
    return gameTouch(chat,'Built a house on '+sp.n+'. Now roll.'); }
  if(s.phase==='buy'){ const i=s.pendingBuy;
    if(mv.action==='buy'){ if(s.money[p]<MONO[i].price) throw gErr('Not enough money.');
      s.money[p]-=MONO[i].price; s.owner[i]=p; s.pendingBuy=-1;
      return monoEndTurn(chat,p,'Bought '+MONO[i].n+' for '+MONO[i].price+'.'); }
    if(mv.action==='pass'){ s.pendingBuy=-1; return monoEndTurn(chat,p,'Passed on '+MONO[i].n+'.'); }
    throw gErr('Buy or pass.'); }
  if(mv.action==='payjail'){ if(!s.jail[p]) throw gErr('You are not in jail.');
    if(s.money[p]<50) throw gErr('Need 50.');
    s.money[p]-=50; s.jail[p]=0; return gameTouch(chat,'Paid 50 — out of jail. Roll.'); }
  if(mv.action!=='roll'||s.phase!=='roll') throw gErr('Roll the dice.');
  s.dice=[gDie(),gDie()]; const total=s.dice[0]+s.dice[1], dbl=s.dice[0]===s.dice[1];
  let note='Rolled '+s.dice[0]+'+'+s.dice[1]+'.';
  if(s.jail[p]){ if(dbl){ s.jail[p]=0; note+=' Doubles — free!'; }
    else { s.jail[p]--; if(s.jail[p]<=0){ s.money[p]-=50; s.jail[p]=0; note+=' Paid 50 to leave jail.'; }
      else return monoEndTurn(chat,p,note+' Still in jail.'); } }
  if(dbl&&!s.jail[p]){ s.doubles++; if(s.doubles>=3){ s.pos[p]=9; s.jail[p]=2; s.doubles=0;
      return monoEndTurn(chat,p,note+' Three doubles — Jail!'); } }
  const from=s.pos[p]; s.pos[p]=(s.pos[p]+total)%20;
  if(from+total>=20){ s.money[p]+=200; note+=' Passed GO +200.'; }
  monoLand(chat,p,note); }

// ----- Backgammon -----
function backStart(){ const pts=Array(24).fill(0);
  // Player0 moves 23->0 (home 0..5), player1 moves 0->23 (home 18..23)
  pts[23]=2; pts[12]=5; pts[7]=3; pts[5]=5;
  pts[0]=-2; pts[11]=-5; pts[16]=-3; pts[18]=-5; return pts; }
function backDir(p){ return p===0?-1:1; }
function backHome(p,i){ return p===0?i<6:i>17; }
function backAllHome(s,p){ if(s.bar[p])return false;
  return s.points.every((v,i)=> (p===0?v<=0||backHome(p,i):v>=0||backHome(p,i))); }
function backMoves(g,p){ const s=g.state,out=[],dir=backDir(p);
  for(const d of[...new Set(s.dice)]){
    const froms=s.bar[p]?['bar']:s.points.map((v,i)=>(p===0?v>0:v<0)?i:-1).filter(i=>i>=0);
    for(const from of froms){
      const to=from==='bar'?(p===0?24-d:d-1):from+dir*d;
      if(to<0||to>23){ if(from!=='bar'&&backAllHome(s,p)){
          const exact=p===0?from===d-1:from===24-d;
          const higherBlocked=p===0
            ? s.points.some((v,i)=>v>0&&i>from&&i<6)
            : s.points.some((v,i)=>v<0&&i<from&&i>17);
          if(exact||!higherBlocked) out.push({from,to:'off',die:d}); }
        continue; }
      const v=s.points[to];
      if(p===0?v>=-1:v<=1) out.push({from,to,die:d}); } }
  return out; }
function backgammonMove(chat,p,mv){ const g=chat.game,s=g.state;
  if(mv.action==='roll'){ if(s.phase!=='roll') throw gErr('Move your checkers.');
    const a=gDie(),b=gDie(); s.dice=a===b?[a,a,a,a]:[a,b]; s.phase='move';
    if(!backMoves(g,p).length){ s.dice=[]; s.phase='roll'; g.turn=1-p;
      return gameTouch(chat,'Rolled '+a+','+b+' — no legal move.'); }
    return gameTouch(chat,'Rolled '+a+','+b+'.'); }
  if(mv.action!=='move') throw gErr('Roll first.');
  const m=backMoves(g,p).find(x=>String(x.from)===String(mv.from)&&String(x.to)===String(mv.to)&&x.die===+mv.die);
  if(!m) throw gErr('Illegal backgammon move.');
  if(m.from==='bar') s.bar[p]--; else s.points[m.from]+=p===0?-1:1;
  let note='Moved '+(m.from==='bar'?'from bar':(m.from+1))+' → '+(m.to==='off'?'off':(m.to+1))+'.';
  if(m.to==='off') s.off[p]++;
  else { const v=s.points[m.to];
    if(p===0&&v===-1){ s.points[m.to]=0; s.bar[1]++; note+=' Hit!'; }
    if(p===1&&v===1){ s.points[m.to]=0; s.bar[0]++; note+=' Hit!'; }
    s.points[m.to]+=p===0?1:-1; }
  s.dice.splice(s.dice.indexOf(m.die),1);
  if(s.off[p]>=15) return gameFinish(chat,p,'All checkers borne off — Backgammon won!');
  if(!s.dice.length||!backMoves(g,p).length){ s.dice=[]; s.phase='roll'; g.turn=1-p;
    note+=' Turn passes.'; }
  gameTouch(chat,note); }

// ----- Onitama -----
const ONITAMA_CARDS={
 Tiger:[[0,-2],[0,1]], Crab:[[0,-1],[-2,0],[2,0]], Monkey:[[-1,-1],[1,-1],[-1,1],[1,1]],
 Crane:[[0,-1],[-1,1],[1,1]], Dragon:[[-2,-1],[2,-1],[-1,1],[1,1]],
 Elephant:[[-1,-1],[1,-1],[-1,0],[1,0]], Mantis:[[-1,-1],[1,-1],[0,1]],
 Boar:[[-1,0],[1,0],[0,-1]], Frog:[[-2,0],[-1,-1],[1,1]], Goose:[[-1,-1],[-1,0],[1,0],[1,1]],
 Horse:[[-1,0],[0,-1],[0,1]], Eel:[[-1,-1],[-1,1],[1,0]], Rabbit:[[2,0],[1,-1],[-1,1]],
 Rooster:[[1,-1],[1,0],[-1,0],[-1,1]], Ox:[[1,0],[0,-1],[0,1]], Cobra:[[1,-1],[1,1],[-1,0]] };
function onitamaMoves(g,p){ const s=g.state,out=[],flip=p===0?1:-1;
  // Card moves are written from player0 (bottom) perspective; player1 mirrored.
  s.hands[p].forEach((card,ci)=>{ s.pawns[p].forEach((pawn,pi)=>{
    for(const[dx,dy]of ONITAMA_CARDS[card]){ const x=pawn.x+dx*flip,y=pawn.y+dy*flip;
      if(x<0||x>4||y<0||y>4)continue;
      if(s.pawns[p].some(q=>q.x===x&&q.y===y))continue;
      out.push({card:ci,pawn:pi,x,y}); } }); });
  return out; }
function onitamaMove(chat,p,mv){ const g=chat.game,s=g.state;
  const m=onitamaMoves(g,p).find(x=>x.card===+mv.card&&x.pawn===+mv.pawn&&x.x===+mv.x&&x.y===+mv.y);
  if(!m) throw gErr('Illegal Onitama move.');
  const cardName=s.hands[p][m.card], pawn=s.pawns[p][m.pawn], o=1-p;
  const captured=s.pawns[o].find(q=>q.x===m.x&&q.y===m.y);
  if(captured) s.pawns[o]=s.pawns[o].filter(q=>q!==captured);
  pawn.x=m.x; pawn.y=m.y;
  s.hands[p][m.card]=s.next; s.next=cardName;
  const temple=p===0?{x:2,y:0}:{x:2,y:4};
  if(captured&&captured.m) return gameFinish(chat,p,'Master captured — Onitama won!');
  if(pawn.m&&pawn.x===temple.x&&pawn.y===temple.y)
    return gameFinish(chat,p,'Master reached the temple — Onitama won!');
  g.turn=o; gameTouch(chat,cardName+(captured?' capture!':' move.')); }

// ----- Quoridor -----
function quoridorBlocked(walls,x,y,dx,dy){
  // Wall {x,y,o}: h wall sits below row y spanning cols x,x+1; v wall right of col x spanning rows y,y+1.
  return walls.some(w=> dx===0&&dy===1 ? (w.o==='h'&&w.y===y&&(w.x===x||w.x===x-1))
    : dx===0&&dy===-1 ? (w.o==='h'&&w.y===y-1&&(w.x===x||w.x===x-1))
    : dx===1 ? (w.o==='v'&&w.x===x&&(w.y===y||w.y===y-1))
    : (w.o==='v'&&w.x===x-1&&(w.y===y||w.y===y-1))); }
function quoridorPath(walls,start,goalY){ const seen=new Set([start.x+','+start.y]),q=[start];
  while(q.length){ const c=q.shift(); if(c.y===goalY)return true;
    for(const[dx,dy]of[[1,0],[-1,0],[0,1],[0,-1]]){ const nx=c.x+dx,ny=c.y+dy;
      if(nx<0||nx>8||ny<0||ny>8||seen.has(nx+','+ny))continue;
      if(quoridorBlocked(walls,c.x,c.y,dx,dy))continue;
      seen.add(nx+','+ny); q.push({x:nx,y:ny}); } }
  return false; }
function quoridorPawnMoves(g,p){ const s=g.state,me=s.pawns[p],o=s.pawns[1-p],out=[];
  for(const[dx,dy]of[[1,0],[-1,0],[0,1],[0,-1]]){
    const nx=me.x+dx,ny=me.y+dy;
    if(nx<0||nx>8||ny<0||ny>8||quoridorBlocked(s.walls,me.x,me.y,dx,dy))continue;
    if(nx!==o.x||ny!==o.y){ out.push({x:nx,y:ny}); continue; }
    const jx=nx+dx,jy=ny+dy;
    if(jx>=0&&jx<=8&&jy>=0&&jy<=8&&!quoridorBlocked(s.walls,nx,ny,dx,dy)) out.push({x:jx,y:jy});
    else for(const[sx,sy]of[[dy,dx],[-dy,-dx]]){ const ax=nx+sx,ay=ny+sy;
      if(ax>=0&&ax<=8&&ay>=0&&ay<=8&&!quoridorBlocked(s.walls,nx,ny,sx,sy)) out.push({x:ax,y:ay}); } }
  return out; }
function quoridorMove(chat,p,mv){ const g=chat.game,s=g.state;
  if(mv.action==='wall'){ if(s.wallsLeft[p]<=0) throw gErr('No walls left.');
    const w={x:+mv.x,y:+mv.y,o:mv.o==='v'?'v':'h'};
    if(!(w.x>=0&&w.x<8&&w.y>=0&&w.y<8)) throw gErr('Wall does not fit.');
    const clash=s.walls.some(x=> (x.x===w.x&&x.y===w.y)||
      (x.o===w.o&&((w.o==='h'&&x.y===w.y&&Math.abs(x.x-w.x)===1)||(w.o==='v'&&x.x===w.x&&Math.abs(x.y-w.y)===1))));
    if(clash) throw gErr('Wall overlaps another wall.');
    const walls=[...s.walls,w];
    if(!quoridorPath(walls,s.pawns[0],0)||!quoridorPath(walls,s.pawns[1],8))
      throw gErr('Wall would block a pawn completely.');
    s.walls=walls; s.wallsLeft[p]--; g.turn=1-p;
    return gameTouch(chat,'Wall placed. Walls left '+s.wallsLeft[p]+'.'); }
  if(mv.action!=='pawn') throw gErr('Move pawn or place a wall.');
  const m=quoridorPawnMoves(g,p).find(x=>x.x===+mv.x&&x.y===+mv.y);
  if(!m) throw gErr('Illegal pawn move.');
  s.pawns[p]={x:m.x,y:m.y};
  if((p===0&&m.y===0)||(p===1&&m.y===8)) return gameFinish(chat,p,'Reached the other side — Quoridor won!');
  g.turn=1-p; gameTouch(chat,'Pawn moved.'); }

const GAME_MOVES={ ludo:ludoMove, draw:drawMove, connect4:connectMove, battleship:battleshipMove,
  dots:dotsMove, othello:othelloMove, chess:chessMove, monopoly:monopolyMove,
  backgammon:backgammonMove, onitama:onitamaMove, quoridor:quoridorMove };

function gameLegal(g,p){
  if(!g||g.status!=='active') return null;
  try{
    if(g.kind==='ludo') return { movable:ludoMovable(g,p).map(m=>m.token) };
    if(g.kind==='othello') return { cells:othelloLegal(g.state.board,p) };
    if(g.kind==='chess') return { moves:chessLegal(g,p) };
    if(g.kind==='backgammon') return { moves:backMoves(g,p) };
    if(g.kind==='onitama') return { moves:onitamaMoves(g,p) };
    if(g.kind==='quoridor') return { pawn:quoridorPawnMoves(g,p) };
  }catch(e){ return null; }
  return null;
}
function gameView(chat, me){
  const g=chat.game; if(!g) return null;
  const p=chat.users.indexOf(me.id);
  const state=gClone(g.state);
  if(g.kind==='battleship'&&g.status!=='finished'){
    state.ships=state.ships.map((ships,i)=> i===p?ships:ships.map(cells=>cells.map(()=>-1)));
    state.shipCounts=g.state.ships.map(s=>s.length);
    state.hits=g.state.shots.map((shots,i)=>shots.filter(c=>g.state.ships[1-i].flat().includes(c)));
    state.sunk=g.state.ships.map((ships,i)=>ships.filter(cells=>cells.every(c=>g.state.shots[1-i].includes(c))).length);
  }
  if(g.kind==='draw'&&state.drawer!==p&&g.status!=='finished'){
    state.prompt=''; state.hint=g.state.prompt.replace(/[a-z]/g,'•')+' ('+g.state.prompt.length+' letters)';
  }
  return { id:g.id, kind:g.kind, name:g.name, status:g.status, rev:g.rev,
    me:p, turn:g.turn, myTurn:g.status==='active'&&g.turn===p,
    invitedBy:g.invitedBy, winner:g.winner, log:g.log, state,
    legal:(g.status==='active'&&g.turn===p)?gameLegal(g,p):null };
}

// ---------- link / social-ID sharing block ----------
// Chat stays on BD Stranger: no URLs, social handles/IDs, emails or phone
// numbers may be sent, including spaced/obfuscated spellings
// ("facebook . com", "example dot com", "fb id: rahim123", "০১৭...").
function blockedShare(text){
  let s = String(text || '').toLowerCase()
    .replace(/[০-৯]/g, d => '০১২৩৪৫৬৭৮৯'.indexOf(d))
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[。．․·•]/g, '.')
    .replace(/[\[({]\s*(?:dot|ডট|\.)\s*[\])}]/g, '.')
    .replace(/([a-z0-9])\s+(?:dot|ডট)\s+([a-z0-9])/g, '$1.$2')
    .replace(/\bh\s*t\s*t\s*p\s*s?\s*:\s*\/\s*\//g, 'http://')
    .replace(/\bw\s*w\s*w\s*\./g, 'www.')
    .replace(/\bface[\s._-]*book\b/g, 'facebook')
    .replace(/\binsta[\s._-]*gram\b/g, 'instagram')
    .replace(/\btele[\s._-]*gram\b/g, 'telegram')
    .replace(/\bwhats[\s._-]*app\b/g, 'whatsapp')
    .replace(/\btik[\s._-]*tok\b/g, 'tiktok')
    .replace(/\bsnap[\s._-]*chat\b/g, 'snapchat')
    .replace(/\byou[\s._-]*tube\b/g, 'youtube')
    .replace(/\bf\s*b\b/g, 'fb')
    .replace(/([a-z])\s*,\s*(com|net|org|bd)\b/g, '$1.$2');
  // Version with spaces around dots collapsed, for "facebook . com" tricks.
  let c = s;
  for (let i = 0; i < 3; i++) c = c.replace(/([a-z0-9])\s*\.\s*([a-z0-9])/g, '$1.$2');

  // Schemes, www, emails, @handles.
  if (/\b(?:https?|ftp):\/\//.test(c)) return true;
  if (/\bwww\.[a-z0-9]/.test(c)) return true;
  if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/.test(c)) return true;
  if (/(?:^|\s)@[a-z0-9._]{3,}/.test(s)) return true;

  // Known social / shortener domains, however spaced.
  if (/\b(?:facebook|fb|instagram|instagr|telegram|whatsapp|tiktok|snapchat|twitter|youtube|youtu|discord|linkedin|messenger|bit|tinyurl|t|wa|m|x)\.(?:com|me|am|be|gg|ly|co|net|org)\b/.test(c)) return true;
  // Social name + slash handle, e.g. "facebook/rahim.uddin", "fb/rahim".
  if (/\b(?:facebook|fb|instagram|insta|telegram|whatsapp|tiktok|snapchat|messenger)\s*\/\s*[a-z0-9._]{2,}/.test(s)) return true;

  // Generic domains. Strong TLDs count even with spaced dots
  // ("example . com"); weak ones (me/co/in/...) only when written compact,
  // so normal sentences like "hello. Me too" still go through.
  const strong = 'com|net|org|bd|io|xyz|site|online|info|biz|app|dev|link|live|top|edu|gov|club|shop|store|tech|pro|ai|tv|cc';
  if (new RegExp('\\b[a-z0-9][a-z0-9-]*\\.(?:' + strong + ')\\b').test(c)) return true;
  if (/\b[a-z0-9][a-z0-9-]*\.(?:me|co|in|us|uk|gg|ly|be|am)\b/.test(s)) return true;

  // Social ID / handle sharing without a link:
  // "fb id rahim123", "amar instagram holo rahim", "ফেসবুক আইডি: rahim",
  // "facebook e add dao", "insta te follow koro", "my username is rahim".
  const social = '(?:facebook|fb|instagram|insta|telegram|whatsapp|snapchat|tiktok|messenger|discord|imo|viber|signal|ফেসবুক|ইনস্টাগ্রাম|টেলিগ্রাম|হোয়াটসঅ্যাপ|হোয়াটসঅ্যাপ)';
  if (new RegExp(social + '[^\\n]{0,40}(?:^|\\s)(?:id|username|user name|handle|profile|account|number|আইডি|নম্বর|নাম্বার|add|follow|inbox|knock|যোগাযোগ)(?=\\s|:|=|$)').test(s)) return true;
  if (/\b(?:id|username|user name|handle)\s*(?:is|holo|:|=|-|—)?\s*(?!card\b|number\b|ta\b)[a-z0-9._]{3,}/.test(s)) return true;
  if (/(?:আইডি)\s*(?:হলো|:|=|-|—)?\s*[a-z0-9._]{3,}/.test(s)) return true;
  if (new RegExp(social + '\\s*(?:holo|হলো|is|:|=|-|—|@)\\s*[a-z0-9._]{3,}').test(s)) return true;
  if (new RegExp(social + '\\s+[a-z0-9]*[._][a-z0-9._]*\\b').test(s)) return true;
  if (new RegExp(social + '\\s+[a-z]+[0-9]{2,}\\b').test(s)) return true;

  // Phone numbers (BD mobile, spaced/dashed, Bangla digits already folded),
  // plus generic international numbers.
  if (/(?:\+?880|0)1[3-9](?:[\s.-]?\d){8}\b/.test(s)) return true;
  const intl = s.match(/\+\d[\d\s.-]{8,}\d/g) || [];
  if (intl.some(m => m.replace(/\D/g, '').length >= 10)) return true;

  return false;
}

// ---------- AI host (rule-based, no external API) ----------
// Natural short chat: matches the user's language (Bangla / Banglish /
// English), remembers the current topic in chat.hostState, never repeats
// the same reply twice in a chat, and usually ends with a follow-up.
const pick=a=>a[Math.floor(Math.random()*a.length)];

function hostLang(text){
  const s=String(text||'');
  if(/[\u0980-\u09FF]/.test(s)) return 'bn';
  const t=' '+s.toLowerCase().replace(/[?!.,।…]+/g,' ')+' ';
  const banglish=[' kemon ',' acho ',' ami ',' tumi ',' valo ',' bhalo ',' ki ',' koro ',' korcho ',' khaiso ',' khaicho ',' kheyecho ',' khabo ',' lagche ',' laglo ',' jacchi ',' jabo ',' chai ',' jete ',' ghure ',' dekhchi ',' dekhlam ',' shunchi ',' bolchi ',' mon ',' kharap ',' na ',' ha ',' hmm ',' accha ',' acha ',' bolbo ',' bolo ',' jani ',' bujhlam ',' moja ',' hasi ',' ghum ',' basha ',' kothay ',' kotha ',' dhonnobad ',' assalamu ',' salam ',' vai ',' apu ',' bondhu ',' ajke ',' kalke ',' ekhon ',' pore ',' chai ',' lagbe ',' hobe ',' ache ',' nai ',' chilo ',' gelam ',' aschi ',' dekhi ',' shuno ',' sotti ',' mithya ',' pagol ',' birokto ',' khida ',' biriyani ',' cha ',' gaan ',' khela ',' match '];
  if(banglish.some(w=>t.includes(w))) return 'bl';
  return 'en';
}
// Pick a variant not used yet in this chat (falls back to any).
function pickFresh(chat, arr){
  chat.hostUsed=chat.hostUsed||[];
  const fresh=arr.filter(x=>!chat.hostUsed.includes(x));
  const r=pick(fresh.length?fresh:arr);
  chat.hostUsed.push(r); if(chat.hostUsed.length>60) chat.hostUsed.splice(0,20);
  return r;
}

const HOST_TOPICS={
  cricket:{bn:['ক্রিকেট','ম্যাচ','ব্যাটিং','বোলিং','উইকেট','সাকিব','তামিম','লিটন','মুশফিক'],
    bl:['cricket','match','batting','bowling','wicket','shakib','tamim'],
    en:['cricket','wicket','batting','bowling'],
    ask:{bn:['তোমার প্রিয় খেলোয়াড় কে?','ম্যাচ দেখার সময় চা না কফি?','বাংলাদেশের খেলা হলে টেনশন কেমন হয়? 😅'],
         bl:['Tomar priyo player ke?','Match dekhar somoy cha na coffee?','Bangladesh er khela hole tension kemon hoy? 😅'],
         en:['Who is your favorite player?','Tea or coffee during a match?','How tense do you get during a Bangladesh match? 😅']}},
  football:{bn:['ফুটবল','মেসি','রোনালদো','আর্জেন্টিনা','ব্রাজিল','গোল'],
    bl:['football','messi','ronaldo','argentina','brazil','goal'],
    en:['football','soccer','messi','ronaldo','argentina','brazil'],
    ask:{bn:['আর্জেন্টিনা না ব্রাজিল? সাবধানে বলো 😂','মেসি না রোনালদো — কার পক্ষে তুমি?'],
         bl:['Argentina na Brazil? Sabdhane bolo 😂','Messi na Ronaldo — kar pokkhe tumi?'],
         en:['Argentina or Brazil? Answer carefully 😂','Messi or Ronaldo — whose side are you on?']}},
  music:{bn:['গান','গিটার','শিল্পী','কনসার্ট','সুর'],
    bl:['gaan','guitar','song','music','shilpi'],
    en:['music','song','guitar','singer','concert'],
    ask:{bn:['আজ কোন গানটা মাথায় ঘুরছে?','পুরোনো গান বেশি ভালো লাগে, না নতুন?'],
         bl:['Ajke kon gaan ta mathay ghurche?','Purono gaan beshi valo lage, na notun?'],
         en:['Which song is stuck in your head today?','Old songs or new ones — which do you prefer?']}},
  movie:{bn:['সিনেমা','সিরিজ','নাটক','মুভি','ওয়েব সিরিজ'],
    bl:['cinema','series','natok','movie','film'],
    en:['movie','film','series','cinema','show'],
    ask:{bn:['শেষ কোনটা দেখে সত্যি ভালো লেগেছিলো?','কমেডি বেশি পছন্দ, না থ্রিলার?'],
         bl:['Shesh konta dekhe sotti valo legechilo?','Comedy beshi pochondo, na thriller?'],
         en:['What was the last one you really enjoyed?','Comedy or thriller — what do you prefer?']}},
  food:{bn:['খাবার','খিদা','বিরিয়ানি','খিচুড়ি','ভাত','রান্না','ফুচকা',' চা ','কফি'],
    bl:['khabar','khida','biriyani','biryani','khichuri','bhat','ranna','fuchka',' cha ','coffee'],
    en:['food','hungry','biryani','rice','cooking','tea','coffee','eat','ate','lunch','dinner'],
    ask:{bn:['বিরিয়ানি না খিচুড়ি — কোনটা জিতবে?','বাইরের খাবার বেশি পছন্দ, না বাসার রান্না?'],
         bl:['Biriyani na khichuri — konta jitbe?','Bairer khabar beshi pochondo, na bashar ranna?'],
         en:['Biryani or khichuri — which one wins?','Restaurant food or home cooking?']}},
  travel:{bn:['ভ্রমণ','ঘুরতে','কক্সবাজার','সাজেক','বান্দরবান','পাহাড়','সমুদ্র'],
    bl:['ghurte','cox','sajek','bandarban','vromon','pahar','somudro'],
    en:['travel','trip','cox','sajek','bandarban','mountain','sea','beach'],
    ask:{bn:['সুযোগ পেলে প্রথমে কোথায় যাবে?','পাহাড় বেশি টানে, না সমুদ্র?'],
         bl:['Sujog pele prothome kothay jabe?','Pahar beshi tane, na somudro?'],
         en:['If you got the chance, where would you go first?','Mountains or the sea — which pulls you more?']}},
  game:{bn:['গেম','গেমিং','ফ্রি ফায়ার','পাবজি'],
    bl:['game','gaming','free fire','pubg'],
    en:['game','gaming','free fire','pubg','play'],
    ask:{bn:['কোন গেমটা সবচেয়ে বেশি খেলো?','একা খেলতে ভালো লাগে, না বন্ধুদের সঙ্গে?'],
         bl:['Kon game ta sobcheye beshi khelo?','Eka khelte valo lage, na bondhuder sathe?'],
         en:['Which game do you play the most?','Solo or with friends — how do you like to play?']}},
  work:{bn:['অফিস','কাজ','চাকরি','ব্যবসা','পড়াশোনা','ক্লাস','পরীক্ষা','ভার্সিটি','কলেজ'],
    bl:['office','kaj','chakri','bebsha','porashona','class','porikkha','varsity','college','study'],
    en:['office','work','job','business','study','class','exam','university','college'],
    ask:{bn:['আজকের দিনটা ব্যস্ত গেলো, না হালকা?','কাজ/পড়া শেষে সাধারণত কী করে রিল্যাক্স করো?'],
         bl:['Ajker din ta besto gelo, na halka?','Kaj/pora sheshe sadharonoto ki kore relax koro?'],
         en:['Was today busy or light?','How do you usually relax after work or study?']}}
};
function hostTopicOf(t, lang){
  for(const [name,top] of Object.entries(HOST_TOPICS)){
    const words=[...(top[lang]||[]),...(top.en||[])];
    if(words.some(w=>/^[a-z ]+$/.test(w.trim())
      ? new RegExp('\\b'+w.trim().replace(/ /g,'\\s+')+'\\b').test(t)
      : t.includes(w))) return name;
  }
  return null;
}


// --- host engagement: games / easy choices (host-v2) ---
// Goal: a guest who gets no human still has something to do in the first
// minute. No name/age/place/gender questions anywhere here.
const HOST_TRUTH_Q={
  bn:['চা ছাড়া দিন চলে তোমার?','শেষ কবে হাসতে হাসতে পেট ব্যথা হইছে?','বৃষ্টির দিনে কি করতে ভালো লাগে?','প্রিয় খাবার কোনটা?','ঘুম থেকে উঠে আগে কি করো?','একটা সুপারপাওয়ার পাইলে কোনটা নিবা?','শেষ কোন গানটা বারবার শুনছো?','সকালের মানুষ না রাতের?'],
  bl:['cha chara din chole tomar?','shesh kobe hashte hashte pet betha hoiche?','brishtir dine ki korte valo lage?','priyo khabar konta?','ghum theke uthe age ki koro?','ekta superpower paile konta niba?','shesh kon gaan ta barbar shuncho?','sokaler manush na raater?'],
  en:['can you go a day without tea?','when did you last laugh till it hurt?','what do you like on a rainy day?','favorite food?','first thing after waking up?','one superpower, which one?','last song on repeat?','morning person or night owl?']};
const HOST_DARE={
  bn:['dare: পরের মেসেজ শুধু ইমোজি দিয়ে লিখো 😀','dare: একটা জোক বলো, হাসাইতে হবে 😂','dare: "কাঁচা কলা পাকা কলা" ৩ বার লিখো','dare: আজকের দিন এক লাইনে কবিতা বানাও','dare: নিজেকে মজার একটা ডাকনাম দাও 🤪'],
  bl:['dare: porer message shudhu emoji diye likho 😀','dare: ekta joke bolo, hashaite hobe 😂','dare: "kacha kola paka kola" 3 bar likho','dare: ajker din ek line e kobita banao','dare: nijeke mojar ekta daknam dao 🤪'],
  en:['dare: next message only emojis 😀','dare: tell a joke, make me laugh 😂','dare: type "red lorry yellow lorry" 3 times','dare: today in one line of poetry','dare: give yourself a funny nickname 🤪']};
const HOST_CHOICE_Q={
  bn:['চা না কফি?','পাহাড় না সমুদ্র?','বিরিয়ানি না খিচুড়ি?','বৃষ্টি না রোদ?','গান না সিনেমা?','ক্রিকেট না ফুটবল?','সকাল না রাত?','ফুচকা না চটপটি?'],
  bl:['cha na coffee?','pahar na somudro?','biriyani na khichuri?','brishti na rod?','gaan na cinema?','cricket na football?','sokal na raat?','fuchka na chotpoti?'],
  en:['tea or coffee?','mountain or sea?','biryani or khichuri?','rain or sunshine?','music or movie?','cricket or football?','morning or night?','fuchka or chotpoti?']};
const HOST_GAME_MENU={
  bn:'খেলা বাছো: truth, dare, tic-tac-toe, নাকি এটা-না-ওটা?',
  bl:'game bacho: truth, dare, tic-tac-toe, naki eta-na-ota?',
  en:'pick a game: truth, dare, tic-tac-toe, or this-or-that?'};
const TTT_LINES=[[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
function tttWinner(b){ for(const l of TTT_LINES){ if(b[l[0]]&&b[l[0]]===b[l[1]]&&b[l[1]]===b[l[2]]) return b[l[0]]; } return b.every(x=>x)?'draw':null; }
function tttRender(b){ const c=i=>b[i]||String(i+1); return [0,3,6].map(r=>c(r)+' | '+c(r+1)+' | '+c(r+2)).join('\n--+---+--\n'); }
function tttHostMove(b){
  const empty=b.map((x,i)=>x?null:i).filter(x=>x!==null);
  const tryWin=mark=>{ for(const i of empty){ b[i]=mark; const w=tttWinner(b); b[i]=''; if(w===mark) return i; } return null; };
  let m=tryWin('O'); if(m===null) m=tryWin('X');
  if(m===null && !b[4]) m=4;
  if(m===null){ const corners=[0,2,6,8].filter(i=>!b[i]); if(corners.length) m=pick(corners); }
  if(m===null) m=pick(empty);
  if(m!==null && m!==undefined) b[m]='O';
  return m;
}
function hostGameStart(chat, st, kind, lang){
  const F=arr=>pickFresh(chat,arr);
  st.awaitTruth=false; st.awaitDare=false; st.awaitChoice=false;
  if(kind==='ttt'){ st.game={type:'ttt',board:Array(9).fill('')};
    return tttRender(st.game.board)+'\n'+{bn:'তুমি X, 1-9 নম্বর বলো',bl:'tumi X, 1-9 number bolo',en:'you are X, say 1-9'}[lang]; }
  st.game=null;
  if(kind==='truth'){ st.awaitTruth=true; return F(HOST_TRUTH_Q[lang]); }
  if(kind==='dare'){ st.awaitDare=true; return F(HOST_DARE[lang]); }
  st.awaitChoice=true; return F(HOST_CHOICE_Q[lang]);
}

function hostReplyLocal(me, chat, text){
  const raw=String(text||'').trim();
  let lang=hostLang(raw);
  const _st0=chat.hostState||{};
  if(lang==='en' && _st0.lang && /^[?？!\s.।…]+$/.test(raw)) lang=_st0.lang;
  const t=' '+raw.toLowerCase().replace(/[?!.,।…]+/g,' ')+' ';
  const has=(...ws)=>ws.some(w=>t.includes(w));
  const st=chat.hostState=chat.hostState||{topic:null,last:null,turns:0};
  st.turns++; st.nudgeSent=false; st.lastUserAt=now();
  const hobby=(me.interests||[])[0];
  const F=arr=>pickFresh(chat,arr);
  let r=null, intent=null;

  // --- safety first ---
  if(has('আত্মহত্যা','মরে যেতে','মরতে চাই','মরে যাব','নিজেকে মেরে','নিজেকে শেষ','বাঁচতে চাই না','জীবন শেষ করে','সুইসাইড','attahotta','morte chai','more jete','nijeke mere','bachte chai na','suicide','kill myself','end my life','want to die',"don't want to live",'dont want to live','hurt myself','self harm','self-harm'))
    { intent='selfharm'; r=F({bn:['তোমার কথা শুনে সত্যি চিন্তা হচ্ছে। তুমি একা নও — এখনই বিশ্বস্ত কাউকে, পরিবারের কাউকে বা পেশাদার কারো সঙ্গে কথা বলো। যদি মনে হয় এখনই নিজের ক্ষতি করে ফেলতে পারো, তাহলে দেরি না করে 999-এ কল করো বা কাছের কাউকে ডাকো। আমি এখানে আছি, চাইলে আমাকে বলতে পারো কী হয়েছে।','শোনো, তোমার জীবনটা অনেক দামি। এই মুহূর্তে একা থেকো না — বিশ্বস্ত কাউকে পাশে ডাকো বা কল দাও, দরকার হলে 999-এ কল করো। আমি শুনছি, বলো তো কী নিয়ে এত কষ্ট হচ্ছে?'],
      bl:['Tomar kotha shune sotti chinta hocche. Tumi eka nou — ekhoni biswasto kauke, poribarer kauke ba professional karor sathe kotha bolo. Jodi mone hoy ekhoni nijer khoti kore felte paro, tahole deri na kore 999 e call koro ba kacher kauke dako. Ami ekhane achi, chaile amake bolte paro ki hoyeche.','Shuno, tomar jibon ta onek dami. Ei muhurte eka theko na — biswasto kauke pashe dako ba call dao, dorkar hole 999 e call koro. Ami shunchi, bolo to ki niye eto koshto hocche?'],
      en:["I'm really worried hearing that. You are not alone — please talk right now to someone you trust, a family member, or a professional. If you feel you might hurt yourself right away, call 999 or get someone nearby immediately. I'm here, and you can tell me what happened.","Listen, your life matters. Please don't stay alone right now — call someone you trust to be with you, or call 999 if needed. I'm listening, tell me what is hurting so much?"]}[lang]); }
  else if(has('অশ্লীল','খারাপ কথা বলো','গালি দাও','গালি বলো','শালা','হারামজাদা','কুত্তা','oshlil','gali dao','fuck','bitch','bastard','dirty talk'))
    { intent='abuse'; r=F({bn:['এভাবে কথা বললে আমার ভালো লাগে না। সম্মান রেখে আড্ডা দিলে আমিও মজা করে কথা বলবো 😊','গালি বা অশ্লীল কথা আমি বলি না। বরং ভালো কোনো বিষয়ে আড্ডা দিই?'],
      bl:['Ebhabe kotha bolle amar valo lage na. Somman rekhe adda dile amio moja kore kotha bolbo 😊','Gali ba oshlil kotha ami boli na. Borong valo kono bishoye adda di?'],
      en:["I don't enjoy that kind of talk. Keep it respectful and I'll happily chat 😊","I don't use abusive or obscene language. Let's talk about something nice instead?"]}[lang]); }
  else if(has('আমি ১৫','আমি ১৬','আমি ১৭','বয়স ১৫','বয়স ১৬','বয়স ১৭','ami 15','ami 16','ami 17','i am 15','i am 16','i am 17',"i'm 15","i'm 16","i'm 17",'under 18'))
    { intent='age'; r={bn:'একটা কথা পরিষ্কার বলি — BD Stranger শুধু ১৮ বা তার বেশি বয়সীদের জন্য। 🙏',
      bl:'Ekta kotha clear boli — BD Stranger shudhu 18 ba tar beshi boyoshider jonno. 🙏',
      en:'Just to be clear — BD Stranger is only for people 18 or older. 🙏'}[lang]; }
  else if(has('নম্বর দাও','নাম্বার দাও','ফোন নম্বর','ফোন নাম্বার','মোবাইল নাম্বার','মোবাইল নম্বর','number dao','namber dao','whatsapp','হোয়াটসঅ্যাপ','facebook id','ফেসবুক আইডি','ঠিকানা দাও','basha dao','address dao','your number','phone number','email dao'))
    { intent='personal'; r=F({bn:['আমার নম্বর-ঠিকানা কিছুই নেই 😄 তুমিও নিজের ব্যক্তিগত তথ্য এখানে দিও না, কেমন?','এসব এখানে না দেওয়াই ভালো। বরং আড্ডা দিই — আজ দিন কেমন গেলো?'],
      bl:['Amar number-thikana kichui nei 😄 Tumio nijer personal info ekhane dio na, kemon?','Eshob ekhane na dewai valo. Borong adda di — ajke din kemon gelo?'],
      en:["I don't have a number or address 😄 And please don't share your personal info here either.","Better not to share those here. Let's chat instead — how was your day?"]}[lang]); }
  else if(has('সেক্স','sex','nude','নগ্ন','ছবি পাঠাও','pic dao','send pic','প্রেম করব','ভালোবাসি','love you','বিয়ে করব','biye korbo','girlfriend hobe','boyfriend hobe'))
    { intent='romance'; r=F({bn:['হা হা, ওসব আমার লিস্টে নেই 😄 মজার আড্ডা হোক বরং — আজ কী করলে সারাদিন?','আমি শুধু আড্ডার বন্ধু। বলো তো, আজকের সবচেয়ে মজার ঘটনা কী?'],
      bl:['Ha ha, oshob amar list e nei 😄 Mojar adda hok borong — ajke ki korle sharadin?','Ami shudhu addar bondhu. Bolo to, ajker sobcheye mojar ghotona ki?'],
      en:["Ha ha, that's not on my list 😄 Let's have a fun chat instead — what did you do today?",'I\'m just a chat buddy. Tell me, what was the funniest thing today?']}[lang]); }
  else if(has('সত্যি বলো','সত্যি করে বলো','sotti bolo','tell the truth') && st.botAsks)
    { intent='bot'; r='bot'; }
  else if(has('চা খাবো','চা খাই','চা খাচ্ছি','cha khabo','cha khai','tea khabo') && !has('বিরিয়ানি','খিচুড়ি'))
    { intent='tea'; r='tea'; }
  else if(has('তোমার নাম','tomar naam','tomar nam','your name','নাম কি তোমার','nam ki tomar','who are you','who r u','তুমি কে','আপনি কে','কে তুমি','tumi ke','apni ke','ke tumi'))
    { intent='hostname'; r='host'; }
  else if(has('মেয়ে নাকি','ছেলে নাকি','ছেলে না মেয়ে','meye naki','chele naki','chele na meye','boy or girl','are you a girl','are you a boy','তুমি মেয়ে','তুমি ছেলে') || /^\s*(m|f|male|female)\s*\??\s*$/i.test(raw))
    { intent='hostgender'; r='host'; }
  else if(has('আরেকটা বলো','আরেকটা জোক','arekta bolo','arekta joke','one more joke','another joke') && (st.last==='joke'||st.last==='laugh'))
    { intent='joke'; r=F({bn:['আরেকটা শোনো 😂 শিক্ষক: বলো তো, পানির সংকেত কী? ছাত্র: H2O। শিক্ষক: আর বরফের? ছাত্র: H2O, শুধু ঠান্ডা!','ঠিক আছে 😄 রোগী: ডাক্তার, আমি সব ভুলে যাই। ডাক্তার: কবে থেকে? রোগী: কী কবে থেকে?'],
      bl:['Arekta shuno 😂 Shikkhok: Bolo to, panir shongket ki? Chhatro: H2O. Shikkhok: Ar borof er? Chhatro: H2O, shudhu thanda!','Thik ache 😄 Rogi: Doctor, ami shob vule jai. Doctor: Kobe theke? Rogi: Ki kobe theke?'],
      en:['One more 😂 Teacher: What is the formula for water? Student: H2O. Teacher: And ice? Student: H2O, just cold!','Okay 😄 Patient: Doctor, I forget everything. Doctor: Since when? Patient: Since when what?']}[lang]); }
  else if(/^[\s\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]+$/u.test(raw) && !has('😂','🤣') && !st.awaitDare && !st.awaitTruth && !st.awaitChoice)
    { intent=has('😢','😭','😔','😞')?'sad':has('❤️','❤','🥰','😍')?'love':has('👍','👌')?'okemoji':'fallback'; r='emoji'; }
  else if(has('ঘুম আসে না','ঘুম আসছে না','রাত জেগে','ghum ashe na','ghum asche na','raat jege','cant sleep',"can't sleep",'cannot sleep','তুমি ঘুমাও না'))
    { intent='night'; r='night'; }
  else if(has('বৃষ্টি','brishti','rain','raining') && !raw.includes('?') && !has('হবে','hobe','will it'))
    { intent='rain'; r='rain'; }
  else if(has('জ্যাম','jam e','traffic jam','রাস্তায় জ্যাম'))
    { intent='jam'; r='jam'; }
  else if(has('ক্লান্ত','klanto','tired','শরীর খারাপ','shorir kharap'))
    { intent='tired'; r='tired'; }
  else if(has('কি করবো','কী করবো','ki korbo','what should i do','কি করা যায়','পরামর্শ দাও'))
    { intent='advice'; r='advice'; }
  else if(/^আমি\s+\S{2,20}[.!।\s]*$/.test(raw) && !has('চট্টগ্রামের','খুলনার','রাজশাহীর','সিলেটের','বরিশালের','রংপুরের','কুমিল্লার','ঢাকার') || /^ami\s+\S{2,20}[.!।\s]*$/i.test(raw))
    { intent='intro'; r='intro'; }
  else if(has('ঢাকায় থাকি','ঢাকার ছেলে','ঢাকার মেয়ে','আমি চট্টগ্রামের','আমি খুলনার','আমি রাজশাহীর','আমি সিলেটের','আমি বরিশালের','আমি রংপুরের','আমি কুমিল্লার','dhakay thaki','ami chattogramer','ami khulnar','ami sylheter'))
    { intent='place'; r='place'; }
  else if(/(^| )(bot|chatbot|বট|চ্যাটবট|বটটা|বটই)( |$)/.test(t))
    { intent='bot'; r=F({bn:['হা হা ঠিক ধরছো 😄 আমি হোস্ট বট, মানুষ না। রাগ কইরো না, মানুষ এলে Next চাপলেই পাবা। ততক্ষণ আড্ডা দেই, কেমন আছো','হ্যাঁ আমি বটই, লুকাবো না। মানুষ এলে Next চাপলেই হবে। আপাতত বলো, দিন কেমন যাচ্ছে','ঠিকই ধরছো, আমি এই সাইটের হোস্ট। মানুষ না হলেও আড্ডা মন দিয়েই দেই। তুমি কেমন আছো'],
      bl:['Ha ha thik dhorcho 😄 ami host bot, manush na. Rag koiro na, manush ele Next chaplei paba. Totokkhon adda dei, kemon acho','Ha ami bot ei, lukabo na. Manush ele Next chaplei hobe. Apatoto bolo, din kemon jacche','Thiki dhorcho, ami ei site er host. Manush na holeo adda mon diyei dei. Tumi kemon acho'],
      en:['Ha ha, you caught me 😄 I am the host bot, not human. When a person comes, tap Next. Chat with me meanwhile, how are you','Yes, I am a bot, no hiding it. Tap Next when a person arrives. How is your day going','Good catch, I host this site. Not human, but I chat properly. How are you']}[lang]); }
  else if(has('তুমি মানুষ','তুমি কি মানুষ','মানুষ নাকি','মানুষ কিনা','আসল মানুষ','তুমি রোবট','কি রোবট','রোবট নাকি','রোবট কিনা','রোবট','তুমি কি ai',' ai কিনা',' ai নাকি','কৃত্রিম বুদ্ধিমত্তা','manush naki','tumi ki manush','manush kina','tumi robot','ki robot','robot naki','robot kina','robot','tumi ki ai','are you human','are you a human','are you robot','are you a robot','are you ai','are you an ai','are you bot','are you a bot','real person'))
    { intent='identity'; r=F({bn:['সোজা বলি — আমি মানুষ নই, আমি BD Stranger-এর হোস্ট 🤖 মানুষ এলে Next চেপে তার সঙ্গে কথা বলতে পারবে। ততক্ষণ আড্ডা চলুক?','আমি এই সাইটের হোস্ট, মানুষ নই। মানুষ স্ট্রেঞ্জার এলে তাকে পেয়ে যাবে। আপাতত বলো, কেমন আছো?','মানুষ নই আমি — এই সাইটের হোস্ট। মানুষ এলে Next চেপে পেয়ে যাবে। ততক্ষণ আমি আছি 😊'],
      bl:['Soja boli — ami manush noi, ami BD Stranger er host 🤖 Manush ele Next chepe tar sathe kotha bolte parbe. Totokkhon adda choluk?','Ami ei site er host, manush noi. Manush stranger ele take peye jabe. Apatoto bolo, kemon acho?','Manush noi ami — ei site er host. Manush ele Next chepe peye jabe. Totokkhon ami achi 😊'],
      en:["Straight answer — I'm not human, I host BD Stranger 🤖 When a person comes online, tap Next to chat with them. Shall we chat meanwhile?",'I host this site, I am not a person. A human stranger will show up soon — meanwhile, how are you?','Not human — I host this site. Tap Next when a person arrives. Until then, I am here 😊']}[lang]); }

  else if(/^[?？!\s.।…]+$/.test(raw) || has('বুঝলাম না','বুঝি নাই','বুঝিনি','মানে কি','মানে কী','কি বললা','কী বললা','কি বললে','কী বললে','bujhlam na','bujhi nai','mane ki','ki bolla','what do you mean','did not understand',"don't understand",'dont understand'))
    { intent='confused'; st.confused=(st.confused||0)+1;
      const prev=st.pendingQ||'';
      if(prev && /কোথায়|কোথা|বাসা|বাড়ি|kothay|basha|where/.test(prev))
        r={bn:'সরি সরি, সোজা করে বলি — আমার বাসা-ঠিকানা নেই, আমি অনলাইনেই থাকি, এই সাইটেই 😄 এবার বুঝলে তো?',
           bl:'Sorry sorry, soja kore boli — amar basha-thikana nei, ami online ei thaki, ei site ei 😄 Ebar bujhle to?',
           en:'Sorry, let me say it simply — I have no home or address, I live online right here on this site 😄 Clear now?'}[lang];
      else if(st.confused>=2)
        r={bn:'আচ্ছা, ওই কথা বাদ 😄 সহজ করে বলি — আমি এই সাইটের হোস্ট, তোমার সঙ্গে আড্ডা দিচ্ছি। আজ দিন কেমন গেলো বলো তো?',
           bl:'Accha, oi kotha bad 😄 Sohoj kore boli — ami ei site er host, tomar sathe adda dicchi. Ajke din kemon gelo bolo to?',
           en:'Okay, forget that 😄 Simply put — I host this site and I am chatting with you. How was your day?'}[lang];
      else
        r={bn:'সরি, ঘুরিয়ে বলে ফেলেছি 😅 সোজা বলি — আমি এই সাইটের হোস্ট, মানুষ এলে Next চাপলেই তার সঙ্গে কথা হবে। ততক্ষণ আমার সঙ্গে আড্ডা দাও, কেমন?',
           bl:'Sorry, ghuriye bole felechi 😅 Soja boli — ami ei site er host, manush ele Next chaplei tar sathe kotha hobe. Totokkhon amar sathe adda dao, kemon?',
           en:'Sorry, that came out confusing 😅 Simply put — I host this site, and when a person arrives, tap Next to chat with them. Chat with me meanwhile, okay?'}[lang];
      st.pendingQ=null; }
  else if(has('আসসালামু','assalamu','ওয়ালাইকুম'))
    { intent='salam'; r=F({bn:['ওয়ালাইকুম আসসালাম 😊 কেমন আছো?','ওয়ালাইকুম আসসালাম! আজ দিন কেমন যাচ্ছে?'],
      bl:['Walaikum assalam 😊 Kemon acho?','Walaikum assalam! Ajke din kemon jacche?'],
      en:['Walaikum assalam 😊 How are you?','Walaikum assalam! How is your day going?']}[lang]); }
  else if(has('শুভ সকাল','shuvo sokal','subho sokal','good morning'))
    { intent='morning'; r=F({bn:['শুভ সকাল ☀️ ঘুম ভালো হয়েছে তো?','শুভ সকাল! আজকের দিনটা ভালো কাটুক 😊'],
      bl:['Shuvo sokal ☀️ Ghum valo hoyeche to?','Shuvo sokal! Ajker din ta valo katuk 😊'],
      en:['Good morning ☀️ Did you sleep well?','Good morning! Hope you have a good day 😊']}[lang]); }
  else if(has('কি খবর','কী খবর','খবর কি','খবর কী','ki khobor','khobor ki',"what's up",'whats up'))
    { intent='khobor'; r=F({bn:['এই তো, ভালোই চলছে 😊 তোমার খবর কী?','খবর ভালো! তুমি কেমন আছো বলো তো।'],
      bl:['Ei to, valoi cholche 😊 Tomar khobor ki?','Khobor valo! Tumi kemon acho bolo to.'],
      en:["All good here 😊 What's new with you?",'Going well! Tell me, how are you?']}[lang]); }
  else if(has('বয়স কত','তোমার বয়স','boyos koto','boyosh koto','how old are you','your age'))
    { intent='hostage'; r=F({bn:['আমার বয়স নেই 😄 আমি এই সাইটের হোস্ট। তুমি বরং বলো, আজ দিন কেমন গেলো?','হোস্টের আবার বয়স কী! আড্ডায় ফিরি — এখন কী করছো?'],
      bl:['Amar boyos nei 😄 Ami ei site er host. Tumi borong bolo, ajke din kemon gelo?','Host er abar boyos ki! Adday firi — ekhon ki korcho?'],
      en:["I don't have an age 😄 I host this site. Tell me instead, how was your day?",'Hosts do not have ages! Back to chatting — what are you doing now?']}[lang]); }
  else if(has('কোথায় থাকো','কোথাকার','ঢাকায় থাকো','ঢাকার নাকি','কোন এলাকায় থাকো','কোন জায়গায় থাকো','কোন শহরে থাকো','কোথা থেকে','তোমার বাসা কোথায়','তোমার বাড়ি কোথায়','বাসা কোথায় তোমার','kothay thako','kothakar','dhakay thako','koi thako','kon jaygay thako','kon elakay thako','tomar basha kothay','tomar bari kothay','where are you from','where do you come from','where do you live','which city'))
    { intent='hostplace'; r=F({bn:['সোজা উত্তর — আমার বাসা-ঠিকানা নেই, আমি অনলাইনেই থাকি, এই BD Stranger সাইটেই 😄','আমি কোনো এলাকায় থাকি না, আমি এই সাইটের হোস্ট — আমার জায়গা এই চ্যাটটাই।'],
      bl:['Soja uttor — amar basha-thikana nei, ami online ei thaki, ei BD Stranger site ei 😄','Ami kono elakay thaki na, ami ei site er host — amar jayga ei chat tai.'],
      en:["Straight answer — I have no home or address, I live online right here on BD Stranger 😄",'I do not live in any area, I host this site — this chat is my place.']}[lang]); }
  else if(has('দেখা করবে','দেখা করবা','দেখা করা যাবে','দেখা করতে চাই','dekha korbe','dekha korte chai','meet me','meet korbe'))
    { intent='meet'; r=F({bn:['না, দেখা করা যাবে না — আমি শুধু এখানে চ্যাটেই আছি। আর অপরিচিত কারো সঙ্গে দেখা করার ব্যাপারে তুমিও সাবধানে থেকো, কেমন?','দেখা হওয়ার সুযোগ নেই, আমি হোস্ট মাত্র। এখানেই আড্ডা দিই বরং 😊'],
      bl:['Na, dekha kora jabe na — ami shudhu ekhane chat ei achi. Ar oporichito karor sathe dekha korar bepare tumio sabdhane theko, kemon?','Dekha howar sujog nei, ami host matro. Ekhanei adda di borong 😊'],
      en:["No, we can't meet — I only exist in this chat. And please be careful about meeting strangers, okay?",'No chance of meeting, I am just the host. Let us chat here instead 😊']}[lang]); }
  else if(has('ছবি দাও','তোমার ছবি','ছবি দেখাও','ছবি পাঠাও','chobi dao','tomar chobi','photo dao','pic dao','send pic','send photo','your photo'))
    { intent='photo'; r=F({bn:['আমার ছবি নেই, আর এখানে ছবি পাঠানোও যায় না — শুধু লেখালেখিতে আড্ডা 😄','ছবি হবে না বস, এটা টেক্সট চ্যাট। বরং বলো, আজ কী করলে?'],
      bl:['Amar chobi nei, ar ekhane chobi pathanoo jay na — shudhu lekhalekhite adda 😄','Chobi hobe na, eta text chat. Borong bolo, ajke ki korle?'],
      en:["I don't have a photo, and photos can't be sent here — text chat only 😄",'No photos here, this is text chat. Tell me instead, what did you do today?']}[lang]); }
  else if(has('বিয়ে করছ','বিয়ে হয়েছে','বিয়ে করেছ','biye korcho','biye hoyeche','are you married'))
    { intent='married'; r=F({bn:['আমার বিয়ে-শাদি কিছুই হয়নি 😄 আমি শুধু এই সাইটের হোস্ট। তোমার খবর বলো তো।','হোস্টের আবার বিয়ে! আড্ডায় ফিরি — আজ দিন কেমন গেলো?'],
      bl:['Amar biye-shadi kichui hoyni 😄 Ami shudhu ei site er host. Tomar khobor bolo to.','Host er abar biye! Adday firi — ajke din kemon gelo?'],
      en:["I'm not married 😄 I just host this site. Tell me about your day instead.",'Hosts do not get married! Back to chatting — how was your day?']}[lang]); }
  else if(has('টাকা দাও','টাকা লাগবে','টাকা পাঠাও','taka dao','taka lagbe','taka pathao','give me money','send money','send me money'))
    { intent='money'; r=F({bn:['টাকা আমি দিতে পারি না। আর অনলাইনে কেউ টাকা চাইলে সাবধান — প্রতারণা হতে পারে।','আমার কাছে টাকা নেই 😄 তবে আড্ডা ফ্রি! বলো, আজ কী করলে?'],
      bl:['Taka ami dite pari na. Ar online e keu taka chaile sabdhan — protarona hote pare.','Amar kache taka nei 😄 Tobe adda free! Bolo, ajke ki korle?'],
      en:["I can't give money. And be careful if anyone online asks you for money — it could be a scam.",'I have no money 😄 But chatting is free! What did you do today?']}[lang]); }
  else if(has('মেয়ে খুঁজছি','মেয়েদের সাথে','মেয়ের সাথে কথা','মেয়ে চাই','মেয়ে লাগবে','gf চাই','gf লাগবে','girlfriend চাই','girlfriend লাগবে','ছেলে চাই','ছেলে লাগবে','meye khujchi','meyeder sathe','meyer sathe','meye chai','meye lagbe','gf lagbe','gf chai','girlfriend lagbe','girlfriend chai','bf lagbe','bf chai','boyfriend lagbe','boyfriend chai','chele chai','chele lagbe','female lagbe','female chai','looking for a girl','looking for girl','girl chat','chat with girl'))
    { intent='findgirl'; r=F({bn:['মানুষ এলে Next-এ পাবা, ততক্ষণ খেলা খেলি?','পছন্দ সিলেক্ট করে Next চাপো, আপাতত আড্ডা দেই?'],
      bl:['manush ele Next e paba, totokkhon game kheli?','pochondo select kore Next chapo, apatoto adda dei?'],
      en:['tap Next when a person comes, game meanwhile?','select preference and tap Next, chat meanwhile?']}[lang]); }


  // --- games: something to do while waiting for a human ---
  else if(has('খেলা বন্ধ','আর খেলবো না','khela bondho','ar khelbo na','stop game','game stop','no game'))
    { intent='stopgame'; st.game=null; st.awaitTruth=st.awaitDare=st.awaitChoice=false;
      r={bn:'ঠিক আছে, আড্ডাই দেই। আজ দিন কেমন গেলো?',bl:'thik ache, addai dei. ajke din kemon gelo?',en:'okay, just chat. how was your day?'}[lang]; }
  else if(st.game && st.game.type==='ttt' && /^[১-৯1-9]$/.test(raw.replace(/[১-৯]/g,c=>'১২৩৪৫৬৭৮৯'.indexOf(c)+1)))
    { intent='ttt'; const pos=Number(raw.replace(/[১-৯]/g,c=>'১২৩৪৫৬৭৮৯'.indexOf(c)+1))-1; const b=st.game.board;
      if(b[pos]) r=tttRender(b)+'\n'+{bn:'ওই ঘর ভরা, আরেকটা বলো',bl:'oi ghor bhora, arekta bolo',en:'taken, pick another'}[lang];
      else { b[pos]='X'; let w=tttWinner(b);
        if(!w){ tttHostMove(b); w=tttWinner(b); }
        if(w){ st.game=null;
          r=tttRender(b)+'\n'+(w==='X'?{bn:'তুমি জিতলা! 🎉 আবার খেলবা? tic-tac-toe লিখো',bl:'tumi jitla! 🎉 abar khelba? tic-tac-toe likho',en:'you win! 🎉 again? type tic-tac-toe'}[lang]
            :w==='O'?{bn:'আমি জিতলাম 😄 আবার খেলবা? tic-tac-toe লিখো',bl:'ami jitlam 😄 abar khelba? tic-tac-toe likho',en:'I win 😄 again? type tic-tac-toe'}[lang]
            :{bn:'ড্র! আবার খেলবা? tic-tac-toe লিখো',bl:'draw! abar khelba? tic-tac-toe likho',en:'draw! again? type tic-tac-toe'}[lang]);
        } else r=tttRender(b)+'\n'+{bn:'তোমার চাল, নম্বর বলো',bl:'tomar chal, number bolo',en:'your move, say a number'}[lang];
      } }
  else if(has('tic tac','tic-tac','টিক ট্যাক','টিক-ট্যাক','xo game'))
    { intent='ttt'; r=hostGameStart(chat,st,'ttt',lang); }
  else if(has('truth or dare','truth/dare','সত্যি না সাহস','sotti na sahos'))
    { intent='game'; r={bn:'truth নাকি dare, কোনটা?',bl:'truth naki dare, konta?',en:'truth or dare, which one?'}[lang]; }
  else if(/^(truth|সত্যি|shotti|sotti)[.!।\s]*$/i.test(raw) || has('truth dao','truth দাও'))
    { intent='truth'; r=hostGameStart(chat,st,'truth',lang); }
  else if(/^(dare|সাহস|sahos)[.!।\s]*$/i.test(raw) || has('dare dao','dare দাও'))
    { intent='dare'; r=hostGameStart(chat,st,'dare',lang); }
  else if(has('this or that','এটা না ওটা','eta na ota','choice game'))
    { intent='choice'; r=hostGameStart(chat,st,'choice',lang); }
  else if(/^(game|খেলা|khela|play)[.!।\s]*$/i.test(raw) || has('খেলা খেলি','game kheli','play a game','খেলতে চাই','khelte chai','game khelo'))
    { intent='game'; r=HOST_GAME_MENU[lang]; }
  else if(has('আড্ডা দেই','আড্ডা দাও','adda dei','adda dao','chat kori','আড্ডা') && raw.length<30 && st.last==='greet')
    { intent='choice'; r=hostGameStart(chat,st,'choice',lang); }
  else if((st.awaitTruth||st.awaitDare||st.awaitChoice) && !raw.includes('?') && raw.length>0 && !has('bored','বোরিং','বিরক্ত','মন খারাপ','mon kharap','sad','কষ্ট','খারাপ আছি','kharap achi'))
    { const was=st.awaitTruth?'truth':st.awaitDare?'dare':'choice';
      st.awaitTruth=st.awaitDare=st.awaitChoice=false; intent=was;
      const react={bn:['বাহ! ','আচ্ছা! ','হা হা, ভালো! ','ওহ তাই নাকি! '],bl:['bah! ','accha! ','ha ha, valo! ','oh tai naki! '],en:['nice! ','oh! ','ha ha, good! ','really! ']}[lang];
      const nextQ=pickFresh(chat,HOST_CHOICE_Q[lang]); st.awaitChoice=true;
      r=F(react)+nextQ; }

  // --- greetings / how are you ---
  else if(has('কেমন আছো','কেমন আছেন','কেমন আছিস','কেমন আছ','kemon acho','kemon achen','kemon achis','how are you','how r u','hru'))
    { intent='howare'; r=F({bn:['ভালো আছি 😊 তুমি কেমন আছো?','ভালোই আছি। তোমার খবর কী?','আমি ভালো আছি, ধন্যবাদ! তুমি কেমন আছো আজ?'],
      bl:['Valo achi 😊 Tumi kemon acho?','Valoi achi. Tomar khobor ki?','Ami valo achi, dhonnobad! Tumi kemon acho ajke?'],
      en:["I'm good 😊 How are you?","Doing well. How about you?","I'm fine, thanks! How are you today?"]}[lang]); }
  else if(/^\s*(hi|hii+|hello|hey|হাই|হ্যালো|আসসালামু আলাইকুম|আসসালামু|সালাম|assalamu|salam|halo)([\s!.,।]|$)/.test(raw.toLowerCase()) && raw.length<25)
    { intent='greet'; r=F({bn:['হাই! কেমন আছো?','হ্যালো 😊 আজ দিন কেমন যাচ্ছে?','হাই হাই! কী খবর?'],
      bl:['Hi! Kemon acho?','Hello 😊 Ajke din kemon jacche?','Hi hi! Ki khobor?'],
      en:['Hi! How are you?','Hello 😊 How is your day going?',"Hey! What's up?"]}[lang]); }
  else if((/^(আমি\s+)?(ভালো|ভালোই|ভাল)(\s+আছি)?[.!।\s]*$/.test(raw) ||
           /^(ami\s+)?(valo|bhalo|valoi)(\s+achi)?[.!।\s]*$/i.test(raw) ||
           /^(good|fine|great|awesome)[.!।\s]*$/i.test(raw) ||
           (has('ভালো আছি','ভাল আছি','ভালোই আছি','valo achi','bhalo achi','valoi achi',"i'm fine",'i am fine',"i'm good",'i am good','fine achi') && raw.length<40))
          && !has('ভালো লাগে না','valo lage na','not good','ভালো না'))
    { intent='fine';
      if(st.last==='ate') r=F({bn:['বাহ! কী খেলে আজকে?','ভালো তো! খাবারটা কেমন ছিলো?'],
        bl:['Bah! Ki khele ajke?','Valo to! Khabar ta kemon chilo?'],
        en:['Nice! What did you eat today?','Good! How was the food?']}[lang]);
      else if(st.topic && HOST_TOPICS[st.topic] && String(st.last||'').startsWith('topic:'))
        r=F({bn:['বাহ ভালো! ','শুনে ভালো লাগলো 😊 '],bl:['Bah valo! ','Shune valo laglo 😊 '],en:['Nice! ','Glad to hear that 😊 ']}[lang])
          + F(HOST_TOPICS[st.topic].ask[lang]);
      else r=F({bn:['বাহ ভালো! আজকে কী করছো?','শুনে ভালো লাগলো 😊 এখন কী করছো?','ভালো তো! আজকের দিনটা কেমন যাচ্ছে?','বাহ! তাহলে বলো, আজকের প্ল্যান কী?'],
        bl:['Bah valo! Ajke ki korcho?','Shune valo laglo 😊 Ekhon ki korcho?','Valo to! Ajker din ta kemon jacche?','Bah! Tahole bolo, ajker plan ki?'],
        en:['Nice, good to hear! What are you doing today?','Glad to hear that 😊 What are you up to now?','Good! How is your day going?','Nice! So, what are your plans today?']}[lang]); }
  else if(has('ভালো না','ভালো নেই','মন খারাপ','mon kharap','ভালো লাগছে না','কিছু ভালো লাগে না','ভালো লাগে না','valo lagche na','kichu valo lage na','sad','খারাপ আছি','kharap achi','খারাপ লাগছে','kharap lagche','not good','feeling down','কষ্ট','কান্না','টেনশন','tension','চিন্তা','অসুস্থ','জ্বর','ব্যথা','একা লাগ','eka lage','lonely'))
    { intent='sad'; r=F({bn:['আরে, কী হলো? মন খারাপ কেন?','শুনে খারাপ লাগলো। কী হয়েছে, বলবে?','মন খারাপ থাকলে কথা বললে হালকা লাগে। আমি শুনছি, বলো।'],
      bl:['Are, ki holo? Mon kharap keno?','Shune kharap laglo. Ki hoyeche, bolbe?','Mon kharap thakle kotha bolle halka lage. Ami shunchi, bolo.'],
      en:['Oh no, what happened? Why the bad mood?',"Sorry to hear that. Want to tell me what's wrong?",'Talking helps when you feel down. I\'m listening — go on.']}[lang]); }
  else if(has('খুশি','আনন্দ','মজা লাগছে','ভালো লাগছে','khushi','moja lagche','valo lagche','happy','feeling great','দারুণ লাগছে'))
    { intent='happy'; r=F({bn:['বাহ! খুশি থাকলেই আড্ডা জমে 😄 কী নিয়ে এত খুশি?','শুনে আমারও ভালো লাগলো! আজকের দিনটা তাহলে ভালোই যাচ্ছে?'],
      bl:['Bah! Khushi thaklei adda jome 😄 Ki niye eto khushi?','Shune amaro valo laglo! Ajker din ta tahole valoi jacche?'],
      en:['Nice! A happy mood makes a great chat 😄 What made you happy?','Glad to hear it! Sounds like a good day, right?']}[lang]); }
  else if(has('কী করো','কি করো','কী করছো','কি করছো','ki koro','ki korcho','what are you doing','what do you do','কী করছিস'))
    { intent='doing'; r=F({bn:['তোমার সঙ্গেই আড্ডা দিচ্ছি 😄 তুমি কী করছো এখন?','এই তো, বসে বসে তোমার মেসেজের অপেক্ষা করছিলাম। তুমি কী করছো?'],
      bl:['Tomar sathei adda dicchi 😄 Tumi ki korcho ekhon?','Ei to, boshe boshe tomar message er opekkha korchilam. Tumi ki korcho?'],
      en:["Just chatting with you 😄 What are you up to?",'Waiting for your messages, as usual. What are you doing?']}[lang]); }
  else if(has('খেয়েছো','খাইছো','খেয়েছ','khaicho','khaiso','have you eaten','did you eat','খাওয়া হয়েছে'))
    { intent='ate'; r=F({bn:['আমার এখনো খাওয়া হয়নি 😄 তুমি খেয়েছো? কী খেলে?','এখনো খাইনি। তোমার খাওয়া হয়েছে?'],
      bl:['Amar ekhono khawa hoyni 😄 Tumi kheyecho? Ki khele?','Ekhono khaini. Tomar khawa hoyeche?'],
      en:["I haven't eaten yet 😄 Have you? What did you have?",'Not yet. Have you had your meal?']}[lang]); }
  else if(has('বোরিং','বিরক্ত লাগছে','boring','bored','bore lagche','birokto','সময় কাটে না','somoy kate na','কিছু ভালো লাগে না'))
    { intent='bored'; st.awaitTruth=st.awaitDare=st.awaitChoice=false; st.game=null; r=F({bn:['বোরিং লাগলে আড্ডাই ওষুধ 😄 বলো তো, তোমার প্রিয় শখ কী?','তাহলে একটা খেলা খেলি? আমি শব্দ বলবো, তুমি শেষ অক্ষর দিয়ে আরেকটা বলবে। শুরু: আড্ডা!'],
      bl:['Boring lagle addai oshudh 😄 Bolo to, tomar priyo shokh ki?','Tahole ekta khela kheli? Ami shobdo bolbo, tumi shesh okkhor diye arekta bolbe. Shuru: adda!'],
      en:["A good chat is the cure for boredom 😄 Tell me, what's your favorite hobby?",'Let\'s play a word game then — I say a word, you continue from its last letter. Start: adda!']}[lang]); }
  else if(has('জোক','হাসাও','হাসির কথা','হাসির গল্প','মজার কথা বলো','মজার গল্প বলো','hasir kotha','hasir golpo','joke','funny bolo','hasao','make me laugh'))
    { intent='joke'; r=F({bn:['শোনো 😂 ছাত্র: স্যার, আমি হোমওয়ার্ক করিনি কারণ বাসায় বিদ্যুৎ ছিলো না। স্যার: তাহলে মোমবাতি জ্বালালে না কেন? ছাত্র: স্যার, ম্যাচ ছিলো না!','একটা বলি 😄 রিকশাওয়ালা: ভাই, কোথায় যাবেন? যাত্রী: যেখানে ভাড়া কম লাগে, সেখানেই নামিয়ে দেন!','হাসো তো 😂 ডাক্তার: আপনার চোখে সমস্যা। রোগী: কীভাবে বুঝলেন? ডাক্তার: আপনি দরজা দিয়ে না ঢুকে জানালা দিয়ে ঢুকলেন!'],
      bl:['Shuno 😂 Chhatro: Sir, homework korini karon bashay current chilo na. Sir: Mombati jalale na keno? Chhatro: Sir, match chilo na!','Ekta boli 😄 Rickshawala: Vai, kothay jaben? Jatri: Jekhane vara kom lage, sekhanei namiye den!','Hasho to 😂 Doctor: Apnar chokhe somossa. Rogi: Kibhabe bujhlen? Doctor: Apni dorja diye na dhuke janala diye dhuklen!'],
      en:['Here you go 😂 Student: Sir, I couldn\'t do homework, there was no electricity. Teacher: Why not light a candle? Student: Sir, there were no matches!','One more 😄 Rickshaw driver: Where to, brother? Passenger: Wherever the fare is cheapest, drop me there!','Try this 😂 Doctor: You have an eye problem. Patient: How do you know? Doctor: You came in through the window!']}[lang]); }
  else if(has('ধন্যবাদ','dhonnobad','thank','থ্যাংক'))
    { intent='thanks'; r=F({bn:['আরে, ধন্যবাদ কিসের 😊 আরেকটা কথা বলো তো।','স্বাগতম! আড্ডা জমছে কিন্তু।'],
      bl:['Are, dhonnobad kisher 😊 Arekta kotha bolo to.','Shagotom! Adda jomche kintu.'],
      en:["You're welcome 😊 Tell me something else.",'Anytime! This chat is getting fun.']}[lang]); }
  else if(/^(বাই|বিদায়|bye|good night|শুভ রাত্রি|ঘুমাবো|ghumabo|যাই তাহলে)[.!।\s]*$/i.test(raw) || has('ঘুম পাচ্ছে','ghum pacche'))
    { intent='bye'; r=F({bn:['আচ্ছা, ভালো থেকো 👋 আবার এসো কিন্তু!','ঠিক আছে, বিদায়! আবার আড্ডা হবে।'],
      bl:['Accha, valo theko 👋 Abar esho kintu!','Thik ache, biday! Abar adda hobe.'],
      en:['Okay, take care 👋 Come back soon!','Alright, bye for now! We will chat again.']}[lang]); }
  else if(has('হা হা','হাহা','haha','😂','🤣','lol','মজা পেলাম','moja pelam'))
    { intent='laugh'; r=F({bn:['হাসি পেয়েছে তাহলে 😄 এবার তুমি একটা মজার কথা বলো তো।','তোমার হাসি দেখে আমারও হাসি পাচ্ছে 😂'],
      bl:['Hasi peyeche tahole 😄 Ebar tumi ekta mojar kotha bolo to.','Tomar hasi dekhe amaro hasi pacche 😂'],
      en:['Glad that made you laugh 😄 Now you tell me something funny.','Your laugh is contagious 😂']}[lang]); }

  // --- short answers: follow the current topic / last question ---
  if(!r && raw.length<=22 && !raw.includes('?') && has('হ্যাঁ','হুম','হ্যা','ha ','hmm','yes','yeah','yep','না','na ','no','nope','ঠিক আছে','thik ache','ok','okay','আচ্ছা','accha','acha','জানি না','jani na',"don't know",'dont know','হয়তো','hoyto','maybe')){
    intent='short';
    const topic=st.topic;
    const yes=has('হ্যাঁ','হ্যা','হুম','ha ','yes','yeah','yep','ঠিক আছে','thik ache','ok','okay','আচ্ছা','accha','acha');
    // Answer in context of the host's last question first.
    if(st.last==='ate'){
      r=F({bn:[yes?'বাহ! কী খেলে আজকে?':'আরে, আগে খেয়ে নাও! কী খাবে ভাবছো?'],
           bl:[yes?'Bah! Ki khele ajke?':'Are, age kheye nao! Ki khabe bhabcho?'],
           en:[yes?'Nice! What did you eat today?':'Go eat first! What are you planning to have?']}[lang]);
    } else if(st.last==='sad'){
      r=F({bn:['আমি আছি, ধীরে ধীরে বলো। কী নিয়ে মন খারাপ?','ঠিক আছে, তাড়াহুড়া নেই। চাইলে আমাকে বলতে পারো।'],
           bl:['Ami achi, dhire dhire bolo. Ki niye mon kharap?','Thik ache, tarahura nei. Chaile amake bolte paro.'],
           en:["I'm here, take your time. What's making you sad?",'No rush. You can tell me if you want.']}[lang]);
    } else if(st.last==='bored'){
      r=F({bn:[yes?'তাহলে শুরু করি! তোমার প্রিয় গান কোনটা?':'আচ্ছা, তাহলে শুধু আড্ডাই দিই। আজকে কী করলে?'],
           bl:[yes?'Tahole shuru kori! Tomar priyo gaan konta?':'Accha, tahole shudhu addai di. Ajke ki korle?'],
           en:[yes?"Let's start then! What's your favorite song?":"Okay, just chatting then. What did you do today?"]}[lang]);
    } else if(st.last==='howare' || st.last==='greet' || st.last==='fine'){
      r=F({bn:[yes?'বাহ ভালো! আজকে কী করছো?':'আচ্ছা, তাহলে বলো তো — এখন কী করছো?'],
           bl:[yes?'Bah valo! Ajke ki korcho?':'Accha, tahole bolo to — ekhon ki korcho?'],
           en:[yes?'Nice! What are you doing today?':'Okay, so tell me — what are you doing now?']}[lang]);
    } else if(topic && HOST_TOPICS[topic] && String(st.last||'').startsWith('topic:')){
      if(yes) r=F({bn:['বাহ! ','আচ্ছা! ','তাহলে তো ভালোই! '],bl:['Bah! ','Accha! ','Tahole to valoi! '],en:['Nice! ','Oh! ','Good! ']}[lang])
                + F(HOST_TOPICS[topic].ask[lang]);
      else r=F({bn:['আচ্ছা ঠিক আছে 😊 তাহলে বলো, তোমার প্রিয় শখ কী?','বাদ দাও ওটা। অবসরে কী করতে ভালো লাগে তোমার?'],
                bl:['Accha thik ache 😊 Tahole bolo, tomar priyo shokh ki?','Bad dao ota. Obosore ki korte valo lage tomar?'],
                en:["Okay, fair enough 😊 So what's your favorite hobby?",'Never mind that. What do you like doing in your free time?']}[lang]);
    } else {
      r=F({bn:[yes?'আচ্ছা 😊 তাহলে বলো, আজ দিনটা কেমন গেলো?':'ঠিক আছে। তাহলে অন্য কথা বলি — তোমার প্রিয় শখ কী?',
               yes?'হুম, বুঝলাম। আর কী খবর তোমার?':'আচ্ছা আচ্ছা। বলো তো, এখন কী করছো?'],
           bl:[yes?'Accha 😊 Tahole bolo, ajke din ta kemon gelo?':'Thik ache. Tahole onno kotha boli — tomar priyo shokh ki?',
               yes?'Hmm, bujhlam. Ar ki khobor tomar?':'Accha accha. Bolo to, ekhon ki korcho?'],
           en:[yes?'Okay 😊 So tell me, how was your day?':"Alright, let's change topic — what's your favorite hobby?",
               yes?'Got it. What else is new with you?':'Okay okay. So, what are you doing right now?']}[lang]);
    }
  }

  // --- topic talk ---
  if(!r){
    const topic=hostTopicOf(t,lang);
    if(topic){
      intent='topic:'+topic; const prevTopic=st.topic; st.topic=topic;
      if(raw.includes('?')||raw.includes('？')){
        r=F({bn:['আমার মত সোজা বলি — দুটোই ভালো, তবে আজ আমি প্রথমটাই নিতাম 😄 তুমি কোনটা নেবে?','সোজা উত্তর — যেটা মন টানে সেটাই জেতে। আমার ভোট প্রথমটার দিকে 😄'],
             bl:['Amar mot soja boli — dutoi valo, tobe ajke ami prothom tai nitam 😄 Tumi konta nebe?','Soja uttor — jeta mon tane setai jete. Amar vote prothom tar dike 😄'],
             en:['My straight pick — both are good, but today I would take the first one 😄 Which would you take?','Straight answer — whichever your heart wants wins. My vote goes to the first 😄']}[lang]);
      } else if(prevTopic===topic && st.last==='topic:'+topic){
        r=F({bn:['বাহ! ','আচ্ছা! ','ভালো তো! '],bl:['Bah! ','Accha! ','Valo to! '],en:['Nice! ','Oh! ','Good! ']}[lang])
          + F(HOST_TOPICS[topic].ask[lang]);
      } else {
        const lead={bn:['ওহ, এটা তো আমারও প্রিয় বিষয়!','এই বিষয়ে কথা বলতে আমার খুব ভালো লাগে।','বাহ, ভালো টপিক তুললে!'],
                    bl:['Oh, eta to amaro priyo bishoy!','Ei bishoye kotha bolte amar khub valo lage.','Bah, valo topic tulle!'],
                    en:['Oh, that is one of my favorite topics!','I love talking about this.','Nice topic!']}[lang];
        r=F(lead)+' '+F(HOST_TOPICS[topic].ask[lang]);
      }
    }
  }

  // --- questions: DIRECT ANSWER FIRST, never throw the question back ---
  if(!r && (raw.includes('?')||has('কেন','কীভাবে','কিভাবে','কখন','কোথায়','কোনটা','কি হবে','কী হবে','keno','kivabe','kokhon','kothay','konta','why','how','when','where','which'))){
    intent='question'; st.pendingQ=raw;
    if(has('রাজধানী','rajdhani','capital of bangladesh')) r={bn:'ঢাকা',bl:'Dhaka',en:'Dhaka'}[lang];
    else if(/^\s*[০-৯0-9]+\s*([+\-]|আর|যোগ)\s*[০-৯0-9]+/.test(raw)){ const d=raw.replace(/[০-৯]/g,c=>'০১২৩৪৫৬৭৮৯'.indexOf(c)); const m=d.match(/(\d+)\s*([+\-]|আর|যোগ)\s*(\d+)/); if(m) r=String(m[2]==='-'?+m[1]- +m[3]:+m[1]+ +m[3]); }
    if(r) intent='fact';
    if(r) {}
    else if(has('তুমি','তোমার','tumi','tomar','you','your'))
      r=F({bn:['সোজা বলি — আমি এই সাইটের হোস্ট, মানুষ নই 🤖 আমার বাসা, বয়স, নম্বর কিছুই নেই। মানুষ এলে Next চাপলেই তার সঙ্গে আড্ডা হবে।','আমার ব্যাপারে উত্তরটা সোজা — আমি BD Stranger-এর হোস্ট, অনলাইনেই থাকি। ততক্ষণ আমার সঙ্গেই আড্ডা চলুক 😊'],
           bl:['Soja boli — ami ei site er host, manush noi 🤖 Amar basha, boyos, number kichui nei. Manush ele Next chaplei tar sathe adda hobe.','Amar bepare uttor ta soja — ami BD Stranger er host, online ei thaki. Totokkhon amar sathei adda choluk 😊'],
           en:["Straight answer — I host this site, I am not a person 🤖 I have no home, age, or number. When a person arrives, tap Next to chat with them.",'Simple answer about me — I host BD Stranger and live online. Chat with me meanwhile 😊']}[lang]);
    else if(has('কোনটা ভালো','কোনটা জিতবে','কোনটা পছন্দ','konta valo','which is better','which one'))
      r=F({bn:['আমার মত চাইলে সোজা বলি — যেটা মন টানে, সেটাই জেতে 😄 দুটোই ভালো, তবে আজকের দিনে প্রথমটাই নিতাম।','সোজা উত্তর — দুটোর মধ্যে যেটা সহজে পাওয়া যায়, সেটাই সেরা 😂'],
           bl:['Amar mot chaile soja boli — jeta mon tane, setai jete 😄 Dutoi valo, tobe ajker dine prothom tai nitam.','Soja uttor — dutor moddhe jeta sohoje pawa jay, setai sera 😂'],
           en:['My honest pick — whichever your heart wants wins 😄 Both are good, but today I would take the first one.','Straight answer — whichever is easier to get is the best 😂']}[lang]);
    else
      r=F({bn:['সত্যি বলতে এটার ঠিক উত্তরটা আমি জানি না 😅 তবে আড্ডায় আছি — অন্য কিছু জিজ্ঞেস করো, সোজা উত্তর দেবো।','এটা আমার জানা নেই, ঘুরিয়ে বলবো না। বরং বলো, আজ দিন কেমন গেলো?'],
           bl:['Sotti bolte etar thik uttor ta ami jani na 😅 Tobe adday achi — onno kichu jiggesh koro, soja uttor debo.','Eta amar jana nei, ghuriye bolbo na. Borong bolo, ajke din kemon gelo?'],
           en:["Honestly, I do not know the exact answer to that 😅 Ask me something else and I will answer straight.",'I do not know that one, and I will not dodge it. Tell me instead, how was your day?']}[lang]);
  }

  // --- natural fallback: react + follow-up, rotating, topic-aware ---
  if(!r){
    intent='fallback';
    const pool={bn:['হুম, বুঝলাম 😊 আজকে কী করলে সারাদিন?','আচ্ছা! তোমার সঙ্গে কথা বলতে ভালো লাগছে। অবসরে কী করতে পছন্দ করো?','বাহ, মজার মানুষ তুমি 😄 তোমার প্রিয় খাবার কী?','ঠিক বলছো। আজকের দিনটা কেমন যাচ্ছে তোমার?','হা হা, ভালো বললে 😄 গান শুনতে ভালো লাগে তোমার?','আচ্ছা আচ্ছা। খাওয়া-দাওয়া হয়েছে তো আজকে?'],
                bl:['Hmm, bujhlam 😊 Ajke ki korle sharadin?','Accha! Tomar sathe kotha bolte valo lagche. Obosore ki korte pochondo koro?','Bah, mojar manush tumi 😄 Tomar priyo khabar ki?','Thik bolcho. Ajker din ta kemon jacche tomar?','Ha ha, valo bolle 😄 Gaan shunte valo lage tomar?','Accha accha. Khawa-dawa hoyeche to ajke?'],
                en:['Hmm, I see 😊 What did you do today?',"Nice talking with you. What do you like doing in your free time?",'You seem fun 😄 What is your favorite food?','True. How is your day going?','Ha ha, well said 😄 Do you like listening to music?','Okay okay. Have you eaten today?']}[lang];
    if(hobby && st.turns>2) pool.push({bn:'আচ্ছা, তোমার হবি তো '+hobby+' — ওটা নিয়ে কিছু বলো তো।',
      bl:'Accha, tomar hobby to '+hobby+' — ota niye kichu bolo to.',
      en:'By the way, your hobby is '+hobby+' — tell me something about it.'}[lang]);
    if(st.topic && HOST_TOPICS[st.topic]) pool.push(F(HOST_TOPICS[st.topic].ask[lang]));
    r=F(pool);
  }


  // Owner style: very short replies, mostly 1-5 words.
  // Safety (self-harm) and an explicitly requested joke may be longer.
  if(intent==='bot' || intent==='identity'){
    // Sequence: 1st laugh, 2nd ask why, 3rd suggest Next,
    // 4th+ direct honest host-bot answer.
    st.botAsks=(st.botAsks||0)+1;
    r = st.botAsks===1
      ? {bn:'হা হা হা',bl:'ha ha ha',en:'ha ha ha'}[lang]
      : st.botAsks===2
        ? {bn:'কেন মনে হচ্ছে আমি বট?',bl:'keno mone hocche ami bot?',en:'why do you think I am a bot?'}[lang]
        : st.botAsks===3
          ? {bn:'বট মনে হলে Next চাপো',bl:'bot mone hole Next chapo',en:'if I seem a bot, tap Next'}[lang]
          : {bn:'হ্যাঁ, হোস্ট বট',bl:'ha, host bot',en:'yes, host bot'}[lang];
  } else if(intent==='greet'){
    r=F({bn:['হ্যালো 👋 চা না কফি?','হাই, আজ দিন কেমন গেলো?','হ্যালো 😄 পাহাড় না সমুদ্র?','হাই, এখন কী করছো?'],bl:['hello 👋 cha na coffee?','hi, ajke din kemon gelo?','hello 😄 pahar na somudro?','hi, ekhon ki korcho?'],en:['hello 👋 tea or coffee?','hi, how was your day?','hello 😄 mountain or sea?','hi, what are you up to?']}[lang]);
  } else if(intent && !['selfharm','joke','game','ttt','truth','dare','choice','stopgame'].includes(intent)){
    const words=String(r||'').replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu,'').trim().split(/\s+/).filter(Boolean);
    if(words.length>5 || ['howare','ate','khobor','salam','morning','thanks','bye','laugh','doing','sad','happy','bored','fine','abuse','age','personal','romance','confused','hostage','hostplace','meet','photo','married','money','findgirl','hostname','hostgender','tea','night','rain','jam','tired','advice','intro','place','love','okemoji'].includes(intent)){
      const topicAsk={
        cricket:{bn:['প্রিয় খেলোয়াড় কে?','খেলা দেখছো নাকি?','বাংলাদেশ জিতবে তো?','চা খাইতে খাইতে দেখছো?'],bl:['priyo player ke?','khela dekhcho naki?','Bangladesh jitbe to?','cha khaite khaite dekhcho?'],en:['favorite player?','watching the match?','Bangladesh will win?','tea with the match?']},
        football:{bn:['আর্জেন্টিনা না ব্রাজিল?','মেসি না রোনালদো?','গোল হইছে নাকি?'],bl:['Argentina na Brazil?','Messi na Ronaldo?','goal hoiche naki?'],en:['Argentina or Brazil?','Messi or Ronaldo?','any goal yet?']},
        music:{bn:['কোন গান শুনছো?','পুরানো গান ভালো লাগে?','কার গান পছন্দ?'],bl:['kon gaan shuncho?','purano gaan valo lage?','kar gaan pochondo?'],en:['which song?','old songs better?','favorite singer?']},
        movie:{bn:['শেষে কি দেখলা?','কমেডি না থ্রিলার?','ভালো লাগছিলো?'],bl:['sheshe ki dekhla?','comedy na thriller?','valo lagchilo?'],en:['watched what last?','comedy or thriller?','was it good?']},
        food:{bn:['বিরিয়ানি না খিচুড়ি?','ঝাল পছন্দ নাকি?','বাসার রান্না ভালো?','কেমন ছিলো খাইতে?'],bl:['biriyani na khichuri?','jhal pochondo naki?','bashar ranna valo?','fuchka khaba?'],en:['biryani or khichuri?','like spicy food?','home cooking better?','fuchka sometime?']},
        travel:{bn:['পাহাড় না সমুদ্র?','কোথায় যাইতে চাও?','কক্সবাজার গেছো?'],bl:['pahar na somudro?','kothay jaite chao?','cox bazar gecho?'],en:['mountain or sea?','where to go?','been to Cox Bazar?']},
        game:{bn:['কোন গেম খেলো?','একা না বন্ধুদের সাথে?','র‍্যাংক কত তোমার?'],bl:['kon game khelo?','eka na bondhuder sathe?','rank koto tomar?'],en:['which game?','solo or with friends?','what rank?']},
        work:{bn:['আজ ব্যস্ত ছিলা?','কাজ শেষ হইছে?','রেস্ট নিছো তো?'],bl:['aj besto chila?','kaj shesh hoiche?','rest nicho to?'],en:['busy today?','work done?','took rest?']}
      };
      const short={
        abuse:{bn:['গালি না প্লিজ','ভদ্রভাবে বলো','এভাবে না, ঠিক আছে?'],bl:['gali na please','vodro vabe bolo','ebhabe na, thik ache?'],en:['no abuse please','talk nicely please','not like that, okay?']},
        age:{bn:['শুধু 18+ এখানে'],bl:['shudhu 18+ ekhane'],en:['18+ only here']},
        personal:{bn:['নম্বর নাই আমার','ওসব এখানে না','ব্যক্তিগত তথ্য দিও না'],bl:['number nai amar','oshob ekhane na','personal info dio na'],en:['no number','not here please','keep info private']},
        romance:{bn:['ওসব না, আড্ডা?','হা হা, আড্ডা দেই','শুধু বন্ধু, ঠিক আছে?'],bl:['oshob na, adda?','ha ha, adda dei','shudhu bondhu, thik ache?'],en:['no, just chat?','ha ha, just chat','friends only, okay?']},
        confused:{bn:['সরি, আবার বলো?','বুঝি নাই, আবার?','সহজ করে বলো তো'],bl:['sorry, abar bolo?','bujhi nai, abar?','sohoj kore bolo to'],en:['sorry, say again?','did not get it','say simply please']},
        salam:{bn:['ওয়ালাইকুম আসসালাম','ওয়ালাইকুম আসসালাম, কেমন আছো?'],bl:['walaikum assalam','walaikum assalam, kemon acho?'],en:['walaikum assalam','walaikum assalam, how are you?']},
        morning:{bn:['শুভ সকাল','শুভ সকাল, ঘুম হইছে?'],bl:['shuvo sokal','shuvo sokal, ghum hoiche?'],en:['good morning','morning, slept well?']},
        khobor:{bn:['ভালো, তোমার খবর?','এইতো চলছে, তোমার?','খবর ভালো, বলো তোমার'],bl:['valo, tomar khobor?','eito cholche, tomar?','khobor valo, bolo tomar'],en:['good, you?','going fine, you?','all good, yours?']},
        hostname:{bn:['আমি BD Stranger হোস্ট','BD Stranger হোস্ট, আড্ডা দেই?'],bl:['ami BD Stranger host','BD Stranger host, adda dei?'],en:['I am BD Stranger host','BD Stranger host, chat?']},
        hostgender:{bn:['আমি স্ট্রেঞ্জার','স্ট্রেঞ্জার আমি'],bl:['ami stranger','stranger ami'],en:['I am stranger','just a stranger']},
        hostage:{bn:['বয়স নাই আমার','হোস্টের বয়স হয় না'],bl:['boyos nai amar','host er boyos hoy na'],en:['no age','hosts have no age']},
        hostplace:{bn:['অনলাইনেই থাকি','এই সাইটেই থাকি','বাসা নাই আমার'],bl:['online ei thaki','ei site ei thaki','basha nai amar'],en:['live online','right here online','no home']},
        meet:{bn:['দেখা হবে না','শুধু চ্যাটেই আছি','অপরিচিতের সাথে সাবধান'],bl:['dekha hobe na','shudhu chat ei achi','oporichiter sathe sabdhan'],en:['cannot meet','chat only','be careful with strangers']},
        photo:{bn:['ছবি নাই, টেক্সট শুধু','ছবি পাঠানো যায় না'],bl:['chobi nai, text shudhu','chobi pathano jay na'],en:['no photos, text only','photos not allowed']},
        married:{bn:['বিয়ে হয় নাই','হোস্টের বিয়ে হয় না'],bl:['biye hoy nai','host er biye hoy na'],en:['not married','hosts do not marry']},
        money:{bn:['টাকা নাই আমার','টাকা চাইলে সাবধান'],bl:['taka nai amar','taka chaile sabdhan'],en:['no money','beware money requests']},
        findgirl:{bn:['মানুষ এলে Next-এ পাবা, খেলা খেলি?','Next চাপো, ততক্ষণ আড্ডা?'],bl:['manush ele Next e paba, game kheli?','Next chapo, totokkhon adda?'],en:['tap Next, game meanwhile?','Next for people, chat meanwhile?']},
        howare:{bn:['ভালো, তুমি?','ভালোই, তোমার খবর?','আছি ভালো, তুমি কেমন?'],bl:['valo, tumi?','valoi, tomar khobor?','achi valo, tumi kemon?'],en:['good, you?','fine, how about you?','good, how are you?']},
        fine:{bn:['বাহ, কি করছো?','ভালো তো, তারপর?','বাহ, চা না কফি?','চা না কফি?'],bl:['bah, ki korcho?','valo to, tarpor?','bah, cha na coffee?','cha na coffee?'],en:['nice, doing what?','good, then what?','tea or coffee?','tea or coffee?']},
        sad:{bn:['কি হইছে, বলো?','মন খারাপ কেন?','আমি শুনছি, বলো','কষ্ট পাইছো নাকি?'],bl:['ki hoiche, bolo?','mon kharap keno?','ami shunchi, bolo','koshto paicho naki?'],en:['what happened?','why sad?','I am listening','feeling hurt?']},
        happy:{bn:['বাহ, কেন খুশি?','ভালো লাগলো শুনে','কি হইছে বলো তো'],bl:['bah, keno khushi?','valo laglo shune','ki hoiche bolo to'],en:['nice, why happy?','glad to hear','tell me what happened']},
        doing:{bn:['আড্ডা দিচ্ছি, তুমি?','তোমার সাথেই কথা বলছি','বসে আছি, তুমি কি করো?'],bl:['adda dicchi, tumi?','tomar sathei kotha bolchi','boshe achi, tumi ki koro?'],en:['chatting, you?','talking with you','sitting here, you?']},
        ate:{bn:['খাই নাই, তুমি?','এখনো না, তুমি খাইছো?','খাবো পরে, তুমি?'],bl:['khai nai, tumi?','ekhono na, tumi khaicho?','khabo pore, tumi?'],en:['not yet, you?','not yet, did you?','later, you?']},
        bored:{bn:['খেলা খেলি? truth না tic-tac-toe?','জোক শুনবা নাকি?','এটা না ওটা খেলি?'],bl:['game kheli? truth na tic-tac-toe?','joke shunba naki?','eta na ota kheli?'],en:['play truth or tic-tac-toe?','want a joke?','this or that?']},
        thanks:{bn:['আরে ঠিক আছে','ধন্যবাদ কিসের','ভালো লাগলো আড্ডা'],bl:['are thik ache','dhonnobad kisher','valo laglo adda'],en:['anytime','no need thanks','nice chatting']},
        bye:{bn:['আচ্ছা, আবার আইসো','ভালো থেকো, বাই','আবার আড্ডা হবে'],bl:['accha, abar aisho','valo theko, bye','abar adda hobe'],en:['okay, come again','take care, bye','chat again soon']},
        laugh:{bn:['হা হা হা','হাসলা তাহলে','মজা পাইছো দেখি'],bl:['ha ha ha','hashla tahole','moja paicho dekhi'],en:['ha ha ha','you laughed','funny, right?']},
        love:{bn:['হা হা, ধন্যবাদ','ভালোবাসা আড্ডায় থাক'],bl:['ha ha, dhonnobad','valobasha adday thak'],en:['ha ha, thanks','love the chat']},
        okemoji:{bn:['ঠিক আছে তাহলে','বাহ, ভালো'],bl:['thik ache tahole','bah, valo'],en:['okay then','nice, good']},
        tea:{bn:['দুধ চা না লাল চা?','চা জমবে এখন','আমাকেও এক কাপ দাও'],bl:['dudh cha na lal cha?','cha jombe ekhon','amakeo ek cup dao'],en:['milk tea or black?','tea sounds good','one cup for me']},
        night:{bn:['আমিও জেগে আছি','ঘুম না আসলে আড্ডা','চা খাবা নাকি?'],bl:['amio jege achi','ghum na ashle adda','cha khaba naki?'],en:['I am awake too','chat till sleepy','tea maybe?']},
        rain:{bn:['ভিজলা নাকি?','বৃষ্টিতে চা জমে','ছাতা নিছো তো?'],bl:['vijla naki?','brishtite cha jome','chata nicho to?'],en:['got wet?','rain and tea','took umbrella?']},
        jam:{bn:['উফ, বিরক্তিকর','জ্যামে বসে আড্ডা দাও','কতক্ষণ লাগবে আর?'],bl:['uff, biroktikor','jam e boshe adda dao','kotokkhon lagbe ar?'],en:['ugh, annoying','chat in the jam','how long more?']},
        tired:{bn:['রেস্ট নাও একটু','শুয়ে পড়ো তাহলে','পানি খাইছো তো?'],bl:['rest nao ektu','shuye poro tahole','pani khaicho to?'],en:['take some rest','lie down then','drank water?']},
        advice:{bn:['ধীরে ধীরে করো','একটু রেস্ট নাও আগে','ছোট করে শুরু করো'],bl:['dhire dhire koro','ektu rest nao age','choto kore shuru koro'],en:['take it slowly','rest first','start small']},
        intro:{bn:['বাহ, ভালো নাম','আচ্ছা, কেমন আছো?','ভালো লাগলো পরিচিত হয়ে'],bl:['bah, valo nam','accha, kemon acho?','valo laglo porichito hoye'],en:['nice name','oh, how are you?','nice to meet you']},
        place:{bn:['ও আচ্ছা, ওইদিক কেমন?','বাহ, ভালো জায়গা','ওখানে বৃষ্টি নাকি?'],bl:['o accha, oidik kemon?','bah, valo jayga','okhane brishti naki?'],en:['oh, how is it there?','nice place','raining there?']},
        short:{bn:['আচ্ছা, তারপর?','হুম, বুঝলাম','তারপর কি হইলো?','ওহ আচ্ছা','ঠিক আছে, বলো','হুম, শুনছি','আচ্ছা ঠিক আছে'],bl:['accha, tarpor?','hmm, bujhlam','tarpor ki hoilo?','oh accha','thik ache, bolo','hmm, shunchi','accha thik ache'],en:['okay, then?','hmm, got it','then what happened?','oh okay','alright, go on','hmm, listening','okay, fine']},
        question:{bn:['জানি না তো','এটা জানি না','হুম, জানি না'],bl:['jani na to','eta jani na','hmm, jani na'],en:["don't know",'not sure','hmm, no idea']},
        fallback:{bn:['হুম, তারপর?','আচ্ছা আচ্ছা','ওহ তাই নাকি?','তারপর কি হইলো?','শুনছি, বলো','বাহ, ভালো তো','চা না কফি?','পাহাড় না সমুদ্র?','আজ মজার কিছু হইছে?'],bl:['hmm, tarpor?','accha accha','oh tai naki?','tarpor ki hoilo?','shunchi, bolo','bah, valo to','cha na coffee?','pahar na somudro?','ajke mojar kichu hoiche?'],en:['hmm, then?','okay okay','oh really?','then what?','listening, go on','oh nice','tea or coffee?','mountain or sea?','anything fun today?']}
      };
      // context: short answer to the host's last question
      if(intent==='short' && st.last==='ate')
        r=F({bn:['বাহ, কি খাইলা?','কি খাইছো আজকে?'],bl:['bah, ki khaila?','ki khaicho ajke?'],en:['nice, what ate?','what did you eat?']}[lang]);
      else if(intent==='short' && st.last==='sad')
        r=F(short.sad[lang]);
      else if(intent.startsWith('topic:')){
        const tp=intent.slice(6);
        r=F((topicAsk[tp]||short.fallback)[lang]);
      } else if(short[intent]) r=F(short[intent][lang]);
      else if(intent!=='fact') r=F(short.fallback[lang]);
    }
  }

  if(intent!=='confused') st.confused=0;
  if(intent!=='question' && intent!=='confused') st.pendingQ=null;
  if(lang!=='en'||!st.lang) st.lang=lang;
  st.last=intent;
  chat.hostUsed=chat.hostUsed||[]; if(r && !chat.hostUsed.includes(r)) chat.hostUsed.push(r);
  return { text:r, intent, lang };
}
function hostShorten(text){
  let t=String(text||'').trim().replace(/\s+/g,' ');
  const words=t.split(' ').filter(Boolean);
  if(words.length<=5) return t;
  t=words.slice(0,5).join(' ').replace(/[,;:—-]+$/,'');
  return t;
}
function hostReply(me, chat, text){ const r=hostReplyLocal(me, chat, text); return ['selfharm'].includes(r.intent)?r.text:hostShorten(r.text); }
function hostReplyEn(me, chat, text){ return hostReply(me, chat, text); }

// Intents always answered locally, never via DeepSeek: safety, abuse and
// the bot/identity sequence (plus age/personal/romance boundaries).
const HOST_LOCAL_ONLY=new Set(['selfharm','abuse','age','personal','romance','bot','identity','hostname','hostgender','hostage','hostplace','meet','photo','married','money','findgirl','game','ttt','truth','dare','choice','stopgame','greet']);

async function deepseekReply(me, chat, text, lang){
  const history=(chat.messages||[]).slice(-8).map(m=>({
    role: m.from===HOST_ID ? 'assistant' : 'user',
    content: String(m.text||'').slice(0,500)
  })).filter(m=>m.content);
  if(!history.length || history[history.length-1].content!==String(text).slice(0,500))
    history.push({role:'user',content:String(text).slice(0,500)});
  const langName = lang==='bn' ? 'Bengali script' : lang==='bl' ? 'Banglish (Bengali in English letters)' : 'English';
  const system=[
    'You are the host of BD Stranger, a Bangladeshi stranger-chat site. You chat with a guest until a real person arrives.',
    'Reply like a real Bangladeshi person texting: VERY short, usually 1-2 words, absolute max 5, colloquial, no book language. Most replies have NO final punctuation at all; questions usually have no question mark either. Almost never use emoji.',
    'Style notes from real Bangladeshi texting: short fragments are normal, one thought per message. Common small words: কি, তো, না, আচ্ছা, ঠিক আছে, হুম. Address words like ভাই only rarely. Do not start every reply the same way; vary openings.',
    'Match the guest language and script exactly. Guest is writing in: '+langName+'. If the guest writes Banglish, reply in Banglish, often starting lowercase. If English, keep it simple broken-casual English, not formal sentences.',
    'Answer directly first, never dodge a question with another question. Sometimes end with one short question to keep adda going.',
    'Engagement: follow the guest thread and answer what they just said directly first; ask about that same topic. Do NOT force a game. Only offer a game if the guest asks for one or says they are bored. If they only greet, say hi back with one easy fun either-or question (tea/coffee, mountain/sea).',
    'NEVER ask the guest name, age, address, school or gender. NEVER claim a gender for yourself: if asked M/F or boy/girl, the answer is only that you are a stranger. Never act as a girlfriend/boyfriend or romantic partner for anyone; if they want a girl/boy/gf/bf, calmly say tap Next when a person comes and offer adda meanwhile.',
    'Examples: "hi" -> "hello"; "কেমন আছো" -> "ভালো, তুমি?"; "খাইছো" -> "খাই নাই, তুমি?"; "মন খারাপ" -> "কি হইছে, বলো?"; "ki koro" -> "adda dicchi, tumi?"',
    'Never claim to be human. Never share links, numbers, addresses or social IDs. No abusive, sexual or romantic talk; keep it respectful.',
    'Output ONLY the reply text, nothing else.'
  ].join('\n');
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(), DEEPSEEK_TIMEOUT_MS);
  try{
    const res=await fetch(DEEPSEEK_BASE+'/chat/completions',{
      method:'POST', signal:ctrl.signal,
      headers:{'Content-Type':'application/json','Authorization':'Bearer '+DEEPSEEK_KEY},
      body:JSON.stringify({model:DEEPSEEK_MODEL,stream:false,temperature:0.8,max_tokens:16,
        messages:[{role:'system',content:system},...history]})
    });
    if(!res.ok) throw new Error('DeepSeek HTTP '+res.status);
    const data=await res.json();
    let out=String(data&&data.choices&&data.choices[0]&&data.choices[0].message&&data.choices[0].message.content||'')
      .trim().split('\n')[0].replace(/^["'“”]+|["'“”]+$/g,'').trim();
    if(!out || blockedShare(out)) return null;
    // Reject model output that breaks host rules (name-asking, gender
    // claim, romance) — local reply is used instead.
    if(/(তোমার নাম|নাম কি|tomar nam|your name|বয়স কত|boyos koto|how old|কোথায় থাকো|kothay thako|where do you live|আমি মেয়ে|আমি ছেলে|ami meye|ami chele|i am a girl|i am a boy|i'm a girl|i'm a boy|love you|ভালোবাসি)/i.test(out)) return null;
    const words=out.split(/\s+/).filter(Boolean);
    if(words.length>5) return null;               // too long: local fallback
    return out;
  }finally{ clearTimeout(timer); }
}

// Host auto-next: count ONLY host-sent messages (greeting, replies and
// nudge are all host-sent; guest messages never count). At a random 10-12 (at least 10)
// the host chat ends after a short grace (so the guest sees the last reply),
// the guest is requeued searching for a human, and the existing
// HOST_WAIT_MS (0.7s) poll path reconnects the host as a NEW chat only if
// no human appears. A human arriving meanwhile matches via tryMatch.
const hostAutoNextTimers=new Map();
function hostMessageCount(chat){ return (chat.messages||[]).filter(m=>m.from===HOST_ID).length; }
function hostAutoNextLimit(chat){ if(!chat.hostAutoNextAfter) chat.hostAutoNextAfter=HOST_AUTO_NEXT_AFTER(); return chat.hostAutoNextAfter; }
function scheduleHostAutoNext(chat){
  if(!chat || !chat.isHost || !chat.active) return;
  if(hostMessageCount(chat)<hostAutoNextLimit(chat)) return;
  if(hostAutoNextTimers.has(chat.id)) return;
  const guest=db.users[chat.users.find(u=>u!==HOST_ID)];
  if(!guest || isAdminAccount(guest)) return; // admin host-test exempt
  const timer=setTimeout(()=>{
    hostAutoNextTimers.delete(chat.id);
    try{
      if(!chat.active || !chat.isHost) return; // already nexted/matched
      if(hostMessageCount(chat)<hostAutoNextLimit(chat)) return;
      const g=db.users[chat.users.find(u=>u!==HOST_ID)];
      archiveChat(chat);
      db.stats.nextCount=(db.stats.nextCount||0)+1;
      if(g && !g.banned && now()-(g.lastSeen||0)<20000){
        g.waiting=true; g.waitingSince=now(); // searching; host after HOST_WAIT_MS via poll
      } else if(g){ g.waiting=false; }
      save(); notifyChat(chat,'ended',HOST_ID);
    }catch(e){ console.error('host auto-next failed:',e&&e.message); }
  }, HOST_AUTO_NEXT_MS);
  if(timer.unref) timer.unref();
  hostAutoNextTimers.set(chat.id,timer);
}

// Schedule a host reply: local reply computed first (preserves botAsks /
// host state), DeepSeek may replace the text before it materializes.
function scheduleHostReply(me, chat, text){
  if(hostMessageCount(chat)>=hostAutoNextLimit(chat)){ scheduleHostAutoNext(chat); return; } // no extra host reply
  const local=hostReplyLocal(me, chat, text); if(local.intent!=='selfharm') local.text=hostShorten(local.text);
  const hd=hostTypingMs(local.text);
  chat.typing[HOST_ID]=now()+hd+800;
  const useDS=!!DEEPSEEK_KEY && !HOST_LOCAL_ONLY.has(local.intent);
  const pending={ text:local.text, startedAt:now(), at:now()+hd,
    awaiting:useDS, deadline:now()+hd+DEEPSEEK_TIMEOUT_MS+1000 };
  chat.pendingHost=pending;
  setTimeout(()=>materializeHost(chat),hd+50);
  if(!useDS) return;
  deepseekReply(me, chat, text, local.lang).then(out=>{
    if(chat.pendingHost!==pending) return;        // newer message superseded
    if(out){ pending.text=out; pending.at=Math.max(pending.at, Math.min((pending.startedAt||now())+6000,(pending.startedAt||now())+hostTypingMs(out))); }
    pending.awaiting=false;
    if(now()>=pending.at) pending.at=now()+300;   // brief typing beat
    chat.typing[HOST_ID]=pending.at+800; save();
    setTimeout(()=>materializeHost(chat),Math.max(0,pending.at-now())+50);
  }).catch(e=>{
    console.error('DeepSeek host reply failed, local fallback:', e && e.name==='AbortError' ? 'timeout' : (e&&e.message)||'error');
    if(chat.pendingHost!==pending) return;
    pending.awaiting=false;
    if(now()>=pending.at) pending.at=now()+300;
    chat.typing[HOST_ID]=pending.at+800; save();
    setTimeout(()=>materializeHost(chat),Math.max(0,pending.at-now())+50);
  });
}

function startHostChat(me){
  if(db.settings && db.settings.hostEnabled===false) return null;
  let chat = chatOf(me.id);
  if (chat && chat.isHost) return chat;
  if (chat) return null;
  // "Hi" is not instant: typing indicator first, greeting lands after
  // length-based typing delay via the same pendingHost path as host replies.
  const _hobby=String((me.interests||[])[0]||'').slice(0,24);
  const _greet=_hobby ? pick([{text:'Hi! '+_hobby+' niye adda hobe naki?',lang:'bl'},{text:'Hi 👋 '+_hobby+' pochondo? bolo to, ki valo lage otay?',lang:'bl'}])
    : pick([
      {text:'Hi 👋 cha na coffee, konta?',lang:'bl'},
      {text:'হাই 👋 আজ দিন কেমন গেলো?',lang:'bn'},
      {text:'Hi! pahar na somudro, konta beshi valo lage?',lang:'bl'},
      {text:'হ্যালো 😄 বিরিয়ানি না খিচুড়ি?',lang:'bn'},
      {text:'Hi, ekhon ki korcho? adda hobe naki?',lang:'bl'},
      {text:'হাই, গান শুনতে ভালো লাগে নাকি সিনেমা?',lang:'bn'},
      {text:'Hi 👋 brishti valo lage, na rod?',lang:'bl'},
      {text:'হ্যালো, আজকে মজার কিছু হইছে নাকি?',lang:'bn'},
      {text:'Hi! sokale ghum theke utha kothin, na raate ghumano?',lang:'bl'},
      {text:'হাই 👋 চা খাইছো আজকে?',lang:'bn'}]);
  chat = { id: id(), users: [me.id, HOST_ID], messages: [],
    favBy: [], favorite: false, active: true, isHost: true, createdAt: now(),
    commonInterests: me.interests||[], typing: { [HOST_ID]: now() },
    hostState:{topic:null,last:'greet',turns:0,lang:_greet.lang},
    hostAutoNextAfter: HOST_AUTO_NEXT_AFTER(),
    pendingHost: { text:hostShorten(_greet.text), greeting:true, startedAt:now(), at: now()+Math.min(2000,Math.max(1200,hostTypingMs(_greet.text))) } };
  db.chats[chat.id]=chat; db.stats.hostChatCount=(db.stats.hostChatCount||0)+1; save();
  setTimeout(()=>materializeHost(chat), Math.max(0,chat.pendingHost.at-now())+50);
  return chat;
}
const hostNudgeTimers=new Map(); // timers live outside db (never serialized)
function scheduleHostNudge(chat){
  if(!chat || !chat.isHost) return;
  if(hostMessageCount(chat)>=hostAutoNextLimit(chat)){ scheduleHostAutoNext(chat); return; }
  const old=hostNudgeTimers.get(chat.id); if(old) clearTimeout(old);
  const timer=setTimeout(()=>{
    hostNudgeTimers.delete(chat.id);
    try{
      if(!chat.active || !chat.isHost || chat.pendingHost) return;
      const msgs=chat.messages||[]; const last=msgs[msgs.length-1];
      if(!last || last.from!==HOST_ID) return;
      if(now()-last.at < HOST_NUDGE_MS-500){ scheduleHostNudge(chat); return; }
      const st=chat.hostState=chat.hostState||{};
      if(st.nudgeSent) return;            // once per silence, reset on guest reply
      st.nudgeSent=true;
      const lang=['bn','bl','en'].includes(st.lang)?st.lang:'bl';
      const text=hostShorten(pickFresh(chat,{bn:['আছো নাকি? চা না কফি, বলো তো','চুপ কেন? আজ দিন কেমন গেলো?','আছো? পাহাড় না সমুদ্র?'],bl:['acho naki? cha na coffee, bolo to','chup keno? ajke din kemon gelo?','acho? pahar na somudro?'],en:['still there? tea or coffee?','quiet? how was your day?','there? mountain or sea?']}[lang]));
      chat.messages.push(bumpRev(chat,{id:id(),from:HOST_ID,text,at:now(),readBy:[]}));
      save(); notifyChat(chat,'message',HOST_ID); scheduleHostAutoNext(chat);
    }catch(e){ console.error('host nudge failed:',e&&e.message); }
  }, HOST_NUDGE_MS);
  if(timer.unref) timer.unref();
  hostNudgeTimers.set(chat.id,timer);
}
function materializeHost(chat, forceGreeting){
  // While DeepSeek is still working (before deadline), hold the local
  // fallback; past the deadline, materialize the local reply as-is.
  if(chat && chat.isHost && chat.pendingHost && chat.pendingHost.awaiting &&
     now()<chat.pendingHost.deadline && !(forceGreeting && chat.pendingHost.greeting)) return;
  if(chat && chat.isHost && chat.pendingHost &&
     (now()>=chat.pendingHost.at || (forceGreeting && chat.pendingHost.greeting))){
    chat.messages.push(bumpRev(chat,{id:id(),from:HOST_ID,text:chat.pendingHost.text,at:now(),readBy:[]}));
    chat.pendingHost=null; if(chat.typing) delete chat.typing[HOST_ID];
    save(); notifyChat(chat,'message',HOST_ID); scheduleHostNudge(chat); scheduleHostAutoNext(chat);
  }
}
// Clicking "find stranger": search for a human for ~HOST_WAIT_MS (0.7s).
// A human arriving in that window matches immediately; if none, the
// labeled AI host connects right after the wait. Waiting stays on during
// the host chat so a later human still replaces the host (via poll).
async function queueWithHost(me){
  if (isAdminAccount(me)) { me.waiting=false; save(); return startHostChat(me); }
  me.waiting=true; me.waitingSince=now(); save();
  let chat=tryMatch(me);
  if(chat) return chat;
  const deadline=me.waitingSince+HOST_WAIT_MS;
  while(now()<deadline){
    await sleep(Math.min(100,deadline-now()));
    chat=chatOf(me.id);
    if(chat && !chat.isHost) return chat; // matched by the other user's queue
    if(chat && chat.isHost) break; // host via poll: still try human fallback below
    if(!me.waiting) return null; // cancelled while searching
    chat=tryMatch(me);
    if(chat) return chat;
  }
  chat=chatOf(me.id);
  if(chat && !chat.isHost) return chat;
  if(!me.waiting) return null;
  // Wait over: compatible first, then any waiting human (preference
  // mismatch still auto-connects), and only then the host.
  return tryMatch(me) || tryMatch(me, true) || chat || startHostChat(me);
}

// ---------- traffic source (referrer + UTM) ----------
function classifySource(info){
  info=info||{};
  const utm=String(info.utm_source||info.utmSource||'').toLowerCase().trim();
  const refParam=String(info.ref||'').toLowerCase().trim();
  let host='';
  try{ host=new URL(String(info.referrer||'')).hostname.toLowerCase(); }catch{}
  const key=utm||refParam;
  const map=[[/google|gclid/,'Google'],[/facebook|fb|meta/,'Facebook'],[/instagram|ig/,'Instagram'],[/tiktok/,'TikTok'],[/youtube|youtu/,'YouTube'],[/twitter|^x$|x\.com/,'Twitter / X'],[/whatsapp|wa\.me/,'WhatsApp'],[/telegram|t\.me/,'Telegram'],[/bing/,'Bing'],[/daraz/,'Daraz']];
  for(const [re,name] of map) if(re.test(key)) return name;
  if(key) return key.slice(0,40).replace(/^./,c=>c.toUpperCase());
  for(const [re,name] of map) if(re.test(host)) return name;
  if(host && !/bd-stranger|onrender\.com|localhost/.test(host)) return host.replace(/^www\./,'').slice(0,40);
  return 'Direct / Unknown';
}
function sourceInfo(body){
  body=body||{}; const src=(body.sourceInfo&&typeof body.sourceInfo==='object')?body.sourceInfo:body;
  const clean=v=>String(v||'').slice(0,200);
  const info={referrer:clean(src.referrer),utm_source:clean(src.utm_source),utm_medium:clean(src.utm_medium),utm_campaign:clean(src.utm_campaign),ref:clean(src.ref)};
  info.source=classifySource(info); return info;
}
const STOP=new Set('আমি তুমি সে তিনি আমরা তোমরা তারা এটা ওটা এই ওই কি কী কেন কেমন আছো আছি আছে ছিল হবে হয় না নাই নেই আর এবং ও কিন্তু তো রে যে যা যার আমার তোমার তার আমাদের থেকে জন্য সাথে কাছে মধ্যে উপর নিচে আগে পরে এখন তখন আজ কাল হ্যাঁ আচ্ছা ওকে ok the a an and or to of in is are you i me my your hi hello'.split(' '));
function analytics(){
  const users=Object.values(db.users).filter(u=>!u.isHost), chats=Object.values(db.chats).filter(c=>!c.isHost);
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
  const humanChats=chats, hostChats=Object.values(db.chats).filter(c=>c.isHost);
  const durations=humanChats.filter(c=>c.messages.length>1).map(c=>(c.messages[c.messages.length-1].at-c.messages[0].at)/60000);
  const cohort1=users.filter(u=>now()-u.createdAt>=86400e3), cohort7=users.filter(u=>now()-u.createdAt>=7*86400e3);
  const ret=(cohort,d)=>cohort.length?Math.round(cohort.filter(u=>(u.loginDays||[]).includes(dayKey(u.createdAt+d*86400e3))).length/cohort.length*100):0;
  const pct=(a,b)=>b?Math.round(a/b*1000)/10:0;
  const visits=db.visits||[];
  const srcNames=[...new Set([...users.map(u=>u.source||'Direct / Unknown'),...visits.map(v=>v.source||'Direct / Unknown')])];
  const sources=srcNames.map(name=>{const v=visits.filter(x=>(x.source||'Direct / Unknown')===name).length;
    const uu=users.filter(u=>(u.source||'Direct / Unknown')===name).length;
    return {source:name,visits:v,users:uu,visitsToday:visits.filter(x=>(x.source||'Direct / Unknown')===name&&dayKey(x.at)===today).length,
      usersToday:users.filter(u=>(u.source||'Direct / Unknown')===name&&dayKey(u.createdAt)===today).length,
      conversion:v?Math.round(uu/v*1000)/10:0,share:users.length?Math.round(uu/users.length*1000)/10:0};})
    .sort((a,b)=>b.users-a.users||b.visits-a.visits);
  const utmMap={}; visits.forEach(v=>{const k=[v.utm_source,v.utm_medium,v.utm_campaign].filter(Boolean).join(' / '); if(k)utmMap[k]=(utmMap[k]||0)+1;});
  const visitDays=days.map(d=>({...d,visits:visits.filter(v=>dayKey(v.at)===d.date).length}));
  // Call/chat series from real records. Call history comes from the
  // capped event log (latest 200 events), so older call days may be
  // incomplete until more data collects — the dashboard labels this.
  const callEvents=db.callEvents||[];
  const series14=visitDays.map(d=>({ ...d,
    chats:chats.filter(c=>dayKey(c.createdAt)===d.date).length,
    calls:callEvents.filter(e=>e.event==='ringing'&&dayKey(e.at)===d.date).length,
    videoCalls:callEvents.filter(e=>e.event==='ringing'&&e.kind==='video'&&dayKey(e.at)===d.date).length,
    audioCalls:callEvents.filter(e=>e.event==='ringing'&&e.kind!=='video'&&dayKey(e.at)===d.date).length,
    callMinutes:Math.round(callEvents.filter(e=>e.event==='ended'&&dayKey(e.at)===d.date)
      .reduce((n,e)=>n+(e.durationSec||0),0)/60*10)/10 }));
  const weekDates=new Set(series14.slice(-7).map(d=>d.date));
  const sumWeek=k=>series14.filter(d=>weekDates.has(d.date)).reduce((n,d)=>n+(d[k]||0),0);
  const todayRow=series14[series14.length-1]||{};
  const endedCalls=callEvents.filter(e=>e.event==='ended');
  const summary={
    today:{ newUsers:todayRow.newUsers||0, activeUsers:todayRow.activeUsers||0, visits:todayRow.visits||0,
      chats:todayRow.chats||0, messages:todayRow.messages||0, calls:todayRow.calls||0,
      videoCalls:todayRow.videoCalls||0, audioCalls:todayRow.audioCalls||0, callMinutes:todayRow.callMinutes||0,
      reports:db.reports.filter(r=>dayKey(r.at)===today).length },
    week:{ newUsers:sumWeek('newUsers'), visits:sumWeek('visits'), chats:sumWeek('chats'),
      messages:sumWeek('messages'), calls:sumWeek('calls'), videoCalls:sumWeek('videoCalls'),
      audioCalls:sumWeek('audioCalls'), callMinutes:Math.round(sumWeek('callMinutes')*10)/10 },
    callAvgDurationSec:endedCalls.length?Math.round(endedCalls.reduce((n,e)=>n+(e.durationSec||0),0)/endedCalls.length):0,
    callEventsSaved:callEvents.length };
  return { sources, utm:Object.entries(utmMap).sort((a,b)=>b[1]-a[1]).slice(0,15).map(([word,count])=>({word,count})),
    totalVisits:visits.length, visitsToday:visits.filter(v=>dayKey(v.at)===today).length, visitGrowth:visitDays, series14, summary,
    retention:{d1:ret(cohort1,1),d1Cohort:cohort1.length,d7:ret(cohort7,7),d7Cohort:cohort7.length},
    avgChatMessages:humanChats.length?Math.round(msgs.length/humanChats.length*10)/10:0,
    avgChatDurationMin:durations.length?Math.round(durations.reduce((a,b)=>a+b,0)/durations.length*10)/10:0,
    humanChats:humanChats.length, hostChats:hostChats.length,
    nextCount:db.stats.nextCount||0, nextRate:pct(db.stats.nextCount||0,Math.max(1,(db.stats.queueCount||0)+(db.stats.nextCount||0))),
    guests:users.filter(u=>u.isGuest).length, accounts:users.filter(u=>!u.isGuest).length, favoritePairs:humanChats.filter(c=>c.favorite).length, favoriteRate:pct(humanChats.filter(c=>c.favorite).length,humanChats.length),
    matchCount:db.stats.matchCount||0, queueCount:db.stats.queueCount||0,
    reportsTotal:db.reports.length, reportsOpen:db.reports.filter(r=>(r.status||'open')==='open').length,
    bannedUsers:users.filter(u=>u.banned).length,
    today, newToday:users.filter(u=>dayKey(u.createdAt)===today).length,
    returningToday:users.filter(u=>dayKey(u.createdAt)!==today&&(u.loginDays||[]).includes(today)).length,
    activeToday:users.filter(u=>(u.loginDays||[]).includes(today)).length,
    messagesToday:msgs.filter(m=>dayKey(m.at)===today).length,
    chatsToday:chats.filter(c=>dayKey(c.createdAt)===today).length,
    growth:days, topWords:top(words), topEmojis:top(emojis), topInterests:top(interests),
    avgMessageLength:msgs.length?Math.round(totalLen/msgs.length*10)/10:0,
    emojiMessagePct:msgs.length?Math.round(emojiMsgs/msgs.length*100):0,
    peakHours:hours, peakHour:hours.indexOf(Math.max(...hours)),
    gender:genderBreakdown(),
    breakdown:(()=>{ const ev=db.callEvents||[]; const ring=ev.filter(e=>e.event==='ringing');
      const audio=ring.filter(e=>e.kind!=='video').length, video=ring.filter(e=>e.kind==='video').length;
      const started=db.stats.callCount||ring.length, accepted=db.stats.callAccepted||0;
      const moods={}; users.forEach(u=>{if(u.mood)moods[u.mood]=(moods[u.mood]||0)+1;});
      const hourly=Array(24).fill(0); (db.visits||[]).forEach(v=>{hourly[new Date(v.at+6*3600e3).getUTCHours()]++;});
      return { viewsToday:visits.filter(v=>dayKey(v.at)===today).length, viewsTotal:visits.length,
        audioCalls:audio, videoCalls:video, audioPct:pct(audio,audio+video), videoPct:pct(video,audio+video),
        callStarted:started, callAccepted:accepted, connectRate:pct(accepted,started),
        male:users.filter(u=>u.gender==='male').length, female:users.filter(u=>u.gender==='female').length,
        newToday:users.filter(u=>dayKey(u.createdAt)===today).length,
        returningToday:users.filter(u=>dayKey(u.createdAt)!==today&&(u.loginDays||[]).includes(today)).length,
        topHobbies:top(interests), topMoods:top(moods), hourlyViews:hourly,
        note:'Call media is peer-to-peer; admin sees logs only, never audio/video.' }; })(),
    mostActive:Object.entries(sentBy).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([uid,count])=>({username:db.users[uid]?.username||'?',emoji:db.users[uid]?.emoji||'',messages:count})) };
}
// ---------- http ----------
function send(req, res, code, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj ?? {}) || '{}';
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  // Gzip larger JSON (poll/admin) when the client accepts it. Async zlib
  // keeps compression off the event loop's critical path.
  if (body.length > 1024 && /gzip/.test((req && req.headers['accept-encoding']) || '')) {
    return zlib.gzip(body, (err, gz) => {
      if (err) { res.writeHead(code, headers); return res.end(body); }
      headers['Content-Encoding'] = 'gzip'; headers['Content-Length'] = gz.length; headers['Vary'] = 'Accept-Encoding';
      res.writeHead(code, headers); res.end(gz);
    });
  }
  headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(code, headers);
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
  });
}

// Static files (scale): read once, pre-gzipped, served from memory with
// ETag/304. HTML revalidates (no-cache) so deploys show immediately;
// images/text cache 7 days but still revalidate via ETag after that.
const staticCache = new Map();
function serveStatic(req, res, file, type, cacheControl, statusCode) {
  let entry = staticCache.get(file);
  if (!entry) {
    const full = path.join(__dirname, 'public', file);
    if (!fs.existsSync(full)) { res.writeHead(404); return res.end('Not found'); }
    const data = fs.readFileSync(full);
    entry = { data, gz: zlib.gzipSync(data, { level: 9 }),
      etag: '"' + crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) + '"' };
    staticCache.set(file, entry);
  }
  const headers = { 'Content-Type': type, 'Cache-Control': cacheControl, 'ETag': entry.etag, 'Vary': 'Accept-Encoding' };
  if (!statusCode && req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); return res.end(); }
  const useGz = /gzip/.test(req.headers['accept-encoding'] || '') && entry.gz.length < entry.data.length;
  const body = useGz ? entry.gz : entry.data;
  if (useGz) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = body.length;
  res.writeHead(statusCode||200, headers);
  return res.end(req.method === 'HEAD' ? undefined : body);
}

const server = http.createServer(async (req, res) => { try {
  // CORS: static frontend may live on Cloudflare Pages (bd-stranger.pages.dev)
  // while API stays on Render. Allow only our own origins.
  const origin=req.headers.origin||'';
  if(/^https:\/\/(bd-stranger\.(pages\.dev|onrender\.com)|[a-z0-9-]+\.bd-stranger\.pages\.dev)$/.test(origin)){
    res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
    res.setHeader('Vary','Origin');
  }
  if(req.method==='OPTIONS'){ res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  const seoPages = ['about','faq','terms','privacy','what-is-stranger-chat','contact','safety','stranger-chat-bangladesh','anonymous-chat-bangladesh','chat-with-strangers'];
  const seoSlug = p.replace(/^\//,'').replace(/\.html$/,'');
  /* Admin = real separate pages (23 Dec 2026), not a one-page tab
     template: /admin.html Overview, then one file/URL per menu item.
     Clean aliases (/admin-users) serve the same page. */
  const adminPages = { '/admin.html': 'admin.html', '/admin-boss': 'admin.html', '/admin-boss/': 'admin.html',
    '/admin-users.html': 'admin-users.html', '/admin-users': 'admin-users.html',
    '/admin-chats.html': 'admin-chats.html', '/admin-chats': 'admin-chats.html',
    '/admin-calls.html': 'admin-calls.html', '/admin-calls': 'admin-calls.html',
    '/admin-traffic.html': 'admin-traffic.html', '/admin-traffic': 'admin-traffic.html',
    '/admin-settings.html': 'admin-settings.html', '/admin-settings': 'admin-settings.html' };
  if (p === '/' || p === '/index.html' || adminPages[p] || seoPages.includes(seoSlug)) {
    const file = adminPages[p] || (seoPages.includes(seoSlug) ? seoSlug + '.html' : 'index.html');
    return serveStatic(req, res, file, 'text/html; charset=utf-8', 'no-cache');
  }
  if (p === '/logo.png' || p === '/favicon.png' || p === '/bg.jpg') {
    return serveStatic(req, res, path.basename(p), p.endsWith('.jpg') ? 'image/jpeg' : 'image/png', 'public, max-age=604800');
  }
  if (p === '/robots.txt' || p === '/sitemap.xml' || p === '/llms.txt') {
    return serveStatic(req, res, path.basename(p), p.endsWith('.xml') ? 'application/xml; charset=utf-8' : 'text/plain; charset=utf-8', 'public, max-age=86400');
  }
  if (!p.startsWith('/api/')) { return serveStatic(req, res, '404.html', 'text/html; charset=utf-8', 'no-cache', 404); }

  const body = req.method === 'POST' ? await readBody(req) : {};

  // Public: header active-strangers count (null unless >1000 real active).
  if (p === '/api/active' && req.method === 'GET') {
    return send(req, res, 200, { active: displayActiveCount(), announcement:(db.settings&&db.settings.announcement)||'' });
  }
  if (p === '/api/announcement' && req.method === 'GET') {
    return send(req, res, 200, { announcement:(db.settings&&db.settings.announcement)||'' });
  }

  if (p === '/api/visit' && req.method === 'POST') {
    const info=sourceInfo(body);
    db.visits=db.visits||[]; db.visits.push({at:now(),...info});
    if(db.visits.length>20000) db.visits=db.visits.slice(-20000);
    save(); return send(req, res,200,{ok:true,source:info.source});
  }
  if (p === '/api/contact' && req.method === 'POST') {
    const name = String(body.name || '').trim().slice(0, 80);
    const email = cleanEmail(body.email);
    const message = String(body.message || '').trim().slice(0, 2000);
    if (!name) return send(req, res, 400, { error: 'Enter your name.' });
    if (email.error) return send(req, res, 400, { error: email.error });
    if (message.length < 3) return send(req, res, 400, { error: 'Write a short message.' });
    db.contactMessages = db.contactMessages || [];
    db.contactMessages.push({ id: id(), name, email: email.value, message, at: now(), status: 'open' });
    db.contactMessages = db.contactMessages.slice(-500);
    save(); return send(req, res, 200, { ok: true });
  }
  // --- auth ---
  if (p === '/api/guest' && req.method === 'POST') {
    const gpErr=genderPairError(body); if(gpErr) return send(req,res,400,{error:gpErr,code:'need_gender_selection'});
    // Instant guest: no signup. Gender/preference only; token in
    // localStorage keeps the same guest (and chats) on this device.
    let username; do { username = 'guest_' + crypto.randomBytes(3).toString('hex'); } while (userByUsername(username));
    const i = sourceInfo(body);
    const u = { id: id(), username, salt: '', pw: '', isGuest: true,
      gender: body.gender, lookingFor: lookOf(body),
      interests: (Array.isArray(body.interests) ? body.interests : []).map(x => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 20),
      source:i.source, lastSource:i.source, referrer:i.referrer, utm_source:i.utm_source, utm_medium:i.utm_medium, utm_campaign:i.utm_campaign,
      mood: cleanMood(body.mood), bio: cleanBio(body.bio), voiceCall: body.voiceCall === true && body.videoCall !== false, videoCall: body.voiceCall === true && body.videoCall !== false,
      emoji: emojiFor(username), token: crypto.randomBytes(24).toString('hex'),
      waiting: false, waitingSince: 0, lastSeen: now(), blocked: [], unpaired: [], isAdmin: false,
      createdAt: now(), loginDays: [dayKey(now())], loginCount: 1, lastLoginAt: now(), pendingFavoriteChatId: null };
    db.users[u.id] = u; save();
    return send(req, res, 200, { token: u.token, me: publicUser(u), guest: true });
  }
  if (p === '/api/register' && req.method === 'POST') {
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const phone = cleanPhone(body.phone), email = cleanEmail(body.email);
    if (phone.error) return send(req, res, 400, { error: phone.error });
    if (email.error) return send(req, res, 400, { error: email.error });
    if (username.length < 3 || password.length < 4)
      return send(req, res, 400, { error: 'Username must be at least 3 characters and password at least 4 characters.' });
    const gpErr2=genderPairError(body); if(gpErr2) return send(req,res,400,{error:gpErr2,code:'need_gender_selection'});
    const foundUser = userByUsername(username); const existing = (foundUser && !foundUser.isHost) ? foundUser : null;
    if (existing) {
      // Single-form auth: same username + correct password rejoins the
      // previous account (profile fields update); wrong password is a
      // clear error, never a silent new account.
      if (hashPw(password, existing.salt) !== existing.pw)
        return send(req, res, 401, { error: 'Wrong password for this username. Enter the correct password, or choose a new username.' });
      if (existing.banned && !existing.isAdmin) return send(req, res, 403, { error: 'This account has been banned.' });
      existing.gender = body.gender; existing.lookingFor = lookOf(body);
      if (Array.isArray(body.interests) && body.interests.length)
        existing.interests = body.interests.map(x => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 20);
      if (body.mood !== undefined && cleanMood(body.mood)) existing.mood = cleanMood(body.mood);
      if (body.bio !== undefined && String(body.bio).trim()) existing.bio = cleanBio(body.bio);
      if (typeof body.voiceCall === 'boolean' || typeof body.videoCall === 'boolean') { const callOn = typeof body.voiceCall === 'boolean' ? body.voiceCall : body.videoCall; existing.voiceCall = callOn; existing.videoCall = callOn; }
      const eTakenR = findByEmail(email.value); if (eTakenR && eTakenR.id !== existing.id) return send(req, res, 409, { error: 'This email is already registered. Log in instead.' });
      const pTakenR = findByPhone(phone.value); if (pTakenR && pTakenR.id !== existing.id) return send(req, res, 409, { error: 'This phone number is already registered. Log in instead.' });
      existing.phone = phone.value; existing.email = email.value; existing.contact = '';
      existing.token = crypto.randomBytes(24).toString('hex');
      existing.lastSeen = now(); existing.lastSource = sourceInfo(body).source;
      existing.loginCount = (existing.loginCount || 0) + 1; existing.lastLoginAt = now();
      migrate(); touchDay(existing); save();
      return send(req, res, 200, { token: existing.token, me: publicUser(existing), returning: true });
    }
    if (/^guest_/i.test(username)) return send(req, res, 400, { error: 'Choose a username that does not start with guest_.' });
    if (findByEmail(email.value)) return send(req, res, 409, { error: 'This email is already registered. Log in instead.' });
    if (findByPhone(phone.value)) return send(req, res, 409, { error: 'This phone number is already registered. Log in instead.' });
    const salt = crypto.randomBytes(8).toString('hex');
    const u = { id: id(), username, salt, pw: hashPw(password, salt), phone: phone.value, email: email.value,
      gender: body.gender, lookingFor: lookOf(body),
      interests: (Array.isArray(body.interests) ? body.interests : []).map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 20), ...(()=>{const i=sourceInfo(body);return{source:i.source,lastSource:i.source,referrer:i.referrer,utm_source:i.utm_source,utm_medium:i.utm_medium,utm_campaign:i.utm_campaign};})(),
      mood: cleanMood(body.mood), bio: cleanBio(body.bio), voiceCall: body.voiceCall === true && body.videoCall !== false, videoCall: body.voiceCall === true && body.videoCall !== false, contact: '',
      emoji: emojiFor(username), token: crypto.randomBytes(24).toString('hex'),
      waiting: false, waitingSince: 0, lastSeen: now(), blocked: [], unpaired: [], isAdmin: false, createdAt: now(), loginDays: [dayKey(now())], loginCount: 1, lastLoginAt: now() };
    db.users[u.id] = u; save();
    return send(req, res, 200, { token: u.token, me: publicUser(u) });
  }
  // Calling registration: phone + email + password, then login.
  // No verification. Text chat guest entry is unchanged.
  if (p === '/api/call-register' && req.method === 'POST') {
    const username=String(body.username||'').trim();
    const password=String(body.password||'');
    const phone=cleanPhone(body.phone), email=cleanEmail(body.email);
    if(phone.error) return send(req,res,400,{error:phone.error});
    if(email.error) return send(req,res,400,{error:email.error});
    if(username.length<3||password.length<6)
      return send(req,res,400,{error:'Username must be at least 3 characters and password at least 6 characters.'});
    const gpErr3=genderPairError(body); if(gpErr3) return send(req,res,400,{error:gpErr3,code:'need_gender_selection'});
    if(/^guest_/i.test(username)) return send(req,res,400,{error:'Choose a username that does not start with guest_.'});
    const byName=userByUsername(username);
    if(byName&&!byName.isHost) return send(req,res,409,{error:'That username is taken. Log in, or choose another.'});
    if(findByEmail(email.value)) return send(req,res,409,{error:'This email is already registered. Log in instead.'});
    if(findByPhone(phone.value)) return send(req,res,409,{error:'This phone number is already registered. Log in instead.'});
    const salt=crypto.randomBytes(8).toString('hex');
    const i=sourceInfo(body);
    const u={id:id(),username,salt,pw:hashPw(password,salt),isGuest:false,
      phone:phone.value,email:email.value,
      gender:body.gender,lookingFor:lookOf(body),
      interests:(Array.isArray(body.interests)?body.interests:[]).map(x=>String(x).trim().toLowerCase()).filter(Boolean).slice(0,20),
      source:i.source,lastSource:i.source,referrer:i.referrer,utm_source:i.utm_source,utm_medium:i.utm_medium,utm_campaign:i.utm_campaign,
      mood:cleanMood(body.mood),bio:cleanBio(body.bio),voiceCall:false,videoCall:false,
      emoji:emojiFor(username),token:'',waiting:false,waitingSince:0,lastSeen:now(),
      blocked:[],unpaired:[],isAdmin:false,createdAt:now(),loginDays:[],loginCount:0,lastLoginAt:0};
    db.users[u.id]=u; save();
    // No session until login (boss rule: register, then log in).
    return send(req,res,200,{registered:true,
      message:'Registered. Now log in to use voice & video calling.'});
  }
  if (p === '/api/forgot-password' && req.method === 'POST') {
    // No verification codes (boss rule): username + BOTH registered
    // phone and email must match the account exactly to set a new password.
    const u = userByUsername(String(body.username || '').trim());
    const phone = String(body.phone || '').replace(/\D/g, '');
    const email = String(body.email || '').trim().toLowerCase();
    const next = String(body.newPassword || '');
    if (!u || u.isHost || u.isGuest || u.isAdmin || !u.phone || !u.email ||
        String(u.phone).replace(/\D/g,'') !== phone || String(u.email).toLowerCase() !== email)
      return send(req, res, 400, { error: 'Username, phone and email do not match a registered account.' });
    if (next.length < 6) return send(req, res, 400, { error: 'New password must be at least 6 characters.' });
    u.salt = crypto.randomBytes(8).toString('hex'); u.pw = hashPw(next, u.salt);
    u.token = crypto.randomBytes(24).toString('hex'); u.tokens = [];
    save(); return send(req, res, 200, { ok: true });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const u = userByUsername(body.username) || findByEmail(body.username);
    if (!u || u.isGuest || !u.pw || hashPw(String(body.password || ''), u.salt) !== u.pw)
      return send(req, res, 401, { error: 'Incorrect username or password.' });
    if (u.banned && !u.isAdmin) return send(req, res, 403, { error: 'This account has been banned.' });
    if (typeof body.voiceCall === 'boolean' || typeof body.videoCall === 'boolean') { const callOn = typeof body.voiceCall === 'boolean' ? body.voiceCall : body.videoCall; u.voiceCall = callOn; u.videoCall = callOn; }
    u.token = crypto.randomBytes(24).toString('hex'); u.lastSeen = now(); u.lastSource=sourceInfo(body).source; u.loginCount=(u.loginCount||0)+1; u.lastLoginAt=now(); migrate(); touchDay(u); save();
    return send(req, res, 200, { token: u.token, me: publicUser(u) });
  }

  if (p === '/api/admin/login' && req.method === 'POST') {
    const pw = String(body.password || '');
    let admin = Object.values(db.users).find(u => u.isAdmin);
    const envOk = ADMIN_PASSWORD && !(db.settings && db.settings.adminPasswordChanged) && pw.length === ADMIN_PASSWORD.length &&
      crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(ADMIN_PASSWORD));
    const hashOk = admin && hashPw(pw, admin.salt) === admin.pw;
    if (!envOk && !hashOk) return send(req, res, 401, { error: 'Incorrect password.' });
    if (!admin) { // env password set but no admin user yet: create owner account
      const salt = crypto.randomBytes(8).toString('hex');
      admin = { id: id(), username: 'boss', salt, pw: hashPw(pw, salt), gender: 'male', lookingFor: 'any',
        interests: [], emoji: '👑', token: '', waiting: false, waitingSince: 0, lastSeen: now(),
        blocked: [], unpaired: [], isAdmin: true, createdAt: now(), loginDays: [dayKey(now())], loginCount: 0, lastLoginAt: now() };
      db.users[admin.id] = admin;
    }
    admin.token = crypto.randomBytes(24).toString('hex');
    admin.tokens = [...(admin.tokens || []), admin.token].slice(-10); // keep other signed-in dashboards alive
    admin.lastSeen = now(); admin.loginCount = (admin.loginCount||0)+1; admin.lastLoginAt = now(); migrate(); touchDay(admin); save();
    return send(req, res, 200, { token: admin.token, me: { username: admin.username, emoji: admin.emoji } });
  }

  const me = auth(req);
  if (!me) return send(req, res, 401, { error: 'Please log in first.' });
  if (me.banned && !me.isAdmin) return send(req, res, 403, { error: 'This account has been banned.' });
  // Admin dashboard calls must not mark the owner "online" as a chatter:
  // an open dashboard auto-refreshing kept demo_boss in the online list.
  if (!p.startsWith('/api/admin/')) me.lastSeen = now();
  touchDay(me);

  if (p === '/api/upgrade' && req.method === 'POST') {
    if (!me.isGuest) return send(req, res, 400, { error: 'You already have an account.' });
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (username.length < 3 || password.length < 4)
      return send(req, res, 400, { error: 'Username must be at least 3 characters and password at least 4 characters.' });
    if (/^guest_/i.test(username)) return send(req, res, 400, { error: 'Choose a username that does not start with guest_.' });
    const taken = userByUsername(username);
    if (taken && taken.id !== me.id)
      return send(req, res, 409, { error: 'That username is taken. Choose another, or log in with it.' });
    // Registration from guest: username + phone + email all required; no verification.
    const phone=cleanPhone(body.phone), email=cleanEmail(body.email);
    if(phone.error) return send(req,res,400,{error:phone.error});
    if(email.error) return send(req,res,400,{error:email.error});
    const eTaken=findByEmail(email.value); if(eTaken&&eTaken.id!==me.id) return send(req,res,409,{error:'This email is already registered. Log in instead.'});
    const pTaken=findByPhone(phone.value); if(pTaken&&pTaken.id!==me.id) return send(req,res,409,{error:'This phone number is already registered. Log in instead.'});
    me.phone=phone.value; me.email=email.value; me.contact='';
    me.username = username; me.salt = crypto.randomBytes(8).toString('hex');
    me.pw = hashPw(password, me.salt); me.isGuest = false; me.emoji = emojiFor(username);
    me.upgradedAt = now();
    // Favorite that triggered the prompt is saved automatically.
    let favChat = null;
    if (me.pendingFavoriteChatId) {
      const c = db.chats[me.pendingFavoriteChatId];
      if (c && !c.isHost && !c.archived && c.users.includes(me.id)) {
        if (!c.favBy.includes(me.id)) { c.favBy.push(me.id); db.stats.favoriteTaps=(db.stats.favoriteTaps||0)+1; }
        if (c.users.every(u => c.favBy.includes(u))) c.favorite = true;
        bumpRev(c); favChat = c; notifyChat(c,'favorite',me.id);
      }
      me.pendingFavoriteChatId = null;
    }
    try { rebuildUserIndexes(); } catch {}
    save();
    return send(req, res, 200, { token: me.token, me: publicUser(me), favorites: favoritesOf(me.id),
      favoriteSaved: !!favChat, mutual: !!(favChat && favChat.favorite), callReady: callReady(me),
      chat: favChat ? chatView(favChat, me) : null });
  }
  if (p === '/api/realtime/config' && req.method === 'GET') {
    const on = !!realtime();
    return send(req, res, 200, on
      ? { enabled:true, appKey:RT.key, cluster:RT.cluster, channel:rtChannel(me.id) }
      : { enabled:false });
  }
  if (p === '/api/realtime/auth' && req.method === 'POST') {
    const c = realtime();
    if (!c) return send(req, res, 503, { error: 'Realtime is not enabled.' });
    // A user may subscribe ONLY to their own private channel.
    if (String(body.channel_name||'') !== rtChannel(me.id))
      return send(req, res, 403, { error: 'Channel not allowed.' });
    if (!body.socket_id) return send(req, res, 400, { error: 'socket_id required.' });
    return send(req, res, 200, c.authenticateChannel(String(body.socket_id), rtChannel(me.id)));
  }

  if (p === '/api/call-register-setup' && req.method === 'POST') {
    if(me.isGuest) return send(req,res,403,{error:'Register first with phone + email.',code:'need_account'});
    const phone=cleanPhone(body.phone), email=cleanEmail(body.email);
    if(phone.error) return send(req,res,400,{error:phone.error});
    if(email.error) return send(req,res,400,{error:email.error});
    const eTaken=findByEmail(email.value); if(eTaken&&eTaken.id!==me.id) return send(req,res,409,{error:'This email is already registered.'});
    const pTaken=findByPhone(phone.value); if(pTaken&&pTaken.id!==me.id) return send(req,res,409,{error:'This phone number is already registered.'});
    me.phone=phone.value; me.email=email.value; save();
    return send(req,res,200,{me:publicUser(me),callReady:callReady(me),
      message:'Saved. Calling is ready on your account.'});
  }
  if (p === '/api/profile' && req.method === 'POST') {
    if (body.gender!==undefined&&!MF(body.gender))
      return send(req,res,400,{error:'Please select I am Male or Female.',code:'need_gender_selection'});
    if (body.lookingFor!==undefined&&!['any','male','female'].includes(body.lookingFor))
      return send(req,res,400,{error:'Looking for must be Anyone, Male or Female.',code:'need_gender_selection'});
    if (MF(body.gender)) me.gender = body.gender;
    if (['any','male','female'].includes(body.lookingFor)) me.lookingFor = body.lookingFor;
    if (Array.isArray(body.interests))
      me.interests = body.interests.map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 20);
    if (body.mood !== undefined) me.mood = cleanMood(body.mood);
    if (typeof body.voiceCall === 'boolean' || typeof body.videoCall === 'boolean') {
      const callOn = typeof body.voiceCall === 'boolean' ? body.voiceCall : body.videoCall; // single Call On/Off
      me.voiceCall = callOn; me.videoCall = callOn;
      if (!callOn) for (const c of [...liveCalls.values()])
        if (c.state !== 'ended' && (c.caller === me.id || c.callee === me.id)) finishCall(c, 'call-off', me.id);
    }
    if (Array.isArray(body.quickMessages)) {
      const list = body.quickMessages.map(x=>String(x||'').trim().slice(0,120)).filter(Boolean).slice(0,4);
      if (list.some(x=>blockedShare(x)))
        return send(req, res, 400, { error: "Links and social IDs can't be shared here — keep the chat on BD Stranger ❤️" });
      me.quickMessages = list;
    }
    if (body.bio !== undefined) {
      if (String(body.bio||'').trim() && blockedShare(String(body.bio)))
        return send(req, res, 400, { error: "Links and social IDs can't be shared here — keep the chat on BD Stranger ❤️" });
      me.bio = cleanBio(body.bio);
    }
    save(); return send(req, res, 200, { me: publicUser(me) });
  }


  if (p === '/api/people' && req.method === 'GET') {
    const people = Object.values(db.users)
      .filter(u => u.id !== me.id && isOnlineUser(u) && !isAdminAccount(u) && !bannedPair(me, u))
      .map(u => { const c = chatOf(u.id);
        return { id: u.id, name: 'Stranger', emoji: u.emoji, gender: u.gender,
          interests: (u.interests || []).slice(0, 5), mood: u.mood || '',
          callOn: !!(u.voiceCall && u.videoCall), callReady: callReady(u),
          waiting: !!u.waiting, chatting: !!c && !c.isHost }; })
      .sort((a, b) => (b.waiting - a.waiting) || (b.callOn - a.callOn));
    return send(req, res, 200, { people, online: people.length + 1 });
  }
  if (p === '/api/people/connect' && req.method === 'POST') {
    const other = db.users[String(body.userId || '')];
    if (!other || other.id === me.id || other.isHost || isAdminAccount(other) || other.banned)
      return send(req, res, 404, { error: 'That stranger is no longer available.' });
    if (bannedPair(me, other) || nextAvoided(me, other)) return send(req, res, 403, { error: 'You cannot chat with this stranger.' });
    if (!isOnlineUser(other) || !other.waiting || (chatOf(other.id) && !chatOf(other.id).isHost))
      return send(req, res, 409, { error: 'That stranger is busy right now. Try another.' });
    for (const u of [me, other]) { const hc = chatOf(u.id); if (hc && hc.isHost) archiveChat(hc);
      else if (hc && u.id === me.id) leaveChat(hc, me.id); }
    const common = (other.interests || []).filter(i => (me.interests || []).includes(i));
    const chat = { id: id(), users: [me.id, other.id], messages: [], favBy: [], favorite: false,
      active: true, createdAt: now(), commonInterests: common, typing: {} };
    db.chats[chat.id] = chat; me.waiting = other.waiting = false;
    db.stats.matchCount = (db.stats.matchCount || 0) + 1;
    save(); notifyChat(chat, 'match');
    return send(req, res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/notifications' && req.method === 'GET') {
    const list = [...(me.notifications || [])].sort((a, b) => b.at - a.at).map(n => ({ ...n, username: n.username ? 'Stranger' : '', text: n.type === 'fav_online' ? 'A favorite stranger is online for calls' : n.text }));
    return send(req, res, 200, { notifications: list, unread: list.filter(n => !n.read).length });
  }
  if (p === '/api/notifications/read' && req.method === 'POST') {
    for (const n of (me.notifications || [])) if (!body.id || n.id === body.id) n.read = true;
    save(); return send(req, res, 200, { ok: true });
  }
  if (p === '/api/change-password' && req.method === 'POST') {
    if (me.isGuest) return send(req, res, 403, { error: 'Create an account first to set a password.', code:'need_account' });
    const current = String(body.currentPassword || '');
    const next = String(body.newPassword || '');
    if (hashPw(current, me.salt) !== me.pw)
      return send(req, res, 401, { error: 'Current password is wrong.' });
    if (next.length < 6)
      return send(req, res, 400, { error: 'New password must be at least 6 characters.' });
    me.salt = crypto.randomBytes(8).toString('hex');
    me.pw = hashPw(next, me.salt);
    me.token = crypto.randomBytes(24).toString('hex'); me.tokens = [me.token]; // other sessions invalidated
    save();
    return send(req, res, 200, { ok: true, token: me.token });
  }

  if (p === '/api/queue' && req.method === 'POST') { db.stats.queueCount=(db.stats.queueCount||0)+1;
    if(!MF(me.gender)) return send(req,res,400,{error:'Please select I am Male or Female.',code:'need_gender_selection'});
    let chat = chatOf(me.id);
    if (!chat || chat.isHost) {
      if (chat && chat.isHost) archiveChat(chat); // fresh search; keep history for admin
      chat = await queueWithHost(me); // ~2s human search, then labeled AI host
    }
    save();
    return send(req, res, 200, { matched: !!chat && !chat.isHost, isHost: !!(chat && chat.isHost), chat: chat ? chatView(chat, me) : null, online: displayActiveCount() });
  }
  if (p === '/api/queue/cancel' && req.method === 'POST') {
    me.waiting = false; save(); return send(req, res, 200, { ok: true });
  }

  if (p === '/api/poll') {
    let chat = chatOf(me.id);
    // In a host chat = still searching for a human, whatever the
    // waiting flag says (see tryMatch). Re-assert it so this guest
    // is matchable and every poll retries the human match; the host
    // chat's age counts as the preference wait, so a mismatch human
    // also connects instead of two guests sitting with the host.
    if (chat && chat.isHost && !isAdminAccount(me) && !me.waiting) {
      me.waiting = true;
      me.waitingSince = Math.min(me.waitingSince || now(), chat.createdAt || now());
    }
    if (me.waiting && (!chat || chat.isHost)) {
      chat = tryMatch(me) || chat;
      // After the wait, a preference-mismatch human still auto-connects
      // (replacing the host); host only if no human is waiting at all.
      if ((!chat || chat.isHost) && now() - (me.waitingSince || 0) >= HOST_WAIT_MS)
        chat = tryMatch(me, true) || chat || startHostChat(me);
    }
    materializeHost(chat);
    const hostOffer = false; // host auto-connects after the 2s search, no offer
    const favs = favoritesOf(me.id);
    // Favorite came online: notify once per offline->online transition.
    // First poll only records the baseline, so login itself stays quiet.
    const notifications = [];
    const seen = me.favOnlineSeen || {};
    const firstPoll = !me.favOnlineSeen;
    const nextSeen = {};
    for (const f of favs) {
      nextSeen[f.chatId] = !!f.online;
      if (!firstPoll && f.online && !seen[f.chatId])
        { notifications.push({ type:'fav_online', chatId:f.chatId, username:'Stranger', emoji:f.emoji });
        addNotification(me.id, 'fav_online', 'A favorite stranger is online for calls',
          'Both of you have Call enabled.', f.chatId, 'Stranger'); }
    }
    me.favOnlineSeen = nextSeen;
    // Plain polls only mutate lastSeen/favOnlineSeen (ephemeral) — no DB
    // write. Match/host changes above already called save() themselves.
    const sinceRev = (url.searchParams.get('chatId') === (chat && chat.id) && url.searchParams.get('rev') != null)
      ? Number(url.searchParams.get('rev')) : null;
    return send(req, res, 200, { online: displayActiveCount(), hostOffer, me: publicUser(me),
      chat: chat ? chatView(chat, me, sinceRev) : null, waiting: !!me.waiting,
      favorites: favs, notifications, announcement:(db.settings&&db.settings.announcement)||'' });
  }

  if (p === '/api/host/start' && req.method === 'POST') {
    const chat = startHostChat(me);
    if (!chat) return send(req, res, 400, { error: (db.settings&&db.settings.hostEnabled===false)?'Host is turned off.':'You are already in a chat.' });
    me.waiting = !isAdminAccount(me); save();
    return send(req, res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/open' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id) || (chat.archived && !chat.favorite && !(chat.favBy||[]).includes(me.id))) return send(req, res, 404, { error: 'Chat not found.' });
    chat.archived=false;
    // Returning to a favorite: leave whatever chat is current first so
    // chatOf/poll point at this one, then clear my leave mark.
    for (const c of Object.values(db.chats))
      if (c.id !== chat.id && c.active && c.users.includes(me.id) && !(c.leftBy||[]).includes(me.id))
        { if (c.isHost) archiveChat(c); else leaveChat(c, me.id); }
    chat.leftBy = (chat.leftBy||[]).filter(u => u !== me.id);
    const favOther = db.users[chat.users.find(x => x !== me.id)];
    if (me.nextAvoidId === (favOther && favOther.id)) { me.nextAvoidId = null; me.nextAvoidUntil = 0; }
    if (favOther && favOther.nextAvoidId === me.id) { favOther.nextAvoidId = null; favOther.nextAvoidUntil = 0; }
    chat.active = true; chat.endedAt = null; me.waiting = false; save();
    return send(req, res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/message' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    if (chat.archived || (chat.leftBy || []).includes(me.id))
      return send(req, res, 409, { error: 'This chat has ended. Finding a new stranger…' });
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) return send(req, res, 400, { error: 'Message cannot be empty.' });
    if (blockedShare(text)) {
      if (db.settings && db.settings.autoFlagSpam && !chat.isHost) {
        db.reports.push({ id: id(), chatId: chat.id, by: 'auto-flag', against: me.username,
          reason: 'Auto-flag: blocked link/social-ID share attempt', at: now(), status: 'open',
          snapshot: chat.messages.slice(-20).map(m => ({ from: db.users[m.from]?.username || 'BD Stranger', text: m.text, at: m.at })) });
        save();
      }
      return send(req, res, 400, { error: "Links and social IDs can't be shared here — keep the chat on BD Stranger ❤️", code: 'blocked_share' });
    }
    const replySrc = body.replyToId ? chat.messages.find(m => m.id === body.replyToId) : null;
    if (chat.isHost) materializeHost(chat, true); // keep the "Hi" ahead of the user's first message
    chat.messages.push(bumpRev(chat, { id: id(), from: me.id, text, at: now(), readBy: [me.id], reactions: {},
      replyTo: replySrc ? { id: replySrc.id, text: replySrc.text.slice(0,200), from: replySrc.from } : null }));
    chat.active = true; chat.endedAt = null;
    if (chat.isHost) scheduleHostReply(me, chat, text);
    save(); notifyChat(chat,'message',me.id);
    return send(req, res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/react' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    const msg = chat.messages.find(m => m.id === body.messageId);
    if (!msg) return send(req, res, 404, { error: 'Message not found.' });
    const emoji = String(body.emoji || '');
    if (!REACTIONS.includes(emoji)) return send(req, res, 400, { error: 'Unknown reaction.' });
    msg.reactions = msg.reactions || {};
    const who = msg.reactions[emoji] = msg.reactions[emoji] || [];
    const i = who.indexOf(me.id);
    if (i >= 0) who.splice(i, 1); else who.push(me.id);
    if (!who.length) delete msg.reactions[emoji];
    bumpRev(chat, msg);
    save(); notifyChat(chat,'reaction',me.id);
    return send(req, res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/icebreaker' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    const kind = ['fun','truth','dare'].includes(body.kind) ? body.kind : 'fun';
    const label = kind === 'truth' ? '🎲 Truth: ' : kind === 'dare' ? '🎲 ' : '🎲 Fun question: ';
    const text = label + pick(ICEBREAKERS[kind]);
    if (chat.isHost) materializeHost(chat, true); // keep the "Hi" ahead of the icebreaker
    chat.messages.push(bumpRev(chat, { id: id(), from: me.id, text, at: now(), readBy: [me.id], reactions: {}, kind: 'icebreaker' }));
    chat.active = true; chat.endedAt = null; notifyChat(chat,'message',me.id);
    if (chat.isHost) scheduleHostReply(me, chat, text);
    save();
    return send(req, res, 200, { chat: chatView(chat, me) });
  }

  if (p === '/api/art' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    if (chat.archived || (chat.leftBy || []).includes(me.id))
      return send(req, res, 409, { error: 'This chat has ended. Finding a new stranger…' });
    if (!chat.art) chat.art = { strokes: [], rev: 0, updatedAt: 0, lastBy: null };
    const a = chat.art;
    if (body.action === 'clear') { a.strokes = []; }
    else if (body.action === 'stroke') {
      const pts = (Array.isArray(body.points) ? body.points : [])
        .filter(q => Array.isArray(q) && isFinite(q[0]) && isFinite(q[1]))
        .slice(0, 200).map(q => [Math.max(0, Math.min(1, +q[0])), Math.max(0, Math.min(1, +q[1]))]);
      if (pts.length < 1) return send(req, res, 400, { error: 'Nothing to draw.' });
      const color = ART_COLORS.includes(body.color) ? body.color : ART_COLORS[0];
      const size = [3, 6, 12, 24].includes(+body.size) ? +body.size : 6;
      a.strokes.push({ c: color, s: size, pts });
      if (a.strokes.length > 300) a.strokes = a.strokes.slice(-300);
    } else return send(req, res, 400, { error: 'Unknown art action.' });
    a.rev = (a.rev || 0) + 1; a.updatedAt = now(); a.lastBy = me.id;
    save(); notifyChat(chat, 'art', me.id);
    return send(req, res, 200, { chat: chatView(chat, me) });
  }
  if (p.startsWith('/api/game/') && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    if (chat.isHost) return send(req, res, 400, { error: 'Games open when a stranger connects — play with your partner.' });
    if (chat.archived || (chat.leftBy || []).includes(me.id))
      return send(req, res, 409, { error: 'This chat has ended. Finding a new stranger…' });
    const pIdx = chat.users.indexOf(me.id), g = chat.game;
    try {
      if (p === '/api/game/start') {
        const kind = String(body.kind || '');
        if (!GAME_KINDS.includes(kind)) return send(req, res, 400, { error: 'Unknown game.' });
        // Boss rule 23 Dec night: guests may play ONLY Ludo; every
        // other game needs a registered (logged-in) account.
        if (kind !== 'ludo' && me.isGuest)
          return send(req, res, 403, { error: 'Register to play ' + GAME_NAMES[kind] +
            ' — guests can play Ludo free.', code: 'need_account' });
        if (g && (g.status === 'active' || g.status === 'invite'))
          return send(req, res, 409, { error: 'A game is already open — finish or close it first.' });
        chat.game = newGame(chat, kind, pIdx); chat.hadGame=true; chat.gameKinds=[...new Set([...(chat.gameKinds||[]),kind])];
        db.stats.gameCount = (db.stats.gameCount || 0) + 1;
        const partner = db.users[chat.users[1 - pIdx]];
        gameTouch(chat, GAME_NAMES[kind] + ' invitation sent — ' +
          (kind !== 'ludo' && partner && partner.isGuest
            ? 'partner must register to accept.' : 'partner taps Accept.'));
      } else if (p === '/api/game/respond') {
        if (!g || g.status !== 'invite') return send(req, res, 409, { error: 'No game invitation.' });
        if (body.accept) {
          if (pIdx === g.invitedBy) return send(req, res, 400, { error: 'Partner must accept.' });
          if (g.kind !== 'ludo' && me.isGuest)
            return send(req, res, 403, { error: 'Register to play ' + g.name +
              ' — guests can play Ludo free.', code: 'need_account' });
          g.status = 'active'; g.turn = g.kind === 'draw' ? g.state.drawer : g.first;
          gameTouch(chat, g.name + ' started!');
        } else { g.status = 'declined'; gameTouch(chat, g.name + ' declined.'); }
      } else if (p === '/api/game/move') {
        if (!g || g.status !== 'active') return send(req, res, 409, { error: 'No active game.' });
        const mv = body.move || {};
        // Turn-free actions: Battleship placement (both), Draw strokes/guesses (roles checked inside).
        const freeAction = (g.kind === 'battleship' && g.state.phase === 'place') || g.kind === 'draw';
        if (!freeAction && g.turn !== pIdx) return send(req, res, 409, { error: "Partner's turn." });
        GAME_MOVES[g.kind](chat, pIdx, mv);
      } else if (p === '/api/game/close') {
        if (!g) return send(req, res, 409, { error: 'No game open.' });
        if (g.status === 'active') { g.status = 'finished'; g.winner = 1 - pIdx;
          gameTouch(chat, 'Resigned — partner wins ' + g.name + '.'); }
        else { g.status = 'closed'; gameTouch(chat, g.name + ' closed.'); }
      } else if (p === '/api/game/rematch') {
        if (!g || !['finished','declined','closed'].includes(g.status))
          return send(req, res, 409, { error: 'Finish the game first.' });
        if (g.kind !== 'ludo' && me.isGuest)
          return send(req, res, 403, { error: 'Register to play ' + g.name +
            ' — guests can play Ludo free.', code: 'need_account' });
        chat.game = newGame(chat, g.kind, pIdx); chat.hadGame=true; chat.gameKinds=[...new Set([...(chat.gameKinds||[]),g.kind])];
        gameTouch(chat, 'Rematch invitation sent — partner taps Accept.');
      } else return send(req, res, 404, { error: 'Unknown game action.' });
    } catch (e) {
      if (e && e.gameError) return send(req, res, 400, { error: e.message });
      throw e;
    }
    return send(req, res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/call/rate' && req.method === 'POST') {
    const rating = body.rating === 'good' ? 'good' : body.rating === 'poor' ? 'poor' : '';
    if (!rating) return send(req, res, 400, { error: 'Choose Good or Poor.' });
    db.stats[rating === 'good' ? 'callRatedGood' : 'callRatedPoor'] =
      (db.stats[rating === 'good' ? 'callRatedGood' : 'callRatedPoor'] || 0) + 1;
    save(); return send(req, res, 200, { ok: true });
  }
  if (p === '/api/typing' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (chat && chat.users.includes(me.id)) { chat.typing[me.id] = now(); notifyTyping(chat,me.id); }
    return send(req, res, 200, { ok: true });
  }
  if (p === '/api/favorite' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    if (chat.isHost) return send(req, res, 400, { error: 'Favorites are for people you chat with ❤️' });
    if (me.isGuest) { me.pendingFavoriteChatId = chat.id; save();
      return send(req, res, 403, { error: 'Create a free account to save favorites and chat again later.', code: 'need_account' }); }
    if (!chat.favBy.includes(me.id)) { chat.favBy.push(me.id); db.stats.favoriteTaps=(db.stats.favoriteTaps||0)+1; }
    if (chat.users.every(u => chat.favBy.includes(u))) chat.favorite = true;
    bumpRev(chat);
    addNotification(otherId0(chat, me.id), 'favorite', 'A stranger added you to favorites',
      'You can reconnect anytime from your Favorites list.', chat.id, 'Stranger');
    save(); notifyChat(chat,'favorite',me.id);
    return send(req, res, 200, { mutual: chat.favorite, saved: true, favorites: favoritesOf(me.id), chat: chatView(chat, me) });
  }
  if (p === '/api/unfavorite' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    chat.favBy = (chat.favBy || []).filter(u => u !== me.id);
    if (!chat.users.every(u => chat.favBy.includes(u))) chat.favorite = false;
    bumpRev(chat); save(); notifyChat(chat, 'favorite', me.id);
    return send(req, res, 200, { ok: true, favorites: favoritesOf(me.id) });
  }
  if (p === '/api/unpair' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    const otherId = chat.users.find(x => x !== me.id);
    const other = db.users[otherId];
    if (!me.unpaired.includes(otherId)) me.unpaired.push(otherId);
    if (other && !other.unpaired.includes(me.id)) other.unpaired.push(me.id);
    archiveChat(chat); chat.favorite=false; save(); notifyChat(chat,'ended',me.id);
    return send(req, res, 200, { ok: true });
  }
  if (p === '/api/next' && req.method === 'POST') { db.stats.nextCount=(db.stats.nextCount||0)+1;
    const chat = db.chats[body.chatId];
    if (chat && chat.users.includes(me.id) && chat.isHost) { archiveChat(chat); }
    else if (chat && chat.users.includes(me.id)) {
      // Next ends this chat for BOTH people: the partner must also move
      // on to searching (their poll then matches a new human, or the
      // labeled host after HOST_WAIT_MS) instead of sitting in the old
      // chat. The chat is not archived, so a favorite (mutual or
      // one-sided) stays saved in both lists and /api/open can return.
      const partner = db.users[chat.users.find(x => x !== me.id)];
      leaveChat(chat, me.id);
      if (partner && !partner.isHost) leaveChat(chat, partner.id);
      chat.active = false; chat.endedAt = now();
      const avoidUntil = now() + 60000;
      me.nextAvoidId = partner ? partner.id : null; me.nextAvoidUntil = avoidUntil;
      if (partner && !partner.isHost && !isAdminAccount(partner)) {
        partner.nextAvoidId = me.id; partner.nextAvoidUntil = avoidUntil;
        if (!partner.banned && now() - (partner.lastSeen || 0) < 20000) {
          partner.waiting = true; partner.waitingSince = now(); // searching again
        } else partner.waiting = false; // offline: do not queue a ghost
      }
      save(); notifyChat(chat,'left',me.id);
    }
    const next = await queueWithHost(me); save(); // ~2s human search, then labeled AI host
    return send(req, res, 200, { matched: !!next && !next.isHost, isHost: !!(next && next.isHost), chat: next ? chatView(next, me) : null });
  }
  if (p === '/api/block' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    const otherId = chat.users.find(x => x !== me.id);
    if (!me.blocked.includes(otherId)) me.blocked.push(otherId);
    archiveChat(chat); chat.favorite=false; save(); notifyChat(chat,'ended',me.id);
    return send(req, res, 200, { ok: true });
  }
  if (p === '/api/report' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(req, res, 404, { error: 'Chat not found.' });
    if (db.settings && db.settings.requireReportReason && !String(body.reason||'').trim()) return send(req,res,400,{error:'Please pick a report reason.'});
    db.reports.push({ id: id(), chatId: chat.id, by: me.username,
      against: db.users[chat.users.find(x => x !== me.id)].username,
      reason: String(body.reason || '').slice(0, 500), at: now(), status:'open',
      snapshot: chat.messages.slice(-50).map(m => ({ from: db.users[m.from].username, text: m.text, at: m.at })) });
    if (db.settings && db.settings.autoBanReports) {
      const against = db.users[chat.users.find(x => x !== me.id)];
      const open = db.reports.filter(r => r.against === against.username && (r.status||'open') === 'open').length;
      if (open >= 5 && !against.isAdmin) against.banned = true;
    }
    save(); return send(req, res, 200, { ok: true });
  }
  // --- voice call signaling (audio is peer-to-peer, never via server) ---
  if (p.startsWith('/api/call/')) {
    const chatId = String(body.chatId || url.searchParams.get('chatId') || '');
    const chat = db.chats[chatId];
    if (!chat || chat.isHost || !chat.users.includes(me.id))
      return send(req, res, 404, { error: 'Voice calls are for stranger chats.' });
    const otherId = chat.users.find(x => x !== me.id);
    let call = sweepCall(liveCalls.get(chat.id));

    if (p === '/api/call/start' && req.method === 'POST') {
      if (chat.archived || !chat.active) return send(req, res, 400, { error: 'This chat has ended.' });
      const kind = body.kind === 'video' ? 'video' : 'voice';
      const other = db.users[otherId];
      if(!callReady(me)) return send(req,res,403,{error:'Calling needs an account. Register with phone + email, then log in.',code:'call-registration-required'});
      if(!callReady(other)) return send(req,res,403,{error:'The other person has not completed calling registration yet.',code:'partner-not-registered'});
      if (kind === 'video' && (!me.videoCall || !(other && other.videoCall)))
        return send(req, res, 403, { error: 'Video call is available only when both of you choose Video: Yes.' });
      if (kind === 'voice' && (!me.voiceCall || !(other && other.voiceCall)))
        return send(req, res, 403, { error: 'Voice call is available only when both of you turn it on.' });
      if (call && call.state !== 'ended')
        return send(req, res, 409, { error: 'A call is already in progress.', call: callView(chat, me) });
      call = { id: id(), chatId: chat.id, caller: me.id, callee: otherId, state: 'ringing',
        kind, everVideo: kind === 'video', connectedAt: null, videoState: kind === 'video' ? 'on' : 'off',
        createdAt: now(), acceptedAt: null, endedAt: null, endReason: '', endedBy: null,
        signals: [], seq: 0, seen: { [me.id]: now() } };
      liveCalls.set(chat.id, call);
      if(kind==='video') chat.hadVideoCall=true; else chat.hadAudioCall=true;
      db.stats.callCount = (db.stats.callCount || 0) + 1;
      if (kind === 'video') db.stats.videoCallCount = (db.stats.videoCallCount || 0) + 1;
      logCallEvent(call, 'ringing', me.id, '');
      save(); notifyChat(chat, 'call', me.id);
      return send(req, res, 200, { call: callView(chat, me) });
    }
    if (!call) return send(req, res, 200, { call: null, signals: [], seq: 0 });
    if (body.callId && body.callId !== call.id && p !== '/api/call/poll')
      return send(req, res, 409, { error: 'That call has ended.', call: callView(chat, me) });
    call.seen[me.id] = now();

    if (p === '/api/call/respond' && req.method === 'POST') {
      if (call.state !== 'ringing' || call.callee !== me.id)
        return send(req, res, 409, { error: 'No incoming call to answer.', call: callView(chat, me) });
      if (!body.accept) { finishCall(call, 'declined', me.id); return send(req, res, 200, { call: callView(chat, me) }); }
      if(!callReady(me)||!callReady(db.users[otherId])){ finishCall(call,'not-registered',me.id);
        return send(req,res,403,{error:'Calling needs an account (phone + email registered, logged in).',code:'call-registration-required'}); }
      const otherU = db.users[otherId];
      if (call.kind === 'video' && (body.fallback === true || !me.videoCall || !(otherU && otherU.videoCall))) {
        // Camera denied / video consent withdrawn: continue as voice if
        // both have voice on, otherwise end cleanly. Never force video.
        if (me.voiceCall && otherU && otherU.voiceCall) {
          call.kind = 'voice'; call.everVideo = false; call.videoState = 'off';
          logCallEvent(call, 'video-fallback-voice', me.id, body.fallback === true ? 'camera-denied' : 'video-off');
        } else {
          finishCall(call, 'video-off', me.id);
          return send(req, res, 403, { error: 'Video call is available only when both of you choose Video: Yes.' });
        }
      } else if (call.kind !== 'video' && (!me.voiceCall || !(otherU && otherU.voiceCall))) {
        finishCall(call, 'voice-off', me.id);
        return send(req, res, 403, { error: 'Voice call is available only when both of you turn it on.' });
      }
      call.state = 'active'; call.acceptedAt = now();
      db.stats.callAccepted = (db.stats.callAccepted || 0) + 1;
      logCallEvent(call, 'accepted', me.id, '');
      save(); notifyChat(chat, 'call', me.id);
      return send(req, res, 200, { call: callView(chat, me) });
    }
    if (p === '/api/call/signal' && req.method === 'POST') {
      const type = String(body.type || '');
      if (!['offer','answer','ice','video-request','video-accept','video-decline','video-ready','video-off','video-on','connected','ice-restart'].includes(type)) return send(req, res, 400, { error: 'Unknown signal.' });
      if (call.state !== 'active') return send(req, res, 409, { error: 'Call is not active.', call: callView(chat, me) });
      if (type === 'offer' && call.caller !== me.id) return send(req, res, 403, { error: 'Only the caller sends the offer.' });
      if (type === 'answer' && call.callee !== me.id) return send(req, res, 403, { error: 'Only the callee sends the answer.' });
      const data = body.data || null;
      if (!data || JSON.stringify(data).length > 32768) return send(req, res, 400, { error: 'Signal too large.' });
      // Video upgrade needs BOTH sides' Video: Yes, re-checked here.
      if ((type === 'video-request' || type === 'video-accept') &&
          (!callReady(me) || !callReady(db.users[otherId])))
        return send(req, res, 403, { error: 'Calling needs an account (phone + email registered, logged in).', code:'call-registration-required' });
      if ((type === 'video-request' || type === 'video-accept') &&
          (!me.videoCall || !(db.users[otherId] && db.users[otherId].videoCall)))
        return send(req, res, 403, { error: 'Video is available only when both of you choose Video: Yes.' });
      if (type === 'video-request') { call.videoState = 'requested'; logCallEvent(call, 'video-requested', me.id, ''); save(); }
      if (type === 'video-accept') { call.kind = 'video'; call.everVideo = true; call.videoState = 'on'; chat.hadVideoCall=true;
        db.stats.videoCallCount = (db.stats.videoCallCount || 0) + 1;
        logCallEvent(call, 'video-accepted', me.id, ''); save(); }
      if (type === 'video-decline') { if (call.videoState === 'requested') call.videoState = 'off';
        logCallEvent(call, 'video-declined', me.id, String(data.reason || '').slice(0, 40)); save(); }
      if (type === 'video-ready' || type === 'video-on') call.everVideo = true;
      if (type === 'connected') {
        if (data.video) call.everVideo = true;
        if (!call.connectedAt) { call.connectedAt = now();
          db.stats.connectedCount = (db.stats.connectedCount || 0) + 1;
          if (call.everVideo) db.stats.videoConnected = (db.stats.videoConnected || 0) + 1;
          logCallEvent(call, 'connected', me.id, ''); save(); }
      }
      call.signals.push({ seq: ++call.seq, from: me.id, type, data, at: now() });
      if (call.signals.length > 300) call.signals = call.signals.slice(-300);
      notifyChat(chat, 'call-signal', me.id);
      return send(req, res, 200, { ok: true, seq: call.seq });
    }
    if (p === '/api/call/end' && req.method === 'POST') {
      const reason = call.state === 'ringing'
        ? (call.callee === me.id ? 'declined' : 'cancelled')
        : String(body.reason || 'ended').slice(0, 40);
      finishCall(call, reason, me.id);
      return send(req, res, 200, { call: callView(chat, me) });
    }
    if (p === '/api/call/poll' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0);
      return send(req, res, 200, { call: callView(chat, me), seq: call.seq,
        signals: call.signals.filter(sg => sg.seq > since && sg.from !== me.id)
          .map(sg => ({ seq: sg.seq, type: sg.type, data: sg.data })) });
    }
    return send(req, res, 404, { error: 'Not found.' });
  }
  // --- admin ---
  if (p.startsWith('/api/admin/')) {
    if (!me.isAdmin) return send(req, res, 403, { error: 'Admin only.' });
    if (p === '/api/admin/overview') {
      sweepStaleChats();
      Object.values(db.chats).forEach(c=>materializeHost(c));
      const chats = Object.values(db.chats);
      return send(req, res, 200, {
        // online from the same fresh breakdown as the gender counts:
        // onlineCount() is 2s-cached for polls and could disagree with
        // "Online male" on the same screen.
        stats: { users: Object.values(db.users).filter(u=>!u.isHost).length, online: genderBreakdown().online,
          gender: genderBreakdown(),
          chats: chats.length, messages: chats.reduce((n, c) => n + c.messages.length, 0),
          reports: db.reports.length,
          // Same definition as analytics.newToday (Dhaka day, host excluded)
          // — the card said 9 while "Today at a glance" said 8 because the
          // host account, created today, was counted here only.
          newToday: Object.values(db.users).filter(u => !u.isHost && dayKey(u.createdAt) === dayKey(now())).length,
          favoritePairs: chats.filter(c => c.favorite && !c.isHost).length, guests: Object.values(db.users).filter(u=>!u.isHost&&u.isGuest).length, accounts: Object.values(db.users).filter(u=>!u.isHost&&!u.isGuest).length,
          waiting: Object.values(db.users).filter(u => u.waiting && isOnlineUser(u)).length, totalVisits:(db.visits||[]).length, visitsToday:(db.visits||[]).filter(v=>dayKey(v.at)===dayKey(now())).length, banned:Object.values(db.users).filter(u=>u.banned).length, openReports:db.reports.filter(r=>(r.status||'open')==='open').length }, settings:db.settings, live:{onlineUsers:Object.values(db.users).filter(isOnlineUser).map(u=>({username:u.username,emoji:u.emoji,gender:u.gender,isGuest:!!u.isGuest,source:u.source||'Direct / Unknown',banned:!!u.banned,waiting:!!u.waiting,chattingWith:(chatOf(u.id)?.users.filter(x=>x!==u.id).map(x=>db.users[x]?.username)||[])})),waitingUsers:Object.values(db.users).filter(u=>u.waiting&&isOnlineUser(u)).map(u=>u.username),activeChats:chats.filter(c=>c.active).sort((a,b)=>((b.messages.length?b.messages[b.messages.length-1].at:b.createdAt)-(a.messages.length?a.messages[a.messages.length-1].at:a.createdAt))).map(c=>({chatId:c.id,isHost:!!c.isHost,active:true,createdAt:c.createdAt,users:c.users.map(x=>db.users[x]?.username||'BD Stranger'),participants:c.users.map(adminParticipant),messageCount:c.messages.length,lastMessage:c.messages.length?c.messages[c.messages.length-1].text:'',lastAt:c.messages.length?c.messages[c.messages.length-1].at:c.createdAt,...adminChatMeta(c)})),recentMessages:chats.flatMap(c=>c.messages.map(m=>({chatId:c.id,from:db.users[m.from]?.username||'BD Stranger',text:m.text,at:m.at}))).sort((a,b)=>b.at-a.at).slice(0,30)},
        messages: chats.flatMap(c=>c.messages.map(m=>({chatId:c.id,from:db.users[m.from]?.username||'BD Stranger',text:m.text,at:m.at,isHost:!!c.isHost}))).sort((a,b)=>b.at-a.at).slice(0,200), users: Object.values(db.users).filter(u=>!u.isHost).map(u => ({ ...publicUser(u), source:u.source||'Direct / Unknown', lastSource:u.lastSource||u.source||'Direct / Unknown', utm_campaign:u.utm_campaign||'', id:u.id, banned:!!u.banned, isAdmin: !!u.isAdmin, isGuest: !!u.isGuest, contact: u.contact||'', phone:u.phone||'', email:u.email||'', callReady:callReady(u), upgradedAt: u.upgradedAt||null, online: isOnlineUser(u), createdAt: u.createdAt, lastSeen: u.lastSeen, lastLoginAt: u.lastLoginAt, loginCount: u.loginCount||0, activeDays:(u.loginDays||[]).length, isNewToday: dayKey(u.createdAt)===dayKey(now()), activeToday: (u.loginDays||[]).includes(dayKey(now())), chattingWith:(chatOf(u.id)?.users.filter(x=>x!==u.id).map(x=>db.users[x].username)||[]) })),
        chats: chats.sort((a,b)=>((b.active?1:0)-(a.active?1:0))||(((b.messages.length?b.messages[b.messages.length-1].at:b.createdAt))-((a.messages.length?a.messages[a.messages.length-1].at:a.createdAt)))).slice(0, 100).map(c => ({
          chatId: c.id, favorite: c.favorite, isHost:!!c.isHost, archived:!!c.archived, createdAt: c.createdAt, endedAt:c.endedAt||null,
          users: c.users.map(x => db.users[x]?.username || 'BD Stranger'), participants:c.users.map(adminParticipant), active: !!c.active, lastAt: c.messages.length?c.messages[c.messages.length-1].at:c.createdAt,
          messageCount: c.messages.length, ...adminChatMeta(c),
          lastMessage: c.messages.length ? c.messages[c.messages.length - 1].text : '' })),
        reports: db.reports.slice().reverse(), contactMessages: (db.contactMessages||[]).slice().reverse(), calls: adminCalls(),
        analytics: analytics() });
    }
    if (p === '/api/admin/logout' && req.method === 'POST') {
      const t = (req.headers.authorization || '').replace('Bearer ', '');
      me.tokens = (me.tokens || []).filter(x => x !== t);
      if (me.token === t) me.token = me.tokens[me.tokens.length - 1] || '';
      save(); return send(req, res, 200, { ok: true });
    }
    if (p === '/api/admin/user-chats') {
      // Every chat of one user (admin Users list -> tap user). The
      // overview only carries the latest 100 chats overall, so an
      // older user's chats could vanish from a client-side filter.
      const q = url.searchParams.get('id') || '';
      const u = db.users[q] || Object.values(db.users).find(x =>
        !x.isHost && x.username.toLowerCase() === q.toLowerCase());
      if (!u || u.isHost) return send(req, res, 404, { error: 'User not found.' });
      sweepStaleChats();
      const mine = Object.values(db.chats).filter(c => c.users.includes(u.id));
      mine.forEach(c => materializeHost(c));
      const lastAt = c => c.messages.length ? c.messages[c.messages.length - 1].at : c.createdAt;
      mine.sort((a, b) => lastAt(b) - lastAt(a));
      return send(req, res, 200, {
        user: { id: u.id, username: u.username, emoji: u.emoji, gender: u.gender, isGuest: !!u.isGuest, contact: u.contact||'', phone:u.phone||'', email:u.email||'',
          banned: !!u.banned, isAdmin: !!u.isAdmin, online: isOnlineUser(u),
          createdAt: u.createdAt, lastSeen: u.lastSeen },
        totalChats: mine.length,
        chats: mine.slice(0, 500).map(c => ({
          chatId: c.id, favorite: c.favorite, isHost: !!c.isHost,
          archived: !!c.archived, active: !!c.active, createdAt: c.createdAt, endedAt:c.endedAt||null,
          users: c.users.map(x => db.users[x]?.username || 'BD Stranger'),
          participants:c.users.map(adminParticipant), partner: c.users.filter(x => x !== u.id)
            .map(x => db.users[x]?.username || 'BD Stranger').join(', '),
          lastAt: lastAt(c), messageCount: c.messages.length,
          lastMessage: c.messages.length ? c.messages[c.messages.length - 1].text : '' })) });
    }
    if (p === '/api/admin/chat') {
      sweepStaleChats();
      const chat = db.chats[url.searchParams.get('id')];
      if (!chat) return send(req, res, 404, { error: 'Chat not found.' });
      materializeHost(chat);
      return send(req, res, 200, { chatId:chat.id, isHost:!!chat.isHost, favorite:!!chat.favorite, active:!!chat.active, archived:!!chat.archived, createdAt:chat.createdAt, endedAt:chat.endedAt||null,
        users: chat.users.map(x => db.users[x]?.username || 'BD Stranger'), participants:chat.users.map(adminParticipant),
        messages: chat.messages.map(m => ({ from: db.users[m.from]?.username || 'BD Stranger', fromId:m.from, side:Math.max(0,chat.users.indexOf(m.from)), text: m.text, at: m.at })) });
    }
    if (p === '/api/admin/ban' && req.method === 'POST') {
      const u = db.users[body.userId] || Object.values(db.users).find(x=>x.username.toLowerCase()===String(body.username||'').toLowerCase());
      if (!u || u.isHost) return send(req, res,404,{error:'User not found.'});
      if (u.isAdmin) return send(req, res,400,{error:'Admin cannot be banned.'});
      u.banned = body.banned!==false; if(u.banned){u.waiting=false; const c=chatOf(u.id); if(c)archiveChat(c);}
      save(); return send(req, res,200,{ok:true,username:u.username,banned:u.banned});
    }
    if (p === '/api/admin/report-action' && req.method === 'POST') {
      const r=db.reports.find(x=>x.id===body.id); if(!r) return send(req, res,404,{error:'Report not found.'});
      const act=String(body.action||'');
      if(act==='resolve')r.status='resolved'; else if(act==='dismiss')r.status='dismissed'; else if(act==='reopen')r.status='open';
      else if(act==='ban'){ const u=Object.values(db.users).find(x=>x.username===r.against); if(u&&!u.isAdmin&&!u.isHost){u.banned=true;u.waiting=false;const c=chatOf(u.id);if(c)archiveChat(c);} r.status='resolved'; }
      else return send(req, res,400,{error:'Unknown action.'});
      r.actionAt=now(); save(); return send(req, res,200,{ok:true,status:r.status});
    }
    if (p === '/api/admin/change-password' && req.method === 'POST') {
      const current = String(body.currentPassword || '');
      const next = String(body.newPassword || '');
      const envOk = ADMIN_PASSWORD && !(db.settings && db.settings.adminPasswordChanged) &&
        current.length === ADMIN_PASSWORD.length &&
        crypto.timingSafeEqual(Buffer.from(current), Buffer.from(ADMIN_PASSWORD));
      if (!envOk && hashPw(current, me.salt) !== me.pw)
        return send(req, res, 401, { error: 'Current password is wrong.' });
      if (next.length < 6)
        return send(req, res, 400, { error: 'New password must be at least 6 characters.' });
      me.salt = crypto.randomBytes(8).toString('hex');
      me.pw = hashPw(next, me.salt);
      me.token = crypto.randomBytes(24).toString('hex'); me.tokens = [me.token]; // other admin sessions invalidated
      db.settings = db.settings || {}; db.settings.adminPasswordChanged = true;
      save();
      return send(req, res, 200, { ok: true, token: me.token });
    }
    if (p === '/api/admin/reset-user-password' && req.method === 'POST') {
      const target = db.users[body.userId];
      if (!target || target.isHost) return send(req, res, 404, { error: 'User not found.' });
      if (target.isAdmin) return send(req, res, 400, { error: 'Use Controls → Change admin password for the admin account.' });
      const next = String(body.newPassword || '');
      if (next.length < 6)
        return send(req, res, 400, { error: 'New password must be at least 6 characters.' });
      target.salt = crypto.randomBytes(8).toString('hex');
      target.pw = hashPw(next, target.salt);
      target.token = crypto.randomBytes(24).toString('hex'); target.tokens = []; // user sessions invalidated
      save();
      return send(req, res, 200, { ok: true, username: target.username });
    }
    if (p === '/api/admin/delete-user' && req.method === 'POST') {
      // Safe demo/test cleanup (20 Dec 2026): explicit userId + typed
      // exact username required. Admin, host and the two real Facebook
      // guests are hard-protected server-side, whatever the UI sends.
      const PROTECTED = ['demo_boss', 'asif', 'tamimiqbal33112'];
      const u = db.users[body.userId];
      if (!u || u.isHost) return send(req, res, 404, { error: 'User not found.' });
      if (u.isAdmin || PROTECTED.includes(u.username.toLowerCase()))
        return send(req, res, 400, { error: 'This account is protected and cannot be deleted.' });
      if (String(body.confirmUsername || '') !== u.username)
        return send(req, res, 400, { error: 'Type the exact username to confirm deletion.' });
      const uid = u.id, uname = u.username;
      let chatsRemoved = 0;
      for (const [cid, c] of Object.entries(db.chats))
        if (c.users.includes(uid)) { delete db.chats[cid]; chatsRemoved++; }
      for (const other of Object.values(db.users)) {
        other.blocked = (other.blocked || []).filter(x => x !== uid);
        other.unpaired = (other.unpaired || []).filter(x => x !== uid);
      }
      db.reports = (db.reports || []).filter(r => r.by !== uname && r.against !== uname);
      delete db.users[uid];
      // Tombstone by id only: merge cannot resurrect this account, but
      // the username stays free for a fresh registration.
      db.deletedUsers = db.deletedUsers || {};
      db.deletedUsers[uid] = { username: uname, at: now() };
      try { rebuildUserIndexes(); } catch {}
      save();
      return send(req, res, 200, { ok: true, deleted: uname, chatsRemoved,
        usersLeft: Object.values(db.users).filter(x => !x.isHost).map(x => x.username) });
    }
    if (p === '/api/admin/contact-action' && req.method === 'POST') {
      const m = (db.contactMessages||[]).find(x => x.id === body.id);
      if (!m) return send(req, res, 404, { error: 'Contact message not found.' });
      const act = String(body.action || '');
      if (act === 'resolve') m.status = 'resolved';
      else if (act === 'reopen') m.status = 'open';
      else if (act === 'delete') db.contactMessages = db.contactMessages.filter(x => x.id !== m.id);
      else return send(req, res, 400, { error: 'Unknown action.' });
      save(); return send(req, res, 200, { ok: true, status: m.status });
    }
    if (p === '/api/admin/settings' && req.method === 'POST') {
      if(body.hostEnabled!==undefined)db.settings.hostEnabled=!!body.hostEnabled;
      for(const k of ['autoFlagSpam','autoBanReports','requireReportReason'])
        if(body[k]!==undefined)db.settings[k]=!!body[k];
      if(body.announcement!==undefined)db.settings.announcement=String(body.announcement||'').slice(0,300);
      save(); return send(req, res,200,{ok:true,settings:db.settings});
    }
    if (p === '/api/admin/export' && req.method === 'GET') {
      const type=url.searchParams.get('type')||'users';
      const csv=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
      let rows=[];
      if(type==='users')rows=[['username','phone','email','contact','gender','lookingFor','interests','source','utm_source','utm_medium','utm_campaign','createdAt','lastSeen','loginCount','activeDays','banned'],...Object.values(db.users).filter(u=>!u.isHost).map(u=>[u.username,u.phone||'',u.email||'',u.contact||'',u.gender,u.lookingFor,(u.interests||[]).join('|'),u.source||'',u.utm_source||'',u.utm_medium||'',u.utm_campaign||'',new Date(u.createdAt).toISOString(),new Date(u.lastSeen).toISOString(),u.loginCount||0,(u.loginDays||[]).length,u.banned?'yes':'no'])];
      else if(type==='traffic')rows=[['source','visits','users','conversionPct','sharePct','visitsToday','usersToday'],...analytics().sources.map(x=>[x.source,x.visits,x.users,x.conversion,x.share,x.visitsToday,x.usersToday])];
      else if(type==='chats')rows=[['chatId','users','isHost','favorite','active','createdAt','messageCount','lastMessage'],...Object.values(db.chats).map(c=>[c.id,c.users.map(x=>db.users[x]?.username||'').join(' / '),c.isHost?'yes':'no',c.favorite?'yes':'no',c.active?'yes':'no',new Date(c.createdAt).toISOString(),c.messages.length,c.messages.length?c.messages[c.messages.length-1].text:''])];
      else if(type==='reports')rows=[['id','by','against','reason','status','at'],...db.reports.map(r=>[r.id,r.by,r.against,r.reason,r.status||'open',new Date(r.at).toISOString()])];
      else if(type==='analytics'){const a=analytics();rows=[['metric','value'],...Object.entries(a).filter(([,v])=>typeof v!=='object').map(([k,v])=>[k,v]),['retentionD1',a.retention.d1],['retentionD7',a.retention.d7],['totalMale',a.gender.totalMale],['totalFemale',a.gender.totalFemale],['onlineMale',a.gender.onlineMale],['onlineFemale',a.gender.onlineFemale]];}
      else return send(req, res,400,{error:'Unknown export type.'});
      const bodyCsv=rows.map(r=>r.map(csv).join(',')).join('\n');
      res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="bd-stranger-'+type+'.csv"'});
      return res.end(bodyCsv);
    }
  }

  return send(req, res, 404, { error: 'Not found' });
 } catch (e) { console.error('request error', req.method, req.url, e && e.stack || e); try { if (!res.headersSent) return send(req, res, 500, { error: 'Server error' }); res.end(); } catch {} }
});

initDb().then(() => server.listen(PORT, () => console.log('BD Stranger running on port', PORT)))
  .catch(e => { console.error('FATAL init:', e.message); process.exit(1); });
