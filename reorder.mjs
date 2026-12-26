// 소리의 연주 순서를 악보 순서로 (대표 12/26 "every breath you take … 악보와 음원이 안맞아")
// MuseScore는 사운드슬라이스에서 나온 악보의 D.S.·D.C.·To Coda·Coda·Fine을 못 알아보거나 다르게 되풀이하는 일이 있어, 소리가 되돌이를 건너뜀.
// 실제 연주 순서(scores.ss_marks.o — 마디 번호 0부터)가 있으면, MuseScore가 만든 MIDI를 마디째 잘라 그 순서로 이어 붙이고 마디 시각(measures.json)도 같이 만듦.
// 소리 파일이 아니라 MIDI를 잇는 것이라 이은 자리의 울림이 끊기지 않음(그 MIDI로 새로 연주).

/** MIDI → 트랙마다 절대 틱 이벤트 */
export function readMidi(m) {
  if (m.length < 22 || m.toString('latin1', 0, 4) !== 'MThd') return null
  const fmt = m.readUInt16BE(8), ntr = m.readUInt16BE(10), div = m.readUInt16BE(12)
  if (div & 0x8000) return null
  let p = 8 + m.readUInt32BE(4)
  const tracks = []
  for (let t = 0; t < ntr && p + 8 <= m.length; t++) {
    if (m.toString('latin1', p, p + 4) !== 'MTrk') return null
    let q = p + 8; const end = q + m.readUInt32BE(p + 4)
    let at = 0, rs = 0; const ev = []
    const vlq = () => { let v = 0, b; do { b = m[q++]; v = v * 128 + (b & 127) } while (b & 128); return v }
    while (q < end) {
      at += vlq()
      let st = m[q]
      if (st & 128) { q++; if (st < 0xf0) rs = st } else st = rs
      if (st === 0xff) { const ty = m[q++], l = vlq(); ev.push({ at, st, ty, d: m.subarray(q, q + l) }); q += l }
      else if (st === 0xf0 || st === 0xf7) { const l = vlq(); ev.push({ at, st, d: m.subarray(q, q + l) }); q += l }
      else if (st < 0x80) return null
      else { const n = (st & 0xf0) === 0xc0 || (st & 0xf0) === 0xd0 ? 1 : 2; ev.push({ at, st, a: m[q], b: n === 2 ? m[q + 1] : 0, n }); q += n }
    }
    tracks.push(ev); p = end
  }
  return { fmt, div, tracks }
}
function writeMidi({ fmt, div, tracks }) {
  const vlq = (v) => { const o = [v & 127]; while ((v = Math.floor(v / 128)) > 0) o.unshift((v & 127) | 128); return o }
  const out = [Buffer.from('MThd'), Buffer.from([0, 0, 0, 6, 0, fmt, tracks.length >> 8, tracks.length & 255, div >> 8, div & 255])]
  for (const ev of tracks) {
    const b = []; let last = 0
    for (const e of ev) {
      b.push(...vlq(e.at - last)); last = e.at
      if (e.st === 0xff) b.push(0xff, e.ty, ...vlq(e.d.length), ...e.d)
      else if (e.st === 0xf0 || e.st === 0xf7) b.push(e.st, ...vlq(e.d.length), ...e.d)
      else b.push(e.st, e.a, ...(e.n === 2 ? [e.b] : []))
    }
    const h = Buffer.alloc(8); h.write('MTrk'); h.writeUInt32BE(b.length, 4); out.push(h, Buffer.from(b))
  }
  return Buffer.concat(out)
}
/** 초 ↔ 틱 */
function tempoMap({ div, tracks }) {
  const ts = tracks.flat().filter((e) => e.st === 0xff && e.ty === 0x51).map((e) => ({ at: e.at, us: (e.d[0] << 16) | (e.d[1] << 8) | e.d[2] })).sort((a, b) => a.at - b.at)
  if (!ts.length || ts[0].at > 0) ts.unshift({ at: 0, us: 500000 })
  let s = 0
  ts.forEach((x, i) => { if (i) s += ((x.at - ts[i - 1].at) / div) * (ts[i - 1].us / 1e6); x.s = s })
  return {
    tick: (sec) => { let k = 0; while (k + 1 < ts.length && ts[k + 1].s <= sec + 1e-9) k++; return Math.round(ts[k].at + ((sec - ts[k].s) / (ts[k].us / 1e6)) * div) },
    sec: (at) => { let k = 0; while (k + 1 < ts.length && ts[k + 1].at <= at) k++; return ts[k].s + ((at - ts[k].at) / div) * (ts[k].us / 1e6) },
  }
}
/** measures.json의 마디 시각 → 소리에서 실제로 연주된 순서 [{ t, i }] */
export const playedOrder = (mj) => (mj?.measures ?? []).flatMap((m, i) => (m.t ?? []).map((t) => ({ t, i }))).sort((a, b) => a.t - b.t)
/** MusicXML 첫 파트의 여러 마디 쉼표 [[마디 번호(0부터), 몇 마디]] */
export function multiRests(xml) {
  const part = /<part(?=[\s>])[^>]*>[\s\S]*?<\/part>/.exec(xml)?.[0] ?? ''
  return (part.match(/<measure(?=[\s>])[^>]*?(?:\/>|>[\s\S]*?<\/measure>)/g) ?? [])
    .map((m, i) => [i, Number(/<multiple-rest\b[^>]*>\s*(\d+)\s*<\/multiple-rest>/.exec(m)?.[1] ?? 0)]).filter((x) => x[1] > 1)
}
/**
 * MuseScore는 여러 마디 쉼표를 마디 하나로 셈 → 악보의 마디 수(n)대로 다시 나눔(쉼표라 똑같이 나누면 됨).
 * 나눈 마디 수가 n과 안 맞으면 null(그 악보는 손대지 않음)
 */
