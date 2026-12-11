// Тайный Санта — Telegram Mini App. Сервер без внешних зависимостей (Node 18+).
// Хранилище — data/db.json, фото — data/photos. Бот работает через long polling в этом же процессе.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- настройки ----------
loadEnv();
const PORT = +process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const WEBAPP_URL = process.env.WEBAPP_URL || '';           // https://твой-домен/ — нужен боту для кнопки
const PLAYERS = +process.env.PLAYERS || 7;
const ADMIN_IDS = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const DEV = process.env.DEV === '1';                          // локальный тест без Telegram
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PHOTO_DIR = path.join(DATA_DIR, 'photos');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(PHOTO_DIR, { recursive: true });

const HEROES = require('./public/heroes.json').map(h => h.id);
const SHOP_HOSTS = ['wildberries.ru', 'wildberries.kz', 'wildberries.by', 'wb.ru', 'ozon.ru', 'ozon.kz', 'ozon.by', 'instagram.com', 'instagr.am'];

// ---------- база ----------
let db = { players: {}, order: [], pairs: null, drawnAt: null };
if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
function save() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

// ---------- авторизация Telegram ----------
function checkInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const dataCheck = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(dataCheck).digest('hex');
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - +params.get('auth_date') > 86400 * 7) return null;
  try { return JSON.parse(params.get('user')); } catch { return null; }
}
function getUser(req) {
  const u = checkInitData(req.headers['x-init-data']);
  if (u) return { id: String(u.id), name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || 'Игрок', username: u.username || '', photo: u.photo_url || '' };
  if (DEV && req.headers['x-dev-user']) {
    const [id, ...n] = decodeURIComponent(req.headers['x-dev-user']).split(':');
    return { id, name: n.join(':') || 'Тест ' + id, username: '', photo: '' };
  }
  return null;
}

// ---------- игровая логика ----------
const isReady = p => p && p.hero && p.wishes && p.wishes.length === 3;
const readyCount = () => db.order.filter(id => isReady(db.players[id])).length;
const isAdmin = id => ADMIN_IDS.includes(id) || (!ADMIN_IDS.length && db.order[0] === id);

// Один общий круг: А→Б→В→…→А. Никто не дарит себе и пары «друг другу» не бывает.
function makePairs(ids) {
  const a = [...ids];
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  const pairs = {};
  a.forEach((id, i) => { pairs[id] = a[(i + 1) % a.length]; });
  return pairs;
}

function publicPlayer(id) {
  const p = db.players[id];
  return { id, name: p.name, photo: p.photo, hero: p.hero, ready: isReady(p), drawn: !!p.drawn, gotGift: !!p.gift };
}

function stateFor(me) {
  const p = db.players[me.id];
  const full = db.order.length >= PLAYERS;
  const allGifts = db.pairs && db.order.every(id => db.players[id].gift);
  const st = {
    me: p ? { ...publicPlayer(me.id), wishes: p.wishes || [], gift: p.gift || null } : null,
    myName: me.name,
    isAdmin: isAdmin(me.id),
    total: PLAYERS,
    players: db.order.map(publicPlayer),
    takenHeroes: Object.fromEntries(db.order.filter(id => db.players[id].hero).map(id => [db.players[id].hero, db.players[id].name])),
    phase: db.pairs ? 'drawn' : (readyCount() >= PLAYERS ? 'ready' : 'lobby'),
    full: full && !p,
    target: null,
    santaThanks: null,
    hall: db.order.filter(id => db.players[id].gift).map(id => ({ name: db.players[id].name, hero: db.players[id].hero, photo: db.players[id].gift.photo, text: db.players[id].gift.text, at: db.players[id].gift.at })).sort((a, b) => b.at - a.at),
    reveal: null,
  };
  if (p && p.drawn && db.pairs) {
    const t = db.players[db.pairs[me.id]];
    st.target = { name: t.name, username: t.username, hero: t.hero, wishes: t.wishes, gift: t.gift || null };
  }
  if (allGifts) st.reveal = db.order.map(id => ({ santa: db.players[id].name, santaHero: db.players[id].hero, to: db.players[db.pairs[id]].name, toHero: db.players[db.pairs[id]].hero }));
  return st;
}

