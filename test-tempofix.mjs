// 시험: node test-tempofix.mjs (서버를 켜지 않음)
import assert from 'node:assert/strict'
import { dropLoneEndings, fixTempo } from './tempofix.mjs'

const vlq = (x) => { const o = [x & 127]; while ((x = Math.floor(x / 128)) > 0) o.unshift((x & 127) | 128); return o }
const D = 480
const track = (ev) => { let l = 0; const b = []; for (const [a, x] of ev) { b.push(...vlq(a - l), ...x); l = a } b.push(0, 0xff, 0x2f, 0); return [0x4d, 0x54, 0x72, 0x6b, b.length >>> 24, (b.length >> 16) & 255, (b.length >> 8) & 255, b.length & 255, ...b] }
const tempo = (bpm) => { const u = Math.round(6e7 / bpm); return [0xff, 0x51, 3, u >> 16, (u >> 8) & 255, u & 255] }
const midi = (tempos, bars, per = 4) => {
  const n = []
  for (let k = 0; k < bars; k++) for (let q = 0; q < per; q++) { const a = (k * per + q) * D; n.push([a, [0x90, 60 + q, 80]], [a + D - 10, [0x80, 60 + q, 0]]) }
  return Uint8Array.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 1, D >> 8, D & 255, ...track([...tempos.map(([a, v]) => [a, tempo(v)]), ...n].sort((a, b) => a[0] - b[0]))]).buffer
}
const note = '<note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration></note>'
const bar = (i, extra = '') => `<measure number="${i + 1}">${i ? '' : '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'}${extra}${note.repeat(4)}</measure>`
const xml = (n, f = () => '') => `<score-partwise><part-list/><part id="P1">${Array.from({ length: n }, (_, i) => bar(i, f(i))).join('')}</part></score-partwise>`
const mj = (n, seq) => { const m = Array.from({ length: n }, (_, i) => ({ i, t: [] })); let t = 0; for (const [i, d] of seq) { m[i].t.push(t); t += d } return { measures: m } }

// 1) |: A(♩=120) B(♩=60) :| C — 되돌아간 뒤에도 소리가 ♩=60 그대로인 MIDI
const seq = [[0, 2], [1, 4], [0, 2], [1, 4], [2, 4]]
let r = fixTempo(midi([[0, 120], [4 * D, 60]], 5), mj(3, seq), xml(3))
assert.ok(r && r.now < 0.01 && Math.abs(r.was - 2) < 0.01)
// 2) 이미 맞는 MIDI는 손대지 않음
assert.equal(fixTempo(midi([[0, 120], [4 * D, 60], [8 * D, 120], [12 * D, 60]], 5), mj(3, seq), xml(3)), null)
// 3) 빠르기는 맞는데 마디 길이가 악보와 다르게 채워진 것(시각표가 5박, 소리도 5박)은 손대지 않음
assert.equal(fixTempo(midi([[0, 120]], 4, 5), mj(4, [[0, 2.5], [1, 2.5], [2, 2.5], [3, 2.5]]), xml(4)), null)
// 4) 1번 없는 2번 괄호는 빼고, 1번이 있으면 그대로
const lone = xml(4, (i) => (i === 0 || i === 2 ? '<barline location="left"><ending number="2" type="start"/></barline>' : ''))
assert.equal(dropLoneEndings(lone).joined, 2)
assert.ok(!dropLoneEndings(lone).xml.includes('<ending'))
const both = lone.replace('number="2"', 'number="1"')
assert.equal(dropLoneEndings(both).joined, 0)
console.log('ok')
