// Works out where you are on the line from raw GPS fixes. No network, no DOM.
const KY = 110600, KX = 111320 * Math.cos(19.1 * Math.PI / 180);
const metres = (aLat, aLon, bLat, bLon) => Math.hypot((aLat - bLat) * KY, (aLon - bLon) * KX);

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
    this.reset();
  }
  gap(a, b) { a = this.st[a]; b = this.st[b]; return metres(a.lat, a.lon, b.lat, b.lon); }
  reset() { this.cur = null; this.last = null; this.speed = 0; this.moved = false; this.ref = null; this.seen = {}; this.tr = {}; }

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
      if (!best || off < best.off) best = { off, s: r.at[i] + u * len, tol: Math.max(500, 0.18 * len) };
    }
    return best;
  }

  update({ lat, lon, acc = 30, speed = null, t }) {
    const L = this.last;
    if (L && t <= L.t) return this.state();
    if (L && t - L.t > 20 * 60e3) this.reset();
    const prev = this.last, step = prev ? metres(prev.lat, prev.lon, lat, lon) : 0, dt = prev ? (t - prev.t) / 1000 : 0;
    // Speed: the phone's own reading if it has one, otherwise distance over time.
    let v = this.speed;
    if (speed != null && speed >= 0) v = speed;
    else if (this.ref && t - this.ref.t >= 8000) {
      const far = metres(this.ref.lat, this.ref.lon, lat, lon);
      v = far > Math.max(acc, 20) ? far / (t - this.ref.t) * 1000 : 0;
    }
    if (!this.ref || t - this.ref.t >= 8000) this.ref = { lat, lon, t };
    if (v > 60) v = this.speed;                       // GPS jump, not a train
    this.speed = !prev || dt > 30 ? v : this.speed + (v - this.speed) * (1 - Math.exp(-dt / 5));
    // Only train-like speed sets a direction, so walking to the platform doesn't. After a gap
    // (screen was off) the average over the gap counts too.
    const riding = Math.max(this.speed, dt > 20 ? step / dt : 0) > 4;
    if (riding) this.moved = true;

    for (const r of this.routes) {
      const p = this.project(r, lat, lon), o = this.tr[r.id];
      if (!o) { this.tr[r.id] = { ...p, score: p.off, dir: 0, anchor: p.s }; continue; }
      // How well this route has fitted lately, weighted by distance travelled.
      const k = 1 - Math.exp(-step / 700);
      o.score += (p.off - o.score) * k;
      // Direction: easy to set the first time, harder to flip, so GPS wobble can't turn the train round.
      const d = p.s - o.anchor, need = o.dir ? 130 + 2 * Math.min(acc, 200) : 80 + Math.min(acc, 200);
      if (!riding) { if (!o.dir) o.anchor = p.s; }
      else if (o.dir && d * o.dir > 0) o.anchor = p.s;
      else if (Math.abs(d) > need) { o.dir = Math.sign(d); o.anchor = p.s; }
      Object.assign(o, p);
    }
    this.last = { lat, lon, acc, t };
    this.choose();
    const s = this.state();
    if (s.mode === 'line' && s.at) this.seen[s.at] = t;
    return s;
  }

  fits(r) { const o = this.tr[r.id]; return o && o.off <= o.tol + Math.min(this.last.acc, 300); }
  choose() {
    if (this.pin) { this.cur = this.routes.find(r => r.id === this.pin); return; }
    const ok = this.routes.filter(r => this.fits(r));
    if (!ok.length) return;
    const best = ok.reduce((a, b) => this.tr[b.id].score < this.tr[a.id].score - 1 ? b : a);
    if (!this.cur || !this.fits(this.cur) || this.tr[best.id].score < this.tr[this.cur.id].score - 60) this.cur = best;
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
    const near = this.nearest(), base = { near, t: this.last.t, acc: this.last.acc, speed: this.speed };
    const r = this.cur;
    if (!r || !this.fits(r)) return { mode: 'off', ...base };
    const o = this.tr[r.id], { at, lo, hi } = this.locate(r), dir = this.moved ? o.dir : 0;
    const code = i => r.codes[i] ?? null;
    const s = { mode: 'line', ...base, route: r.id, dir, at: at >= 0 ? code(at) : null, atIndex: at, low: code(lo), high: code(hi), pos: o.s };
    s.first = code(0); s.lastStop = r.codes[r.codes.length - 1];
    s.frac = at >= 0 ? at : lo + (o.s - r.at[lo]) / (r.at[hi] - r.at[lo]);
    if (dir) {
      s.prev = dir > 0 ? s.low : s.high; s.next = dir > 0 ? s.high : s.low;
      s.towards = dir > 0 ? s.lastStop : s.first;
      if (at >= 0) s.phase = this.speed < 2.5 ? 'at' : dir * (r.at[at] - o.s) > 0 ? 'entering' : 'leaving';
      if (s.next) {
        s.nextM = Math.abs(r.at[r.codes.indexOf(s.next)] - o.s);
        s.nextMin = this.speed > 4 ? s.nextM / this.speed / 60 : null;
      }
      // Where lines split and GPS can't tell yet, name the other possible next stations too.
      s.or = this.pin ? [] : [...new Set(this.routes.filter(q => q !== r && this.fits(q) && this.tr[q.id].dir &&
        this.tr[q.id].score < o.score + 60 && q.codes.includes(s.at || s.prev)).map(q => {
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

  save() { return { cur: this.cur?.id, last: this.last, speed: this.speed, moved: this.moved, seen: this.seen, tr: this.tr }; }
  load(o, now) {
    if (!o?.last || now - o.last.t > 20 * 60e3 || now < o.last.t) return false;
    this.cur = this.routes.find(r => r.id === o.cur) || null;
    this.last = o.last; this.speed = o.speed || 0; this.moved = !!o.moved; this.seen = o.seen || {};
    this.tr = this.routes.every(r => o.tr?.[r.id]) ? o.tr : {};
    if (!Object.keys(this.tr).length) this.reset();
    return true;
  }
}
if (typeof module !== 'undefined') module.exports = { Tracker, metres };
