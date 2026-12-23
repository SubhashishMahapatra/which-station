// Works out where you are on the line from raw GPS fixes. No network, no DOM.
const KY = 110600, KX = 111320 * Math.cos(19.1 * Math.PI / 180);
const metres = (aLat, aLon, bLat, bLon) => Math.hypot((aLat - bLat) * KY, (aLon - bLon) * KX);

const ROUGH = 150;   // readings worse than this (metres) never decide station or direction

class Tracker {
  // fixes: positions you saved yourself, {code: [lat, lon]}
  constructor(stations, routes, fixes = {}) {
    this.st = {};
    for (const c in stations) {
      const [name, lat, lon, approx] = stations[c], f = fixes[c];
      this.st[c] = { code: c, name, lat: f ? f[0] : lat, lon: f ? f[1] : lon, approx: !!approx && !f };
    }
    this.routes = routes.map(([id, name, codes]) => {
      const at = [0];
      for (let i = 1; i < codes.length; i++) at.push(at[i - 1] + this.gap(codes[i - 1], codes[i]));
      return { id, name, codes, at };
    });
    this.pin = null;      // route id chosen by hand, or null for automatic
    this.trip = null;     // [route id, station, station]: a daily trip
    this.reset();
  }
  gap(a, b) { a = this.st[a]; b = this.st[b]; return metres(a.lat, a.lon, b.lat, b.lon); }
  reset() { this.cur = null; this.last = null; this.speed = 0; this.ref = null; this.halt = null; this.seen = {}; this.tr = {}; }

  // Nearest point of a route: distance along it, distance off it, and how far off is still "on the line".
  project(r, lat, lon) {
    let best = null;
    for (let i = 0; i < r.codes.length - 1; i++) {
      const a = this.st[r.codes[i]], b = this.st[r.codes[i + 1]];
      const bx = (b.lon - a.lon) * KX, by = (b.lat - a.lat) * KY, px = (lon - a.lon) * KX, py = (lat - a.lat) * KY;
      const len2 = bx * bx + by * by, len = Math.sqrt(len2);
      const u = Math.max(0, Math.min(1, (px * bx + py * by) / len2));
      const off = Math.hypot(px - u * bx, py - u * by);
      // Track curves between stations, so long gaps get more room.
      if (!best || off < best.off) best = { off, s: r.at[i] + u * len, tol: Math.max(500, 0.18 * len), bearing: Math.atan2(bx, by) * 180 / Math.PI };
    }
    return best;
  }

  // One GPS reading. acc in metres, speed in m/s, heading in degrees from north (phones give it while moving).
  update({ lat, lon, acc = 30, speed = null, heading = null, t }) {
    let L = this.last;
    if (L && t <= L.t) return this.state();
    if (L && t - L.t > 20 * 60e3) { this.reset(); L = null; }
    const rough = acc > ROUGH;                        // a cell tower or Wi-Fi guess, not GPS
    if (rough && L && L.acc <= ROUGH && t - L.t < 30e3) return this.state();
    const step = L ? metres(L.lat, L.lon, lat, lon) : 0, dt = L ? (t - L.t) / 1000 : 0;

    // Speed: the phone's own reading if it has one, otherwise distance over time.
    let v = this.speed;
    if (!rough) {
      if (speed != null && speed >= 0) v = speed;
      else if (this.ref && t - this.ref.t >= 8000) {
        const far = metres(this.ref.lat, this.ref.lon, lat, lon);
        v = far > Math.max(acc + this.ref.acc, 30) ? far / (t - this.ref.t) * 1000 : 0;
      }
      if (!this.ref || t - this.ref.t >= 8000) this.ref = { lat, lon, acc, t };
      if (v > 60) v = this.speed;                     // GPS jump, not a train
      this.speed = !L || dt > 30 ? v : this.speed + (v - this.speed) * (1 - Math.exp(-dt / 5));
    }

    for (const r of this.routes) {
      const p = this.project(r, lat, lon);
      const o = this.tr[r.id] ||= { ...p, score: p.off, scored: false, dir: 0, votes: 0, anchor: null };
      if (!rough) {
        // How well this route has fitted lately, weighted by distance travelled.
        if (!o.scored) { o.score = p.off; o.scored = true; }
        else o.score += (p.off - o.score) * (1 - Math.exp(-step / 700));
        this.findDirection(o, p, { acc, speed, heading, t, dt });
      }
      Object.assign(o, p);
    }
    this.last = { lat, lon, acc, t };
    this.choose();
    const s = this.state();
    if (s.mode === 'line' && s.at) this.seen[s.at] = t;
    if (!s.at) this.halt = null; else if (this.speed < 2.5) this.halt = s.at;
    return s;
  }

