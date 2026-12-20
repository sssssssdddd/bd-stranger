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
    if(words.some(w=>t.includes(w))) return name;
  }
  return null;
}

function hostReply(me, chat, text){
  const raw=String(text||'').trim();
  const lang=hostLang(raw);
  const t=' '+raw.toLowerCase().replace(/[?!.,।…]+/g,' ')+' ';
  const has=(...ws)=>ws.some(w=>t.includes(w));
  const st=chat.hostState=chat.hostState||{topic:null,last:null,turns:0};
  st.turns++;
  const hobby=(me.interests||[])[0];
  const F=arr=>pickFresh(chat,arr);
  let r=null, intent=null;

  // --- safety first ---
  if(has('আমি ১৫','আমি ১৬','আমি ১৭','বয়স ১৫','বয়স ১৬','বয়স ১৭','ami 15','ami 16','ami 17','i am 15','i am 16','i am 17',"i'm 15","i'm 16","i'm 17",'under 18'))
    { intent='age'; r={bn:'একটা কথা পরিষ্কার বলি — BD Stranger শুধু ১৮ বা তার বেশি বয়সীদের জন্য। 🙏',
      bl:'Ekta kotha clear boli — BD Stranger shudhu 18 ba tar beshi boyoshider jonno. 🙏',
      en:'Just to be clear — BD Stranger is only for people 18 or older. 🙏'}[lang]; }
  else if(has('নম্বর দাও','ফোন নম্বর','whatsapp','হোয়াটসঅ্যাপ','facebook id','ফেসবুক আইডি','ঠিকানা দাও','বাসা কোথায়','basha kothay','where do you live','your number','phone number','email dao'))
    { intent='personal'; r=F({bn:['আমার নম্বর-ঠিকানা কিছুই নেই 😄 তুমিও নিজের ব্যক্তিগত তথ্য এখানে দিও না, কেমন?','এসব এখানে না দেওয়াই ভালো। বরং আড্ডা দিই — আজ দিন কেমন গেলো?'],
      bl:['Amar number-thikana kichui nei 😄 Tumio nijer personal info ekhane dio na, kemon?','Eshob ekhane na dewai valo. Borong adda di — ajke din kemon gelo?'],
      en:["I don't have a number or address 😄 And please don't share your personal info here either.","Better not to share those here. Let's chat instead — how was your day?"]}[lang]); }
  else if(has('সেক্স','sex','nude','নগ্ন','ছবি পাঠাও','pic dao','send pic','প্রেম করব','ভালোবাসি','love you','বিয়ে করব','biye korbo','girlfriend hobe','boyfriend hobe'))
    { intent='romance'; r=F({bn:['হা হা, ওসব আমার লিস্টে নেই 😄 মজার আড্ডা হোক বরং — আজ কী করলে সারাদিন?','আমি শুধু আড্ডার বন্ধু। বলো তো, আজকের সবচেয়ে মজার ঘটনা কী?'],
      bl:['Ha ha, oshob amar list e nei 😄 Mojar adda hok borong — ajke ki korle sharadin?','Ami shudhu addar bondhu. Bolo to, ajker sobcheye mojar ghotona ki?'],
      en:["Ha ha, that's not on my list 😄 Let's have a fun chat instead — what did you do today?",'I\'m just a chat buddy. Tell me, what was the funniest thing today?']}[lang]); }
  else if(has('তুমি মানুষ','মানুষ নাকি','আসল মানুষ','manush naki','are you human','real person','তুমি কে','tumi ke','who are you','তোমার নাম','tomar naam','your name','ছেলে না মেয়ে','chele na meye','boy or girl'))
    { intent='identity'; r=F({bn:['আমি BD Stranger 🤖 মানুষ এলে Next চেপে তার সঙ্গে কথা বলতে পারবে। ততক্ষণ আমি আছি — বলো, কেমন আছো?','আমি এই সাইটের হোস্ট। মানুষ স্ট্রেঞ্জার এলে তাকে পেয়ে যাবে। আপাতত আড্ডা চলুক?'],
      bl:['Ami BD Stranger 🤖 Manush ele Next chepe tar sathe kotha bolte parbe. Totokkhon ami achi — bolo, kemon acho?','Ami ei site er host. Manush stranger ele take peye jabe. Apatoto adda choluk?'],
      en:["I'm BD Stranger 🤖 When a person comes online, tap Next to chat with them. Until then, how are you?",'I host this site. A human stranger will show up soon enough — meanwhile, shall we chat?']}[lang]); }

  // --- greetings / how are you ---
  else if(has('কেমন আছো','কেমন আছেন','কেমন আছিস','কেমন আছ','kemon acho','kemon achen','kemon achis','how are you','how r u','hru'))
    { intent='howare'; r=F({bn:['ভালো আছি 😊 তুমি কেমন আছো?','ভালোই আছি। তোমার খবর কী?','আমি ভালো আছি, ধন্যবাদ! তুমি কেমন আছো আজ?'],
      bl:['Valo achi 😊 Tumi kemon acho?','Valoi achi. Tomar khobor ki?','Ami valo achi, dhonnobad! Tumi kemon acho ajke?'],
      en:["I'm good 😊 How are you?","Doing well. How about you?","I'm fine, thanks! How are you today?"]}[lang]); }
  else if(/^\s*(hi|hii+|hello|hey|হাই|হ্যালো|আসসালামু আলাইকুম|আসসালামু|সালাম|assalamu|salam|halo)([\s!.,।]|$)/.test(raw.toLowerCase()) && raw.length<25)
    { intent='greet'; r=F({bn:['হাই! কেমন আছো?','হ্যালো 😊 আজ দিন কেমন যাচ্ছে?','হাই হাই! কী খবর?'],
      bl:['Hi! Kemon acho?','Hello 😊 Ajke din kemon jacche?','Hi hi! Ki khobor?'],
      en:['Hi! How are you?','Hello 😊 How is your day going?',"Hey! What's up?"]}[lang]); }
  else if(has('ভালো আছি','ভাল আছি','ভালোই আছি','valo achi','bhalo achi','valoi achi',"i'm fine",'i am fine',"i'm good",'i am good','fine achi') && raw.length<40 && !has('ভালো লাগে না','valo lage na','not good','ভালো না'))
    { intent='fine'; r=F({bn:['শুনে ভালো লাগলো 😊 আজ কী করলে সারাদিন?','বাহ! তাহলে বলো, আজকের প্ল্যান কী?','ভালো থাকলেই ভালো। খাওয়া-দাওয়া হয়েছে তো?'],
      bl:['Shune valo laglo 😊 Ajke ki korle sharadin?','Bah! Tahole bolo, ajker plan ki?','Valo thaklei valo. Khawa-dawa hoyeche to?'],
      en:['Glad to hear that 😊 What did you do today?','Nice! So, what are your plans today?','Good to hear. Have you eaten yet?']}[lang]); }
  else if(has('ভালো না','ভালো নেই','মন খারাপ','mon kharap','ভালো লাগছে না','valo lagche na','sad','খারাপ আছি','kharap achi','not good','feeling down','কষ্ট','একা লাগ','eka lage','lonely'))
    { intent='sad'; r=F({bn:['আরে, কী হলো? মন খারাপ কেন?','শুনে খারাপ লাগলো। কী হয়েছে, বলবে?','মন খারাপ থাকলে কথা বললে হালকা লাগে। আমি শুনছি, বলো।'],
      bl:['Are, ki holo? Mon kharap keno?','Shune kharap laglo. Ki hoyeche, bolbe?','Mon kharap thakle kotha bolle halka lage. Ami shunchi, bolo.'],
      en:['Oh no, what happened? Why the bad mood?',"Sorry to hear that. Want to tell me what's wrong?",'Talking helps when you feel down. I\'m listening — go on.']}[lang]); }
  else if(has('কী করো','কি করো','কী করছো','কি করছো','ki koro','ki korcho','what are you doing','what do you do','কী করছিস'))
    { intent='doing'; r=F({bn:['তোমার সঙ্গেই আড্ডা দিচ্ছি 😄 তুমি কী করছো এখন?','এই তো, বসে বসে তোমার মেসেজের অপেক্ষা করছিলাম। তুমি কী করছো?'],
      bl:['Tomar sathei adda dicchi 😄 Tumi ki korcho ekhon?','Ei to, boshe boshe tomar message er opekkha korchilam. Tumi ki korcho?'],
      en:["Just chatting with you 😄 What are you up to?",'Waiting for your messages, as usual. What are you doing?']}[lang]); }
  else if(has('খেয়েছো','খাইছো','খেয়েছ','khaicho','khaiso','have you eaten','did you eat','খাওয়া হয়েছে'))
    { intent='ate'; r=F({bn:['আমার এখনো খাওয়া হয়নি 😄 তুমি খেয়েছো? কী খেলে?','এখনো খাইনি। তোমার খাওয়া হয়েছে?'],
      bl:['Amar ekhono khawa hoyni 😄 Tumi kheyecho? Ki khele?','Ekhono khaini. Tomar khawa hoyeche?'],
      en:["I haven't eaten yet 😄 Have you? What did you have?",'Not yet. Have you had your meal?']}[lang]); }
  else if(has('বোরিং','বিরক্ত লাগছে','boring','birokto','সময় কাটে না','somoy kate na','কিছু ভালো লাগে না'))
    { intent='bored'; r=F({bn:['বোরিং লাগলে আড্ডাই ওষুধ 😄 বলো তো, তোমার প্রিয় শখ কী?','তাহলে একটা খেলা খেলি? আমি শব্দ বলবো, তুমি শেষ অক্ষর দিয়ে আরেকটা বলবে। শুরু: আড্ডা!'],
      bl:['Boring lagle addai oshudh 😄 Bolo to, tomar priyo shokh ki?','Tahole ekta khela kheli? Ami shobdo bolbo, tumi shesh okkhor diye arekta bolbe. Shuru: adda!'],
      en:["A good chat is the cure for boredom 😄 Tell me, what's your favorite hobby?",'Let\'s play a word game then — I say a word, you continue from its last letter. Start: adda!']}[lang]); }
  else if(has('জোক','হাসাও','মজার কথা বলো','joke','funny bolo','hasao','make me laugh'))
    { intent='joke'; r=F({bn:['শোনো 😂 ছাত্র: স্যার, আমি হোমওয়ার্ক করিনি কারণ বাসায় বিদ্যুৎ ছিলো না। স্যার: তাহলে মোমবাতি জ্বালালে না কেন? ছাত্র: স্যার, ম্যাচ ছিলো না!','একটা বলি 😄 মোবাইল কেন কাঁদছিলো? কারণ তার চার্জ শেষ, আর কেউ পাত্তা দিচ্ছিলো না!','হাসো তো 😂 ডাক্তার: আপনার চোখে সমস্যা। রোগী: কীভাবে বুঝলেন? ডাক্তার: আপনি দরজা দিয়ে না ঢুকে জানালা দিয়ে ঢুকলেন!'],
      bl:['Shuno 😂 Chhatro: Sir, homework korini karon bashay current chilo na. Sir: Mombati jalale na keno? Chhatro: Sir, match chilo na!','Ekta boli 😄 Mobile keno kadchilo? Karon tar charge shesh, keu patta dicchilo na!','Hasho to 😂 Doctor: Apnar chokhe somossa. Rogi: Kibhabe bujhlen? Doctor: Apni dorja diye na dhuke janala diye dhuklen!'],
      en:['Here you go 😂 Student: Sir, I couldn\'t do homework, there was no electricity. Teacher: Why not light a candle? Student: Sir, there were no matches!','One more 😄 Why was the phone crying? Its charge was over and nobody cared!','Try this 😂 Doctor: You have an eye problem. Patient: How do you know? Doctor: You came in through the window!']}[lang]); }
  else if(has('ধন্যবাদ','dhonnobad','thank','থ্যাংক'))
    { intent='thanks'; r=F({bn:['আরে, ধন্যবাদ কিসের 😊 আরেকটা কথা বলো তো।','স্বাগতম! আড্ডা জমছে কিন্তু।'],
      bl:['Are, dhonnobad kisher 😊 Arekta kotha bolo to.','Shagotom! Adda jomche kintu.'],
      en:["You're welcome 😊 Tell me something else.",'Anytime! This chat is getting fun.']}[lang]); }
  else if(has('বাই','বিদায়','bye','যাই তাহলে','ঘুমাবো','ghumabo','ঘুম পাচ্ছে','good night','শুভ রাত্রি'))
    { intent='bye'; r=F({bn:['আচ্ছা, ভালো থেকো 👋 আবার এসো কিন্তু!','ঠিক আছে, বিদায়! আবার আড্ডা হবে।'],
      bl:['Accha, valo theko 👋 Abar esho kintu!','Thik ache, biday! Abar adda hobe.'],
      en:['Okay, take care 👋 Come back soon!','Alright, bye for now! We will chat again.']}[lang]); }
  else if(has('হা হা','হাহা','haha','😂','🤣','lol','মজা পেলাম','moja pelam'))
    { intent='laugh'; r=F({bn:['হাসি পেয়েছে তাহলে 😄 এবার তুমি একটা মজার কথা বলো তো।','তোমার হাসি দেখে আমারও হাসি পাচ্ছে 😂'],
      bl:['Hasi peyeche tahole 😄 Ebar tumi ekta mojar kotha bolo to.','Tomar hasi dekhe amaro hasi pacche 😂'],
      en:['Glad that made you laugh 😄 Now you tell me something funny.','Your laugh is contagious 😂']}[lang]); }

  // --- short answers: follow the current topic / last question ---
  if(!r && raw.length<=22 && has('হ্যাঁ','হুম','হ্যা','ha ','hmm','yes','yeah','yep','না','na ','no','nope','ঠিক আছে','thik ache','ok','okay','আচ্ছা','accha','acha','জানি না','jani na',"don't know",'dont know','হয়তো','hoyto','maybe')){
    intent='short';
    const topic=st.topic;
    const yes=has('হ্যাঁ','হ্যা','হুম','ha ','yes','yeah','yep','ঠিক আছে','thik ache','ok','okay','আচ্ছা','accha','acha');
    if(topic && HOST_TOPICS[topic]){
      r=F({bn:[yes?'তাহলে তো জমবে! আরেকটু বলো ওটা নিয়ে।':'আচ্ছা, তাহলে অন্য কিছু নিয়ে কথা বলি। তোমার প্রিয় শখ কী?',
               yes?'বাহ! ওটা নিয়ে তোমার সবচেয়ে মজার স্মৃতি কোনটা?':'ঠিক আছে। তাহলে বলো, অবসরে কী করতে ভালো লাগে?'],
           bl:[yes?'Tahole to jombe! Arektu bolo ota niye.':'Accha, tahole onno kichu niye kotha boli. Tomar priyo shokh ki?',
               yes?'Bah! Ota niye tomar sobcheye mojar sriti konta?':'Thik ache. Tahole bolo, obosore ki korte valo lage?'],
           en:[yes?'Nice, tell me more about it.':"Okay, let's talk about something else. What's your favorite hobby?",
               yes?'What is your funniest memory about it?':'Fair enough. What do you like doing in your free time?']}[lang]);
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
      if(prevTopic===topic && st.last==='topic:'+topic){
        r=F({bn:['আচ্ছা! আর বলো তো ওটা নিয়ে।','হুম, শুনছি। আর কী?','বাহ! তারপর?'],
             bl:['Accha! Ar bolo to ota niye.','Hmm, shunchi. Ar ki?','Bah! Tarpor?'],
             en:['Nice! Tell me more about it.','Hmm, listening. What else?','Oh! Then what?']}[lang]);
      } else {
        const lead={bn:['ওহ, এটা তো আমারও প্রিয় বিষয়!','এই বিষয়ে কথা বলতে আমার খুব ভালো লাগে।','বাহ, ভালো টপিক তুললে!'],
                    bl:['Oh, eta to amaro priyo bishoy!','Ei bishoye kotha bolte amar khub valo lage.','Bah, valo topic tulle!'],
                    en:['Oh, that is one of my favorite topics!','I love talking about this.','Nice topic!']}[lang];
        r=F(lead)+' '+F(HOST_TOPICS[topic].ask[lang]);
      }
    }
  }

  // --- questions we can answer simply ---
  if(!r && (raw.includes('?')||has('কেন','কীভাবে','কিভাবে','কখন','কোথায়','keno','kivabe','kokhon','kothay','why','how','when','where'))){
    intent='question';
    r=F({bn:['ভালো প্রশ্ন 🤔 তুমি নিজে কী মনে করো?','হুম, এটা নিয়ে তোমার মত কী আগে শুনি।','এটা তো ভাবার বিষয়। তুমি হলে কী করতে?'],
         bl:['Valo proshno 🤔 Tumi nije ki mone koro?','Hmm, eta niye tomar mot ki age shuni.','Eta to bhabar bishoy. Tumi hole ki korte?'],
         en:['Good question 🤔 What do you think?','Hmm, let me hear your take first.','That is worth thinking about. What would you do?']}[lang]);
  }

  // --- natural fallback: react + follow-up, rotating, topic-aware ---
  if(!r){
    intent='fallback';
    const pool={bn:['তাই নাকি? আরেকটু বলো তো শুনি।','হুম, বুঝলাম। তারপর?','আচ্ছা! এটা তো জানতাম না। আর কী হলো?','মজার তো! তুমি সাধারণত এমনই মজা করো?','শুনছি শুনছি 👀 এরপর কী?'],
                bl:['Tai naki? Arektu bolo to shuni.','Hmm, bujhlam. Tarpor?','Accha! Eta to jantam na. Ar ki holo?','Mojar to! Tumi sadharonoto emoni moja koro?','Shunchi shunchi 👀 Erpor ki?'],
                en:['Really? Tell me more.','Hmm, I see. Then what?',"Oh! I didn't know that. What else happened?",'That is fun! Are you always this fun?','Listening 👀 What next?']}[lang];
    if(hobby && st.turns>2) pool.push({bn:'আচ্ছা, তোমার হবি তো '+hobby+' — ওটা নিয়ে কিছু বলো তো।',
      bl:'Accha, tomar hobby to '+hobby+' — ota niye kichu bolo to.',
      en:'By the way, your hobby is '+hobby+' — tell me something about it.'}[lang]);
    if(st.topic && HOST_TOPICS[st.topic]) pool.push(F(HOST_TOPICS[st.topic].ask[lang]));
    r=F(pool);
  }

  st.last=intent;
  // Gentle share nudge, rarely and only once the chat is flowing.
  if(st.turns===6 && !st.nudged){ st.nudged=true;
    r+=' '+{bn:'📸 আড্ডা জমলে স্ক্রিনশট নিয়ে বন্ধুদের দেখাতে পারো!',
             bl:'📸 Adda jomle screenshot niye bondhuder dekhate paro!',
             en:'📸 If this chat is fun, screenshot it and show your friends!'}[lang];
  }
  return r;
}
function hostReplyEn(me, chat, text){ return hostReply(me, chat, text); }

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
