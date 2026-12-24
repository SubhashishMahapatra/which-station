// Works out where you are on the line from raw GPS fixes. No network, no DOM.
const KY = 110600, KX = 111320 * Math.cos(19.1 * Math.PI / 180);
const metres = (aLat, aLon, bLat, bLon) => Math.hypot((aLat - bLat) * KY, (aLon - bLon) * KX);

const ROUGH = 150;   // readings worse than this (metres) never decide line or direction by themselves
const GOOD = 60;     // readings this good are taken as they are; worse ones are blended with the estimate
const PACE = 9.5;    // usual speed of a local including stops, metres a second (about 34 km/h)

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
  reset() { this.cur = null; this.last = null; this.speed = 0; this.ref = null; this.halt = null; this.good = null; this.trail = []; this.pace = PACE; this.seen = {}; this.tr = {}; }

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

  // Where the train should be dt seconds after the last position, and how unsure that is (variance).
  // It starts at the last speed and drifts to the usual pace, which includes stops.
  predict(r, o, dt) {
    if (!o.dir) return { s: o.s, P: o.P + Math.min(15 * dt, 5000) ** 2 };
    const T = 40, e = T * (1 - Math.exp(-dt / T)), go = this.pace * dt + (this.speed - this.pace) * e;
    return { s: Math.max(0, Math.min(r.at[r.at.length - 1], o.s + o.dir * Math.max(0, go))), P: o.P + 3900 * (dt - e) };
  }

  // One GPS reading. acc in metres, speed in m/s, heading in degrees from north (phones give it while moving).
  update({ lat, lon, acc = 30, speed = null, heading = null, t }) {
    let L = this.last;
    if (L && t <= L.t) return this.state();
    if (L && t - L.t > 20 * 60e3) { this.reset(); L = null; }
    const rough = acc > ROUGH, G = this.good;         // rough: a cell tower or Wi-Fi guess, not GPS
    const dt = L ? (t - L.t) / 1000 : 0, step = G ? metres(G.lat, G.lon, lat, lon) : 0, gdt = G ? (t - G.t) / 1000 : 0;

    // Predict every route first, with the speed we had before this reading.
    const pre = {};
    if (L) for (const r of this.routes) pre[r.id] = this.predict(r, this.tr[r.id], dt);

    // Speed: the phone's own reading if it has one, otherwise distance over time.
    if (!rough) {
      let v = this.speed;
      if (speed != null && speed >= 0) v = speed;
      else if (this.ref && t - this.ref.t >= 8000) {
        const far = metres(this.ref.lat, this.ref.lon, lat, lon);
        v = far > Math.max(acc + this.ref.acc, 30) ? far / (t - this.ref.t) * 1000 : 0;
      }
      if (!this.ref || t - this.ref.t >= 8000) this.ref = { lat, lon, acc, t };
      if (v > 60) v = this.speed;                     // GPS jump, not a train
      this.speed = !G || gdt > 30 ? v : this.speed + (v - this.speed) * (1 - Math.exp(-gdt / 5));
    } else if (dt > 0) this.speed += (this.pace - this.speed) * (this.cur && this.tr[this.cur.id].dir ? 1 - Math.exp(-dt / 40) : 0);

    const R = (Math.max(acc, 10) * 0.8) ** 2;
    for (const r of this.routes) {
      const p = this.project(r, lat, lon);
      const o = this.tr[r.id] ||= { ...p, P: R, score: p.off, scored: false, dir: 0, votes: 0, anchor: null, far: null, odd: 0 };
      if (!rough) {
        // How well this route has fitted lately, weighted by distance travelled.
        if (!o.scored) { o.score = p.off; o.scored = true; }
        else o.score += (p.off - o.score) * (1 - Math.exp(-step / 700));
        this.findDirection(o, p, { acc, speed, heading, t, dt: gdt });
      } else this.roughDirection(o, p, acc, t);
      // Position along the line: trust a good reading, blend a poor one with the estimate, skip a lone wild one.
      const q = pre[r.id];
      if (!q || acc <= GOOD) { o.s = p.s; o.P = R; o.odd = 0; }
      else {
        const miss = p.s - q.s;
        if (miss * miss > 9 * (q.P + R) && ++o.odd < 3) { o.s = q.s; o.P = q.P; }
        else if (o.odd >= 3) { o.s = p.s; o.P = R; o.odd = 0; }
        else { const K = q.P / (q.P + R); o.s = q.s + K * miss; o.P = (1 - K) * q.P; o.odd = 0; }
      }
      // A rough point can fall far from the track, so it doesn't decide whether you are on the line.
      if (!rough || !G || gdt > 600) { o.off = p.off; o.tol = p.tol; o.slack = Math.min(acc, 300); }
    }
    this.last = { lat, lon, acc, t };
    if (!rough) this.good = this.last;
    this.choose();
    this.learnPace(t);
    const s = this.state();
    if (s.mode === 'line' && s.at && s.sd < 150) this.seen[s.at] = t;
    if (!s.at) this.halt = null; else if (this.speed < 2.5) this.halt = s.at;
    return s;
  }

  // Average speed of this ride so far, stops included.
  learnPace(t) {
    const o = this.cur && this.tr[this.cur.id];
    if (!o?.dir || o.P > 100 ** 2) return;
    const a = this.trail, key = this.cur.id + o.dir;
    if (a.length && a[0].key !== key) a.length = 0;
    if (!a.length || t - a[a.length - 1].t > 10e3) a.push({ t, s: o.s, key });
    while (t - a[0].t > 12 * 60e3) a.shift();
    const secs = (t - a[0].t) / 1000, m = Math.abs(o.s - a[0].s);
    if (secs > 240) this.pace = Math.max(6, Math.min(17, m / secs));
  }

  // With only rough readings, direction needs a long, clear movement.
  roughDirection(o, p, acc, t) {
    const a = o.far;
    if (!a || t - a.t > 8 * 60e3) { o.far = { s: p.s, acc, t }; return; }
    const d = p.s - a.s, secs = (t - a.t) / 1000;
    if (secs > 40 && Math.abs(d) > 1.5 * (acc + a.acc) + 100 && Math.abs(d) / secs > 4) {
      if (!o.dir || Math.abs(o.votes) < 3) o.dir = Math.sign(d);
      o.far = { s: p.s, acc, t };
    }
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

  fits(r) { const o = this.tr[r.id]; return o && o.off <= o.tol + o.slack; }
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
  locate(r, o = this.tr[r.id], sharp = this.last.acc <= GOOD) {
    const R = 190 + Math.min(Math.sqrt(o.P), 100) / 2;
    let at = -1, lo = -1;
    r.at.forEach((s, i) => {
      if (Math.abs(o.s - s) <= R && (at < 0 || Math.abs(o.s - s) < Math.abs(o.s - r.at[at]))) at = i;
      if (s <= o.s) lo = i;
    });
    if (at >= 0 && sharp) {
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

  // With a time (now), GPS that has gone quiet is bridged by an estimate for up to 5 minutes.
  // stop: the station you get off at; the estimate never runs past it.
  state(now = null, stop = null) {
    if (!this.last) return { mode: 'none' };
    const near = this.nearest(), base = { near, t: this.last.t, acc: this.last.acc, speed: this.speed, est: false };
    const r = this.cur;
    if (!r || !this.fits(r)) return { mode: 'off', ...base };
    let o = this.tr[r.id];
    const gap = now ? (now - this.last.t) / 1000 : 0, est = gap > 12 && gap <= 300 && !!o.dir;
    if (est) {
      const q = this.predict(r, o, gap), end = stop && r.codes.includes(stop) ? r.at[r.codes.indexOf(stop)] : null;
      if (end !== null && (end - o.s) * o.dir > -300 && (q.s - end) * o.dir > 0) q.s = end;
      o = { ...o, ...q };
    }
    const { at, lo, hi } = this.locate(r, o, !est && this.last.acc <= GOOD), dir = o.dir;
    const code = i => r.codes[i] ?? null;
    const s = { mode: 'line', ...base, route: r.id, dir, at: at >= 0 ? code(at) : null, atIndex: at, low: code(lo), high: code(hi), pos: o.s, est, gap, sd: Math.sqrt(o.P) };
    s.rough = s.sd > 450 && !est; s.unsure = est || s.sd > 160;
    s.first = code(0); s.lastStop = r.codes[r.codes.length - 1];
    s.frac = at >= 0 ? at : lo + (o.s - r.at[lo]) / (r.at[hi] - r.at[lo]);
    if (dir) {
      s.prev = dir > 0 ? s.low : s.high; s.next = dir > 0 ? s.high : s.low;
      s.towards = dir > 0 ? s.lastStop : s.first;
      if (at >= 0) s.phase = est ? 'at' : this.speed < 2.5 ? 'at' : this.halt === s.at || dir * (o.s - r.at[at]) > 120 ? 'leaving' : 'entering';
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

  save() { return { cur: this.cur?.id, last: this.last, speed: this.speed, seen: this.seen, tr: this.tr, good: this.good, trail: this.trail, pace: this.pace }; }
  load(o, now) {
    if (!o?.last || now - o.last.t > 20 * 60e3 || now < o.last.t) return false;
    this.cur = this.routes.find(r => r.id === o.cur) || null;
    this.last = o.last; this.speed = o.speed || 0; this.seen = o.seen || {}; this.good = o.good; this.trail = o.trail || []; this.pace = o.pace || PACE;
    this.tr = this.routes.every(r => o.tr?.[r.id]) ? o.tr : {};
    if (!Object.keys(this.tr).length) this.reset();
    return true;
  }
}
if (typeof module !== 'undefined') module.exports = { Tracker, metres };