function validWish(w) {
  if (!w || typeof w.url !== 'string') return null;
  let u;
  try { u = new URL(w.url.trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^www\./, '');
  if (!SHOP_HOSTS.some(h => host === h || host.endsWith('.' + h))) return null;
  return { url: u.toString(), title: String(w.title || '').trim().slice(0, 60), shop: host.includes('ozon') ? 'ozon' : host.includes('instagr') ? 'insta' : 'wb' };
}

// ---------- API ----------
const routes = {
  'POST /api/state': (me) => stateFor(me),

  'POST /api/register': (me, body) => {
    let p = db.players[me.id];
    if (!p) {
      if (db.pairs) throw err(400, 'Жеребьёвка уже прошла — новых игроков не берём');
      if (db.order.length >= PLAYERS) throw err(400, `Все ${PLAYERS} мест заняты`);
      p = db.players[me.id] = { name: me.name, username: me.username, photo: me.photo, joinedAt: Date.now() };
      db.order.push(me.id);
    }
    if (body.hero !== undefined) {
      if (db.pairs && p.hero && body.hero !== p.hero) throw err(400, 'После жеребьёвки героя не меняем');
      if (!HEROES.includes(body.hero)) throw err(400, 'Нет такого героя');
      const owner = db.order.find(id => id !== me.id && db.players[id].hero === body.hero);
      if (owner) throw err(409, `Этого героя уже взял ${db.players[owner].name}`);
      p.hero = body.hero;
    }
    if (body.wishes !== undefined) {
      if (!Array.isArray(body.wishes) || body.wishes.length !== 3) throw err(400, 'Нужно ровно 3 подарка');
      const ws = body.wishes.map(validWish);
      const bad = ws.findIndex(w => !w);
      if (bad >= 0) throw err(400, `Подарок ${bad + 1}: нужна ссылка на Wildberries, Ozon или Instagram`);
      const wasReady = readyCount();
      p.wishes = ws;
      save();
      if (wasReady < PLAYERS && readyCount() >= PLAYERS && !db.pairs) {
        broadcast(`⚔️ Все ${PLAYERS} героев в сборе! Заходи и тяни жребий — узнай, кому даришь подарок.`);
      }
    }
    p.name = me.name; p.username = me.username; p.photo = me.photo || p.photo;
    save();
    return stateFor(me);
  },

  'POST /api/draw': (me) => {
    const p = db.players[me.id];
    if (!isReady(p)) throw err(400, 'Сначала выбери героя и добавь 3 подарка');
    if (!db.pairs) {
      if (readyCount() < PLAYERS) throw err(400, `Ждём всех: готовы ${readyCount()} из ${PLAYERS}`);
      db.pairs = makePairs(db.order);
      db.drawnAt = Date.now();
    }
    p.drawn = true;
    save();
    return stateFor(me);
  },

  'POST /api/gift': (me, body) => {
    const p = db.players[me.id];
    if (!p || !db.pairs) throw err(400, 'Жеребьёвки ещё не было');
    const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(body.image || '');
    if (!m) throw err(400, 'Нужна фотография');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 8 * 1024 * 1024) throw err(400, 'Фото слишком большое');
    const file = `${me.id}-${Date.now()}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
    fs.writeFileSync(path.join(PHOTO_DIR, file), buf);
    if (p.gift && p.gift.file) fs.rm(path.join(PHOTO_DIR, p.gift.file), () => {});
    p.gift = { file, photo: '/photos/' + file, text: String(body.text || '').trim().slice(0, 300), at: Date.now() };
    save();
    // Санта — тот, у кого цель = я
    const santaId = Object.keys(db.pairs).find(id => db.pairs[id] === me.id);
    if (santaId) {
      const cap = `🎁 Твой подарок дошёл! ${p.name} прислал(а) фото` + (p.gift.text ? `:\n\n«${p.gift.text}»` : '') + '\n\nСанта, ты справился 🔥';
      tgPhoto(santaId, path.join(PHOTO_DIR, file), cap);
    }
    if (db.order.every(id => db.players[id].gift)) broadcast('🏆 Все подарки вручены! В мини-аппе открылся финал — смотри, кто был чьим Сантой.');
    return stateFor(me);
  },

  'POST /api/admin/kick': (me, body) => {
    if (!isAdmin(me.id)) throw err(403, 'Только для админа');
    if (db.pairs) throw err(400, 'После жеребьёвки удалять нельзя — сломается круг');
    delete db.players[body.id];
    db.order = db.order.filter(id => id !== body.id);
    save();
    return stateFor(me);
  },

  'POST /api/admin/redraw': (me) => {
    if (!isAdmin(me.id)) throw err(403, 'Только для админа');
    db.pairs = null; db.drawnAt = null;
    db.order.forEach(id => { db.players[id].drawn = false; delete db.players[id].gift; });
    save();
    broadcast('🔄 Админ перезапустил жеребьёвку. Зайди и тяни жребий заново.');
    return stateFor(me);
  },
};

function err(code, msg) { const e = new Error(msg); e.code = code; return e; }

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const key = `${req.method} ${url.pathname}`;
  if (routes[key]) {
    const me = getUser(req);
    if (!me) return json(res, 401, { error: 'Открой игру через Telegram-бота' });
    try {
      const body = await readBody(req);
      json(res, 200, routes[key](me, body));
    } catch (e) {
      json(res, e.code || 500, { error: e.code ? e.message : 'Ошибка сервера' });
      if (!e.code) console.error(e);
    }
    return;
  }
  if (req.method !== 'GET') return json(res, 404, { error: 'not found' });
  let file;
  if (url.pathname.startsWith('/photos/')) file = path.join(PHOTO_DIR, path.basename(url.pathname));
  else file = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^([/\\])+/, ''));
  if (!file.startsWith(path.join(__dirname, 'public')) && !file.startsWith(PHOTO_DIR)) return json(res, 403, {});
  fs.readFile(file, (e, data) => {
    if (e) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': url.pathname.startsWith('/photos/') ? 'public, max-age=31536000' : 'no-cache' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`🎅 Тайный Санта: http://localhost:${PORT}  игроков: ${PLAYERS}${DEV ? '  [DEV]' : ''}`));

function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  return new Promise((ok, fail) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 12e6) { fail(err(413, 'Слишком большой запрос')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { fail(err(400, 'Плохой JSON')); } });
  });
}

