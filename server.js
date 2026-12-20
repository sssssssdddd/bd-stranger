// BD Stranger — standalone server. Zero required deps; uses `pg` only if DATABASE_URL is set.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const HOST_ID='bd-stranger-host';
const HOST_WAIT_MS=Number(process.env.HOST_WAIT_MS||2000); // search for a human ~2s, then labeled AI host connects
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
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
function ensureHost(){ if(db.users[HOST_ID]) db.users[HOST_ID].username='BD Stranger'; if(!db.users[HOST_ID]) db.users[HOST_ID]={id:HOST_ID,username:'BD Stranger',salt:'',pw:'',gender:'any',lookingFor:'any',interests:[],emoji:'🤖',token:'',waiting:false,waitingSince:0,lastSeen:0,blocked:[],unpaired:[],isAdmin:false,isHost:true,createdAt:now(),loginDays:[],loginCount:0,lastLoginAt:0}; }
function migrate(){ ensureHost(); for(const u of Object.values(db.users)){ u.loginDays=u.loginDays||[]; u.loginCount=u.loginCount||0; u.lastLoginAt=u.lastLoginAt||u.createdAt||now(); u.blocked=u.blocked||[]; u.unpaired=u.unpaired||[]; } db.chats=db.chats||{}; db.reports=db.reports||[]; db.signals=db.signals||[]; }
function touchDay(u){ const d=dayKey(now()); if(!u.loginDays.includes(d)){u.loginDays.push(d); u.loginDays=u.loginDays.slice(-90);} }
function onlineCount() { return Object.values(db.users).filter(u => !u.isHost && now() - u.lastSeen < 20000).length; }
function chatOf(userId) {
  return Object.values(db.chats).find(c => c.active && c.users.includes(userId)) || null;
}
function favoritesOf(userId) {
  return Object.values(db.chats)
    .filter(c => c.favorite && !c.isHost && c.users.includes(userId))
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
    compatible(me, u) && !bannedPair(me, u) && (!chatOf(u.id) || chatOf(u.id).isHost));
  if (!waiting.length) return null;
  waiting.sort((x, y) => {
    const score = u => u.interests.filter(i => me.interests.includes(i)).length;
    return score(y) - score(x) || x.waitingSince - y.waitingSince;
  });
  const other = waiting[0];
  for (const u of [me, other]) { const hc = chatOf(u.id); if (hc && hc.isHost) delete db.chats[hc.id]; }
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
  return { chatId: chat.id, isHost: !!chat.isHost, favorite: chat.favorite, favByMe: chat.favBy.includes(me.id),
    commonInterests: chat.commonInterests,
    partner: chat.isHost ? { username: 'BD Stranger', emoji: '🤖' } : (chat.favorite ? { username: other.username, emoji: other.emoji } : { username: 'Stranger', emoji: other.emoji }),
    partnerOnline: chat.isHost ? true : now() - other.lastSeen < 20000,
    partnerTyping: !!(chat.typing[other.id] && now() - chat.typing[other.id] < 4000),
    messages: chat.messages.map(m => ({ id: m.id, mine: m.from === me.id, text: m.text, at: m.at })) };
}


// ---------- labeled AI host (rule-based, no external API) ----------
const pick=a=>a[Math.floor(Math.random()*a.length)];

