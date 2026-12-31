// The Last Verse: online lobby (random matchmaking + player-made tournaments).
// Static game files are served by Cloudflare directly; this script only runs for /lobby, /party, /sig and /turn.
//   Lobby  one object ("main"): who is online, matchmaking, tournaments, challenges, open parties, invites, "join random"
//   Party  one object per party code: members, chat, line-up, results, voice handshake relay
//   Sig    one object per fight room: a PeerJS-compatible mailbox for the connection handshake
// One Durable Object ("main") holds the lobby. It uses WebSocket hibernation, so every piece of
// state lives either in each socket's attachment or in storage, never only in memory.
// Fights themselves never pass through here: the lobby hands both players a room code and the
// game connects them the usual way.

const BUILD = 'lobby-4';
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

const PINV_WAIT = 45000;         // a party invite or "can I join" expires after this long
const SEAT_WAIT = 15000;         // a seat found by "join random" is kept this long
const RELAY_DAY = 700000;        // fight messages our mailbox carries a day (35,000 of the 100,000 free requests)
const PARTIES_MAX = 400;         // open parties the lobby remembers
const PARTY_STALE = 15 * 60e3;   // a party with none of its people online and no news this long is forgotten
const P_CODE = /^[A-HJ-NP-Z2-9]{5}$/;
const STAT = { msg: 0, conn: 0, rows: 0, alarm: 0, ring: 0, out: 0, wake: 0, outBytes: 0 };   // counted for local testing only

// A small allowance per connection: `burst` at once, then `rate` a second. Lives in memory only: an object
// that slept long enough to forget it was not being flooded.
class Bucket {
  constructor() { this.M = new WeakMap(); }
  ok(ws, k, burst, rate, cost = 1) {
    let o = this.M.get(ws); if (!o) this.M.set(ws, o = {});
    const now = Date.now(), b = o[k] || (o[k] = { n: burst, t: now });
    b.n = Math.min(burst, b.n + (now - b.t) / 1000 * rate); b.t = now;
    if (b.n < cost) { o.bad = (o.bad || 0) + 1; return false; }
    b.n -= cost; return true;
  }
  bad(ws) { const o = this.M.get(ws); return o ? o.bad || 0 : 0; }
}

