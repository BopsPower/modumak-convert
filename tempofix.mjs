// 자동으로 만든 파일 — modu-lms의 src/lib/{midiTempo,tempoCheck,restBars,scoreClick,xmlEndings}.ts를 묶은 것. 고칠 땐 그쪽을 고치고 scripts/convert/build.sh로 다시 묶을 것

// src/lib/midiTempo.ts
function readMidiTempo(buf) {
  if (!buf) return null;
  const d = new Uint8Array(buf);
  if (d.length < 22 || d[0] !== 77 || d[1] !== 84) return null;
  const nt = d[10] * 256 + d[11], div = d[12] * 256 + d[13];
  if (!div || div & 32768) return null;
  const T = [];
  const ons = /* @__PURE__ */ new Set();
  let p = 14, last2 = 0, notes = 0;
  for (let k = 0; k < nt && p + 8 <= d.length; k++) {
    const len = (d[p + 4] << 24 | d[p + 5] << 16 | d[p + 6] << 8 | d[p + 7]) >>> 0;
    let q = p + 8, t = 0, rs = 0;
    const e = Math.min(d.length, q + len);
    const v = () => {
      let x = 0, c = 0;
      do {
        c = d[q++] ?? 0;
        x = x * 128 + (c & 127);
      } while (c & 128);
      return x;
    };
    while (q < e) {
      t += v();
      let s = d[q];
      if (s & 128) q++;
      else s = rs;
      if (s === 255) {
        const ty = d[q++], l = v();
        if (ty === 81) T.push([t, d[q] << 16 | d[q + 1] << 8 | d[q + 2]]);
        q += l;
      } else if (s === 240 || s === 247) {
        const l = v();
        q += l;
      } else {
        rs = s;
        const h = s >> 4;
        q++;
        if (h !== 12 && h !== 13) {
          const vel = d[q++];
          if (h === 9 && vel > 0) {
            notes++;
            ons.add(t);
            if (t > last2) last2 = t;
          }
        }
      }
    }
    p = e;
  }
  T.sort((a, b) => a[0] - b[0]);
  const tempos = T.length;
  if (!T.length || T[0][0] > 0) T.unshift([0, 5e5]);
  const at = [0];
  for (let i = 1; i < T.length; i++) at.push(at[i - 1] + (T[i][0] - T[i - 1][0]) * T[i - 1][1] / div / 1e6);
  const sec = (x) => {
    let a = 0, b = T.length - 1;
    while (a < b) {
      const m = a + b + 1 >> 1;
      if (T[m][0] <= x) a = m;
      else b = m - 1;
    }
    return at[a] + (x - T[a][0]) * T[a][1] / div / 1e6;
  };
  return { div, tempos, last: last2, notes, bpm: 6e7 / T[0][1], ons, sec };
}
function tempoGap(m, played) {
  let q = 0, max = 0, bar = 0;
  played.forEach((b, k) => {
    const x = Math.abs(m.sec(q * m.div) - b.t);
    if (x > max) {
      max = x;
      bar = k;
    }
    q += b.len;
  });
  const lastBar = played[played.length - 1];
  return { max, bar, end: lastBar ? m.sec((q - lastBar.len) * m.div) - lastBar.t : 0, over: m.last / m.div - q };
}
function parseTracks(d) {
  if (d.length < 22 || d[0] !== 77 || d[1] !== 84) return null;
  const fmt = d[8] * 256 + d[9], nt = d[10] * 256 + d[11], div = d[12] * 256 + d[13];
  if (!div || div & 32768) return null;
  const tracks = [];
  let p = 14;
  for (let k = 0; k < nt && p + 8 <= d.length; k++) {
    const len = (d[p + 4] << 24 | d[p + 5] << 16 | d[p + 6] << 8 | d[p + 7]) >>> 0;
    let q = p + 8, at = 0, rs = 0;
    const e = Math.min(d.length, q + len), ev = [];
    const v = () => {
      let x = 0, c = 0;
      do {
        c = d[q++] ?? 0;
        x = x * 128 + (c & 127);
      } while (c & 128);
      return x;
    };
    while (q < e) {
      at += v();
      let s = d[q];
      if (s & 128) {
        q++;
        if (s < 240) rs = s;
      } else s = rs;
      if (s === 255 || s === 240 || s === 247) {
        const q0 = q;
        const ty = s === 255 ? d[q++] : -1, l = v(), b = [s, ...d.subarray(q0, q + l)];
        ev.push(ty === 81 ? { at, b, tempo: d[q] << 16 | d[q + 1] << 8 | d[q + 2] } : { at, b });
        q += l;
      } else {
        const n = s >> 4 === 12 || s >> 4 === 13 ? 1 : 2;
        ev.push({ at, b: [s, ...d.subarray(q, q + n)] });
        q += n;
      }
    }
    tracks.push(ev);
    p = e;
  }
  return { fmt, div, tracks };
}
function retimeMidi(buf, played) {
  const M = parseTracks(new Uint8Array(buf)), m = readMidiTempo(buf);
  if (!M || !m || played.length < 2) return null;
  const old = M.tracks.flat().filter((e) => e.tempo).map((e) => [e.at, e.tempo]).sort((a, b) => a[0] - b[0]);
  const usAt = (x) => {
    let u = 5e5;
    for (const [a, v] of old) {
      if (a > x) break;
      u = v;
    }
    return u;
  };
  let q = 0;
  const bars = played.map((b) => {
    const a = Math.round(q * m.div);
    q += b.len;
    return { ...b, a, z: Math.round(q * m.div) };
  });
  const want = bars.map((_, k) => k + 1 < bars.length ? bars[k + 1].t - bars[k].t : NaN);
  const have = bars.map((b) => m.sec(b.z) - m.sec(b.a));
  if (want.some((w, k) => k + 1 < bars.length && !(w > 0.02)) || have.some((h) => !(h > 0))) return null;
  const miss = (k) => Math.abs(Math.log(want[k] / have[k]));
  const out = [];
  const add = (at, us) => {
    const l = out[out.length - 1];
    const u = Math.min(16777215, Math.max(1, Math.round(us)));
    if (l && l[0] === at) l[1] = u;
    else if (!l || l[1] !== u) out.push([at, u]);
  };
  bars.forEach((b, k) => {
    if (Number.isNaN(want[k])) {
      for (const [a, u] of old) if (a >= b.a) add(a, u);
      return;
    }
    let src = k;
    bars.forEach((o, j) => {
      if (o.i === b.i && !Number.isNaN(want[j]) && Math.abs(want[j] - want[k]) < 0.03 && o.z - o.a === b.z - b.a && miss(j) < miss(src) - 0.01) src = j;
    });
    const s = bars[src], f = want[k] / have[src];
    add(b.a, usAt(s.a) * f);
    for (const [a, u] of old) if (a > s.a && a < s.z) add(b.a + a - s.a, u * f);
  });
  const vlq = (x) => {
    const o = [x & 127];
    let v = x;
    while ((v = Math.floor(v / 128)) > 0) o.unshift(v & 127 | 128);
    return o;
  };
  const bytes = [77, 84, 104, 100, 0, 0, 0, 6, 0, M.fmt, M.tracks.length >> 8, M.tracks.length & 255, M.div >> 8, M.div & 255];
  M.tracks.forEach((ev, ti) => {
    const list = ev.filter((e) => !e.tempo);
    if (ti === 0) {
      const end = list.findIndex((e) => e.b[0] === 255 && e.b[1] === 47), tail = end >= 0 ? list.splice(end) : [];
      const T = out.map(([at, u]) => ({ at, b: [255, 81, 3, u >> 16 & 255, u >> 8 & 255, u & 255], tempo: u }));
      list.push(...T);
      list.sort((a, b) => a.at - b.at || (a.tempo ? 0 : 1) - (b.tempo ? 0 : 1));
      for (const e of tail) list.push({ ...e, at: Math.max(e.at, list[list.length - 1]?.at ?? 0) });
    }
    const body = [];
    let last2 = 0;
    for (const e of list) {
      for (const x of vlq(e.at - last2)) body.push(x);
      for (const x of e.b) body.push(x);
      last2 = e.at;
    }
    bytes.push(77, 84, 114, 107, body.length >>> 24 & 255, body.length >>> 16 & 255, body.length >>> 8 & 255, body.length & 255);
    for (const x of body) bytes.push(x);
  });
  return Uint8Array.from(bytes);
}

