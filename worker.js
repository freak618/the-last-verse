// The Last Verse: online lobby (random matchmaking + player-made tournaments).
// Static game files are served by Cloudflare directly; this script only runs for /lobby paths.
// One Durable Object ("main") holds the lobby. It uses WebSocket hibernation, so every piece of
// state lives either in each socket's attachment or in storage, never only in memory.
// Fights themselves never pass through here: the lobby hands both players a room code and the
// game connects them the usual way.

const BUILD = 'lobby-3';
const INV_WAIT = 30000;         // a challenge expires after this long
const MAX_MSG = 2048;            // ignore anything bigger from a client
const HOST_WAIT = 25000;         // a matched host has this long to open its room
const T_SIZES = [4, 8, 16];
const T_MAX = 40;                // tournaments listed at once
const T_DONE_KEEP = 60 * 60e3;   // finished tournaments stay visible for an hour
const T_IDLE_DROP = 15 * 60e3;   // open tournaments whose host is gone this long are removed
const T_DEAD = 30 * 60e3;        // live tournaments with nobody connected this long are removed
const NO_SHOW = 120e3;           // a called player away this long forfeits the match
const BAD = /n+[i1!]+g+[g3]+|f+[a@]+g+|r+[e3]+t+[a@]+r+d|k+[i1]+k+[e3]|c+h+[i1]+n+k|t+r+[a@]+n+n+y/gi;

const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n).replace(BAD, m => '*'.repeat(m.length));
const code6 = p => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = p || ''; while (s.length < 6) s += A[Math.floor(Math.random() * A.length)]; return s; };
async function hashId(key) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('lastverse:' + key)); return [...new Uint8Array(d)].slice(0, 9).map(b => b.toString(16).padStart(2, '0')).join(''); }
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

export class Lobby {
  constructor(state, env) {
    this.state = state; this.env = env; this.T = null; this.lastB = 0; this.lastSum = '';
    state.blockConcurrencyWhile(async () => { this.T = (await state.storage.get('T')) || {}; });
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a websocket', { status: 426 });
    const pair = new WebSocketPair();
    this.open(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  open(ws) { this.fresh(); this.state.acceptWebSocket(ws); ws.serializeAttachment({ pid: '', name: '', q: 0, pm: null, watch: '', v: '' }); }

  // ---- socket helpers ----
  // Attachments are read once per event into a cache: with hundreds of players connected a lookup
  // per socket per question would burn the free plan's CPU time.
  fresh() { this.C = null; this.P = null; }
  cache() { if (!this.C) { this.C = new Map(); for (const ws of this.state.getWebSockets()) { let a; try { a = ws.deserializeAttachment() || {}; } catch (e) { a = {}; } this.C.set(ws, a); } } return this.C; }
  socks() { return [...this.cache().keys()]; }
  att(ws) { const C = this.cache(); if (!C.has(ws)) { let a; try { a = ws.deserializeAttachment() || {}; } catch (e) { a = {}; } C.set(ws, a); } return { ...C.get(ws) }; }
  setAtt(ws, a) { try { ws.serializeAttachment(a); } catch (e) {} this.cache().set(ws, { ...a }); this.P = null; }
  send(ws, m) { try { ws.send(typeof m === 'string' ? m : JSON.stringify(m)); } catch (e) {} }
  byPid(pid) { if (!pid) return null; if (!this.P) { this.P = new Map(); for (const [ws, a] of this.cache()) if (a.pid) this.P.set(a.pid, ws); } return this.P.get(pid) || null; }
  async saveT() { await this.state.storage.put('T', this.T); }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MSG) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    this.fresh();
    const a = this.att(ws);
    if (m.t === 'hi') return this.hello(ws, a, m);
    if (!a.pid) return;                                   // must say hi first
    let changed = await this.expire();
    switch (m.t) {
      case 'find': if (!a.pm) { a.q = Date.now(); this.setAtt(ws, a); this.send(ws, { t: 'searching' }); this.pair(); changed = true; } break;
      case 'cancel': this.unqueue(ws, a); changed = true; break;
      case 'ready': this.hostReady(ws, a, String(m.code || '')); changed = true; break;
      case 'fail': this.hostFail(ws, a, String(m.code || '')); changed = true; break;
      case 'watch': a.watch = String(m.id || '').slice(0, 12); this.setAtt(ws, a); if (this.T[a.watch]) this.send(ws, { t: 'tour', tour: this.view(this.T[a.watch]) }); this.resume(ws, a); break;
      case 'tcreate': changed = await this.tCreate(ws, a, m); break;
      case 'tjoin': changed = await this.tJoin(ws, a, String(m.id || '')); break;
      case 'tleave': changed = await this.tLeave(ws, a, String(m.id || '')); break;
      case 'tstart': changed = await this.tStart(ws, a, String(m.id || '')); break;
      case 'tready': changed = await this.tReady(ws, a, m); break;
      case 'tres': changed = await this.tResult(ws, a, m); break;
      case 'tset': changed = await this.tSet(ws, a, m); break;
      case 'tfail': changed = await this.tFail(ws, a, m); break;
      case 'count': this.send(ws, this.summary()); break;
      case 'view': a.v = ['menu', 'find', 'tours', 'tour', 'title', 'rooms'].includes(m.v) ? m.v : ''; this.setAtt(ws, a);
        if (a.v === 'title') this.sendCount(ws, true); else if (a.v === 'rooms') this.send(ws, this.roomsMsg()); else if (a.v) { this.send(ws, this.summary()); if (a.v === 'menu') this.send(ws, this.roomsMsg()); }
        changed = true; break;
      case 'name': changed = this.rename(ws, a, m.name); break;
      case 'room': changed = this.setRoom(ws, a, m.room); break;
      case 'invite': changed = this.invite(ws, a, String(m.to || '')); break;
      case 'uninvite': changed = this.uninvite(ws, a); break;
      case 'answer': changed = this.answer(ws, a, String(m.from || ''), !!m.yes); break;
    }
    if (changed) this.broadcast();
  }

