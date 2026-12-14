// TF2 Mobile online server: random matchmaking, rooms, bot slot count, host-authoritative relay.
const MAX = 10;                       // 5v5
const CLASSES = ['scout','soldier','pyro','demoman','heavy','engineer','medic','sniper','spy'];

export default {
  async fetch(req, env) {
    return env.LOBBY.get(env.LOBBY.idFromName('main')).fetch(req);
  }
};

export class Lobby {
  constructor() { this.clients = new Map(); this.rooms = new Map(); }

  async fetch(req) {
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket')
      return new Response(`TF2 server OK | players: ${this.clients.size} | rooms: ${this.rooms.size}`);
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    this.connect(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  connect(ws) {
    const c = { ws, id: crypto.randomUUID().slice(0, 8), name: 'Player', room: null, team: 'red', cls: 'scout', ready: false };
    this.clients.set(c.id, c);
    ws.addEventListener('message', e => {
      if (typeof e.data !== 'string' || e.data.length > 16384) return;
      try { this.message(c, JSON.parse(e.data)); } catch (err) { console.warn(err); }
    });
    const bye = () => { if (!this.clients.has(c.id)) return; this.leave(c); this.clients.delete(c.id); };
    ws.addEventListener('close', bye);
    ws.addEventListener('error', bye);
    this.send(c, { t: 'welcome', id: c.id });
  }

  send(c, o) { try { c.ws.send(JSON.stringify(o)); } catch (e) {} }
  members(r) { return r.ids.map(id => this.clients.get(id)).filter(Boolean); }
  all(r, o, except) { for (const p of this.members(r)) if (p.id !== except) this.send(p, o); }

  view(r) {
    return { id: r.id, name: r.name, host: r.host, map: r.map, max: r.max, locked: !!r.password, state: r.state,
      bots: Math.max(0, r.max - r.ids.length),
      players: this.members(r).map(p => ({ id: p.id, name: p.name, team: p.team, cls: p.cls, ready: p.ready })) };
  }
  update(r) { this.all(r, { t: 'room', room: this.view(r) }); }
  list() { return [...this.rooms.values()].map(r => this.view(r)); }

  create(c, m, state) {
    let id; do id = Math.random().toString(36).slice(2, 6).toUpperCase(); while (this.rooms.has(id) || id.length < 4);
    const r = { id, name: String(m.name || c.name + "'s room").slice(0, 30), map: String(m.map || 'pl_badwater').slice(0, 30),
      max: Math.min(MAX, Math.max(2, m.max | 0 || MAX)), password: String(m.password || ''), state, host: c.id, ids: [] };
    this.rooms.set(id, r);
    return r;
  }

  enter(c, r) {
    this.leave(c);
    const red = this.members(r).filter(p => p.team === 'red').length;
    c.team = red <= r.ids.length - red ? 'red' : 'blu';   // balance teams
    c.room = r.id; c.ready = false;
    r.ids.push(c.id);
    this.update(r);
    if (r.state === 'playing') this.send(c, { t: 'start', room: this.view(r) });
  }

  leave(c) {
    const r = this.rooms.get(c.room);
    c.room = null;
    if (!r) return;
    r.ids = r.ids.filter(id => id !== c.id);
    if (!r.ids.length) { this.rooms.delete(r.id); return; }
    if (r.host === c.id) r.host = r.ids[0];             // host migration
    this.all(r, { t: 'peer_left', id: c.id });
    this.update(r);
  }

  message(c, m) {
    const r = this.rooms.get(c.room), host = r && r.host === c.id;
    switch (m.t) {
      case 'hello': c.name = String(m.name || 'Player').slice(0, 16); break;
      case 'ping': this.send(c, { t: 'pong', at: m.at }); break;
      case 'list': this.send(c, { t: 'rooms', rooms: this.list() }); break;
      case 'quick': {                                   // random public match, join in progress
        if (CLASSES.includes(m.cls)) c.cls = m.cls;
        const open = [...this.rooms.values()].filter(x => !x.password && x.ids.length < x.max && x.id !== c.room);
        open.sort((a, b) => b.ids.length - a.ids.length);
        const best = open.filter(x => x.ids.length === (open[0] && open[0].ids.length));
        this.enter(c, best.length ? best[Math.random() * best.length | 0] : this.create(c, { name: 'Public match', map: m.map }, 'playing'));
        break;
      }
      case 'create': this.enter(c, this.create(c, m, 'lobby')); break;
      case 'join': {
        const x = this.rooms.get(String(m.id || '').toUpperCase());
        if (!x) return this.send(c, { t: 'err', msg: 'Room not found' });
        if (x.password && x.password !== m.password) return this.send(c, { t: 'err', msg: 'Wrong password' });
        if (x.ids.length >= x.max) return this.send(c, { t: 'err', msg: 'Room is full' });
        if (x.id !== c.room) this.enter(c, x);
        break;
      }
      case 'leave': this.leave(c); this.send(c, { t: 'left' }); break;
      case 'team': if (r && ['red', 'blu', 'spec', 'auto'].includes(m.team)) { c.team = m.team; this.update(r); } break;
      case 'class': if (CLASSES.includes(m.cls)) { c.cls = m.cls; if (r) this.update(r); } break;
      case 'ready': if (r) { c.ready = !!m.ready; this.update(r); } break;
      case 'start': if (host && r.state === 'lobby') { r.state = 'playing'; this.update(r); this.all(r, { t: 'start' }); } break;
      case 'chat': if (r) this.all(r, { t: 'chat', from: c.name, text: String(m.text || '').slice(0, 200) }); break;
      case 'input': if (r && !host) { const h = this.clients.get(r.host); if (h) this.send(h, { t: 'input', from: c.id, d: m.d }); } break;
      case 'snap': if (host) this.all(r, { t: 'snap', d: m.d }, c.id); break;
      case 'ev':                                        // game events (shots, damage, deaths)
        if (!r) break;
        if (m.to) { const p = this.clients.get(m.to); if (p && p.room === r.id) this.send(p, { t: 'ev', from: c.id, d: m.d }); }
        else this.all(r, { t: 'ev', from: c.id, d: m.d }, c.id);
        break;
    }
  }
}