// src/lib/scoreClick.ts
var EPS = 1e-4;
var UNIT = { whole: 4, half: 2, quarter: 1, eighth: 0.5, "16th": 0.25 };
var num = (s, re) => {
  const m = re.exec(s);
  return m ? Number(m[1]) : NaN;
};
function qpm(s) {
  const v = num(s, /\btempo="([\d.]+)"/);
  if (v > 0) return v;
  const b = /<metronome\b[^>]*>([\s\S]*?)<\/metronome>/.exec(s)?.[1];
  if (!b) return NaN;
  const u = UNIT[(/<beat-unit>\s*([^<\s]+)/.exec(b)?.[1] ?? "").toLowerCase()];
  const n = num(b, /<per-minute[^>]*>[^<\d]*(\d+(?:\.\d+)?)/);
  return u && n > 0 ? n * u * (/<beat-unit-dot\s*\/>/.test(b) ? 1.5 : 1) : NaN;
}
var pulseOf = (beats, type) => type >= 8 && beats > 3 && beats % 3 === 0 ? 12 / type : 4 / type;
function readPart(body) {
  const out = [];
  let div = 1, beats = 4, type = 4;
  for (const m of body.matchAll(/<measure\b([^>]*?)(?:\/>|>([\s\S]*?)<\/measure>)/g)) {
    let pos = 0, max = 0, rest = 0;
    const marks = [];
    for (const e of (m[2] ?? "").matchAll(/<(note|backup|forward|direction|attributes)\b[^>]*>([\s\S]*?)<\/\1>|<sound\b[^>]*\/?>/g)) {
      const k = e[1], b = e[2] ?? "";
      if (k === "note") {
        if (/<chord\s*\/>|<grace\b/.test(b)) continue;
        pos += (num(b, /<duration>\s*([\d.]+)/) || 0) / div;
        if (pos > max) max = pos;
      } else if (k === "forward") {
        pos += (num(b, /<duration>\s*([\d.]+)/) || 0) / div;
        if (pos > max) max = pos;
      } else if (k === "backup") pos = Math.max(0, pos - (num(b, /<duration>\s*([\d.]+)/) || 0) / div);
      else if (k === "attributes") {
        div = num(b, /<divisions>\s*([\d.]+)/) || div;
        const tm = /<time\b[^>]*>([\s\S]*?)<\/time>/.exec(b)?.[1];
        if (tm) {
          const n = (/<beats>\s*([\d+\s]+)/.exec(tm)?.[1] ?? "").split("+").reduce((a, x) => a + (Number(x) || 0), 0);
          const d = num(tm, /<beat-type>\s*(\d+)/);
          if (n > 0 && d > 0) {
            beats = n;
            type = d;
          }
        }
        rest = num(b, /<multiple-rest\b[^>]*>\s*(\d+)/) || rest;
      } else {
        const q = qpm(k ? b : e[0]);
        if (q > 0) marks.push([pos, q]);
      }
    }
    out.push({ len: max, beats, type, implicit: /\bimplicit="yes"/.test(m[1] ?? ""), rest, marks });
  }
  return out;
}
var last = null;
function barShapes(xml) {
  if (last?.xml !== xml) last = { xml, r: readBars(xml) };
  return last.r;
}
function readBars(xml) {
  const parts = [...xml.matchAll(/<part\s[^>]*>([\s\S]*?)<\/part>/g)].map((m) => m[1] ?? "");
  if (!parts.length) return { bars: [], rests: [] };
  const a = readPart(parts[0]);
  const nom = a.map((b) => b.beats * 4 / b.type);
  const len = a.map((b) => b.len);
  let marks = a.map((b) => b.marks);
  for (const p of parts.slice(1)) {
    const short = len.some((l, i) => i > 0 && l < nom[i] - EPS);
    const none = !marks.some((x) => x.length);
    if (!short && !none) break;
    const b = readPart(p);
    if (b.length !== a.length) continue;
    b.forEach((x, i) => {
      if (x.len > len[i]) len[i] = x.len;
    });
    if (none && b.some((x) => x.marks.length)) marks = b.map((x) => x.marks);
  }
  let cur = 120;
  const bars = a.map((b, i) => {
    const N = nom[i], L = len[i] > EPS ? len[i] : N;
    const tempo = [[0, cur]];
    for (const [p, q] of marks[i]) {
      if (p < EPS) tempo[0] = [0, q];
      else if (p < L - EPS) tempo.push([p, q]);
      cur = q;
    }
    const pickup = (i === 0 || b.implicit) && L < N - 0.05;
    return { len: L, nom: N, pulse: pulseOf(b.beats, b.type), off: pickup ? N - L : 0, tempo };
  });
  return { bars, rests: a.map((b) => b.rest) };
}
var CHROMIUM = typeof navigator !== "undefined" && /Chrome\/|Chromium/.test(navigator.userAgent);