  async webSocketClose(ws) { this.fresh(); if (this.sentN) this.sentN.delete(ws); await this.gone(ws); try { ws.close(1000, 'bye'); } catch (e) {} }
  async webSocketError(ws) { this.fresh(); await this.gone(ws); }

  // a matched player who leaves before the fight sends the other one back to searching
  release(ws, a) {
    if (!a.pm) return;
    const o = this.byPid(a.pm.oppPid);
    if (o && o !== ws) { const b = this.att(o); if (b.pm && b.pm.code === a.pm.code) { b.pm = null; b.q = Date.now(); this.setAtt(o, b); this.send(o, { t: 'searching', note: 'Opponent left. Searching again…' }); } }
  }
  async gone(ws) {
    const a = this.att(ws); if (!a.pid) return;
    this.release(ws, a); if (a.out) this.uninvite(ws, a);
    if (a.inv) { const o = this.byPid(a.inv.from); if (o) { const c = this.att(o); if (c.out && c.out.to === a.pid) { c.out = null; this.setAtt(o, c); this.send(o, { t: 'invno', name: a.name, gone: 1 }); } } }
    const pid = a.pid; a.q = 0; a.pm = null; a.pid = ''; a.room = null; a.inv = null; a.out = null; this.setAtt(ws, a);
    // note when a tournament player dropped, so a no-show can be forfeited later even after the lobby slept
    let dirty = false, now = Date.now();
    for (const t of Object.values(this.T)) { if (t.state !== 'live' || !t.players.some(p => p.pid === pid)) continue;
      t.rounds.forEach(R => R.forEach(x => { if ((x.st === 'host' || x.st === 'play') && (x.a === pid || x.b === pid)) { x.left = x.left || {}; x.left[pid] = now; dirty = true; } })); }
    if (dirty) await this.saveT();
    this.pair(); this.broadcast();
  }