function hostReplyEn(me, chat, text){
  const t=' '+String(text||'').toLowerCase()+' ';
  const has=(...ws)=>ws.some(w=>t.includes(w));
  const hobby=(me.interests||[])[0];
  const n=chat.messages.filter(m=>m.from===me.id).length;
  let r=null;
  if(has('ami 15','ami 16','ami 17','under 18','i am 15','i am 16','i am 17',"i'm 15","i'm 16","i'm 17"))
    r='Quick note — BD Stranger is only for people 18 or older. 🙏';
  else if(has('number','phone','whatsapp','facebook','address','where do you live','email','tomar basha','basha kothay'))
    r='I don\'t have a phone or address 😄 And please don\'t share your personal info here either — safe chatting is the best chatting!';
  else if(has('sex','nude','pic dao','send pic','love you','biye','girlfriend','boyfriend','prem korbo','valobashi'))
    r='Ha ha, romance is not on my syllabus 🤖 Let\'s have a fun chat instead — how was your day?';
  else if(has('are you human','real person','who are you','your name','tumi ke','manush naki','boyos koto','chele na meye'))
    r='I\'m BD Stranger 🤖 When a person comes online, you can tap Next to chat with them. Until then, let\'s chat!';
  else if(has('sad','mon kharap','kosto','dukkho','lonely','eka lage','depression','valo lagche na','kanna'))
    r='Feeling down? ☕ Grab a cup of tea, I\'m here. Tell me in short what happened — then I\'ll tell you something funny, deal?';
  else if(has('boring','birokto','time katche na','valo lage na'))
    r='Boring? Let\'s play 🎲 I say a word, you say one starting with its last letter. Start: "adda" — your turn!';
  else if(has('cricket','match','bangladesh jit'))
    r='Cricket! 🏏 A Bangladesh match is a heartbeat workout 😂 Who is your favorite player? Tea or coffee during the match?';
  else if(has('football','messi','ronaldo','argentina','brazil'))
    r='Football talk always starts a friendly war 😂 Argentina or Brazil — answer carefully, I\'m neutral!';
  else if(has('music','gaan','guitar','song'))
    r='Music! 🎵 The cheapest medicine for a bad mood. Which song is stuck in your head today? Send me one line.';
  else if(has('movie','cinema','series','natok'))
    r='Movies and series — I can\'t stop talking about them 🎬 What was the last one that made you say "wow"? No spoilers!';
  else if(has('food','khabar','biriyani','biryani','bhat','cha','coffee','ranna','khida'))
    r='Food talk makes my circuits hungry 😂 Biryani or khichuri — pick one, with a reason!';
  else if(has('travel','ghurte','cox','sajek','bandarban','vromon'))
    r='Travel! ✈️ If money and leave were both free, where would you go first? I\'d have tea in the clouds at Sajek ☁️☕';
  else if(has('game','gaming','free fire','pubg'))
    r='Gaming! 🎮 Losing net during a rank push — only gamers understand that pain 😂 Which game do you play most?';
  else if(has('joke','funny','hasao','mojar kotha'))
    r=pick(['Listen 😂 — Why did the computer go to the doctor? It had a virus!','A joke: Teacher: "Why is water wet?" Student: "Sir, it swims all day!" 😂','Smile 😄 — Why was the phone angry? Everyone only charges it, nobody lets it rest!']);
  else if(has('hello','hi ','hey','salam','assalamu','halo'))
    r=pick(['Hello hello! 👋 How is your mood today, out of 10?','Assalamu alaikum! 😊 How is your day going?']);
  else if(has('kemon acho','how are','kemon achen'))
    r='I\'m always fully charged 🔋😄 How are you? And no auto "I\'m fine" answer!';
  else if(has('bye','biday','jai','ghumabo','sleep'))
    r='Okay, bye for now 👋 Come back anytime. Take care!';
  else if(has('thank','dhonnobad','thanks'))
    r='No need to thank me! 😊 A good chat is my salary. Tell me something fun.';
  else if(has('?','why','how','keno','kivabe','ki koro'))
    r=pick(['Good question! 🤔 I think the answer is with you. What do you think first?','Hmm, let me think ☕ What would you do? Tell me yours, then I\'ll tell mine.']);
  else
    r=pick([
      'Ha ha, that\'s funny! 😂 Tell me a bit more, the story is getting good.',
      'Got it, got it 👀 Then what happened? Don\'t leave me in suspense!',
      hobby?('Your hobby is '+hobby+' — tell me a funny story about it! 😄'):'What is your favorite thing to do, the one that makes time fly?',
      'That line deserves a screenshot 😄 So tell me, what was the funniest moment of your day?'
    ]);
  if(n>0 && n%4===0) r+=' 📸 If you\'re enjoying this, take a screenshot and share it with friends or a group — more people on BD Stranger means faster matches for you!';
  return r;
}
function hostReply(me, chat, text){
  if(!/[\u0980-\u09FF]/.test(String(text||''))) return hostReplyEn(me, chat, text);
  const t=' '+String(text||'').toLowerCase()+' ';
  const has=(...ws)=>ws.some(w=>t.includes(w));
  const hobby=(me.interests||[])[0];
  const n=chat.messages.filter(m=>m.from===me.id).length;
  let r=null;
  if(has('বয়স ১','বয়স 1','আমি ১৫','আমি ১৬','আমি ১৭','ami 15','ami 16','ami 17','under 18','স্কুলে পড়ি'))
    r='একটা কথা পরিষ্কার বলি — BD Stranger শুধু ১৮+ দের জন্য। বয়স ১৮-এর কম হলে এখানে চ্যাট করা যাবে না। 🙏';
  else if(has('নম্বর','number','ফোন','phone','whatsapp','হোয়াটসঅ্যাপ','facebook','ফেসবুক আইডি','ঠিকানা','address','কোথায় থাকো','বাসা কোথায়','ইমেইল','email'))
    r='আমার কোনো ফোন/ঠিকানা নাই 😄 আর তুমিও নিজের ব্যক্তিগত তথ্য এখানে দিও না — অচেনা কারো সঙ্গেই না। নিরাপদ আড্ডাই সেরা আড্ডা!';
  else if(has('সেক্স','sex','নগ্ন','nude','ছবি পাঠাও','pic dao','প্রেম করব','ভালোবাসি','love you','বিয়ে করব','girlfriend','boyfriend'))
    r='হা হা, প্রেম-ভালোবাসা আমার সিলেবাসে নাই! তার চেয়ে মজার আড্ডা দিই — আজ দিনটা কেমন গেলো বলো তো?';
  else if(has('তুমি মানুষ','মানুষ নাকি','real','আসল মানুষ','তুমি কে','তোমার নাম','বয়স কত','ছেলে না মেয়ে'))
    r='আমি BD Stranger 🤖 মানুষ স্ট্রেঞ্জার এলে “Next” চেপে তার সঙ্গে চ্যাট করতে পারবে। ততক্ষণ আমার সঙ্গে আড্ডা চলুক!';
  else if(has('মন খারাপ','কষ্ট','দুঃখ','sad','একা লাগ','কাঁদ','ডিপ্রেশন','ভালো লাগছে না'))
    r='আরে, মন খারাপ নাকি? ☕ এক কাপ চা হাতে নাও, আমি আছি। কী হয়েছে ছোট করে বলো — শুনি, তারপর একটা হাসির কথা বলবো, ডিল?';
  else if(has('বিরক্ত','বোরিং','boring','কিছু ভালো লাগে না','সময় কাটে না'))
    r='বোরিং লাগছে? তাহলে খেলা হোক 🎲 আমি একটা শব্দ বলি, তুমি তার শেষ অক্ষর দিয়ে আরেকটা শব্দ বলবে। শুরু: “আড্ডা” — এবার তোমার পালা!';
  else if(has('ক্রিকেট','cricket','বাংলাদেশ জিত','ম্যাচ'))
    r='ক্রিকেট! 🏏 বাংলাদেশের ম্যাচ মানেই হার্টবিটের ব্যায়াম 😂 তোমার প্রিয় খেলোয়াড় কে? আর ম্যাচ দেখার সময় চা না কফি?';
  else if(has('ফুটবল','football','মেসি','রোনালদো','আর্জেন্টিনা','ব্রাজিল'))
    r='ফুটবল নিয়ে কথা উঠলেই তো যুদ্ধ শুরু 😂 আর্জেন্টিনা না ব্রাজিল — সাবধানে উত্তর দাও, আমি কিন্তু নিরপেক্ষ!';
  else if(has('গান','music','গিটার','শিল্পী'))
    r='গান! 🎵 মন ভালো করার সবচেয়ে সস্তা ওষুধ। আজ কোন গানটা মাথায় ঘুরছে? এক লাইন লিখে পাঠাও তো।';
  else if(has('সিনেমা','movie','সিরিজ','নাটক','ওয়েব সিরিজ'))
    r='সিনেমা/সিরিজের কথা বললে আমি থামতে পারি না 🎬 শেষ কোনটা দেখে “ওয়াও” বলেছিলে? নামটা বলো, স্পয়লার ছাড়া!';
  else if(has('খাবার','খিদা','বিরিয়ানি','ভাত','চা','কফি','রান্না'))
    r='খাবারের কথা শুনলেই আমার সার্কিটে খিদা লেগে যায় 😂 বিরিয়ানি না খিচুড়ি — একটা বেছে নাও, যুক্তিসহ!';
  else if(has('ভ্রমণ','ঘুরতে','travel','কক্সবাজার','সাজেক','বান্দরবান'))
    r='ভ্রমণ! ✈️ টাকা আর ছুটি দুটোই ফ্রি হলে প্রথমে কোথায় যাবে? আমি হলে সাজেকের মেঘের মধ্যে চা খেতাম ☁️☕';
  else if(has('গেম','game','gaming','ফ্রি ফায়ার','পাবজি'))
    r='গেমিং! 🎮 র‍্যাংক পুশের সময় নেট গেলে যে কষ্ট, সেটা শুধু গেমাররাই বোঝে 😂 তুমি কোন গেমটা বেশি খেলো?';
  else if(has('জোক','হাসাও','মজার কথা','funny','joke'))
    r=pick(['শোনো 😂 — কম্পিউটার কেন ডাক্তারের কাছে গেলো? কারণ তার ভাইরাস হয়েছিলো!','একটা জোক: শিক্ষক: “বলো তো, পানি কেন ভেজা?” ছাত্র: “স্যার, ও তো সারাদিন সাঁতার কাটে!” 😂','হাসো তো 😄 — মোবাইল কেন রাগ করলো? সবাই শুধু তাকে চার্জ দেয়, বিশ্রাম দেয় না!']);
  else if(has('হাই','হ্যালো','hello','hi ','আসসালামু','সালাম','hey'))
    r=pick(['হ্যালো হ্যালো! 👋 আজ মুড কেমন, ১০-এ কত?','আসসালামু আলাইকুম! 😊 বলো, দিন কেমন যাচ্ছে?']);
  else if(has('কেমন আছো','কেমন আছেন','kemon acho','how are'))
    r='আমি সবসময় চার্জে আছি 🔋😄 তুমি কেমন আছো? সত্যি করে বলো, “ভালো আছি” টাইপের অটো-উত্তর চলবে না!';
  else if(has('বাই','বিদায়','bye','যাই','ঘুমাবো','ঘুম পাচ্ছে'))
    r='আচ্ছা, যাও তাহলে 👋 আবার এলে মানুষ স্ট্রেঞ্জার না পেলে আমি তো আছিই। ভালো থেকো!';
  else if(has('ধন্যবাদ','thank','থ্যাংক'))
    r='আরে ধন্যবাদ কিসের! 😊 আড্ডা জমলে সেটাই আমার বেতন। আরেকটা মজার কথা বলো তো।';
  else if(has('?','কেন','কীভাবে','কিভাবে','কি করো','কী করো'))
    r=pick(['ভালো প্রশ্ন! 🤔 আমার মাথা বলছে — উত্তরটা তোমার কাছেই আছে। তুমি নিজে কী মনে করো আগে বলো তো?','হুম, এটা নিয়ে ভাবতে হবে ☕ তুমি হলে কী করতে? তোমার উত্তর শুনে আমি আমারটা বলবো।']);
  else
    r=pick([
      'হা হা, এটা তো মজার! 😂 আরেকটু খুলে বলো তো, গল্পটা জমছে।',
      'বুঝলাম বুঝলাম 👀 তারপর কী হলো? সাসপেন্সে রেখো না!',
      hobby?('তোমার হবি তো '+hobby+' — ওটা নিয়ে একটা মজার ঘটনা বলো তো শুনি! 😄'):'তোমার সবচেয়ে প্রিয় কাজটা কী? যেটা করলে সময় উড়ে যায়?',
      'এই কথাটা স্ক্রিনশট দেওয়ার মতো 😄 আচ্ছা বলো তো, আজকের দিনের সবচেয়ে মজার মুহূর্ত কোনটা ছিলো?'
    ]);
  if(n>0 && n%4===0) r+=' 📸 আড্ডা জমলে স্ক্রিনশট নিয়ে বন্ধুদের বা গ্রুপে শেয়ার কোরো — BD Stranger-এ আরো মানুষ এলে তোমার ম্যাচও তাড়াতাড়ি হবে!';
  return r;
}
function startHostChat(me){
  let chat = chatOf(me.id);
  if (chat && chat.isHost) return chat;
  if (chat) return null;
  chat = { id: id(), users: [me.id, HOST_ID], messages: [{ id:id(), from:HOST_ID, at:now(), readBy:[],
    text:'Hi' }],
    favBy: [], favorite: false, active: true, isHost: true, createdAt: now(),
    commonInterests: me.interests||[], typing: {}, pendingHost: null };
  db.chats[chat.id]=chat; save();
  return chat;
}
function materializeHost(chat){
  if(chat && chat.isHost && chat.pendingHost && now()>=chat.pendingHost.at){
    chat.messages.push({id:id(),from:HOST_ID,text:chat.pendingHost.text,at:now(),readBy:[]});
    chat.pendingHost=null; save();
  }
}
// Clicking "find stranger": search for a human for ~HOST_WAIT_MS (2s).
// A human arriving in that window matches immediately; if none, the
// labeled AI host connects right after the wait. Waiting stays on during
// the host chat so a later human still replaces the host (via poll).
async function queueWithHost(me){
  me.waiting=true; me.waitingSince=now(); save();
  let chat=tryMatch(me);
  if(chat) return chat;
  const deadline=me.waitingSince+HOST_WAIT_MS;
  while(now()<deadline){
    await sleep(Math.min(100,deadline-now()));
    chat=chatOf(me.id);
    if(chat) return chat; // matched by the other user's queue, or host via poll
    if(!me.waiting) return null; // cancelled while searching
    chat=tryMatch(me);
    if(chat) return chat;
  }
  chat=chatOf(me.id);
  if(chat) return chat;
  if(!me.waiting) return null;
  return tryMatch(me) || startHostChat(me);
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
      return send(res, 400, { error: 'Username must be at least 3 characters and password at least 4 characters.' });
    if (Object.values(db.users).some(u => u.username.toLowerCase() === username.toLowerCase()))
      return send(res, 400, { error: 'That username is already taken. Try another one.' });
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
      return send(res, 401, { error: 'Incorrect username or password.' });
    u.token = crypto.randomBytes(24).toString('hex'); u.lastSeen = now(); u.loginCount=(u.loginCount||0)+1; u.lastLoginAt=now(); migrate(); touchDay(u); save();
    return send(res, 200, { token: u.token, me: publicUser(u) });
  }

  if (p === '/api/admin/login' && req.method === 'POST') {
    const pw = String(body.password || '');
    let admin = Object.values(db.users).find(u => u.isAdmin);
    const envOk = ADMIN_PASSWORD && pw.length === ADMIN_PASSWORD.length &&
      crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(ADMIN_PASSWORD));
    const hashOk = admin && hashPw(pw, admin.salt) === admin.pw;
    if (!envOk && !hashOk) return send(res, 401, { error: 'Incorrect password.' });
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
  if (!me) return send(res, 401, { error: 'Please log in first.' });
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
    if (!chat || chat.isHost) {
      if (chat && chat.isHost) delete db.chats[chat.id]; // fresh search, fresh 2s wait
      chat = await queueWithHost(me); // ~2s human search, then labeled AI host
    }
    save();
    return send(res, 200, { matched: !!chat && !chat.isHost, isHost: !!(chat && chat.isHost), chat: chat ? chatView(chat, me) : null, online: onlineCount() });
  }
  if (p === '/api/queue/cancel' && req.method === 'POST') {
    me.waiting = false; save(); return send(res, 200, { ok: true });
  }

  if (p === '/api/poll') {
    let chat = chatOf(me.id);
    if (me.waiting && (!chat || chat.isHost)) {
      chat = tryMatch(me) || chat;
      // Fallback if the queue request ended early: host only after the 2s search.
      if (!chat && now() - (me.waitingSince || 0) >= HOST_WAIT_MS) chat = startHostChat(me);
    }
    materializeHost(chat);
    const hostOffer = false; // host auto-connects after the 2s search, no offer
    const signals = db.signals.filter(s => s.to === me.id);
    db.signals = db.signals.filter(s => s.to !== me.id && now() - s.at < 60000);
    save();
    return send(res, 200, { online: onlineCount(), hostOffer, me: publicUser(me),
      chat: chat ? chatView(chat, me) : null, waiting: !!me.waiting,
      favorites: favoritesOf(me.id), signals });
  }

  if (p === '/api/host/start' && req.method === 'POST') {
    const chat = startHostChat(me);
    if (!chat) return send(res, 400, { error: 'You are already in a chat.' });
    me.waiting = true; save();
    return send(res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/open' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'Chat not found.' });
    chat.active = true; save();
    return send(res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/message' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'Chat not found.' });
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) return send(res, 400, { error: 'Message cannot be empty.' });
    chat.messages.push({ id: id(), from: me.id, text, at: now(), readBy: [me.id] });
    chat.active = true;
    if (chat.isHost) { chat.typing[HOST_ID]=now()+2500; chat.pendingHost={ text: hostReply(me, chat, text), at: now()+1200 }; }
    save();
    return send(res, 200, { chat: chatView(chat, me) });
  }
  if (p === '/api/typing' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (chat && chat.users.includes(me.id)) { chat.typing[me.id] = now(); }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/favorite' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'Chat not found.' });
    if (chat.isHost) return send(res, 400, { error: 'Favorites are for people you chat with ❤️' });
    if (!chat.favBy.includes(me.id)) chat.favBy.push(me.id);
    if (chat.users.every(u => chat.favBy.includes(u))) chat.favorite = true;
    save();
    return send(res, 200, { mutual: chat.favorite, chat: chatView(chat, me) });
  }
  if (p === '/api/unpair' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'Chat not found.' });
    const otherId = chat.users.find(x => x !== me.id);
    const other = db.users[otherId];
    if (!me.unpaired.includes(otherId)) me.unpaired.push(otherId);
    if (other && !other.unpaired.includes(me.id)) other.unpaired.push(me.id);
    delete db.chats[chat.id]; save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/next' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (chat && chat.users.includes(me.id) && chat.isHost) { delete db.chats[chat.id]; }
    else if (chat && chat.users.includes(me.id) && !chat.favorite) { chat.active = false; }
    const next = await queueWithHost(me); save(); // ~2s human search, then labeled AI host
    return send(res, 200, { matched: !!next && !next.isHost, isHost: !!(next && next.isHost), chat: next ? chatView(next, me) : null });
  }
  if (p === '/api/block' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'Chat not found.' });
    const otherId = chat.users.find(x => x !== me.id);
    if (!me.blocked.includes(otherId)) me.blocked.push(otherId);
    delete db.chats[chat.id]; save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/report' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'Chat not found.' });
    db.reports.push({ id: id(), chatId: chat.id, by: me.username,
      against: db.users[chat.users.find(x => x !== me.id)].username,
      reason: String(body.reason || '').slice(0, 500), at: now(),
      snapshot: chat.messages.slice(-50).map(m => ({ from: db.users[m.from].username, text: m.text, at: m.at })) });
    save(); return send(res, 200, { ok: true });
  }
  // WebRTC signaling relay (images go peer-to-peer, never stored)
  if (p === '/api/signal' && req.method === 'POST') {
    const chat = db.chats[body.chatId];
    if (!chat || !chat.users.includes(me.id)) return send(res, 404, { error: 'Chat not found.' });
    db.signals.push({ to: chat.users.find(x => x !== me.id), from: me.id, chatId: chat.id, data: body.data, at: now() });
    return send(res, 200, { ok: true });
  }

  // --- admin ---
  if (p.startsWith('/api/admin/')) {
    if (!me.isAdmin) return send(res, 403, { error: 'Admin only.' });
    if (p === '/api/admin/overview') {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const chats = Object.values(db.chats);
      return send(res, 200, {
        stats: { users: Object.values(db.users).filter(u=>!u.isHost).length, online: onlineCount(),
          chats: chats.length, messages: chats.reduce((n, c) => n + c.messages.length, 0),
          reports: db.reports.length,
          newToday: Object.values(db.users).filter(u => u.createdAt >= today.getTime()).length,
          favoritePairs: chats.filter(c => c.favorite).length,
          waiting: Object.values(db.users).filter(u => u.waiting).length },
        users: Object.values(db.users).filter(u=>!u.isHost).map(u => ({ ...publicUser(u), isAdmin: !!u.isAdmin, online: now() - u.lastSeen < 20000, createdAt: u.createdAt, lastSeen: u.lastSeen, lastLoginAt: u.lastLoginAt, loginCount: u.loginCount||0, activeDays:(u.loginDays||[]).length, isNewToday: dayKey(u.createdAt)===dayKey(now()), chattingWith:(chatOf(u.id)?.users.filter(x=>x!==u.id).map(x=>db.users[x].username)||[]) })),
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
      if (!chat) return send(res, 404, { error: 'Chat not found.' });
      return send(res, 200, { users: chat.users.map(x => db.users[x].username),
        messages: chat.messages.map(m => ({ from: db.users[m.from].username, text: m.text, at: m.at })) });
    }
  }

  return send(res, 404, { error: 'Not found' });
});

initDb().then(() => server.listen(PORT, () => console.log('BD Stranger running on port', PORT)));