export class Lobby {
  constructor(state, env) {
    this.state = state; this.env = env; this.T = null; this.lastB = 0; this.lastSum = ''; this.PT = new Map(); this.B = new Bucket(); STAT.wake++;
    try { state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); } catch (e) {}
    state.blockConcurrencyWhile(async () => {
      this.T = (await state.storage.get('T')) || {};
      for (const [k, v] of await state.storage.list({ prefix: 'p:' })) this.PT.set(k.slice(2), v);
      this.relay = (await state.storage.get('relay')) || { d: '', n: 0 };
    });
  }

  async fetch(request) {
    // from our own Party and Sig objects only: the public script never forwards these paths
    const u = new URL(request.url);
    if (u.pathname === '/_party') { this.partyNews(await request.json()); return new Response('ok'); }
    if (u.pathname === '/_relay') return new Response(JSON.stringify(this.relayNews(+u.searchParams.get('n') || 0)));
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a websocket', { status: 426 });
    const pair = new WebSocketPair(); STAT.conn++;
    this.open(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  open(ws) { this.fresh(); this.state.acceptWebSocket(ws); ws.serializeAttachment({ pid: '', name: '', q: 0, pm: null, watch: '', v: '' }); }

  // ---- socket helpers ----
  // Attachments are read once per event into a cache: with hundreds of players connected a lookup
  // per socket per question would burn the free plan's CPU time.
  // The cache is kept between events while the object is awake (nothing else changes attachments), rebuilt after
  // sleep, and once a minute in case a socket vanished without a word.
  fresh() { const now = Date.now(); if (!this.C || now - (this.Ct || 0) > 60000) { this.C = null; this.P = null; this.Ct = now; } }
  forget(ws) { if (this.C) this.C.delete(ws); this.P = null; }
  cache() { if (!this.C) { this.C = new Map(); for (const ws of this.state.getWebSockets()) { let a; try { a = ws.deserializeAttachment() || {}; } catch (e) { a = {}; } this.C.set(ws, a); } } return this.C; }
  socks() { return [...this.cache().keys()]; }
  att(ws) { const C = this.cache(); if (!C.has(ws)) { let a; try { a = ws.deserializeAttachment() || {}; } catch (e) { a = {}; } C.set(ws, a); } return { ...C.get(ws) }; }
  setAtt(ws, a) { try { ws.serializeAttachment(a); } catch (e) {} this.cache().set(ws, { ...a }); this.P = null; }
  send(ws, m) { try { const s = typeof m === 'string' ? m : JSON.stringify(m); STAT.out++; STAT.outBytes += s.length; ws.send(s); } catch (e) {} }
  byPid(pid) { if (!pid) return null; if (!this.P) { this.P = new Map(); for (const [ws, a] of this.cache()) if (a.pid) this.P.set(a.pid, ws); } return this.P.get(pid) || null; }
  async saveT() { STAT.rows++; await this.state.storage.put('T', this.T); }

  async webSocketMessage(ws, raw) {
    STAT.msg++;
    if (!this.B.ok(ws, 'm', 60, 6)) { if (this.B.bad(ws) > 400) { this.fresh(); await this.gone(ws); this.forget(ws); try { ws.close(1008, 'flood'); } catch (e) {} } return; }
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
      case 'view': a.v = ['menu', 'find', 'tours', 'tour', 'title', 'rooms', 'party'].includes(m.v) ? m.v : ''; this.setAtt(ws, a);
        if (a.v === 'title') this.sendCount(ws, true); else if (a.v === 'rooms' || a.v === 'party') this.send(ws, this.roomsMsg()); else if (a.v) { this.send(ws, this.summary()); if (a.v === 'menu') this.send(ws, this.roomsMsg()); }
        if (a.v === 'menu' || a.v === 'rooms' || a.v === 'party') this.send(ws, this.partiesMsg());
        changed = true; break;
      case 'name': changed = this.rename(ws, a, m.name); break;
      case 'room': changed = this.setRoom(ws, a, m.room); break;
      case 'invite': changed = this.invite(ws, a, String(m.to || '')); break;
      case 'uninvite': changed = this.uninvite(ws, a); break;
      case 'answer': changed = this.answer(ws, a, String(m.from || ''), !!m.yes); break;
      case 'pfind': await this.partyFind(ws, a, m); break;
      case 'pask': await this.partyAsk(ws, a, String(m.to || '')); break;
      case 'paskr': await this.partyAskAnswer(ws, a, m); break;
      case 'pinv': await this.partyInvite(ws, a, m); break;
      case 'pans': this.partyAnswer(ws, a, String(m.from || ''), !!m.yes); break;
    }
    if (changed) this.broadcast();
  }

  async webSocketClose(ws) { this.fresh(); if (this.sentN) this.sentN.delete(ws); await this.gone(ws); this.forget(ws); try { ws.close(1000, 'bye'); } catch (e) {} }
  async webSocketError(ws) { this.fresh(); await this.gone(ws); this.forget(ws); }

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
    const pid = a.pid; a.q = 0; a.pm = null; a.pid = ''; a.room = null; a.inv = null; a.out = null; a.pin = null; this.setAtt(ws, a);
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
    if (dirty) this.saveT();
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
    const rooms = [], people = [], inP = this.partyOf(); let online = 0;
    for (const a of this.cache().values()) { if (!a.pid) continue; online++;
      if (a.room) rooms.push({ ...a.room, host: a.name });
      if (people.length < 150) people.push({ id: a.pid, name: a.name, ...(inP.has(a.pid) ? { p: inP.get(a.pid) } : {}), st: a.pm || a.inv || a.out ? 'busy' : a.room ? (a.room.st === 'fight' ? 'fighting' : 'hosting') : a.q || a.pm ? 'searching' : a.v === '' ? 'playing' : 'menus' }); }
    rooms.sort((x, y) => (x.st === 'open' ? 0 : 1) - (y.st === 'open' ? 0 : 1) || x.since - y.since);
    people.sort((x, y) => x.name.localeCompare(y.name));
    return { t: 'rooms', online, rooms: rooms.slice(0, 100), people };
  }
  // ---- the live player count on everyone's main menu: sent sparingly, a few dozen sockets per event at most ----
  sendCount(ws, now, online) {
    if (online == null) { online = 0; for (const a of this.cache().values()) if (a.pid) online++; }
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

  // ---- parties: an open Party reports its public card here when it changes. Members use the same key in both
  // places, so their ids match and the online list can show who is in an open party. Invite-only parties never report.
  // Seats promised to people on their way (`res`) are counted here so a crowd is spread out correctly, and held in
  // the Party object itself, which has the last word. ----
  dropParty(code) { const p = this.PT.get(code); if (!p) return; this.PT.delete(code); if (p.pend) return; this.ptDirty = true; STAT.rows++; this.state.storage.delete('p:' + code); }
  partyNews(d) {
    this.fresh(); if (!d || typeof d.code !== 'string') return;
    const old = this.PT.get(d.code); let keep = null;
    if (d.gone) this.dropParty(d.code);
    else {
      if (!old && this.PT.size >= PARTIES_MAX) { const x = [...this.PT].sort((x, y) => x[1].at - y[1].at)[0]; if (x) this.dropParty(x[0]); }
      const p = { name: d.name, host: d.host, n: d.n, max: d.max, mode: d.mode, st: d.st, ids: d.ids || [], k: d.k || [], since: (old || {}).since || Date.now(), at: Date.now() };
      this.PT.set(d.code, { ...p, res: (old || {}).res }); this.ptDirty = true; keep = p;
    }
    this.broadcast(); if (keep) { STAT.rows++; this.state.storage.put('p:' + d.code, keep); }
  }
  partyOf() { const M = new Map(); for (const [code, p] of this.PT) if (!p.pend) for (const id of p.ids) M.set(id, code); return M; }
  partiesMsg() {
    const L = []; for (const [code, p] of this.PT) if (!p.pend && p.n > 0) L.push([p.n >= p.max ? 1 : 0, p.since, { code, name: p.name, host: p.host, n: p.n, max: p.max, mode: p.mode, st: p.st }]);
    L.sort((x, y) => x[0] - y[0] || x[1] - y[1]); return { t: 'parties', list: L.slice(0, 60).map(x => x[2]) };
  }
  async hold(code, d) { try { const r = await this.env.PARTY.get(this.env.PARTY.idFromName(code)).fetch('https://party/_hold', { method: 'POST', body: JSON.stringify(d) }); return await r.json(); } catch (e) { return { ok: 0, why: 'error' }; } }
  coming(p) { let n = 0; const now = Date.now(); for (const id in p.res || {}) if (p.res[id] <= now || p.ids.includes(id)) delete p.res[id]; else n++; return n; }

  // JOIN RANDOM PLAYERS. This object handles one message at a time and books the seat before it does anything slow,
  // so people searching at the same moment are dealt out one after the other. With no room anywhere the searcher's
  // own party becomes the next place to go, at once: the following searcher is sent there even before it has opened.
  async partyFind(ws, a, m) {
    const own = P_CODE.test(String(m.code || '').toUpperCase()) ? String(m.code).toUpperCase() : '', me = a.pid, now = Date.now(), n = Math.max(1, Math.min(8, Math.floor(+m.n) || 1));
    if (a.q) { a.q = 0; this.setAtt(ws, a); }
    const no = new Set((Array.isArray(m.not) ? m.not : []).slice(0, 12).map(x => String(x).toUpperCase())); if (own) no.add(own);
    for (const p of this.PT.values()) if (p.res) delete p.res[me];
    const mine = own && this.PT.get(own);
    const make = async () => {
      let code = own; if (!code) do { code = code6('').slice(0, 5); } while (this.PT.has(code));
      const p = this.PT.get(code); if (p && p.pend) p.at = now; if (!p) this.PT.set(code, { pend: 1, name: '', host: a.name, n, max: 8, mode: 'ko', st: 'idle', ids: [me], k: [], since: now, at: now });
      if (!own) await this.hold(code, { id: me, ttl: SEAT_WAIT, seat: 1, make: 1 });
      this.send(ws, { t: 'pgo', code: '', make: 1, use: code });
    };
    // friends stay together, and a party people are already on their way to stays put: just open it
    if (n > 1 || mine && (mine.n > 1 || this.coming(mine)) || !this.B.ok(ws, 'find', 12, 1)) return make();
    for (let i = 0; i < 6; i++) {
      let best = null, top = -1;
      for (const [code, p] of this.PT) { if (no.has(code) || p.k.includes(me) || p.ids.includes(me) || p.pend && Date.now() - p.at > 30000) continue;
        const on = p.n + this.coming(p); if (mine && on <= mine.n && p.since > mine.since) continue;   // two people waiting: the newer one moves
        if (on < p.max && (on > top || on === top && p.since < best[1].since)) { best = [code, p]; top = on; } }
      if (!best) break;
      const [code, p] = best; (p.res = p.res || {})[me] = Date.now() + SEAT_WAIT;
      if (this.PT.has(own)) this.dropParty(own);              // I'm leaving it, so nobody may be sent there
      const r = await this.hold(code, { id: me, ttl: SEAT_WAIT, seat: 1, make: 1 });
      if (r.ok) return this.send(ws, { t: 'pgo', code });
      no.add(code); if (p.res) delete p.res[me]; if (r.why === 'missing') this.dropParty(code);
    }
    return make();
  }

  // "Can I join?" to someone whose party is invite-only. The person asked gets one Yes/No box; yes sends the asker in.
  async partyAsk(ws, a, to) {
    const now = Date.now(), o = this.byPid(to), b = o && o !== ws ? this.att(o) : null, no = m => this.send(ws, { t: 'pno', id: to, name: b ? b.name : '', m });
    if (!b) return no('That player isn’t online any more.');
    const open = this.partyOf().get(to);
    if (open) { const r = await this.hold(open, { id: a.pid, ttl: SEAT_WAIT, seat: 1 }); if (r.ok) return this.send(ws, { t: 'pgo', code: open, id: to, name: b.name }); if (r.why === 'missing') this.dropParty(open); return no(r.why === 'full' ? 'That party is full right now.' : r.why === 'kicked' ? 'You were removed from that party.' : 'That party just closed. Try again.'); }
    if (!b.v || b.pm || b.room && b.room.st === 'fight') return no(`${b.name} is in a fight right now. Try again in a minute.`);
    const pin = (b.pin || []).filter(v => now - v.at <= PINV_WAIT);
    if (!pin.some(v => v.ask && v.from === a.pid)) {          // asking twice just keeps the first question open
      if (pin.length >= 4) return no(`${b.name} has a few questions waiting already. Try again in a minute.`);
      if (!this.B.ok(ws, 'pinv', 10, 0.2)) return no('That’s a lot of asking. Wait a moment.');
      pin.push({ from: a.pid, at: now, ask: 1 }); b.pin = pin; this.setAtt(o, b); this.send(o, { t: 'pask', from: a.pid, name: a.name });
    }
    this.send(ws, { t: 'pasked', to, name: b.name });
  }
  async partyAskAnswer(ws, b, m) {
    const from = String(m.from || ''), now = Date.now(), v = (b.pin || []).find(v => v.ask && v.from === from), o = this.byPid(from), say = x => this.send(ws, { t: 'invfail', m: x, p: 1 });
    if (!v || now - v.at > PINV_WAIT) { if (m.yes) say('That question ran out.'); return; }
    b.pin = b.pin.filter(x => x !== v); this.setAtt(ws, b);
    if (!o) { if (m.yes) say('They went offline.'); return; }
    if (!m.yes) return this.send(o, { t: 'pno', id: b.pid, name: b.name, m: `${b.name} said not right now.` });
    const code = String(m.code || '').toUpperCase(), r = P_CODE.test(code) ? await this.hold(code, { id: from, by: b.pid, ttl: 30000, seat: 1 }) : { ok: 0 };
    if (r.ok) return this.send(o, { t: 'pgo', code, id: b.pid, name: b.name });
    say(r.why === 'full' ? 'Your party is full.' : 'That didn’t work. Send them an invite instead.');
    this.send(o, { t: 'pno', id: b.pid, name: b.name, m: r.why === 'full' ? 'That party is full right now.' : 'That party just closed. Try again.' });
  }
  // Invites. The Party object checks that the sender really is in it, and lets the invited player through a lock.
  async partyInvite(ws, a, m) {
    const to = String(m.to || ''), code = String(m.code || '').toUpperCase(), fail = x => this.send(ws, { t: 'invfail', m: x, p: 1 }), now = Date.now();
    if (!P_CODE.test(code)) return fail('Join a party first, then invite people.');
    const o = this.byPid(to); if (!o || o === ws) return fail('That player isn’t online any more.');
    let b = this.att(o); const old = (b.pin || []).filter(v => now - v.at <= PINV_WAIT);
    if (!b.v || b.pm || b.room && b.room.st === 'fight') return fail(`${b.name} is in a fight right now. Try again in a minute.`);
    if (old.some(v => !v.ask && v.from === a.pid)) return this.send(ws, { t: 'pinvsent', to, name: b.name });
    if (old.length >= 4) return fail(`${b.name} has a few invites already. Try again in a minute.`);
    if (!this.B.ok(ws, 'pinv', 10, 0.2)) return fail('Too many invites. Wait a moment.');
    const r = await this.hold(code, { id: to, by: a.pid, ttl: PINV_WAIT + 15000 });
    if (!r.ok) return fail(r.why === 'full' ? 'Your party is full.' : r.why === 'kicked' ? 'Only the party leader can invite them back.' : 'Join a party first, then invite people.');
    if (r.in) return fail(`${b.name} is already in your party.`);
    if (this.byPid(to) !== o) return fail('That player isn’t online any more.');
    b = this.att(o); b.pin = [...(b.pin || []).filter(v => now - v.at <= PINV_WAIT), { from: a.pid, code, at: now }]; this.setAtt(o, b);
    this.send(o, { t: 'pinvite', from: a.pid, name: a.name, code, n: r.n, party: r.name });
    this.send(ws, { t: 'pinvsent', to, name: b.name });
  }
  partyAnswer(ws, b, from, yes) {
    const now = Date.now(), v = (b.pin || []).find(v => !v.ask && v.from === from), late = () => { if (yes) this.send(ws, { t: 'invfail', m: 'That invite ran out.', p: 1 }); };
    if (!v) return late();
    b.pin = b.pin.filter(x => x !== v); this.setAtt(ws, b);
    if (now - v.at > PINV_WAIT) { late(); yes = false; }
    const o = this.byPid(from); if (o) this.send(o, { t: 'pinvr', id: b.pid, name: b.name, yes });
  }
  // ---- how much fight traffic our own mailbox carried today (inputs relayed for players without a direct link).
  // Past the daily share new fights use the public mailbox instead, so relaying can never take the lobby down. ----
  relayNews(n) {
    const d = new Date().toISOString().slice(0, 10); if (this.relay.d !== d) this.relay = { d, n: 0 };
    if (n > 0) { this.relay.n += n; STAT.rows++; this.state.storage.put('relay', this.relay); }
    return { n: this.relay.n, over: this.relay.n >= RELAY_DAY };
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
    for (const [ws, a0] of this.cache()) { if (!a0.pin || !a0.pin.some(v => now - v.at > PINV_WAIT)) continue; const a = { ...a0 };
      for (const v of a.pin) if (now - v.at > PINV_WAIT) { const o = this.byPid(v.from); if (o) this.send(o, v.ask ? { t: 'pno', id: a.pid, name: a.name, late: 1, m: `${a.name} didn’t answer.` } : { t: 'pinvr', id: a.pid, name: a.name, yes: false, late: 1 }); }
      a.pin = a.pin.filter(v => now - v.at <= PINV_WAIT); this.setAtt(ws, a); }
    for (const [code, p] of this.PT) if (p.pend ? now - p.at > 30000 : now - p.at > 24 * PARTY_STALE || now - p.at > PARTY_STALE && !p.ids.some(id => this.byPid(id))) this.dropParty(code);
    let dirty = this.tidy(), changed = dirty || !!this.ptDirty;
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
    // Each arrival used to push fresh lists to everybody (players x players messages when a crowd turns up). With
    // more than 40 people watching, updates now go out on a clock that slows as the crowd grows, whatever the reason.
    { let sent = 0, online = 0; for (const a of this.cache().values()) if (a.pid) online++;
      for (const [ws, a] of this.cache()) { if (sent >= 40) break; if (a.pid && a.v === 'title' && this.sendCount(ws, false, online)) sent++; } }
    { const R = []; for (const [ws, a] of this.cache()) if (a.pid && (a.v === 'rooms' || a.v === 'menu' || a.v === 'party')) R.push(ws);
      const gap = Math.max(1500, R.length * 12);
      if (this.ptDirty && R.length && (R.length <= 40 || now0 - (this.lastP || 0) > gap)) { this.lastP = now0; this.ptDirty = false; const str = JSON.stringify(this.partiesMsg()); for (const ws of R) this.send(ws, str); }
      if (R.length && (R.length <= 40 || now0 - (this.lastR || 0) > gap)) { const str = JSON.stringify(this.roomsMsg()); if (str !== this.lastRs || now0 - (this.lastR || 0) > 15000) { this.lastR = now0; this.lastRs = str; for (const ws of R) this.send(ws, str); } } }
    // players looking at the other lobby screens get the counts and tournaments; players mid-fight don't need them
    const L = []; for (const [ws, a] of this.cache()) if (a.pid && a.v && a.v !== 'title' && a.v !== 'rooms' && a.v !== 'party') L.push(ws);
    const now = Date.now(); if (!L.length) return;
    if (L.length > 40 && now - this.lastB < Math.max(1500, L.length * 6)) return;   // busy: the next event sends it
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

/* =====================================================================
   PARTY: up to eight friends together. One object per party code.
   The whole party is one small object S. A copy rides in every member's socket attachment (free, survives
   sleep); storage gets one row only when something that must outlive all the sockets changes: who is in,
   settings, a fight starting or ending. Ready ticks, fighters, mic lights and chat never touch storage.
   Everyone who opens Online sits in a quiet party of one, so those cost nothing but the connection: no storage,
   no alarm, no word to the lobby until a second person joins, the party is opened up, or its link is shared.
   ===================================================================== */
const P_MAX = 8, P_SEAT = 90e3, P_LEAD = 15e3, P_EMPTY = 10 * 60e3, P_LONG = 6 * 3600e3;
const P_HOST = 45e3;             // the host has this long to open the fight room
const P_FIGHT = 30 * 60e3;       // a fight nobody reports is written off after this
const P_REP = 12e3;              // after the first report, wait this long for the others
const P_MODES = ['ko', 'pairs', '2v2'], P_RAW = 14 * 1024, P_RTC = 12 * 1024;
const P_CLOSE = { missing: 4404, taken: 4409, full: 4429, kicked: 4403, locked: 4423, replaced: 4000, bad: 4400 };
const P_WHY = { missing: 'That party isn’t there any more.', taken: 'That code is in use.', full: 'That party is full.', kicked: 'You were removed from this party.', locked: 'That party is locked.', replaced: 'You opened the party somewhere else.', bad: 'Couldn’t join.' };
const pclean = (s, n) => clean(String(s == null ? '' : s).slice(0, n * 4).replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ''), n).toWellFormed();
const slug = v => String(v == null ? '' : v).slice(0, 64).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
const int = (v, a, b) => { v = Math.floor(+v); return v >= a ? Math.min(b, v) : a; };

export class Party {
  constructor(state, env) {
    this.state = state; this.env = env; this.B = new Bucket(); this.I = new WeakMap(); this.S = null; this.L = []; this.H = {}; this.saved = ''; this.pub = ''; STAT.wake++;
    try { state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); } catch (e) {}
    state.blockConcurrencyWhile(async () => {
      let best = null; for (const ws of state.getWebSockets()) { const a = this.att(ws); if (a.s && (!best || a.v > best.v)) best = a; }
      if (best) { this.S = JSON.parse(best.s); this.L = JSON.parse(best.c || '[]'); this.saved = this.S.kept ? this.core() : ''; this.pub = best.p || ''; }
      else if ((this.S = (await state.storage.get('S')) || null)) {
        // every socket was lost (an update or a crash): seats wait for their owners, fights are taken to be running
        this.saved = this.core(); this.S.al = (await state.storage.getAlarm()) || 0; this.pub = this.S.pub || '';
        for (const g of this.S.games) if (g.st === 'host') { g.st = 'play'; g.at = Date.now(); }
      }
      if (this.S) { const now = Date.now(); this.H = this.S.hold || {}; for (const m of this.S.mem) if (!m.away && !this.sock(m.id)) m.away = now; }
    });
  }
  att(ws) { try { return ws.deserializeAttachment() || {}; } catch (e) { return {}; } }
  put(ws, a) { this.I.set(ws, a.id || ''); try { ws.serializeAttachment(a); } catch (e) {} }
  idOf(ws) { let id = this.I.get(ws); if (id == null) this.I.set(ws, id = this.att(ws).id || ''); return id; }
  socks() { return this.state.getWebSockets().filter(ws => ws.readyState <= 1 && this.idOf(ws)); }
  sock(id) { return this.socks().find(ws => this.idOf(ws) === id) || null; }
  send(ws, m) { if (!ws) return; try { const s = typeof m === 'string' ? m : JSON.stringify(m); STAT.out++; STAT.outBytes += s.length; ws.send(s); } catch (e) {} }
  to(id, m) { this.send(this.sock(id), m); }
  all(m) { const s = JSON.stringify(m); for (const ws of this.socks()) this.send(ws, s); }
  mem(id) { return this.S.mem.find(m => m.id === id); }
  perr(ws, code, m, shut) { this.send(ws, { t: 'perr', code, m: m || P_WHY[code] || '' }); if (shut) { this.put(ws, {}); try { ws.close(P_CLOSE[code] || 4400, code); } catch (e) {} } }

  // ---- keeping the state ----
  // what storage must know; anything else comes back from the sockets or doesn't matter after a restart
  core() { const S = this.S; return JSON.stringify([S.name, S.open, S.lock, S.mode, S.stage, S.leader, S.run, S.kick, S.order, S.mem.map(m => [m.id, m.name, m.w, m.l]), S.games.map(g => [g.mid, g.code, g.st === 'done' ? 1 : 0, g.side])]); }
  // every change ends here: copy it into the sockets, share it, tell the lobby if the public card changed, and store it
  // if it matters. Storage comes last because anything sent after a write waits for the disk.
  commit() {
    const S = this.S; if (!S) return;
    if (!S.mem.length) return this.die();                    // the last one said goodbye
    S.v++; if (!S.kept && (S.mem.length > 1 || S.open || S.share)) S.kept = 1;
    this.ring(); const t = S.kept && this.arm(); this.stash(); this.all(this.view());
    if (t) this.ringer(t);
    const c = this.core(); if (S.kept && c !== this.saved) { this.saved = c; STAT.rows++; this.state.storage.put('S', S, { allowUnconfirmed: true }); }
  }
  ringer(t) { STAT.rows++; this.state.storage.setAlarm(t, { allowUnconfirmed: true }); }
  stash() {
    let c = JSON.stringify(this.L); while (this.L.length && new TextEncoder().encode(c).length > 6000) { this.L.shift(); c = JSON.stringify(this.L); }
    this.S.hold = this.H; const s = JSON.stringify(this.S); for (const ws of this.socks()) this.put(ws, { id: this.idOf(ws), v: this.S.v, s, c, p: this.pub });
  }
  view() {
    const S = this.S, now = Date.now(), live = S.games.filter(g => g.st !== 'done');
    return { t: 'party', code: S.code, name: S.name, open: S.open, lock: S.lock, mode: S.mode, stage: S.stage, leader: S.leader, max: P_MAX, st: S.run ? 'run' : 'idle', stop: S.stop ? 1 : 0,
      nextIn: S.run && !live.length && S.nextAt ? Math.max(0, S.nextAt + 6000 - now) : null,
      mem: S.mem.map(m => ({ id: m.id, name: m.name, c: m.c, ready: m.ready, team: m.team, mic: m.mic, st: m.away ? 'away' : live.some(g => this.inn(g, m.id) && !g.out.includes(m.id)) ? 'fight' : m.back ? 'here' : 'wait', w: m.w, l: m.l, streak: m.streak })),
      line: this.lineup().map(m => m.id),
      games: S.games.map(g => ({ mid: g.mid, kind: g.kind, a: g.a, b: g.b, st: g.st, win: g.side == null ? null : (g.side ? g.b : g.a)[0] || null, side: g.side, sc: g.sc })) };
  }
  // the lobby hears about an open party only when its public card changes; changes during a call go out once, after it
  ring() {
    const S = this.S, shown = S.open && !S.lock && !S.dead && S.mem.some(m => !m.away), lead = this.mem(S.leader);
    const k = shown ? JSON.stringify({ code: S.code, name: S.name, host: lead ? lead.name : '', n: S.mem.length, max: P_MAX, mode: S.mode, st: S.run ? 'run' : 'idle', ids: S.mem.map(m => m.id), k: S.kick }) : '';
    if (k === this.pub) return; S.pub = this.pub = k; this.want = k || JSON.stringify({ code: S.code, gone: 1 }); if (!this.ringing) this.state.waitUntil(this.ringGo());
  }
  async ringGo() {
    this.ringing = true;
    try { while (this.want) { const k = this.want; this.want = ''; STAT.ring++; const r = await this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).fetch('https://lobby/_party', { method: 'POST', body: k }); await r.text(); } }
    catch (e) { this.pub = '?'; }   // the next change tries again
    this.ringing = false;
  }
  say(x, id, name, sys) {
    const c = { id: id || '', name: name || '', x, ts: Date.now() }; if (sys) c.sys = 1;
    this.L.push(c); while (this.L.length > 30) this.L.shift(); this.all({ t: 'chat', ...c });
  }
  sys(x) { this.say(x, '', '', 1); }

  // ---- one alarm covers every deadline; it is only moved when something is due sooner ----
  arm() {
    const S = this.S, now = Date.now(), here = S.mem.some(m => !m.away); let t = now + P_LONG;
    const soon = x => { if (x < t) t = x; };
    if (!here) soon((S.emptyAt || now) + P_EMPTY);
    else for (const m of S.mem) if (m.away) { soon(m.away + P_SEAT); if (m.id === S.leader) soon(m.away + P_LEAD); }
    if (here) for (const g of S.games) if (g.st !== 'done') { soon(g.st === 'host' ? g.at + P_HOST : g.at + P_FIGHT); if (g.rep1 && g.nudge && g.rep1 + P_REP > now) soon(g.rep1 + P_REP); }
    t = Math.max(t, now + 250);
    if (!S.al || S.al < now - 5000 || t < S.al - 500) { S.al = t; return t; }
    return 0;
  }
  async alarm() {
    STAT.alarm++; if (!this.S) { await this.state.storage.deleteAll(); return; }
    this.S.al = 0; if (this.tick()) this.commit(); else if (this.S) { const t = this.arm(); this.stash(); if (t) this.ringer(t); }
  }
  // everything that happens because time passed. Runs before each message too, so alarms are only the backstop.
  // While nobody at all is connected the seats simply wait; the party goes as a whole after ten minutes.
  tick() {
    const S = this.S, now = Date.now(); let ch = false; if (!S) return false;
    if (!S.mem.some(m => !m.away)) { if (!S.emptyAt) S.emptyAt = now; if (now - S.emptyAt >= P_EMPTY) this.die(); return false; }
    S.emptyAt = 0;
    for (const m of S.mem.slice()) if (m.away && now - m.away >= P_SEAT) { this.remove(m.id, 'left'); ch = true; }
    const L = this.mem(S.leader);
    if ((!L || L.away && now - L.away >= P_LEAD) && this.passLead()) ch = true;
    for (const g of S.games.slice()) if (g.st !== 'done') {
      if (g.st === 'host' && now - g.at >= P_HOST) { this.retry(g); ch = true; }
      else if (g.st === 'play' && now - g.at >= P_FIGHT) { this.finish(g, null, null, 'timeout'); ch = true; }
      else if (this.judge(g)) ch = true;
    }
    if (this.settle()) ch = true;
    return ch;
  }
  die() {
    const S = this.S; S.dead = 1; this.ring(); const kept = S.kept; this.S = null; this.L = []; this.saved = '';
    for (const ws of this.socks()) this.perr(ws, 'missing', '', true);
    if (kept) { STAT.rows += 2; this.state.storage.deleteAlarm(); this.state.storage.deleteAll(); }
  }

  // ---- places held for someone the lobby is sending here (a random search, a yes to "can I join", an invite).
  // Tied to the player's id, used once, gone after a few seconds. `seat` keeps a chair free; `make` lets the first
  // one to arrive open the party if its owner is not here (yet), so nobody sent here can find a closed door. ----
  held(id) { const h = this.H[id]; return h && h.t > Date.now() ? h : null; }
  seats(but) { let n = this.S ? this.S.mem.length : 0; const now = Date.now(); for (const id in this.H) { const h = this.H[id]; if (h.t <= now) delete this.H[id]; else if (h.seat && id !== but && !(this.S && this.mem(id))) n++; } return n; }
  hold(d) {
    this.tick(); const S = this.S, no = why => ({ ok: 0, why }), id = String(d.id || '');
    if (!S && !d.make) return no('missing');
    if (S) {
      if (d.by && !this.mem(d.by)) return no('notin');
      if (this.mem(id)) return { ok: 1, in: 1, n: S.mem.length, name: S.name };
      if (S.kick.includes(id)) { if (d.by && d.by === S.leader) S.kick = S.kick.filter(x => x !== id); else return no('kicked'); }
      if (S.lock && !d.by) return no('locked');
      if (!d.by && !S.mem.some(m => !m.away)) { this.pub = '?'; this.ring(); return no('empty'); }   // only empty seats waiting for their owners: no company there
    }
    if (this.seats(id) >= P_MAX) return no('full');
    this.H[id] = { t: Date.now() + int(d.ttl, 1000, 120000), seat: d.seat ? 1 : 0, make: d.make ? 1 : 0 };
    if (S) { S.v++; this.stash(); }
    return { ok: 1, n: S ? S.mem.length : 0, name: S ? S.name : '' };
  }

  // ---- coming and going ----
  async fetch(request) {
    const u = new URL(request.url);
    if (u.pathname === '/_hold') return new Response(JSON.stringify(this.hold(await request.json())));   // from the lobby only: the public script never forwards this path
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a websocket', { status: 426 });
    const code = u.pathname.split('/')[2], pair = new WebSocketPair(), ws = pair[1], now = Date.now(); STAT.conn++;
    // strangers who connect and never say who they are don't get to pile up
    let anon = 0; for (const o of this.state.getWebSockets()) if (!this.idOf(o) && o.readyState <= 1) { if (now - (this.att(o).at || 0) > 15000) { try { o.close(4400, 'no hello'); } catch (e) {} } else anon++; }
    if (anon >= 16) return new Response('Busy', { status: 429 });
    this.state.acceptWebSocket(ws); this.put(ws, { at: now, code, nw: u.searchParams.get('new') === '1' ? 1 : 0 });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async hello(ws, m) {
    const a = this.att(ws); if (a.id || a.busy || !a.code) return;
    const key = String(m.pid || '').replace(/[^a-z0-9]/gi, '').slice(0, 40); if (key.length < 8) return this.perr(ws, 'bad', '', true);
    this.put(ws, { ...a, busy: 1 });
    const id = await hashId(key), now = Date.now(); if (ws.readyState > 1) return;
    this.tick();
    let S = this.S, me = S && this.mem(id); const h = this.held(id);
    if (a.nw && S && !me && !h) return this.perr(ws, 'taken', '', true);
    if (!S && !a.nw && !(h && h.make)) return this.perr(ws, 'missing', '', true);
    if (!S) {
      S = this.S = { v: 1, code: a.code, name: '', open: !!(h && h.make), lock: false, mode: 'ko', stage: '', leader: id, run: false, stop: false, mem: [], order: [], games: [], kick: [], n: 0, round: 0, doneAt: 0, nextAt: 0, emptyAt: 0, al: 0, kept: 0, share: 0 };
      this.L = []; this.saved = ''; this.pub = '';
    }
    if (!me) {
      if (S.kick.includes(id)) return this.perr(ws, 'kicked', '', true);
      if (this.seats(id) >= P_MAX) return this.perr(ws, 'full', '', true);
      if (S.lock && S.mem.length && !h) return this.perr(ws, 'locked', '', true);
    }
    delete this.H[id];
    // one connection per player: a second tab takes over from the first
    for (const o of this.socks()) if (o !== ws && this.idOf(o) === id) this.perr(o, 'replaced', '', true);
    this.put(ws, { id, v: 0 });
    const fresh = !me;
    if (fresh) {
      // joining a party that is already playing puts you in the line straight away
      me = { id, name: this.freeName(pclean(m.name, 16) || 'Player', id), c: '', ready: !S.mem.length || S.run, team: null, mic: 0, w: 0, l: 0, streak: 0, away: 0, back: true };
      S.mem.push(me); S.order.push(id); if (!S.mem.some(o => o.id === S.leader)) S.leader = id;
      if (!S.name) S.name = pclean(me.name + '’s Party', 24);
      if (S.leader === id && m.set && typeof m.set === 'object') this.setup(m.set);
    } else { me.away = 0; me.mic = 0; const n = pclean(m.name, 16); if (n.length > 1 && n !== me.name) me.name = this.freeName(n, id); }
    if (m.c != null) me.c = slug(m.c);
    S.emptyAt = 0;
    this.send(ws, { t: 'you', id, code: S.code }); this.send(ws, { t: 'log', L: this.L });
    if (fresh && S.mem.length > 1) this.sys(`${me.name} joined.`);
    // back in the middle of a fight: `mid` in the hello says which fight this page is still in ('' = none, it was reloaded)
    const g = S.games.find(g => g.st !== 'done' && this.inn(g, id) && !g.out.includes(id) && !(id in g.rep));
    if (g && m.mid !== g.mid) {
      if (g.st === 'host' || now - g.at < 25e3) { if (g.st === 'play' || g.h === id) this.call(g, id, 1); }
      else if (m.mid != null) { me.back = true; this.quit(g, id); }
    } else if (!g && m.mid === '') me.back = true;
    this.settle(); this.commit();
  }
  freeName(n, id) { const t = x => this.S.mem.some(m => m.id !== id && m.name.toLowerCase() === x.toLowerCase()); if (!t(n)) return n; for (let i = 2; i < 20; i++) { const c = n.slice(0, 14) + i; if (!t(c)) return c; } return n; }
  setup(m) {
    const S = this.S; if ('open' in m) S.open = !!m.open; if ('lock' in m) S.lock = !!m.lock; if ('stage' in m) S.stage = slug(m.stage);
    if (m.name != null) { const n = pclean(m.name, 24); if (n.length > 1) S.name = n; }
    if (P_MODES.includes(m.mode)) S.mode = m.mode;
  }
  passLead() { const S = this.S, n = S.mem.find(m => !m.away && m.id !== S.leader); if (!n) return false; S.leader = n.id; this.sys(`${n.name} is the party leader now.`); return true; }
  remove(id, how) {
    const S = this.S, m = this.mem(id); if (!m) return;
    S.mem = S.mem.filter(o => o !== m); S.order = S.order.filter(o => o !== id);
    this.sys(`${m.name} ${how === 'kicked' ? 'was removed' : 'left'}.`);
    for (const g of S.games.slice()) if (g.st !== 'done' && this.inn(g, id)) this.quit(g, id);
    if (S.leader === id && !this.passLead() && S.mem.length) S.leader = S.mem[0].id;
  }
  drop(ws) {
    const id = this.idOf(ws); if (!id) return; this.put(ws, {});
    if (!this.S || this.sock(id)) return;                    // replaced by a newer tab
    const m = this.mem(id); if (!m || m.away) return;
    m.away = Date.now(); m.mic = 0; this.tick(); this.commit();
  }
  async webSocketClose(ws) { this.drop(ws); try { ws.close(1000, 'bye'); } catch (e) {} }
  async webSocketError(ws) { this.drop(ws); }

  // ---- messages ----
  async webSocketMessage(ws, raw) {
    STAT.msg++;
    const flood = () => { if (this.B.bad(ws) > 500) { this.drop(ws); try { ws.close(1008, 'flood'); } catch (e) {} } };
    if (typeof raw !== 'string' || raw.length > P_RAW) { this.B.ok(ws, 'big', 5, 0.5, 6); return flood(); }
    if (!this.B.ok(ws, 'all', 400, 30)) return flood();
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hi') return this.hello(ws, m);
    const id = this.idOf(ws); if (!id || !this.S) return;
    // the voice handshake is passed on untouched, and is the only thing that comes in bursts
    if (m.t === 'rtc') { const to = String(m.to || ''); if (to !== id && this.mem(to) && m.d != null && raw.length <= P_RTC + 200) this.to(to, { t: 'rtc', from: id, d: m.d }); return; }
    if (!this.B.ok(ws, 'm', 40, 5)) return flood();
    let ch = this.tick(); const S = this.S, me = S && this.mem(id);
    if (me && this.act(ws, me, S.leader === me.id, m)) ch = true;
    if (this.settle()) ch = true;
    if (ch) this.commit();
  }
  act(ws, me, lead, m) {
    const S = this.S, now = Date.now(), g = m.mid != null ? S.games.find(g => g.mid === String(m.mid) && g.st !== 'done' && this.inn(g, me.id)) : null;
    switch (m.t) {
      case 'chat': {
        const x = pclean(m.x, 160); if (!x) return false;
        if (!this.B.ok(ws, 'chat', 5, 1)) { this.perr(ws, 'slow', 'Slow down a little.'); return false; }
        this.say(x, me.id, me.name); this.stash(); return false;
      }
      case 'emote': if (['taunt', 'win'].includes(m.k) && this.B.ok(ws, 'emote', 3, 0.5)) this.all({ t: 'emote', id: me.id, k: m.k }); return false;
      case 'name': { const n = pclean(m.name, 16); if (n.length < 2 || n === me.name) return false; me.name = this.freeName(n, me.id); return true; }
      case 'look': { const c = slug(m.c); if (me.c === c) return false; me.c = c; return true; }
      case 'ready': { const on = !!m.on; if (me.ready === on) return false; me.ready = on; return true; }
      case 'team': { const k = m.k === 0 || m.k === 1 ? m.k : null; if (me.team === k) return false; me.team = k; return true; }
      case 'mic': { const v = m.on ? m.mute ? 2 : 1 : 0; if (me.mic === v) return false; me.mic = v; return true; }
      case 'share': if (S.kept) return false; S.share = 1; return true;    // the link went out: keep the place even if this phone drops off
      case 'set': { if (!lead) return false; const k = this.core(); this.setup(m); return this.core() !== k; }
      case 'lead': { const o = this.mem(String(m.id || '')); if (!lead || !o || o === me || o.away) return false; S.leader = o.id; this.sys(`${o.name} is the party leader now.`); return true; }
      case 'kick': {
        const o = this.mem(String(m.id || '')); if (!lead || !o || o === me) return false;
        S.kick.push(o.id); if (S.kick.length > 30) S.kick.shift();
        const w = this.sock(o.id); this.remove(o.id, 'kicked'); if (w) this.perr(w, 'kicked', '', true); return true;
      }
      case 'start':
        if (!lead) return false;
        if (S.run) { if (S.stop) { S.stop = false; return true; } return false; }
        me.back = true; S.run = true; S.stop = false; S.round = 0; return this.next(ws, 1);
      case 'stop': if (!lead || !S.run) return false; if (S.games.some(g => g.st !== 'done')) S.stop = true; else { S.run = false; S.nextAt = 0; } return true;
      case 'next': {
        if (!S.run || S.games.some(g => g.st !== 'done')) return false; const age = now - S.doneAt;
        if (!(S.nextAt && lead || age >= 15e3 && (S.nextAt || lead) || age >= 40e3)) return false;
        return this.next(ws);
      }
      case 'up': if (!g || g.st !== 'host' || g.h !== me.id) return false; g.st = 'play'; g.at = now; for (const id of this.who(g)) if (id !== g.h && !g.out.includes(id)) this.call(g, id); return true;
      case 'fail':
        if (!g || g.out.includes(me.id)) return false;
        if (g.st === 'host' ? g.h === me.id : now - g.at < 60e3 && !Object.keys(g.rep).length) { this.retry(g); return true; }
        if (g.st === 'play') { this.quit(g, me.id); return true; }
        return false;
      case 'res': {
        if (!g || g.st !== 'play' || me.id in g.rep || g.out.includes(me.id)) return false;
        const w = m.win, side = w === 'a' ? 0 : w === 'b' ? 1 : g.a.includes(w) ? 0 : g.b.includes(w) ? 1 : null;
        g.rep[me.id] = [side, Array.isArray(m.sc) ? [int(m.sc[0], 0, 99), int(m.sc[1], 0, 99)] : null, m.left ? 1 : 0]; g.rep1 = g.kind === '2v2' ? now : g.rep1 || now;
        this.judge(g); return true;
      }
      case 'back': {
        const l = S.games.find(g => g.st !== 'done' && this.inn(g, me.id) && !g.out.includes(me.id));
        if (l) {
          if (me.id in l.rep) { if (me.back) return false; me.back = true; l.nudge = 1; return true; }   // finished; the other report is still out
          if (now - l.went < 3000 || l.st === 'host') return false;                                      // crossed with the call to the fight
          me.back = true; this.quit(l, me.id, 1); return true;
        }
        if (me.back) return false; me.back = true; return true;
      }
      case 'bye': this.put(ws, {}); this.remove(me.id, 'left'); try { ws.close(1000, 'bye'); } catch (e) {} if (S.mem.length && !S.mem.some(o => !o.away)) S.emptyAt = now; return true;
      // local testing only
      case '_dbg': if (this.env.DEV) this.send(ws, { t: '_dbg', S, wake: STAT.wake, att: JSON.stringify(this.att(ws)).length }); return false;
      case '_age': if (this.env.DEV) { const d = +m.ms; for (const o of S.mem) if (o.away) o.away -= d; for (const x of S.games) { x.at -= d; x.went -= d; if (x.rep1) x.rep1 -= d; } if (S.doneAt) S.doneAt -= d; if (S.nextAt) S.nextAt -= d; this.tick(); } return !!this.env.DEV;
      case '_crash': if (this.env.DEV) this.state.abort('test'); return false;
    }
    return false;
  }

  // ---- fights ----
  inn(g, id) { return g.a.includes(id) || g.b.includes(id); }
  who(g) { return [...g.a, ...g.b]; }
  // everyone who wants to play, in turn order; the two on stage come first in 'winner stays on'
  lineup() {
    const S = this.S, L = S.order.map(id => this.mem(id)).filter(m => m && m.ready && !m.away), on = S.games.filter(g => g.st !== 'done').flatMap(g => this.who(g));
    return S.mode === 'ko' && on.length ? [...L.filter(m => on.includes(m.id)), ...L.filter(m => !on.includes(m.id))] : L;
  }
  next(ws, first) {
    const S = this.S, P = this.lineup().filter(m => m.back), n = P.length;
    // too few right now, but somebody who wants to play is only reconnecting or still on the end screen: keep waiting
    if (n < 2 && !first && S.mem.filter(m => m.ready).length >= 2) return false;
    S.nextAt = 0;
    if (n < 2) { S.run = S.stop = false; this.perr(ws, 'need', 'Two players have to be ready.'); return true; }
    S.games = [];
    if (S.mode === 'ko') this.fight('1v1', [P[0].id], [P[1].id]);
    else if (S.mode === 'pairs') {
      // round robin: seat 0 stays, the rest move one place each round; with an odd number the empty chair is one of
      // the seats, so nobody sits out twice before everyone has sat out once
      const R = P.map(m => m.id); if (n % 2) R.push(null);
      const k = R.length, r = S.round % (k - 1), T = [R[0]]; for (let i = 0; i < k - 1; i++) T.push(R[1 + (i + r) % (k - 1)]);
      for (let i = 0; i < k / 2; i++) { const x = T[i], y = T[k - 1 - i]; if (x && y) (S.round + i) % 2 ? this.fight('1v1', [y], [x]) : this.fight('1v1', [x], [y]); }
    } else {
      // tag teams: enough rooms for everyone (four to a room), sides as picked where there is space, the CPU fills the rest
      const k = Math.ceil(n / 4), cap = Math.ceil(n / k), R = Array.from({ length: k }, () => [[], []]), sz = r => r[0].length + r[1].length;
      const put = (id, side) => { const c = R.filter(r => sz(r) < cap && (side == null ? 1 : r[side].length < 2)).sort((x, y) => sz(x) - sz(y)); if (!c.length) return false;
        c[0][side == null ? c[0][0].length <= c[0][1].length ? 0 : 1 : side].push(id); return true; };
      const late = P.filter(m => m.team != null && !put(m.id, m.team)); for (const m of [...P.filter(m => m.team == null), ...late]) put(m.id, null);
      for (const r of R) this.fight('2v2', r[0], r[1]);
    }
    S.round++; return true;
  }
  fight(kind, a, b, tries) {
    const S = this.S, now = Date.now(), h = a[0] || b[0], nm = {}; for (const id of [...a, ...b]) { const m = this.mem(id); nm[id] = m.name; m.back = false; }
    const g = { mid: 'm' + (++S.n), kind, code: kind === '2v2' ? code6('').slice(0, 5) : code6('P'), a, b, h, nm, st: 'host', side: null, sc: null, at: now, went: now, rep: {}, out: [], tries: tries || 0, stage: S.stage, seed: crypto.getRandomValues(new Uint32Array(1))[0] };
    S.games.push(g); this.call(g, h); return g;
  }
  call(g, id, re) {
    const nm = L => L.map(x => g.nm[x] || 'Player'), t = g.a.includes(id) ? 0 : 1, vs = nm(t ? g.a : g.b), c = {}; for (const x of this.who(g)) c[x] = (this.mem(x) || {}).c || '';
    this.to(id, { t: 'go', mid: g.mid, kind: g.kind, code: g.code, role: g.h === id ? 'host' : 'guest', opp: vs.join(' & ') || 'CPU', vs, mates: nm((t ? g.b : g.a).filter(x => x !== id)), team: t, a: g.a, b: g.b, c, stage: g.stage, seed: g.seed, ...(re ? { re: 1 } : {}) });
  }
  // the room never opened: same people, new room, somebody else hosts; after three goes the fight is called off
  retry(g) {
    const S = this.S, here = id => { const m = this.mem(id); return m && !m.away && !g.out.includes(id); }, a = g.a.filter(here), b = g.b.filter(here);
    if (g.kind === '1v1' && a.length + b.length < 2) return this.finish(g, a.length ? 0 : b.length ? 1 : null, null, 'forfeit');
    if (g.tries >= 2 || a.length + b.length < 2) return this.finish(g, null, null, 'fail');
    S.games = S.games.filter(x => x !== g); for (const id of this.who(g)) this.to(id, { t: 'end', mid: g.mid, win: null, why: 'retry' });
    this.fight(g.kind, b, a, g.tries + 1);
  }
  // someone is out of a fight for good (left, removed, reloaded the page). `soft`: walked back without a report
  quit(g, id, soft) {
    if (g.st === 'done' || g.out.includes(id)) return; g.out.push(id);
    if (g.kind === '1v1') {
      const o = g.a[0] === id ? g.b[0] : g.a[0];
      if (o in g.rep) return void this.judge(g);
      if (!this.mem(o) || g.out.includes(o)) return this.finish(g, null, null, 'fail');
      if (soft) { g.rep1 = g.rep1 || Date.now(); g.nudge = 1; g.ff = g.a[0] === id ? 1 : 0; return; }
      return this.finish(g, g.a[0] === id ? 1 : 0, null, 'forfeit');
    }
    if (g.st === 'host') { if (g.h === id) this.retry(g); return; }
    if (this.who(g).every(x => g.out.includes(x) || !this.mem(x)) && !Object.keys(g.rep).length) return this.finish(g, null, null, 'fail');
    this.judge(g);                                           // 2v2: the CPU takes over in the game, the others report
  }
  // Whose word counts: a 1v1 player who says "I lost" is believed at once. "The other side vanished, so I win"
  // (left:1) is only a claim: any normal report beats it, and two such claims against each other mean the line broke,
  // so the same two fight again. Otherwise all reports are awaited for a few seconds; if they differ the host's counts.
  judge(g) {
    if (g.st !== 'play') return false; const R = g.rep, ids = Object.keys(R), late = g.rep1 && Date.now() - g.rep1 >= P_REP, duo = g.kind === '1v1';
    if (!ids.length) { if (g.ff != null && late) { this.finish(g, g.ff, null, 'forfeit'); return true; } return false; }
    const lost = duo && ids.find(id => R[id][0] === (g.a.includes(id) ? 1 : 0)); if (lost) { this.finish(g, R[lost][0], R[lost][1], 'done'); return true; }
    const on = this.who(g).filter(id => !g.out.includes(id) && !(this.mem(id) || { away: 1 }).away);
    // in a 2v2 somebody may leave early while the CPU fights on for them: wait until at least half have reported
    if (on.some(id => !(id in R)) && !(late && ids.length * 2 >= on.length)) return false;
    const sure = ids.filter(id => !R[id][2]), from = sure.length ? sure : ids, most = k => from.filter(id => R[id][0] === R[k][0]).length, pick = R[from.includes(g.h) ? g.h : from.slice().sort((x, y) => most(y) - most(x))[0]];
    if (duo && !sure.length && ids.length === 2 && R[ids[0]][0] !== R[ids[1]][0]) { this.retry(g); return true; }
    this.finish(g, pick[0], pick[1], 'done'); return true;
  }
  finish(g, side, sc, why) {
    const S = this.S; if (g.st === 'done') return; g.st = 'done'; g.side = side; g.sc = sc; S.doneAt = Date.now(); S.nextAt = 0;
    const W = side == null ? [] : side ? g.b : g.a, L = side == null ? [] : side ? g.a : g.b, nm = x => x.map(id => g.nm[id] || 'Player').join(' & ') || 'CPU';
    for (const id of W) { const m = this.mem(id); if (m) { m.w++; m.streak++; } }
    for (const id of L) { const m = this.mem(id); if (m) { m.l++; m.streak = 0; } }
    if (S.mode === 'ko' && g.kind === '1v1') {               // winner to the front, loser to the back
      const l = side == null ? g.b[0] : L[0], w = side == null ? g.a[0] : W[0], has = x => S.order.includes(x);
      if (has(l)) S.order = [...S.order.filter(x => x !== l), l]; if (has(w)) S.order = [w, ...S.order.filter(x => x !== w)];
    }
    for (const id of this.who(g)) if (!(id in g.rep)) this.to(id, { t: 'end', mid: g.mid, win: W[0] || null, why });
    if (side != null) this.sys(why === 'forfeit' ? `${nm(W)} wins. ${nm(L)} left the fight.` : `${nm(W)} beat ${nm(L)}${sc ? ` ${Math.max(...sc)}–${Math.min(...sc)}` : ''}.`);
    g.rep = {}; g.out = []; g.nm = {}; delete g.nudge; delete g.rep1; delete g.ff;
  }
  // between fights: note when everyone is back on the party screen, and stop if the leader asked for it
  settle() {
    const S = this.S; if (!S || !S.run || S.games.some(g => g.st !== 'done')) return false;
    if (S.stop) { S.run = S.stop = false; S.nextAt = 0; return true; }
    if (!S.nextAt && S.games.length && S.games.flatMap(g => this.who(g)).every(id => { const m = this.mem(id); return !m || m.away || m.back; })) { S.nextAt = Date.now(); return true; }
    return false;
  }
}