  // Which way along the route. The phone's heading is the best evidence; distance moved is the backup.
  findDirection(o, p, { acc, speed, heading, t, dt }) {
    if (dt > 90) o.votes = 0;
    if (dt > 180) o.dir = 0;                          // long gap: find out again rather than assume
    const v = speed != null && speed >= 0 ? speed : this.speed;
    if (heading != null && heading >= 0 && v >= 3) {
      const along = Math.cos((heading - p.bearing) * Math.PI / 180);
      if (Math.abs(along) > 0.5) {
        o.votes = Math.max(-5, Math.min(5, o.votes + Math.sign(along) * Math.min(Math.max(dt, 1), 2)));
        if (Math.abs(o.votes) >= 3) o.dir = Math.sign(o.votes);
      }
    }
    // Start measuring again from a much sharper reading: the correction itself is not movement.
    const a = o.anchor;
    if (!a || (acc < a.acc / 2 && t - a.t < 60e3)) { o.anchor = { s: p.s, acc, t }; return; }
    const d = p.s - a.s, secs = (t - a.t) / 1000;
    // Only train-like speed counts, so walking to the platform doesn't. After a gap, the average over it counts.
    const riding = Math.max(this.speed, dt > 20 ? Math.abs(d) / secs : 0) > 4;
    if (!riding) { if (!o.dir) o.anchor = { s: p.s, acc, t }; return; }
    if (o.dir && d * o.dir > 0) { o.anchor = { s: p.s, acc, t }; return; }
    const need = (o.dir && dt < 90 ? 130 : 60) + acc + a.acc;
    if (Math.abs(d) > need && o.votes * d >= 0) { o.dir = Math.sign(d); o.anchor = { s: p.s, acc, t }; }
  }
  flip() {
    const o = this.cur && this.tr[this.cur.id]; if (!o?.dir) return;
    for (const r of this.routes) { const q = this.tr[r.id]; q.dir *= -1; q.votes = 0; q.anchor = this.last && { s: q.s, acc: this.last.acc, t: this.last.t }; }
  }

  fits(r) { const o = this.tr[r.id]; return o && o.off <= o.tol + Math.min(this.last.acc, 300); }
  choose() {
    if (this.pin) { this.cur = this.routes.find(r => r.id === this.pin); return; }
    const ok = this.routes.filter(r => this.fits(r));
    if (!ok.length) return;
    // On the daily stretch, its line wins against parallel tracks unless another fits clearly better.
    const score = r => this.tr[r.id].score - (this.onTrip(r) ? 200 : 0);
    const best = ok.reduce((a, b) => score(b) < score(a) - 1 ? b : a);
    if (!this.cur || !this.fits(this.cur) || score(best) < score(this.cur) - 60) this.cur = best;
  }

  onTrip(r) {
    if (!this.trip || r.id !== this.trip[0]) return false;
    const [a, b] = [1, 2].map(i => r.at[r.codes.indexOf(this.trip[i])]).sort((x, y) => x - y), s = this.tr[r.id].s;
    return s > a - 400 && s < b + 400;
  }
  // The end of the daily trip you are heading to. Before the train moves, only known near either end.
  tripStop(s) {
    const r = this.cur;
    if (!this.trip || s.mode !== 'line' || !this.onTrip(r)) return null;
    const [a, b] = [this.trip[1], this.trip[2]].sort((x, y) => r.codes.indexOf(x) - r.codes.indexOf(y));
    const A = r.at[r.codes.indexOf(a)], B = r.at[r.codes.indexOf(b)];
    const dir = s.dir || (s.pos - A < 1200 ? 1 : B - s.pos < 1200 ? -1 : 0);
    return dir ? (dir > 0 ? b : a) : null;
  }

