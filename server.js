const http = require('http');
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
const fs = require('fs');
const path = require('path');

const srv = http.createServer((q, r) => {
  if (q.url === '/' || q.url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) {
        r.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        r.end('Erro ao carregar o jogo');
        return;
      }
      r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      r.end(data);
    });
  } else {
    r.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    r.end('Nao encontrado');
  }
});
const wss = new WebSocketServer({ server: srv });

function mkEnt(i) {
  return { id: i, x: rnd(150, M - 150), y: rnd(150, M - 150), hp: 100, ang: rnd(0, 6.28),
    w: 0, cd: 0, bot: true, nm: 'Bot ' + (i + 1), kills: 0, dead: false,
    in: { mx: 0, my: 0, fire: false }, ws: null, tx: 0, ty: 0 };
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
      const code = String(m.code || '').toUpperCase().slice(0, 4) || 'AAAA';
      room = rooms[code] || (rooms[code] = newRoom(code));
      me = room.es.find(e => e.bot && !e.dead);
      if (!me) { send(ws, { t: 'err', msg: 'Sala cheia' }); room = null; return; }
      me.bot = false; me.ws = ws;
      me.nm = String(m.name || 'Jogador').slice(0, 12);
      send(ws, { t: 'welcome', id: me.id, code });
    } else if (m.t === 'in' && me && !me.dead) {
      me.in.mx = Math.max(-1, Math.min(1, num(m.mx, 0)));
      me.in.my = Math.max(-1, Math.min(1, num(m.my, 0)));
      me.in.fire = !!m.fire;
      me.ang = num(m.ang, me.ang);
    }
  });
  ws.on('close', () => { if (me) { me.bot = true; me.ws = null; } });
});

srv.listen(process.env.PORT || 3000);