export function expandRests(mj, rests, n) {
  const seq = playedOrder(mj)
  if (!seq.length || mj.measures.length + rests.reduce((a, [, k]) => a + k - 1, 0) !== n) return null
  const len = new Map(rests)
  const first = [] // 악보에서의 첫 마디 번호
  let at = 0
  mj.measures.forEach((_, i) => { first[i] = at; at += len.get(at) ?? 1 })
  if (at !== n) return null
  const measures = Array.from({ length: n }, (_, i) => ({ i, t: [] }))
  const bar = (seq.at(-1).t - seq[0].t) / Math.max(1, seq.length - 1) // 맨 끝이 여러 마디 쉼표일 때만 쓰는 어림값
  seq.forEach((x, k) => {
    const N = len.get(first[x.i]) ?? 1, d = k + 1 < seq.length ? seq[k + 1].t - x.t : bar * N
    for (let j = 0; j < N; j++) measures[first[x.i] + j].t.push(Math.round((x.t + (d * j) / N) * 1e6) / 1e6)
  })
  return { ...mj, measures }
}
/** 두 순서가 같은지 */
export const sameOrder = (seq, order) => seq.length === order.length && order.every((x, k) => seq[k].i === x)

/**
 * midi·mj(measures.json)를 order(마디 번호) 순서로. 못 하면 { why }.
 * 이어지는 마디는 통째로 한 토막으로 복사하고(붙임줄·페달 그대로), 건너뛰는 자리에서만 자름. 건너뛴 자리에서는 그 채널의 악기·페달·빠르기를 다시 적음
 */