// ---------- бот ----------
async function tg(method, payload) {
  if (!BOT_TOKEN) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const j = await r.json();
    if (!j.ok && method !== 'getUpdates') console.warn('TG', method, j.description);
    return j;
  } catch (e) { console.warn('TG', method, e.message); return null; }
}
async function tgPhoto(chatId, file, caption) {
  if (!BOT_TOKEN) return;
  try {
    const fd = new FormData();
    fd.append('chat_id', chatId);
    fd.append('caption', caption);
    fd.append('photo', new Blob([fs.readFileSync(file)]), path.basename(file));
    const j = await (await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, { method: 'POST', body: fd })).json();
    if (!j.ok) console.warn('TG sendPhoto', j.description);
  } catch (e) { console.warn('TG sendPhoto', e.message); }
}
const RULES = `<b>⚔️ Правила Тайного Санты</b>

<b>1. Драфт героев.</b> Открой игру и выбери героя. Каждый герой достаётся только одному — кто первый, того и тапки.

<b>2. Вишлист.</b> Добавь 3 подарка ссылками с Wildberries, Ozon или Instagram. В приложении: товар или пост → «Поделиться» → «Скопировать ссылку». Список можно менять в любой момент.

<b>3. Жребий.</b> Когда все ${PLAYERS} героев готовы, бот пришлёт сигнал. Жми «Тянуть жребий» — рулетка покажет, кому ты даришь. Себя вытянуть нельзя, пар «я тебе — ты мне» не бывает.

<b>4. Подарок.</b> Выбери один из трёх подарков своего человека, закажи и отправь ему. Никому не говори, кто твоя цель 🤫

<b>5. Порадуй Санту.</b> Получил подарок — открой вкладку «Мой подарок», сфоткай себя с ним и напиши пару слов. Фото прилетит твоему Санте.

<b>6. Финал.</b> Когда подарки получат все, откроется вкладка «Финал» — там видно, кто был чьим Сантой.`;
const openBtn = () => WEBAPP_URL ? { reply_markup: { inline_keyboard: [[{ text: '🎁 Открыть игру', web_app: { url: WEBAPP_URL } }]] } } : {};
function broadcast(text) { db.order.forEach(id => tg('sendMessage', { chat_id: id, text, ...openBtn() })); }

async function botLoop() {
  if (!BOT_TOKEN) return console.log('BOT_TOKEN не задан — бот выключен');
  if (WEBAPP_URL) await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Играть', web_app: { url: WEBAPP_URL } } });
  let offset = 0;
  for (;;) {
    const r = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] });
    if (!r || !r.ok) { await new Promise(s => setTimeout(s, 5000)); continue; }
    for (const u of r.result) {
      offset = u.update_id + 1;
      const m = u.message;
      if (m && m.text && m.text.startsWith('/start')) {
        tg('sendMessage', { chat_id: m.chat.id, text: `🎄 Тайный Санта на ${PLAYERS} героев.\n\n1. Выбери героя\n2. Добавь 3 подарка с Wildberries, Ozon или Instagram\n3. Когда соберутся все — тяни жребий\n4. Получил подарок — сфоткай и порадуй своего Санту\n\nПолные правила — /rules`, ...openBtn() });
      } else if (m && m.text && m.text.startsWith('/rules')) {
        tg('sendMessage', { chat_id: m.chat.id, parse_mode: 'HTML', text: RULES, ...openBtn() });
      }
    }
  }
}
botLoop();

function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