  async hello(ws, a, m) {
    // the game keeps a private key; everyone else only ever sees a hash of it, so nobody can pose as another player
    const key = String(m.pid || '').replace(/[^a-z0-9]/gi, '').slice(0, 40);
    if (key.length < 8) return this.send(ws, { t: 'err', m: 'bad id' });
    const pid = await hashId(key);
    // one socket per player: an older tab of the same player is closed
    const old = this.byPid(pid);
    if (old && old !== ws) { const b = this.att(old); this.release(old, b); b.pid = ''; b.q = 0; b.pm = null; this.setAtt(old, b); this.send(old, { t: 'replaced' }); try { old.close(4000, 'replaced'); } catch (e) {} }
    a.pid = pid; a.name = this.freeName(clean(m.name, 16) || 'Player', ws); a.q = 0; a.pm = null; a.room = null; this.setAtt(ws, a);
    this.send(ws, { ...this.summary(), t: 'welcome', build: BUILD, me: pid, name: a.name });
    this.resume(ws, a);
    this.broadcast(true);
  }

  // ---- screen names: unique among the people online right now ----
  nameTaken(n, ws) { const k = n.toLowerCase(); for (const [o, b] of this.cache()) if (o !== ws && b.pid && (b.name || '').toLowerCase() === k) return true; return false; }
  freeName(n, ws) { if (!this.nameTaken(n, ws)) return n; for (let i = 2; i < 999; i++) { const c = n.slice(0, 13) + i; if (!this.nameTaken(c, ws)) return c; } return n; }
  rename(ws, a, raw) {
    const n = clean(raw, 16);
    if (n.length < 2) { this.send(ws, { t: 'named', name: a.name, err: 'Pick a name with at least 2 letters.' }); return false; }
    if (this.nameTaken(n, ws)) { this.send(ws, { t: 'named', name: a.name, err: 'Someone online is already using that name.' }); return false; }
    a.name = n; this.setAtt(ws, a); this.send(ws, { t: 'named', name: n });
    // keep tournament entries in step
    let dirty = false; for (const t of Object.values(this.T)) { for (const p of t.players) if (p.pid === a.pid && p.name !== n) { p.name = n; dirty = true; } if (t.host === a.pid && t.hostName !== n) { t.hostName = n; dirty = true; } }
    if (dirty) this.state.storage.put('T', this.T);
    return true;
  }
  // ---- public rooms: a host lists its 1v1 or 2v2 room so anyone can join it ----
  setRoom(ws, a, r) {
    if (!r) { if (!a.room) return false; a.room = null; this.setAtt(ws, a); return true; }
    const code = String(r.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 4 || code.length > 6) return false;
    const kind = r.kind === '2v2' ? '2v2' : '1v1', max = kind === '2v2' ? 4 : 2, n = Math.max(1, Math.min(max, +r.n || 1));
    const st = ['open', 'full', 'fight'].includes(r.st) ? r.st : 'open', title = clean(r.title, 24);
    a.room = { code, kind, n, max, st, title, since: (a.room && a.room.code === code && a.room.since) || Date.now() }; this.setAtt(ws, a); return true;
  }
  roomsMsg() {
    const rooms = [], people = []; let online = 0;
    for (const a of this.cache().values()) { if (!a.pid) continue; online++;
      if (a.room) rooms.push({ ...a.room, host: a.name });
      if (people.length < 150) people.push({ id: a.pid, name: a.name, st: a.pm || a.inv || a.out ? 'busy' : a.room ? (a.room.st === 'fight' ? 'fighting' : 'hosting') : a.q || a.pm ? 'searching' : a.v === '' ? 'playing' : 'menus' }); }
    rooms.sort((x, y) => (x.st === 'open' ? 0 : 1) - (y.st === 'open' ? 0 : 1) || x.since - y.since);
    people.sort((x, y) => x.name.localeCompare(y.name));
    return { t: 'rooms', online, rooms: rooms.slice(0, 100), people };
  }
  // ---- the live player count on everyone's main menu: sent sparingly, a few dozen sockets per event at most ----
  sendCount(ws, now) {
    let online = 0; for (const a of this.cache().values()) if (a.pid) online++;
    this.sentN = this.sentN || new Map(); const last = this.sentN.get(ws);
    if (!now && last && (last.n === online || Date.now() - last.t < 12000)) return false;
    this.sentN.set(ws, { n: online, t: Date.now() }); this.send(ws, { t: 'n', online }); return true;
  }