/* =====================================================================
   SIG: the mailbox two games use to find each other, one object per fight room. Speaks the PeerJS server's
   messages so the game only changes the address. Nothing is stored; who is who lives in the sockets.
   ===================================================================== */
const SIG_MAX = 8, SIG_RAW = 64 * 1024, SIG_BEAT = '{"type":"HEARTBEAT"}', SIG_REPORT = 2000;
export class Sig {
  constructor(state, env) {
    this.state = state; this.env = env; this.B = new Bucket(); this.I = new WeakMap(); this.n = 0; STAT.wake++;
    // the game's heartbeats are answered without waking this object
    try { state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(SIG_BEAT, SIG_BEAT)); } catch (e) {}
  }
  att(ws) { try { return ws.deserializeAttachment() || {}; } catch (e) { return {}; } }
  put(ws, a) { this.I.set(ws, a.id || ''); try { ws.serializeAttachment(a); } catch (e) {} }
  idOf(ws) { let id = this.I.get(ws); if (id == null) this.I.set(ws, id = this.att(ws).id || ''); return id; }
  socks() { return this.state.getWebSockets().filter(ws => ws.readyState <= 1 && this.idOf(ws)); }
  find(id) { return this.socks().find(ws => this.idOf(ws) === id) || null; }
  send(ws, m) { try { const s = typeof m === 'string' ? m : JSON.stringify(m); STAT.out++; STAT.outBytes += s.length; ws.send(s); } catch (e) {} }
  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a websocket', { status: 426 });
    const q = new URL(request.url).searchParams, id = q.get('id') || '', token = (q.get('token') || '').slice(0, 64), pair = new WebSocketPair(), ws = pair[1]; STAT.conn++;
    const refuse = (type, msg) => { ws.accept(); this.send(ws, { type, payload: { msg } }); ws.close(1000, type); return new Response(null, { status: 101, webSocket: pair[0] }); };
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) || !token) return refuse('ERROR', 'No id, token, or key supplied to websocket server');
    const old = this.find(id);
    if (old) {
      const a = this.att(old), beat = this.state.getWebSocketAutoResponseTimestamp(old), seen = Math.max(a.at || 0, beat ? beat.getTime() : 0);
      // the same page reconnecting, or a player whose connection died without saying so (heartbeats come every 5 s,
      // once a minute from a hidden tab)
      if (a.token !== token && Date.now() - seen < 75e3) return refuse('ID-TAKEN', 'ID is taken');
      this.put(old, {}); try { old.close(4000, 'replaced'); } catch (e) {}
    }
    if (this.socks().length >= SIG_MAX) return refuse('ERROR', 'Room is full');
    this.state.acceptWebSocket(ws); this.put(ws, { id, token, at: Date.now() }); this.send(ws, '{"type":"OPEN"}');
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async webSocketMessage(ws, raw) {
    STAT.msg++; const me = this.idOf(ws); if (!me) return;
    // a 2v2 host passing everyone's inputs along sends about 200 a second, a 1v1 player about 22
    const big = typeof raw !== 'string' || raw.length > SIG_RAW;
    if (big) this.B.ok(ws, 'big', 0, 0, 1);
    if (big || !this.B.ok(ws, 'm', 600, 260) || !this.B.ok(ws, 'b', 1.5e6, 3e5, raw.length)) {
      if (this.B.bad(ws) > 600) { this.put(ws, {}); try { ws.close(1008, 'flood'); } catch (e) {} } return; }
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object' || !['CANDIDATE', 'OFFER', 'ANSWER', 'LEAVE', 'EXPIRE'].includes(m.type)) return;
    if (++this.n >= SIG_REPORT) { const n = this.n; this.n = 0; STAT.ring++; this.state.waitUntil(this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).fetch('https://lobby/_relay?n=' + n).then(r => r.text()).catch(() => {})); }
    if (m.dst === '*') { const s = JSON.stringify({ type: m.type, src: me, dst: '*', payload: m.payload }); for (const o of this.socks()) if (o !== ws) this.send(o, s); return; }
    const dst = typeof m.dst === 'string' ? m.dst.slice(0, 64) : ''; if (!dst) return;
    const o = this.find(dst); if (o) return this.send(o, { type: m.type, src: me, dst, payload: m.payload });
    if (m.type !== 'LEAVE' && m.type !== 'EXPIRE') this.send(ws, { type: 'EXPIRE', src: dst, dst: me });
  }
  async webSocketClose(ws) { this.put(ws, {}); try { ws.close(1000, 'bye'); } catch (e) {} }
  async webSocketError(ws) { this.put(ws, {}); }
}

