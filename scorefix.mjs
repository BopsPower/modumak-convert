// 악보 파일 손보기(변환 전에) · MIDI 길이 재기 — convert.mjs가 씀. 서버를 켜지 않고도 시험할 수 있게 따로 둠(test-scorefix.mjs).

// ── 시작 반복표가 없는 끝 반복표 (2026-12-15, 대표 "다시 실패한거 해봐") ──
// 사운드슬라이스에서 내보낸 MusicXML에는 끝 반복표(:|)만 있고 시작 반복표(|:)가 없는 악보가 있음(하농 39번: 끝 반복표 36개, 시작 0개).
// 악보를 읽는 사람은 '앞의 끝 반복표 다음 마디부터' 되풀이하지만, MuseScore는 시작 반복표가 없으면 **매번 곡 맨 처음으로** 돌아감
// → 360마디짜리 하농 39번이 6,912마디(1시간 55분)로 불어나고, 소리 만들기가 시간 제한에 걸려 잘린 MP3가 올라가 있었음.
// → 변환 전에 '앞의 끝 반복표 다음 마디'에 시작 반복표를 넣어 줌(MuseScore에 넘기는 사본에만. 화면에 그리는 원본은 그대로).
//   · 첫 번째 끝 반복표는 그대로(곡 처음으로 = 어느 쪽으로 읽어도 같음)
//   · 아직 닫히지 않은 시작 반복표가 앞에 있으면 그대로(일부러 겹쳐 적은 것일 수 있음)
//   · 앞 반복의 2번 괄호(볼타)가 바로 이어지면 그 괄호가 끝난 다음 마디부터
const PART_RE = /<part(?=[\s>])[^>]*>[\s\S]*?<\/part>/g
const MEASURE_RE = /<measure(?=[\s>])[^>]*?(?:\/>|>[\s\S]*?<\/measure>)/g
const FWD = /<repeat\b[^>]*direction\s*=\s*["']forward["']/
const BACK = /<repeat\b[^>]*direction\s*=\s*["']backward["']/
const END_START = /<ending\b[^>]*type\s*=\s*["']start["'][^>]*>/
const END_STOP = /<ending\b[^>]*type\s*=\s*["'](?:stop|discontinue)["']/
const LEFT_BAR = /<barline\b[^>]*location\s*=\s*["']left["'][^>]*>[\s\S]*?<\/barline>/

export function orphanRepeatStarts(partXml) {
  const ms = partXml.match(MEASURE_RE) ?? []
  const ins = []
  let depth = 0, lastEnd = -1
  const endingNo = (m) => { const t = END_START.exec(m)?.[0]; return t ? (/number\s*=\s*["']([^"']*)["']/.exec(t)?.[1] ?? '').trim() : null }
  for (let i = 0; i < ms.length; i++) {
    const m = ms[i]
    if (FWD.test(m)) depth++
    if (BACK.test(m)) {
      if (depth > 0) depth--
      else if (lastEnd >= 0) {
        let k = lastEnd + 1
        const no = k < ms.length ? endingNo(ms[k]) : null
        if (no && !/^1(\D|$)/.test(no)) { // 앞 반복의 2번(이후) 괄호 → 괄호가 끝난 다음 마디부터
          let j = k
          while (j < i && !END_STOP.test(ms[j])) j++
          if (j < i) k = j + 1
        }
        if (k <= i && !FWD.test(ms[k])) ins.push(k)
      }
      lastEnd = i
    }
  }
  return { ins, measures: ms.length }
}

function addForward(measure) {
  if (FWD.test(measure) || /\/>$/.test(measure) && !/<\/measure>$/.test(measure)) return measure
  const left = LEFT_BAR.exec(measure)
  if (left) {
    let b = left[0]
    if (!/<bar-style>/.test(b)) b = b.replace(/(<barline\b[^>]*>)/, '$1<bar-style>heavy-light</bar-style>')
    b = b.replace(/<\/barline>$/, '<repeat direction="forward"/></barline>')
    return measure.slice(0, left.index) + b + measure.slice(left.index + left[0].length)
  }
  return measure.replace(/^(<measure(?=[\s>])[^>]*>)/, '$1<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>')
}

/** 시작 반복표 없는 끝 반복표에 시작 반복표를 넣은 MusicXML과 넣은 마디 번호(0부터)를 돌려줌. 손댈 것이 없으면 원본 그대로 */
export function fixOrphanRepeats(xml) {
  if (!BACK.test(xml)) return { xml, added: [] }
  const parts = xml.match(PART_RE) ?? []
  if (!parts.length) return { xml, added: [] }
  const { ins, measures } = orphanRepeatStarts(parts[0])
  if (!ins.length) return { xml, added: [] }
  const want = new Set(ins)
  const out = xml.replace(PART_RE, (part) => {
    // 파트마다 마디 수가 같을 때만(다르면 그 파트는 그대로 — 반복은 첫 파트의 기호로 정해짐)
    if ((part.match(MEASURE_RE) ?? []).length !== measures) return part
    let i = -1
    return part.replace(MEASURE_RE, (m) => (want.has(++i) ? addForward(m) : m))
  })
  return { xml: out, added: ins }
}

/** 훑어보기용(읽기만): 첫 파트의 마디 수 · 끝/시작 반복표 수 · 넣어야 할 시작 반복표 */
export function repeatInfo(xml) {
  const part = (xml.match(PART_RE) ?? [])[0]
  if (!part) return { error: '파트 없음' }
  const { ins, measures } = orphanRepeatStarts(part)
  const count = (re) => (part.match(new RegExp(re.source, 'g')) ?? []).length
  return { m: measures, back: count(BACK), fwd: count(FWD), add: ins.length, at: ins.slice(0, 40) }
}

// ── MIDI 길이(초) ── 빠르기 바뀜을 따라가며 잼. sec = 파일 끝(마지막 쉼표까지), noteSec = 마지막 음이 끝나는 때, notes = 음 수, chans = 음이 있는 채널 수
export function midiSeconds(m) {
  if (!m || m.length < 22 || m.toString('latin1', 0, 4) !== 'MThd') return null
  const ntr = m.readUInt16BE(10), div = m.readUInt16BE(12)
  if (div & 0x8000 || !div) return null // SMPTE 단위는 안 씀
  let p = 8 + m.readUInt32BE(4)
  const tempos = [] // [틱, 4분음표 길이(마이크로초)]
  let endTick = 0, noteTick = 0, notes = 0
  const chans = new Set()
  for (let t = 0; t < ntr && p + 8 <= m.length; t++) {
    if (m.toString('latin1', p, p + 4) !== 'MTrk') break
    const len = m.readUInt32BE(p + 4)
    let q = p + 8
    const end = Math.min(m.length, q + len)
    let rs = 0, tick = 0
    const vlq = () => { let v = 0, b; do { b = m[q++]; v = v * 128 + (b & 127) } while ((b & 128) && q < end); return v }
    while (q < end) {
      tick += vlq()
      let st = m[q]
      if (st & 128) { q++; if (st < 0xf0) rs = st } else st = rs
      if (st === 0xff) { const ty = m[q++]; const l = vlq(); if (ty === 0x51 && l === 3) tempos.push([tick, (m[q] << 16) | (m[q + 1] << 8) | m[q + 2]]); q += l }
      else if (st === 0xf0 || st === 0xf7) { const l = vlq(); q += l }
      else if (st < 0x80) break
      else {
        const hi = st & 0xf0
        if (hi === 0xc0 || hi === 0xd0) q += 1
        else {
          if (hi === 0x90 && m[q + 1] > 0) { notes++; chans.add(st & 15) }
          if (hi === 0x80 || hi === 0x90) { if (tick > noteTick) noteTick = tick }
          q += 2
        }
      }
    }
    if (tick > endTick) endTick = tick
    p = end
  }
  tempos.sort((a, b) => a[0] - b[0])
  const toSec = (tk) => {
    let s = 0, at = 0, us = 500000
    for (const [tt, u] of tempos) {
      if (tt >= tk) break
      s += ((tt - at) * us) / div / 1e6; at = tt; us = u
    }
    return s + ((tk - at) * us) / div / 1e6
  }
  return { sec: toSec(endTick), noteSec: toSec(noteTick), notes, chans: chans.size }
}

// 새 렌더러가 쓰는 메모리 어림(MB): 곡 전체를 메모리에 올려 만드는 방식이라 길이에 비례.
// 잰 값(2026-12-15, 피아노 1대): 2분 344MB · 6분 808MB → 기본 110MB + 1분에 116MB. 밴드 곡(악기 7, 4분 19초) 1,538MB → 악기가 하나 늘 때마다 1분에 약 37MB 더
export function renderNeedMb(seconds, instruments = 1) {
  return Math.round(110 + (seconds / 60) * (116 + 37 * Math.max(0, instruments - 1)))
}