  // ---- challenges: pick a player from the online list and ask them to fight ----
  invite(ws, a, to) {
    const now = Date.now();
    if (a.pm || a.out) { this.send(ws, { t: 'invfail', m: 'You already have a challenge going.' }); return false; }
    const o = this.byPid(to); if (!o || o === ws) { this.send(ws, { t: 'invfail', m: 'That player isn’t online any more.' }); return false; }
    const b = this.att(o);
    if (b.pm || (b.inv && now - b.inv.at < INV_WAIT) || b.out || !b.v) { this.send(ws, { t: 'invfail', m: `${b.name} is busy right now. Try again in a minute.` }); return false; }
    a.out = { to, at: now }; a.q = 0; this.setAtt(ws, a);
    b.inv = { from: a.pid, name: a.name, at: now }; this.setAtt(o, b);
    this.send(o, { t: 'invite', from: a.pid, name: a.name });
    this.send(ws, { t: 'invsent', to, name: b.name });
    return true;
  }
  uninvite(ws, a) {
    if (!a.out) return false; const o = this.byPid(a.out.to);
    if (o) { const b = this.att(o); if (b.inv && b.inv.from === a.pid) { b.inv = null; this.setAtt(o, b); this.send(o, { t: 'invgone', from: a.pid }); } }
    a.out = null; this.setAtt(ws, a); return true;
  }
  answer(ws, b, from, yes) {
    const now = Date.now(), inv = b.inv; b.inv = null; this.setAtt(ws, b);
    const o = this.byPid(from), a = o && this.att(o);
    if (!inv || inv.from !== from || !o || !a.out || a.out.to !== b.pid || now - inv.at > INV_WAIT) {
      if (yes) this.send(ws, { t: 'invfail', m: 'That challenge ran out.' }); return true; }
    a.out = null;
    if (!yes) { this.setAtt(o, a); this.send(o, { t: 'invno', name: b.name }); return true; }
    // same hand-off as a random match: the challenger hosts, the other joins once the room is open
    const code = code6('Q'), at = Date.now();
    a.q = 0; a.pm = { code, role: 'host', oppPid: b.pid, opp: b.name, at };
    b.q = 0; b.pm = { code, role: 'guest', oppPid: a.pid, opp: a.name, at, wait: 1 };
    this.setAtt(o, a); this.setAtt(ws, b);
    this.send(o, { t: 'match', code, role: 'host', opp: b.name });
    this.send(ws, { t: 'found', opp: a.name });
    return true;
  }