// src/lib/restBars.ts
function spreadRests(xml, mj) {
  const ms = mj?.measures;
  const { bars } = barShapes(xml);
  const T = ms?.length ?? 0, N = bars.length;
  if (!ms || T < 2 || T >= N) return null;
  const parts = [...xml.matchAll(/<part\s[^>]*>([\s\S]*?)<\/part>/g)].map((p) => [...(p[1] ?? "").matchAll(/<measure\b[^>]*?(?:\/>|>([\s\S]*?)<\/measure>)/g)].map((m) => /<(?:pitch|unpitched)\b/.test(m[1] ?? "")));
  const empty = bars.map((_, i) => !parts.some((p) => p[i]));
  const want = bars.map((b) => b.tempo.reduce((s, [p, v], i) => s + Math.max(0, (b.tempo[i + 1]?.[0] ?? b.len) - p) * 60 / v, 0));
  const all = ms.flatMap((m) => m.t ?? []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  const next = (t) => all.find((x) => x > t + 1e-3) ?? NaN;
  const got = ms.map((m) => m.t?.length ? next(Number(m.t[0])) - Number(m.t[0]) : NaN);
  const mid = (a) => {
    const s = a.filter((x) => x > 0).sort((x, y) => x - y);
    return s[s.length >> 1] ?? NaN;
  };
  const k0 = mid(got) / mid(want);
  if (!(k0 > 0)) return null;
  const run = new Array(N + 1).fill(0);
  for (let i = N - 1; i >= 0; i--) run[i] = empty[i] ? run[i + 1] + 1 : 0;
  const INF = 1e9;
  let cost = new Array(N + 1).fill(INF);
  cost[0] = 0;
  const from = [];
  for (let i = 0; i < T; i++) {
    const nx = new Array(N + 1).fill(INF), fr = new Int16Array(N + 1).fill(-1);
    for (let b = i; b < N; b++) {
      if (cost[b] >= INF) continue;
      const most = Math.min(Math.max(1, run[b]), N - b);
      for (let k = 1, sum = 0; k <= most; k++) {
        sum += want[b + k - 1] * k0;
        const miss = got[i] > 0 ? Math.abs(got[i] - sum) / Math.max(0.2, want[b] * k0) : 0;
        const c = cost[b] + Math.min(miss, 4) + (k - 1) * 1e-4;
        if (c < nx[b + k]) {
          nx[b + k] = c;
          fr[b + k] = k;
        }
      }
    }
    cost = nx;
    from.push(fr);
  }
  if (cost[N] >= INF) return null;
  const size = new Array(T);
  for (let i = T - 1, b = N; i >= 0; i--) {
    size[i] = from[i][b];
    b -= size[i];
  }
  if (cost[N] / T > 0.12) return null;
  const out = [];
  let at = 0;
  ms.forEach((m, i) => {
    const k = size[i], w = want.slice(at, at + k), W = w.reduce((a, x) => a + x, 0) || 1;
    const start = (m.t ?? []).map(Number);
    let done = 0;
    for (let j = 0; j < k; j++) {
      out.push({ t: start.map((t) => {
        const n = next(t);
        return Number((t + done / W * (n > t ? n - t : W * k0)).toFixed(3));
      }) });
      done += w[j];
    }
    at += k;
  });
  return { ...mj, measures: out };
}

// src/lib/tempoCheck.ts
function playedBars(m, xml, j) {
  const shape = barShapes(xml).bars;
  let ms = j.measures ?? [], spread = false;
  if (shape.length !== ms.length) {
    const w = spreadRests(xml, j);
    if (!w || w.measures?.length !== shape.length) return null;
    ms = w.measures;
    spread = true;
  }
  const s = ms.flatMap((c, i) => (c.t ?? []).map((t) => ({ i, t }))).sort((a2, b2) => a2.t - b2.t);
  const mk = (full) => s.map((p) => {
    const b2 = shape[p.i];
    return { ...p, len: full && !b2.off ? Math.max(b2.len, b2.nom) : b2.len };
  });
  const a = mk(false), b = mk(true);
  return { bars: tempoGap(m, a).max <= tempoGap(m, b).max ? a : b, spread };
}
function downbeatHits(m, xml, played) {
  const parts = [...xml.matchAll(/<part\s[^>]*>([\s\S]*?)<\/part>/g)].map((p) => [...(p[1] ?? "").matchAll(/<measure\b[^>]*?(?:\/>|>([\s\S]*?)<\/measure>)/g)].map((x) => {
    const first = [...(x[1] ?? "").matchAll(/<(note|forward|backup)\b[^>]*>([\s\S]*?)<\/\1>/g)].find((n) => !/<grace\b|<cue\b/.test(n[2] ?? ""));
    return !!first && first[1] === "note" && /<(?:pitch|unpitched)\b/.test(first[2] ?? "") && !/<tie\b[^>]*type="stop"/.test(first[2] ?? "");
  }));
  const T = [...m.ons].map((x) => m.sec(x)).sort((a, b) => a - b);
  const near = (t) => {
    let a = 0, b = T.length - 1;
    while (a < b) {
      const c = a + b >> 1;
      if (T[c] < t - 0.06) a = c + 1;
      else b = c;
    }
    return T.length > 0 && Math.abs(T[a] - t) <= 0.06;
  };
  let hit = 0, of = 0;
  const from = [];
  played.forEach((x, k) => {
    if (!parts.some((p) => p[x.i])) return;
    of++;
    if (near(x.t)) hit++;
    else if (from.length < 10) from.push(k);
  });
  return { hit, of, from };
}
function fixTempo(midi, mj, xml) {
  const m = readMidiTempo(midi), p = m && playedBars(m, xml, mj);
  if (!m || !p || p.bars.length < 2) return null;
  const was = tempoGap(m, p.bars);
  if (was.max <= 0.12 || was.over > 0.6) return null;
  const n = retimeMidi(midi, p.bars), m2 = n && readMidiTempo(n.slice().buffer);
  if (!n || !m2 || m2.notes !== m.notes || m2.last !== m.last) return null;
  const now = tempoGap(m2, p.bars), a = downbeatHits(m, xml, p.bars), b = downbeatHits(m2, xml, p.bars);
  let q = 0;
  const seen = /* @__PURE__ */ new Map();
  let twice = false;
  p.bars.forEach((x, k) => {
    const s0 = m.sec(q * m.div);
    q += x.len;
    const nx = p.bars[k + 1];
    if (!nx) return;
    const w = nx.t - x.t, h = m.sec(q * m.div) - s0, l = seen.get(x.i) ?? [];
    if (l.some((o) => Math.abs(o.w - w) < 0.01 * w + 5e-3 && Math.abs(o.h - h) > 0.02 * h + 0.01)) twice = true;
    l.push({ w, h });
    seen.set(x.i, l);
  });
  if (now.max > 0.05 || b.hit < a.hit || !(twice || b.hit > a.hit)) return null;
  return { midi: n, was: was.max, now: now.max, before: a.hit, after: b.hit, of: a.of };
}

// src/lib/xmlEndings.ts
function dropLoneEndings(xml) {
  const all = [...xml.matchAll(/<ending\b([^>]*?)(?:\/>|>[\s\S]*?<\/ending>)/g)].map((m) => /number\s*=\s*"([^"]*)"/.exec(m[1] ?? "")?.[1] ?? "");
  if (!all.length || all.some((n) => !n.trim() || n.split(/[^0-9]+/).includes("1"))) return { xml, joined: 0 };
  const out = xml.replace(/<barline\b[^>]*>([\s\S]*?)<\/barline>/g, (w, inner) => {
    if (!inner.includes("<ending")) return w;
    const rest = inner.replace(/\s*<ending\b[^>]*?(?:\/>|>[\s\S]*?<\/ending>)/g, "");
    return /<\w/.test(rest) ? w.replace(inner, () => rest) : "";
  });
  return { xml: out, joined: all.length };
}
export {
  dropLoneEndings,
  fixTempo
};
