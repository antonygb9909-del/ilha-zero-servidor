const http = require('http');
const fs = require('fs');
const path = require('path');
const util = require('util');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const M = 3000, TICK = 50, DT = TICK / 1000, WAIT = 20, SHR = 18;
const WP = [
  { d: 65, r: .29, s: 820, sp: .035, k: 1, l: .78 },
  { d: 40, r: .105, s: 920, sp: .075, k: 1, l: .78 },
  { d: 30 / 7, r: .68, s: 680, sp: .26, k: 7, l: .48 },
  { d: 200, r: 1.18, s: 1650, sp: .004, k: 1, l: 1.18 }
];
const rnd = (a, b) => a + Math.random() * (b - a);
const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);
const rooms = {};

/* ============================================================
   CONTAS (cadastro, login, ID e nick)
   As contas ficam salvas no Supabase (tabela jogadores),
   uma linha por jogador, usando as variaveis
   SUPABASE_URL e SUPABASE_KEY do Render.
   ============================================================ */
const DIAS_LOGIN = 30;
const scrypt = util.promisify(crypto.scrypt);

const SB_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SB_KEY = String(process.env.SUPABASE_KEY || '').trim();
if (!SB_URL || !SB_KEY) {
  console.log('Faltam SUPABASE_URL e SUPABASE_KEY no Render. Encerrando.');
  process.exit(1);
}
const SB_HEAD = { apikey: SB_KEY, 'Content-Type': 'application/json' };
if (SB_KEY.startsWith('eyJ')) SB_HEAD.Authorization = 'Bearer ' + SB_KEY;
const T_JOG = SB_URL + '/rest/v1/jogadores';
const T_VELHA = SB_URL + '/rest/v1/contas_db';

let db = { secret: crypto.randomBytes(32).toString('hex'), nextId: 1001, users: {} };
if (!process.env.SEGREDO) console.log('ATENCAO: crie a variavel SEGREDO no Render, senao o login some quando o servidor reinicia');