/* ---------- the public side ---------- */
const STUN = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
const HOSTS = /^(the-last-verse\.zachjohnson618\.workers\.dev|localhost|127\.0\.0\.1)$/;
const TURN_TTL = 4 * 3600, TURN_KEEP = 2 * 3600e3;
let turn = null, turnAt = 0, turnBad = 0, relayOver = false, relayAt = 0, hitsAt = 0;
const hits = new Map();
// a loose cap per address and server copy, so one runaway page can't open sockets all day
function tooMany(request, env) {
  if (env.DEV) return false; const ip = request.headers.get('cf-connecting-ip') || '', now = Date.now(); if (now - hitsAt > 60000) { hits.clear(); hitsAt = now; }
  const n = (hits.get(ip) || 0) + 1; hits.set(ip, n); return n > 240;
}
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' } });
// relay passwords only go to the game's own pages; anyone else gets the plain list, which is public anyway
function ours(request) {
  const h = u => { try { return new URL(u).hostname; } catch (e) { return ''; } }, o = request.headers.get('Origin');
  if (o) return HOSTS.test(h(o)); return request.headers.get('Sec-Fetch-Site') === 'same-origin' || HOSTS.test(h(request.headers.get('Referer')));
}
async function ice(request, env) {
  const now = Date.now(); if (!env.TURN_KEY_ID || !env.TURN_KEY_TOKEN || !ours(request)) return STUN;
  if (turn && now - turnAt < TURN_KEEP) return turn; const old = turn && now - turnAt < TURN_TTL * 1000 - 1800e3 ? turn : STUN; if (now - turnBad < 60e3) return old;
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, { method: 'POST', headers: { Authorization: `Bearer ${env.TURN_KEY_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl: TURN_TTL }), signal: AbortSignal.timeout(2500) });
    const d = r.ok ? await r.json() : null; if (d && Array.isArray(d.iceServers) && d.iceServers.length) { turn = [STUN[0], ...d.iceServers]; turnAt = now; return turn; }
  } catch (e) {}
  turnBad = now; return old;
}
// has our mailbox carried its share for today? Asked at most every five minutes per server copy.
async function sigFull(env) {
  const now = Date.now(); if (now - relayAt < 300e3) return relayOver; relayAt = now;
  try { const r = await env.LOBBY.get(env.LOBBY.idFromName('main')).fetch('https://lobby/_relay?n=0'); relayOver = !!(await r.json()).over; } catch (e) {}
  return relayOver;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), P = url.pathname, isWs = request.headers.get('Upgrade') === 'websocket';
    // PARTY_ON="false" in the settings switches the new party lobby off in every open game, without a new version
    if (P === '/lobby/health') return json({ ok: true, build: BUILD, party: String(env.PARTY_ON == null ? 'true' : env.PARTY_ON) !== 'false' });
    if (P === '/lobby') return env.LOBBY.get(env.LOBBY.idFromName('main')).fetch(request);
    if (P === '/turn') return json({ ice: await ice(request, env) });
    if (P.startsWith('/party/')) {
      const code = P.slice(7).toUpperCase(); if (!P_CODE.test(code)) return json({ ok: false, code: 'missing' }, 404);
      if (!isWs) return new Response('Expected a websocket', { status: 426 });
      if (tooMany(request, env)) return new Response('Slow down', { status: 429 });
      url.pathname = '/party/' + code; return env.PARTY.get(env.PARTY.idFromName(code)).fetch(new Request(url, request));
    }
    if (P.startsWith('/sig/')) {
      const x = /^\/sig\/([A-Za-z0-9-]{1,64})\/peerjs$/.exec(P); if (!x) return new Response('Not found', { status: 404 });
      if (!isWs) return new Response('Expected a websocket', { status: 426 });
      if (tooMany(request, env) || await sigFull(env)) return new Response('Use the other mailbox', { status: 503 });
      return env.SIG.get(env.SIG.idFromName(x[1].toLowerCase())).fetch(request);
    }
    if (P === '/_stats' && env.DEV) { const o = { ...STAT }; if (url.searchParams.has('reset')) for (const k in STAT) STAT[k] = 0; return json(o); }
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  },
};