  // ---- random matchmaking ----
  queued() { const L = []; for (const [ws, a] of this.cache()) if (a.pid && a.q && !a.pm) L.push([ws, { ...a }]); return L.sort((x, y) => x[1].q - y[1].q); }
  pair() {
    const L = this.queued();
    for (let i = 0; i + 1 < L.length; i += 2) {
      const [hw, ha] = L[i], [gw, ga] = L[i + 1], code = code6('Q'), at = Date.now();
      ha.q = 0; ha.pm = { code, role: 'host', oppPid: ga.pid, opp: ga.name, at };
      ga.q = 0; ga.pm = { code, role: 'guest', oppPid: ha.pid, opp: ha.name, at, wait: 1 };
      this.setAtt(hw, ha); this.setAtt(gw, ga);
      this.send(hw, { t: 'match', code, role: 'host', opp: ga.name });
      this.send(gw, { t: 'found', opp: ha.name });
    }
  }
  unqueue(ws, a) {
    if (a.pm) this.hostFail(ws, a, a.pm.code, true);
    a = this.att(ws); a.q = 0; a.pm = null; this.setAtt(ws, a); this.send(ws, { t: 'idle' });
  }
  hostReady(ws, a, code) {
    if (!a.pm || a.pm.code !== code || a.pm.role !== 'host') return;
    const g = this.byPid(a.pm.oppPid); a.pm = null; this.setAtt(ws, a);
    if (!g) { this.send(ws, { t: 'oppgone' }); return; }
    const b = this.att(g); if (!b.pm || b.pm.code !== code) return;
    b.pm = null; this.setAtt(g, b);
    this.send(g, { t: 'match', code, role: 'guest', opp: a.name });
  }
  hostFail(ws, a, code, quiet) {
    // the host couldn't open the room (or backed out): both go back to searching, except a host who cancelled
    if (!a.pm || a.pm.code !== code) return;
    const o = this.byPid(a.pm.oppPid);
    if (o) { const b = this.att(o); if (b.pm && b.pm.code === code) { b.pm = null; b.q = Date.now(); this.setAtt(o, b); this.send(o, { t: 'searching', note: 'Match fell through. Searching again…' }); } }
    a.pm = null; a.q = quiet ? 0 : Date.now(); this.setAtt(ws, a);
    if (!quiet) this.send(ws, { t: 'searching', note: 'Match fell through. Searching again…' });
    this.pair();
  }
  async expire() {
    const now = Date.now(); if (now - (this.lastExp || 0) < 5000) return false; this.lastExp = now;
    for (const [ws, a0] of this.cache()) { const a = { ...a0 }; if (a.pm && a.pm.role === 'host' && now - a.pm.at > HOST_WAIT) this.hostFail(ws, a, a.pm.code); }
    for (const [ws, a0] of this.cache()) { if (a0.out && now - a0.out.at > INV_WAIT) { const a = { ...a0 }; this.uninvite(ws, a); this.send(ws, { t: 'invno', name: '', late: 1 }); } }
    let dirty = this.tidy(), changed = dirty;
    for (const t of Object.values(this.T)) { if (t.state !== 'live') continue; let moved = false;
      t.rounds.forEach(R => R.forEach(x => { if (x.st !== 'host' && x.st !== 'play') return;
        const on = [x.a, x.b].map(p => !!this.byPid(p)), gone = [x.a, x.b].map(p => now - ((x.left && x.left[p]) || x.at || now));
        // someone who has been away two minutes forfeits to an opponent who is still here
        for (const k of [0, 1]) if (!on[k] && on[1 - k] && gone[k] > NO_SHOW && x.st !== 'done') { x.w = k ? x.a : x.b; x.st = 'done'; x.ff = 1; moved = true; }
        if (!on[0] && !on[1] && Math.min(gone[0], gone[1]) > 5 * NO_SHOW && x.st !== 'done') { x.w = gone[0] <= gone[1] ? x.a : x.b; x.st = 'done'; x.ff = 1; moved = true; } }));
      if (moved) { this.settle(t); this.pushTour(t); dirty = changed = true; } }
    if (dirty) await this.saveT();
    return changed;
  }