async function sbPedir(url, opcoes) {
  const r = await fetch(url, opcoes);
  if (!r.ok) throw new Error('Supabase respondeu ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r;
}
const paraLinha = (k, u) => ({
  id: u.id, chave: k, nome: u.nome, nick: u.nick,
  salt: u.salt, hash: u.hash, criado: u.criado || Date.now()
});
async function sbSalvarContas(linhas) {
  if (!linhas.length) return;
  await sbPedir(T_JOG + '?on_conflict=id', {
    method: 'POST',
    headers: Object.assign({}, SB_HEAD, { Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify(linhas)
  });
}
async function sbCarregarTodas() {
  const todas = [];
  for (let de = 0; ; de += 1000) {
    const r = await sbPedir(T_JOG + '?select=*&order=id&limit=1000&offset=' + de, { headers: SB_HEAD });
    const linhas = await r.json();
    todas.push(...linhas);
    if (linhas.length < 1000) break;
  }
  return todas;
}

// carrega as contas do Supabase ao ligar o servidor
async function iniciarContas() {
  for (let t = 1; t <= 5; t++) {
    try {
      let linhas = await sbCarregarTodas();
      if (!linhas.length) {
        // primeira vez: traz as contas do jeito antigo (contas_db), se existirem
        try {
          const r = await sbPedir(T_VELHA + '?id=eq.main&select=dados', { headers: SB_HEAD });
          const rows = await r.json();
          const velho = rows.length ? rows[0].dados : null;
          if (velho && velho.users) {
            const us = velho.users;
            let maxId = 1000;
            for (const k in us) if (us[k].id > maxId) maxId = us[k].id;
            for (const k in us) {
              if (!us[k].id) us[k].id = ++maxId;
              if (us[k].nick === undefined) us[k].nick = null;
            }
            linhas = Object.keys(us).map(k => paraLinha(k, us[k]));
            await sbSalvarContas(linhas);
            if (velho.secret) db.secret = velho.secret;
            console.log('Contas antigas copiadas para a tabela jogadores:', linhas.length);
          }
        } catch (_) {}
      }
      for (const l of linhas) {
        db.users[l.chave] = { id: l.id, nome: l.nome, nick: l.nick, salt: l.salt, hash: l.hash, criado: Number(l.criado) };
      }
      let maxId = 1000;
      for (const k in db.users) if (db.users[k].id > maxId) maxId = db.users[k].id;
      db.nextId = maxId + 1;
      console.log('Contas carregadas do Supabase:', Object.keys(db.users).length);
      return;
    } catch (e) {
      console.log('Falha ao falar com o Supabase (tentativa ' + t + '):', e.message);
      await new Promise(res => setTimeout(res, 2000));
    }
  }
  console.log('Nao consegui falar com o Supabase. Encerrando para nao perder contas.');
  process.exit(1);
}

const sujas = new Set();
let saveTimer = null, salvando = false;
function salvarContas(k) {
  if (k) sujas.add(k);
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; gravar(); }, 200);
}
async function gravar() {
  if (salvando) { setTimeout(salvarContas, 500); return; }
  salvando = true;
  const chaves = Array.from(sujas);
  sujas.clear();
  try {
    await sbSalvarContas(chaves.map(k => paraLinha(k, db.users[k])));
  } catch (e) {
    console.log('Erro ao salvar no Supabase:', e.message);
    chaves.forEach(k => sujas.add(k));
    setTimeout(salvarContas, 3000);
  }
  salvando = false;
}

const segredo = () => process.env.SEGREDO || db.secret;
async function hashSenha(senha, salt) {
  return (await scrypt(senha, salt, 32)).toString('hex');
}
function criarToken(chave) {
  const p = Buffer.from(JSON.stringify({ u: chave, e: Date.now() + DIAS_LOGIN * 86400000 })).toString('base64url');
  const s = crypto.createHmac('sha256', segredo()).update(p).digest('base64url');
  return p + '.' + s;
}
// devolve a chave da conta (usuario em minusculo) ou null
function lerToken(t) {
  if (typeof t !== 'string' || t.length > 500) return null;
  const i = t.indexOf('.');
  if (i < 1) return null;
  const p = t.slice(0, i), s = t.slice(i + 1);
  const ok = crypto.createHmac('sha256', segredo()).update(p).digest('base64url');
  const a = Buffer.from(s), b = Buffer.from(ok);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const d = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (!d || typeof d.u !== 'string' || d.e < Date.now()) return null;
    return db.users[d.u] ? d.u : null;
  } catch (_) { return null; }
}
const contaDoPedido = q => lerToken(String(q.headers.authorization || '').replace(/^Bearer /, ''));
const dados = k => ({ user: db.users[k].nome, id: db.users[k].id, nick: db.users[k].nick });

// limite simples de tentativas: 10 por minuto por IP
const tentativas = {};
function muitasTentativas(ip) {
  const n = Date.now();
  const a = (tentativas[ip] || []).filter(t => n - t < 60000);
  a.push(n);
  tentativas[ip] = a;
  return a.length > 10;
}
setInterval(() => {
  const n = Date.now();
  for (const k in tentativas) {
    const a = tentativas[k];
    if (!a.length || n - a[a.length - 1] > 60000) delete tentativas[k];
  }
}, 60000);

function json(r, code, o) {
  r.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  r.end(JSON.stringify(o));
}
function lerCorpo(q, cb) {
  let b = '';
  q.on('data', c => { b += c; if (b.length > 2000) q.destroy(); });
  q.on('end', () => {
    let o = {};
    try { o = JSON.parse(b || '{}'); } catch (_) {}
    cb(o && typeof o === 'object' ? o : {});
  });
}