export function reorder(midi, mj, order) {
  const n = mj?.measures?.length ?? 0
  const seq = playedOrder(mj)
  if (!n || !seq.length || !Array.isArray(order) || !order.length) return { why: '순서 없음' }
  if (order.some((i) => !(i >= 0 && i < n))) return { why: '마디 번호가 악보 밖' }
  const at = new Map()
  seq.forEach((x, k) => at.set(x.i, [...(at.get(x.i) ?? []), k]))
  const lost = [...new Set(order)].filter((i) => !at.has(i))
  if (lost.length) return { why: `소리에 없는 마디 ${lost.length}개` }
  const M = readMidi(midi)
  if (!M) return { why: 'MIDI를 읽지 못함' }
  const T = tempoMap(M)
  const lastTick = Math.max(...M.tracks.flat().map((e) => e.at))
  const start = seq.map((x) => T.tick(x.t))
  const endOf = (k) => (k + 1 < seq.length ? start[k + 1] : Math.max(lastTick, start[k] + 1))
  // 토막: 지금 자리에서 가장 길게 이어지는 곳을 골라 감(앞 마디까지 같으면 먼저)
  const segs = []
  for (let j = 0; j < order.length;) {
    let best = null
    for (const k of at.get(order[j])) {
      let r = 1
      while (j + r < order.length && k + r < seq.length && seq[k + r].i === order[j + r]) r++
      const pre = j > 0 && k > 0 && seq[k - 1].i === order[j - 1] ? 1 : 0
      if (!best || r > best.r || (r === best.r && pre > best.pre)) best = { k, r, pre }
    }
    segs.push({ k: best.k, r: best.r, j, a: start[best.k], b: endOf(best.k + best.r - 1) })
    j += best.r
  }
  let pos = 0
  for (const s of segs) { s.at = pos; pos += s.b - s.a }
  const isNote = (e) => (e.st & 0xf0) === 0x90 || (e.st & 0xf0) === 0x80
  const rank = (e) => (e.st === 0xff ? (e.ty === 0x2f ? 9 : 0) : (e.st & 0xf0) === 0x80 || ((e.st & 0xf0) === 0x90 && !e.b) ? 1 : (e.st & 0xf0) === 0x90 ? 3 : 2)
  const tracks = M.tracks.map((ev) => {
    // 음은 켜짐·꺼짐을 짝지어 다룸
    const open = new Map(), notes = [], rest = []
    ev.forEach((e) => {
      if (!isNote(e)) { if (!(e.st === 0xff && e.ty === 0x2f)) rest.push(e); return }
      const key = `${e.st & 15}:${e.a}`
      if ((e.st & 0xf0) === 0x90 && e.b) { const o = { on: e, off: null }; notes.push(o); open.set(key, [...(open.get(key) ?? []), o]) }
      else { const q = open.get(key); if (q?.length) q.shift().off = e }
    })
    const out = []
    segs.forEach((s, si) => {
      const last = si === segs.length - 1
      if (si && segs[si - 1].b !== s.a) {
        // 건너뛴 자리: 그때까지의 상태(악기·조절 값·피치 벤드·빠르기)를 다시
        const st = new Map()
        for (const e of rest) { if (e.at >= s.a) break; const h = e.st & 0xf0; const key = e.st === 0xff ? (e.ty === 0x51 || e.ty === 0x58 || e.ty === 0x59 ? `m${e.ty}` : null) : h === 0xb0 ? `${e.st}:${e.a}` : h === 0xc0 || h === 0xe0 ? `${e.st}` : null; if (key) st.set(key, e) }
        for (const e of st.values()) out.push({ ...e, at: s.at })
      }
      for (const e of rest) if (e.at >= s.a && e.at < s.b) out.push({ ...e, at: s.at + e.at - s.a })
      for (const o of notes) {
        if (o.on.at < s.a || o.on.at >= s.b) continue
        const off = o.off ? o.off.at : o.on.at + M.div / 4
        const cut = last ? off : Math.min(off, s.b)
        out.push({ ...o.on, at: s.at + o.on.at - s.a }, { st: 0x80 | (o.on.st & 15), a: o.on.a, b: 0, n: 2, at: s.at + Math.max(cut, o.on.at + 1) - s.a })
      }
    })
    out.sort((x, y) => x.at - y.at || rank(x) - rank(y))
    out.push({ at: Math.max(pos, out.at(-1)?.at ?? 0), st: 0xff, ty: 0x2f, d: Buffer.alloc(0) })
    return out
  })
  const N = { fmt: M.fmt, div: M.div, tracks }
  const T2 = tempoMap(N)
  const measures = mj.measures.map((m) => ({ ...m, t: [] }))
  for (const s of segs) for (let r = 0; r < s.r; r++) measures[seq[s.k + r].i].t.push(Math.round(T2.sec(s.at + start[s.k + r] - s.a) * 1e6) / 1e6)
  return { midi: writeMidi(N), mj: { ...mj, measures, order: 'ss' }, segs: segs.length, bars: order.length, seconds: T2.sec(pos) }
}