  // ---- tournaments ----
  view(t) {
    return { id: t.id, name: t.name, host: t.host, hostName: t.hostName, size: t.size, bo: t.bo, state: t.state, champ: t.champ || null,
      players: t.players.map(p => ({ pid: p.pid, name: p.name, on: !!this.byPid(p.pid) })),
      rounds: (t.rounds || []).map(r => r.map(x => ({ a: x.a, b: x.b, w: x.w, st: x.st }))) };
  }
  summary() {
    let online = 0, queued = 0; for (const a of this.cache().values()) { if (a.pid) { online++; if (a.q) queued++; } }
    const tours = Object.values(this.T || {}).sort((x, y) => (x.state === 'open' ? 0 : x.state === 'live' ? 1 : 2) - (y.state === 'open' ? 0 : y.state === 'live' ? 1 : 2) || y.created - x.created)
      .map(t => ({ id: t.id, name: t.name, hostName: t.hostName, n: t.players.length, size: t.size, bo: t.bo, state: t.state, champ: t.champ ? (t.players.find(p => p.pid === t.champ) || {}).name || '' : '' }));
    return { t: 'lobby', online, queued, tours };
  }
  broadcast(force) {
    // main-menu viewers get just the count, a few at a time; the room list goes to whoever is looking at it
    const now0 = Date.now();
    { let sent = 0; for (const [ws, a] of this.cache()) { if (sent >= 40) break; if (a.pid && a.v === 'title' && this.sendCount(ws)) sent++; } }
    { const R = []; for (const [ws, a] of this.cache()) if (a.pid && (a.v === 'rooms' || a.v === 'menu')) R.push(ws);
      if (R.length && (force || R.length <= 40 || now0 - (this.lastR || 0) > 1500)) { const str = JSON.stringify(this.roomsMsg()); if (str !== this.lastRs || now0 - (this.lastR || 0) > 15000) { this.lastR = now0; this.lastRs = str; for (const ws of R) this.send(ws, str); } } }
    // players looking at the other lobby screens get the counts and tournaments; players mid-fight don't need them
    const L = []; for (const [ws, a] of this.cache()) if (a.pid && a.v && a.v !== 'title' && a.v !== 'rooms') L.push(ws);
    const now = Date.now(); if (!L.length) return;
    if (!force && L.length > 40 && now - this.lastB < 1500) return;   // busy: the next event sends it
    const str = JSON.stringify(this.summary()); if (str === this.lastSum && now - this.lastB < 15000) return;
    this.lastB = now; this.lastSum = str;
    for (const ws of L) this.send(ws, str);
  }
  pushTour(t) {
    const v = JSON.stringify({ t: 'tour', tour: this.view(t) }), ids = new Set(t.players.map(p => p.pid));
    for (const [ws, a] of this.cache()) if (a.pid && (a.watch === t.id || ids.has(a.pid))) this.send(ws, v);
  }
  tidy() {
    const now = Date.now(); let dirty = false;
    for (const id in this.T) { const t = this.T[id];
      if (t.state === 'done' && now - (t.ended || now) > T_DONE_KEEP) { delete this.T[id]; dirty = true; continue; }
      if (t.state === 'open') { if (this.byPid(t.host)) t.seen = now; else if (now - (t.seen || t.created) > T_IDLE_DROP) { delete this.T[id]; dirty = true; } }
      if (t.state === 'live') { const any = t.players.some(p => this.byPid(p.pid));
        if (any) { if (t.idle) { t.idle = 0; dirty = true; } } else if (!t.idle) { t.idle = now; dirty = true; } else if (now - t.idle > T_DEAD) { delete this.T[id]; dirty = true; } } }
    return dirty;
  }
  async tCreate(ws, a, m) {
    this.tidy();
    if (Object.values(this.T).some(t => t.host === a.pid && t.state !== 'done')) { this.send(ws, { t: 'err', m: 'You already run a tournament. Finish or close it first.' }); return false; }
    if (Object.keys(this.T).length >= T_MAX) { this.send(ws, { t: 'err', m: 'Too many tournaments right now. Join one or try again soon.' }); return false; }
    const size = T_SIZES.includes(+m.size) ? +m.size : 8, bo = +m.bo === 3 ? 3 : 1;
    let id; do { id = code6('').slice(0, 5); } while (this.T[id]);
    const t = { id, name: clean(m.name, 24) || (a.name + '’s Cup'), host: a.pid, hostName: a.name, size, bo, players: [{ pid: a.pid, name: a.name }], state: 'open', created: Date.now(), seen: Date.now(), rounds: [] };
    this.T[id] = t; await this.saveT();
    a.watch = id; this.setAtt(ws, a); this.send(ws, { t: 'tour', tour: this.view(t) });
    return true;
  }
  async tJoin(ws, a, id) {
    const t = this.T[id]; if (!t) { this.send(ws, { t: 'err', m: 'That tournament is gone.' }); return false; }
    a.watch = id; this.setAtt(ws, a);
    if (t.players.some(p => p.pid === a.pid)) { this.send(ws, { t: 'tour', tour: this.view(t) }); return false; }
    if (t.state !== 'open') { this.send(ws, { t: 'err', m: 'That tournament has already started.' }); this.send(ws, { t: 'tour', tour: this.view(t) }); return false; }
    if (t.players.length >= t.size) { this.send(ws, { t: 'err', m: 'That tournament is full.' }); this.send(ws, { t: 'tour', tour: this.view(t) }); return false; }
    t.players.push({ pid: a.pid, name: a.name }); await this.saveT(); this.pushTour(t);
    if (t.players.length >= t.size) await this.begin(t);
    return true;
  }
  async tLeave(ws, a, id) {
    const t = this.T[id]; if (!t) return false;
    a.watch = ''; this.setAtt(ws, a);
    if (t.state === 'open') {
      if (t.host === a.pid) { const ids = t.players.map(p => p.pid); delete this.T[id]; await this.saveT();
        for (const pid of ids) { const o = this.byPid(pid); if (o) this.send(o, { t: 'tclosed', id, m: 'The host closed the tournament.' }); } return true; }
      t.players = t.players.filter(p => p.pid !== a.pid); await this.saveT(); this.pushTour(t); return true;
    }
    if (t.state === 'live') { this.forfeit(t, a.pid); await this.saveT(); this.pushTour(t); return true; }
    return false;
  }
  async tStart(ws, a, id) {
    const t = this.T[id]; if (!t || t.host !== a.pid || t.state !== 'open') return false;
    if (t.players.length < 2) { this.send(ws, { t: 'err', m: 'Need at least two players to start.' }); return false; }
    await this.begin(t); return true;
  }
  async begin(t) {
    let n = 2; while (n < t.players.length) n *= 2;
    const seeds = shuffle(t.players.map(p => p.pid)); while (seeds.length < n) seeds.push(null);
    // spread the byes so nobody gets two in a row: pair each player with a bye from the other end
    const first = []; for (let i = 0; i < n / 2; i++) first.push({ a: seeds[i], b: seeds[n - 1 - i], w: null, st: 'wait', rep: {} });
    t.rounds = [first]; for (let k = n / 4; k >= 1; k /= 2) t.rounds.push(Array.from({ length: k }, () => ({ a: null, b: null, w: null, st: 'wait', rep: {} })));
    t.state = 'live'; t.started = Date.now();
    this.settle(t); await this.saveT(); this.pushTour(t);
  }
  // fill byes, move winners on, and start any match whose two players are known
  settle(t) {
    for (let r = 0; r < t.rounds.length; r++) for (let i = 0; i < t.rounds[r].length; i++) {
      const x = t.rounds[r][i];
      if (x.st === 'wait' && r === 0 && (!x.a || !x.b) && (x.a || x.b)) { x.w = x.a || x.b; x.st = 'done'; x.bye = 1; }
      if (x.st === 'wait' && r > 0) { const L = t.rounds[r - 1][2 * i], R = t.rounds[r - 1][2 * i + 1];
        if (L.st === 'done' && R.st === 'done') { x.a = L.w; x.b = R.w; if (!x.a || !x.b) { x.w = x.a || x.b; x.st = 'done'; x.bye = 1; } } }
      if (x.st === 'wait' && x.a && x.b && t.out && (t.out.includes(x.a) || t.out.includes(x.b))) { x.w = t.out.includes(x.a) ? x.b : x.a; x.st = 'done'; x.ff = 1; }
      if (x.st === 'wait' && x.a && x.b) { x.st = 'host'; x.code = code6('T'); x.at = Date.now(); x.rep = {}; this.callHost(t, r, i); }
      if (x.st === 'done' && r < t.rounds.length - 1) { const nx = t.rounds[r + 1][i >> 1]; if (nx.st === 'wait') { if (i % 2 === 0) nx.a = x.w; else nx.b = x.w; } }
    }
    const fin = t.rounds[t.rounds.length - 1][0];
    if (fin.st === 'done' && t.state !== 'done') { t.state = 'done'; t.champ = fin.w; t.ended = Date.now(); }
  }
  nameOf(t, pid) { return (t.players.find(p => p.pid === pid) || {}).name || 'Player'; }
  callHost(t, r, i) { const x = t.rounds[r][i], ws = this.byPid(x.a); if (ws) this.send(ws, { t: 'tmatch', tid: t.id, r, i, code: x.code, role: 'host', opp: this.nameOf(t, x.b), bo: t.bo, tname: t.name }); }
  callGuest(t, r, i) { const x = t.rounds[r][i], ws = this.byPid(x.b); if (ws) this.send(ws, { t: 'tmatch', tid: t.id, r, i, code: x.code, role: 'guest', opp: this.nameOf(t, x.a), bo: t.bo, tname: t.name }); }
  resume(ws, a) {
    // a player who comes back gets their pending tournament match again
    for (const t of Object.values(this.T)) { if (t.state !== 'live' || !t.players.some(p => p.pid === a.pid)) continue;
      this.send(ws, { t: 'tour', tour: this.view(t) });
      t.rounds.forEach((R, r) => R.forEach((x, i) => { if (x.st === 'host' && x.a === a.pid) this.callHost(t, r, i); if (x.st === 'play' && x.b === a.pid) this.callGuest(t, r, i); })); }
  }
  find(t, m, pid) { const r = +m.r, i = +m.i, x = t && t.rounds[r] && t.rounds[r][i]; return x && (x.a === pid || x.b === pid) && x.code === String(m.code || '') ? [r, i, x] : null; }
  async tReady(ws, a, m) {
    const t = this.T[String(m.tid || '')], f = this.find(t, m, a.pid); if (!f) return false;
    const [r, i, x] = f; if (x.st !== 'host' || x.a !== a.pid) return false;
    x.st = 'play'; await this.saveT(); this.callGuest(t, r, i); this.pushTour(t); return true;
  }
  async tFail(ws, a, m) {
    // the host couldn't open the room: hand out a fresh code and try again
    const t = this.T[String(m.tid || '')], f = this.find(t, m, a.pid); if (!f) return false;
    const [r, i, x] = f; if (x.st === 'done') return false;
    x.st = 'host'; x.code = code6('T'); x.at = Date.now(); await this.saveT(); this.callHost(t, r, i); return true;
  }
  async tResult(ws, a, m) {
    const t = this.T[String(m.tid || '')], f = this.find(t, m, a.pid); if (!f) return false;
    const [r, i, x] = f; if (x.st === 'done' || x.st === 'disp') return false;
    const w = m.win === 'me' ? a.pid : m.win === 'opp' ? (x.a === a.pid ? x.b : x.a) : null; if (!w) return false;
    x.rep[a.pid] = w;
    const other = x.a === a.pid ? x.b : x.a, theirs = x.rep[other];
    if (theirs && theirs !== w) { x.st = 'disp'; }                     // both games disagree: the tournament host decides
    else if (theirs === w || !this.byPid(other)) { x.w = w; x.st = 'done'; this.settle(t); }
    await this.saveT(); this.pushTour(t); return true;
  }
  async tSet(ws, a, m) {
    // tournament host settles a match by hand (no-shows, disputes)
    const t = this.T[String(m.tid || '')]; if (!t || t.host !== a.pid || t.state !== 'live') return false;
    const x = t.rounds[+m.r] && t.rounds[+m.r][+m.i]; if (!x || x.st === 'done' || x.st === 'wait') return false;
    const w = m.w === x.a || m.w === x.b ? m.w : null; if (!w) return false;
    x.w = w; x.st = 'done'; x.byHost = 1; this.settle(t); await this.saveT(); this.pushTour(t); return true;
  }
  forfeit(t, pid) {
    t.rounds.forEach(R => R.forEach(x => { if (x.st !== 'done' && x.st !== 'wait' && (x.a === pid || x.b === pid)) { x.w = x.a === pid ? x.b : x.a; x.st = 'done'; x.ff = 1; } }));
    t.out = t.out || []; if (!t.out.includes(pid)) t.out.push(pid);
    // future matches they would reach are lost too
    this.settle(t);
    t.rounds.forEach(R => R.forEach(x => { if (x.st !== 'done' && (x.a === pid || x.b === pid)) { x.w = x.a === pid ? x.b : x.a; if (x.w) { x.st = 'done'; x.ff = 1; } } }));
    this.settle(t);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/lobby/health') {
      return new Response(JSON.stringify({ ok: true, build: BUILD }), { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/lobby') {
      const id = env.LOBBY.idFromName('main');
      return env.LOBBY.get(id).fetch(request);
    }
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  },
};