async function cadastrar(o, r) {
  const nome = String(o.user || '').trim(), senha = String(o.pass || '');
  if (!/^[A-Za-z0-9_]{3,12}$/.test(nome)) return json(r, 400, { erro: 'Usuário: de 3 a 12 letras, números ou _' });
  if (senha.length < 4 || senha.length > 64) return json(r, 400, { erro: 'A senha precisa ter de 4 a 64 caracteres' });
  const k = nome.toLowerCase();
  if (db.users[k]) return json(r, 400, { erro: 'Esse usuário já existe' });
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await hashSenha(senha, salt);
  if (db.users[k]) return json(r, 400, { erro: 'Esse usuário já existe' });
  db.users[k] = { id: db.nextId++, nome, nick: null, salt, hash, criado: Date.now() };
  salvarContas(k);
  json(r, 200, Object.assign({ token: criarToken(k) }, dados(k)));
}
async function entrar(o, r) {
  const nome = String(o.user || '').trim(), senha = String(o.pass || '');
  const k = nome.toLowerCase();
  const u = db.users[k];
  const salt = u ? u.salt : '00000000000000000000000000000000';
  const hash = await hashSenha(senha.slice(0, 64), salt);
  if (!u || hash.length !== u.hash.length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(u.hash)))
    return json(r, 400, { erro: 'Usuário ou senha incorretos' });
  json(r, 200, Object.assign({ token: criarToken(k) }, dados(k)));
}

/* ============================================================
   TELAS DE LOGIN E NICK (injetadas no jogo pelo servidor)
   Assim o index.html nao precisa mudar.
   ============================================================ */