  // Station you are at (index or -1) and the ones on each side, for one route.
  locate(r) {
    const o = this.tr[r.id], R = 190 + Math.min(this.last.acc, 100) / 2;
    let at = -1, lo = -1;
    r.at.forEach((s, i) => {
      if (Math.abs(o.s - s) <= R && (at < 0 || Math.abs(o.s - s) < Math.abs(o.s - r.at[at]))) at = i;
      if (s <= o.s) lo = i;
    });
    if (at >= 0) {
      const c = this.st[r.codes[at]];
      if (metres(this.last.lat, this.last.lon, c.lat, c.lon) > R + 150) at = -1;
    }
    return at >= 0 ? { at, lo: at - 1, hi: at + 1 } : { at, lo, hi: lo + 1 };
  }

  nearest(n = 5) {
    const { lat, lon } = this.last, by = {};
    for (const c in this.st) {
      const s = this.st[c], d = metres(lat, lon, s.lat, s.lon), key = s.name.replace(/ \(.*/, '');
      if (!by[key] || d < by[key].d) by[key] = { code: c, name: s.name, d };
    }
    return Object.values(by).sort((a, b) => a.d - b.d).slice(0, n);
  }

  state() {
    if (!this.last) return { mode: 'none' };
    const near = this.nearest(), base = { near, t: this.last.t, acc: this.last.acc, speed: this.speed, rough: this.last.acc > ROUGH };
    const r = this.cur;
    if (!r || !this.fits(r)) return { mode: 'off', ...base };
    const o = this.tr[r.id], { at, lo, hi } = this.locate(r), dir = o.dir;
    const code = i => r.codes[i] ?? null;
    const s = { mode: 'line', ...base, route: r.id, dir, at: at >= 0 ? code(at) : null, atIndex: at, low: code(lo), high: code(hi), pos: o.s };
    s.first = code(0); s.lastStop = r.codes[r.codes.length - 1];
    s.frac = at >= 0 ? at : lo + (o.s - r.at[lo]) / (r.at[hi] - r.at[lo]);
    if (dir) {
      s.prev = dir > 0 ? s.low : s.high; s.next = dir > 0 ? s.high : s.low;
      s.towards = dir > 0 ? s.lastStop : s.first;
      if (at >= 0) s.phase = this.speed < 2.5 ? 'at' : this.halt === s.at || dir * (o.s - r.at[at]) > 120 ? 'leaving' : 'entering';
      if (s.next) {
        s.nextM = Math.abs(r.at[r.codes.indexOf(s.next)] - o.s);
        s.nextMin = this.speed > 4 ? s.nextM / this.speed / 60 : null;
      }
      // Where lines split and GPS can't tell yet, name the other possible next stations too.
      s.or = this.pin ? [] : [...new Set(this.routes.filter(q => q !== r && this.fits(q) && this.tr[q.id].dir &&
        this.tr[q.id].score < o.score + 60 && !this.onTrip(r) && q.codes.includes(s.at || s.prev)).map(q => {
          const l = this.locate(q), i = this.tr[q.id].dir > 0 ? l.hi : l.lo; return q.codes[i];
        }).filter(c => c && c !== s.next && c !== s.prev && c !== s.at))];
    }
    return s;
  }

  // Stations and metres left to a stop on the current route; null if it is behind you.
  remaining(code, s = this.state()) {
    if (s.mode !== 'line') return null;
    const r = this.cur, i = r.codes.indexOf(code);
    if (i < 0) return null;
    if (s.at === code) return { stops: 0, m: 0 };
    const d = r.at[i] - s.pos;
    if (s.dir && Math.sign(d) !== s.dir) return null;
    const stops = r.at.filter((a, j) => j !== s.atIndex && (d > 0 ? a > s.pos && j <= i : a < s.pos && j >= i)).length;
    return { stops, m: Math.abs(d) };
  }

  save() { return { cur: this.cur?.id, last: this.last, speed: this.speed, seen: this.seen, tr: this.tr }; }
  load(o, now) {
    if (!o?.last || now - o.last.t > 20 * 60e3 || now < o.last.t) return false;
    this.cur = this.routes.find(r => r.id === o.cur) || null;
    this.last = o.last; this.speed = o.speed || 0; this.seen = o.seen || {};
    this.tr = this.routes.every(r => o.tr?.[r.id]) ? o.tr : {};
    if (!Object.keys(this.tr).length) this.reset();
    return true;
  }
}
if (typeof module !== 'undefined') module.exports = { Tracker, metres };