const CLIENTE = '(' + function () {
  var CH = 'ilhazero_token', UH = 'ilhazero_user', NH = 'ilhazero_nick', IH = 'ilhazero_id';
  var OWS = window.WebSocket;
  var abrirLogin = function () {}, abrirNick = function () {};
  function lo(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function gr(k, v) { try { localStorage.setItem(k, v == null ? '' : String(v)); } catch (e) {} }
  function tok() { return lo(CH); }
  function limpar() { try { localStorage.removeItem(CH); localStorage.removeItem(UH); localStorage.removeItem(NH); localStorage.removeItem(IH); } catch (e) {} }

  // coloca o token na mensagem de entrada do jogo e reage aos avisos do servidor
  function W(u, p) {
    var w = p !== undefined ? new OWS(u, p) : new OWS(u);
    var s = w.send;
    w.send = function (d) {
      try {
        var m = JSON.parse(d);
        if (m && m.t === 'join') { m.token = tok(); m.name = lo(NH) || lo(UH); d = JSON.stringify(m); }
      } catch (e) {}
      return s.call(w, d);
    };
    w.addEventListener('message', function (ev) {
      if (typeof ev.data !== 'string') return;
      if (ev.data.indexOf('"t":"auth"') > -1) { limpar(); abrirLogin(); }
      else if (ev.data.indexOf('"t":"nick"') > -1) { abrirNick(); }
    });
    return w;
  }
  W.prototype = OWS.prototype;
  W.CONNECTING = 0; W.OPEN = 1; W.CLOSING = 2; W.CLOSED = 3;
  window.WebSocket = W;

  function pronto(f) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', f); else f();
  }
  pronto(function () {
    var modo = 'entrar', atual = null;
    var IN = 'width:100%;box-sizing:border-box;padding:11px;margin-bottom:8px;border-radius:8px;border:1px solid #2b3a5c;background:#0b1220;color:#fff;font-size:16px;';
    var BT = 'width:100%;padding:12px;border-radius:8px;border:0;background:#2b5cff;color:#fff;font-weight:800;font-size:16px;';
    var TT = 'text-align:center;font-size:22px;font-weight:800;letter-spacing:2px;margin-bottom:10px';
    var ER = 'color:#ff6b6b;min-height:18px;font-size:13px;margin:2px 0 6px';
    var ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483646;background:#0b1220;display:none;align-items:center;justify-content:center;font-family:sans-serif;color:#fff;overflow:auto';
    ov.innerHTML =
      '<div style="width:min(86vw,340px);max-height:96vh;overflow:auto;background:#111a2e;border:1px solid #2b5cff;border-radius:14px;padding:16px;box-sizing:border-box">' +
      '<div id="ilz-A">' +
      '<div style="' + TT + '">👑 ILHA ZERO</div>' +
      '<div style="display:flex;gap:6px;margin-bottom:10px">' +
      '<button id="ilz-a1" style="flex:1;padding:9px;border-radius:8px;border:0;font-weight:700;font-size:14px">Entrar</button>' +
      '<button id="ilz-a2" style="flex:1;padding:9px;border-radius:8px;border:0;font-weight:700;font-size:14px">Criar conta</button></div>' +
      '<input id="ilz-u" placeholder="Nome de usuário" maxlength="12" autocapitalize="off" autocomplete="username" style="' + IN + '">' +
      '<input id="ilz-p" type="password" placeholder="Senha" maxlength="64" autocomplete="current-password" style="' + IN + '">' +
      '<div id="ilz-e" style="' + ER + '"></div>' +
      '<button id="ilz-b" style="' + BT + '">ENTRAR</button></div>' +
      '<div id="ilz-N" style="display:none">' +
      '<div style="' + TT + '">ESCOLHA SEU NICK</div>' +
      '<div style="text-align:center;font-size:13px;opacity:.8;margin-bottom:10px">É o nome que os outros jogadores vão ver na partida.</div>' +
      '<input id="ilz-n" placeholder="Seu nick" maxlength="12" autocapitalize="off" autocomplete="off" style="' + IN + '">' +
      '<div id="ilz-ne" style="' + ER + '"></div>' +
      '<button id="ilz-nb" style="' + BT + '">CONTINUAR</button>' +
      '<div id="ilz-ns" style="text-align:center;font-size:12px;opacity:.7;margin-top:10px;text-decoration:underline">Sair da conta</div></div>' +
      '</div>';
    document.body.appendChild(ov);

    var barra = document.createElement('div');
    barra.style.cssText = 'position:fixed;left:50%;bottom:4px;transform:translateX(-50%);z-index:2147483645;display:none;gap:6px;align-items:center;padding:3px 8px;font:11px sans-serif;border-radius:10px;background:rgba(0,0,0,.55);color:#fff;opacity:.6;white-space:nowrap';
    barra.innerHTML = '<span id="ilz-bt"></span><button id="ilz-bn" style="font-size:11px;border:0;border-radius:8px;padding:2px 7px">Trocar nick</button><button id="ilz-bs" style="font-size:11px;border:0;border-radius:8px;padding:2px 7px">Sair</button>';
    document.body.appendChild(barra);

    var $ = function (id) { return document.getElementById(id); };
    var iu = $('ilz-u'), ip = $('ilz-p'), erro = $('ilz-e'), btn = $('ilz-b'), a1 = $('ilz-a1'), a2 = $('ilz-a2');
    var ni = $('ilz-n'), nerro = $('ilz-ne'), nbtn = $('ilz-nb');

    function mostrar(p) {
      atual = p;
      ov.style.display = p ? 'flex' : 'none';
      $('ilz-A').style.display = p === 'login' ? 'block' : 'none';
      $('ilz-N').style.display = p === 'nick' ? 'block' : 'none';
      if (!p && tok()) {
        $('ilz-bt').textContent = (lo(NH) || lo(UH)) + (lo(IH) ? ' · ID ' + lo(IH) : '');
        barra.style.display = 'flex';
      } else barra.style.display = 'none';
    }
    abrirLogin = function () { ip.value = ''; mostrar('login'); };
    abrirNick = function () { nerro.textContent = ''; ni.value = lo(NH); mostrar('nick'); };
    function sairDaConta() { limpar(); abrirLogin(); }

    function aba(m) {
      modo = m; erro.textContent = '';
      a1.style.background = m === 'entrar' ? '#2b5cff' : '#1c2742'; a1.style.color = '#fff';
      a2.style.background = m === 'criar' ? '#2b5cff' : '#1c2742'; a2.style.color = '#fff';
      btn.textContent = m === 'entrar' ? 'ENTRAR' : 'CRIAR CONTA';
      ip.setAttribute('autocomplete', m === 'entrar' ? 'current-password' : 'new-password');
    }
    a1.onclick = function () { aba('entrar'); };
    a2.onclick = function () { aba('criar'); };

    function guardar(d) {
      if (d.token) gr(CH, d.token);
      gr(UH, d.user); gr(NH, d.nick); gr(IH, d.id);
    }
    function enviar() {
      erro.textContent = ''; btn.disabled = true;
      fetch('/api/' + (modo === 'entrar' ? 'login' : 'register'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: iu.value.trim(), pass: ip.value })
      }).then(function (r) { return r.json(); }).then(function (d) {
        btn.disabled = false;
        if (d.token) {
          guardar(d); ip.value = '';
          if (d.nick) mostrar(null); else abrirNick();
        } else erro.textContent = d.erro || 'Algo deu errado';
      }).catch(function () { btn.disabled = false; erro.textContent = 'Sem conexão com o servidor'; });
    }
    btn.onclick = enviar;
    ip.addEventListener('keydown', function (e) { if (e.key === 'Enter') enviar(); });

    function enviarNick() {
      nerro.textContent = ''; nbtn.disabled = true;
      fetch('/api/nick', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok() },
        body: JSON.stringify({ nick: ni.value.trim() })
      }).then(function (r) { return r.json().then(function (d) { return { s: r.status, d: d }; }); }).then(function (x) {
        nbtn.disabled = false;
        if (x.d.nick) { gr(NH, x.d.nick); gr(IH, x.d.id); mostrar(null); }
        else if (x.s === 401) sairDaConta();
        else nerro.textContent = x.d.erro || 'Algo deu errado';
      }).catch(function () { nbtn.disabled = false; nerro.textContent = 'Sem conexão com o servidor'; });
    }
    nbtn.onclick = enviarNick;
    ni.addEventListener('keydown', function (e) { if (e.key === 'Enter') enviarNick(); });
    $('ilz-ns').onclick = sairDaConta;
    $('ilz-bs').onclick = sairDaConta;
    $('ilz-bn').onclick = abrirNick;

    aba('entrar');
    if (!tok()) { mostrar('login'); return; }
    mostrar(null);
    fetch('/api/me', { headers: { Authorization: 'Bearer ' + tok() } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.user) { guardar(d); if (d.nick) mostrar(null); else abrirNick(); }
        else { limpar(); mostrar('login'); }
      }).catch(function () {});
  });
}.toString() + ')();';

/* ============================================================
   SERVIDOR HTTP
   ============================================================ */
const srv = http.createServer((q, r) => {
  const url = q.url.split('?')[0];
  const ip = String(q.headers['x-forwarded-for'] || q.socket.remoteAddress || '').split(',')[0].trim();

  if (q.method === 'POST' && (url === '/api/register' || url === '/api/login')) {
    if (muitasTentativas(ip)) return json(r, 429, { erro: 'Muitas tentativas. Espere um minuto.' });
    return lerCorpo(q, o => {
      (url === '/api/register' ? cadastrar : entrar)(o, r).catch(() => json(r, 500, { erro: 'Erro no servidor' }));
    });
  }
  if (q.method === 'GET' && url === '/api/me') {
    const k = contaDoPedido(q);
    return k ? json(r, 200, dados(k)) : json(r, 401, { erro: 'Faça login' });
  }
  if (q.method === 'POST' && url === '/api/nick') {
    const k = contaDoPedido(q);
    if (!k) return json(r, 401, { erro: 'Faça login' });
    if (muitasTentativas(ip)) return json(r, 429, { erro: 'Muitas tentativas. Espere um minuto.' });
    return lerCorpo(q, o => {
      const nick = String(o.nick || '').trim();
      if (!/^[A-Za-z0-9_]{3,12}$/.test(nick)) return json(r, 400, { erro: 'Nick: de 3 a 12 letras, números ou _' });
      db.users[k].nick = nick;
      salvarContas(k);
      json(r, 200, { nick, id: db.users[k].id });
    });
  }

  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), 'utf8', (err, html) => {
      if (err) {
        r.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        r.end('Erro ao carregar o jogo');
        return;
      }
      const tag = '<script>' + CLIENTE + '</script>';
      html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + tag) : tag + html;
      r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      r.end(html);
    });
  } else {
    r.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    r.end('Nao encontrado');
  }
});
const wss = new WebSocketServer({ server: srv });

/* ============================================================
   JOGO (igual ao que ja funcionava)
   ============================================================ */
function mkEnt(i) {
  return { id: i, x: rnd(150, M - 150), y: rnd(150, M - 150), hp: 100, ang: rnd(0, 6.28),
    w: 0, cd: 0, bot: true, nm: 'Bot ' + (i + 1), kills: 0, dead: false,
    in: { mx: 0, my: 0, fire: false }, ws: null, tx: 0, ty: 0, acc: null, pid: 0 };
}
function newRoom(code) {
  const es = [];
  for (let i = 0; i < 20; i++) es.push(mkEnt(i));
  return { code, es, bl: [], empty: 0,
    zn: { x: M / 2, y: M / 2, r: 2200, from: 2200, to: 2200, t: 0, mode: 0 } };
}
function send(ws, o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

function fire(room, e) {
  if (e.cd > 0) return;
  const w = WP[e.w];
  e.cd = w.r * (e.bot ? 1.8 : 1);
  for (let i = 0; i < w.k; i++) {
    const a = e.ang + rnd(-w.sp, w.sp);
    room.bl.push({ x: e.x + Math.cos(a) * 20, y: e.y + Math.sin(a) * 20,
      vx: Math.cos(a) * w.s, vy: Math.sin(a) * w.s, l: w.l, d: w.d, o: e.id });
  }
}
function die(room, e, killer) {
  if (e.dead) return;
  e.dead = true;
  if (killer) killer.kills++;
  const alive = room.es.filter(o => !o.dead);
  if (!e.bot) send(e.ws, { t: 'dead', rank: alive.length + 1, kills: e.kills });
  if (alive.length === 1 && !alive[0].bot) send(alive[0].ws, { t: 'win', kills: alive[0].kills });
}
function ai(room, e) {
  const z = room.zn;
  let t = null, bd = 420;
  for (const o of room.es) {
    if (o === e || o.dead) continue;
    const d = Math.hypot(o.x - e.x, o.y - e.y);
    if (d < bd) { bd = d; t = o; }
  }
  let mx = 0, my = 0;
  if (Math.hypot(z.x - e.x, z.y - e.y) > z.r - 90) {
    const a = Math.atan2(z.y - e.y, z.x - e.x); mx = Math.cos(a); my = Math.sin(a);
  } else if (t) {
    const a = Math.atan2(t.y - e.y, t.x - e.x);
    e.ang = a + rnd(-.12, .12);
    const f = bd > 200 ? 1 : bd < 120 ? -1 : 0;
    mx = Math.cos(a) * f; my = Math.sin(a) * f;
    if (bd < 350) fire(room, e);
  } else {
    if (Math.hypot(e.tx - e.x, e.ty - e.y) < 30 || !e.tx) {
      const a = rnd(0, 6.28), r = rnd(0, z.r * .85);
      e.tx = z.x + Math.cos(a) * r; e.ty = z.y + Math.sin(a) * r;
    }
    const a = Math.atan2(e.ty - e.y, e.tx - e.x);
    mx = Math.cos(a); my = Math.sin(a); e.ang = a;
  }
  e.x += mx * 150 * DT; e.y += my * 150 * DT;
}

function step(room) {
  const z = room.zn;
  z.t += DT;
  if (z.mode === 0) {
    if (z.t >= WAIT) { z.mode = 1; z.t = 0; z.from = z.r; z.to = Math.max(70, z.r * .6); }
  } else {
    const k = Math.min(z.t / SHR, 1);
    z.r = z.from + (z.to - z.from) * k;
    if (k >= 1) { z.mode = 0; z.t = 0; }
  }
  for (const e of room.es) {
    if (e.dead) continue;
    e.cd -= DT;
    if (e.bot) ai(room, e);
    else {
      const fx = Math.cos(e.ang), fz = Math.sin(e.ang), i = e.in;
      e.x += (-i.mx * fz - i.my * fx) * 190 * DT;
      e.y += (i.mx * fx - i.my * fz) * 190 * DT;
      if (i.fire) fire(room, e);
    }
    e.x = Math.max(14, Math.min(M - 14, e.x));
    e.y = Math.max(14, Math.min(M - 14, e.y));
    if (Math.hypot(z.x - e.x, z.y - e.y) > z.r) {
      e.hp -= 5 * DT;
      if (e.hp <= 0) die(room, e, null);
    }
  }
  for (let i = room.bl.length - 1; i >= 0; i--) {
    const b = room.bl[i];
    b.x += b.vx * DT; b.y += b.vy * DT; b.l -= DT;
    let rm = b.l <= 0;
    if (!rm) for (const e of room.es) {
      if (e.dead || e.id === b.o) continue;
      if (Math.hypot(b.x - e.x, b.y - e.y) < 16) {
        e.hp -= b.d; rm = true;
        if (e.hp <= 0) die(room, e, room.es[b.o]);
        break;
      }
    }
    if (rm) room.bl.splice(i, 1);
  }
  const p = room.es.map(e => [Math.round(e.x), Math.round(e.y), +e.ang.toFixed(2),
    Math.round(e.hp), e.w, e.dead ? 1 : 0, e.bot ? 0 : 1]);
  const b = room.bl.map(q => [Math.round(q.x), Math.round(q.y)]);
  const zz = { x: Math.round(z.x), y: Math.round(z.y), r: Math.round(z.r) };
  let humans = 0;
  for (const e of room.es) {
    if (e.bot) continue;
    humans++;
    send(e.ws, { t: 's', me: e.id, p, b, z: zz });
  }
  room.empty = humans ? 0 : room.empty + 1;
}

setInterval(() => {
  for (const c in rooms) {
    step(rooms[c]);
    if (rooms[c].empty > 600) delete rooms[c];
  }
}, TICK);

wss.on('connection', ws => {
  let room = null, me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (m.t === 'join' && !me) {
      // so entra no jogo quem fez login
      const conta = lerToken(m.token);
      if (!conta) {
        send(ws, { t: 'auth', msg: 'Faça login para jogar' });
        send(ws, { t: 'err', msg: 'Faça login para jogar' });
        return;
      }
      // e precisa ter escolhido o nick
      if (!db.users[conta].nick) {
        send(ws, { t: 'nick', msg: 'Escolha seu nick' });
        send(ws, { t: 'err', msg: 'Escolha seu nick para jogar' });
        return;
      }
      // se a mesma conta ja estava jogando (ex.: outro celular), derruba a antiga
      for (const c in rooms) for (const e of rooms[c].es) {
        if (!e.bot && e.acc === conta) {
          try { e.ws.close(); } catch (_) {}
          e.bot = true; e.ws = null; e.acc = null;
        }
      }
      const code = String(m.code || '').toUpperCase().slice(0, 4) || 'AAAA';
      room = rooms[code] || (rooms[code] = newRoom(code));
      me = room.es.find(e => e.bot && !e.dead);
      if (!me) { send(ws, { t: 'err', msg: 'Sala cheia' }); room = null; return; }
      me.bot = false; me.ws = ws; me.acc = conta;
      me.nm = db.users[conta].nick;
      me.pid = db.users[conta].id;
      send(ws, { t: 'welcome', id: me.id, code, pid: me.pid, nick: me.nm });
    } else if (m.t === 'in' && me && !me.dead) {
      me.in.mx = Math.max(-1, Math.min(1, num(m.mx, 0)));
      me.in.my = Math.max(-1, Math.min(1, num(m.my, 0)));
      me.in.fire = !!m.fire;
      me.ang = num(m.ang, me.ang);
    }
  });
  ws.on('close', () => { if (me && me.ws === ws) { me.bot = true; me.ws = null; me.acc = null; } });
});

// liga o servidor so depois de carregar as contas do Supabase
iniciarContas().then(() => srv.listen(process.env.PORT || 3000));
