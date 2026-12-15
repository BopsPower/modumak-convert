// 시험: node test-scorefix.mjs  (서버를 켜지 않음)
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { fixOrphanRepeats, orphanRepeatStarts, midiSeconds, renderNeedMb } from './scorefix.mjs'

const note = '<note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>'
const bar = (o = {}) => `<measure number="${o.n ?? 1}">${o.print ? '<print new-system="yes"/>' : ''}${o.left ?? ''}${o.fwd ? '<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>' : ''}${note}${o.right ?? ''}${o.back ? `<barline location="right"><bar-style>light-heavy</bar-style>${o.endStop ?? ''}<repeat direction="backward"${o.times ? ` times="${o.times}"` : ''}/></barline>` : ''}</measure>`
const score = (rows, parts = 1) => `<?xml version="1.0"?><score-partwise><part-list>${Array.from({ length: parts }, (_, p) => `<score-part id="P${p + 1}"><part-name>Piano</part-name></score-part>`).join('')}</part-list>${Array.from({ length: parts }, (_, p) => `<part id="P${p + 1}">${rows.map((r, i) => bar({ ...r, n: i + 1 })).join('')}</part>`).join('')}</score-partwise>`
const rows = (n, f) => Array.from({ length: n }, (_, i) => f(i) ?? {})
const fwds = (xml) => { const part = xml.match(/<part(?=[\s>])[^>]*>[\s\S]*?<\/part>/)[0]; const ms = part.match(/<measure(?=[\s>])[^>]*?(?:\/>|>[\s\S]*?<\/measure>)/g); return ms.map((m, i) => (/direction="forward"/.test(m) ? i : -1)).filter((i) => i >= 0) }

// 1) 하농 39번 꼴: 끝 반복표만(6, 16, 26번째 마디), 시작 반복표 없음
let x = score(rows(30, (i) => ({ back: i === 6 || i === 16 || i === 26 })))
let r = fixOrphanRepeats(x)
assert.deepEqual(r.added, [7, 17])
assert.deepEqual(fwds(r.xml), [7, 17])
assert.equal((r.xml.match(/direction="backward"/g) ?? []).length, 3)

// 2) 맨 앞에만 시작 반복표: |: A :| B :|
x = score(rows(8, (i) => ({ fwd: i === 0, back: i === 3 || i === 7 })))
r = fixOrphanRepeats(x)
assert.deepEqual(r.added, [4])
assert.deepEqual(fwds(r.xml), [0, 4])

// 3) 짝이 다 맞는 악보는 그대로
x = score(rows(8, (i) => ({ fwd: i === 0 || i === 4, back: i === 3 || i === 7 })))
r = fixOrphanRepeats(x)
assert.deepEqual(r.added, []); assert.equal(r.xml, x)

// 4) 겹쳐 적은 반복(닫히지 않은 시작 반복표가 앞에 있음)은 그대로
x = score(rows(8, (i) => ({ fwd: i === 0 || i === 2, back: i === 3 || i === 5 })))
assert.deepEqual(fixOrphanRepeats(x).added, [])

// 5) 끝 반복표가 하나뿐이면 그대로(곡 처음으로)
x = score(rows(8, (i) => ({ back: i === 3 })))
assert.deepEqual(fixOrphanRepeats(x).added, [])

// 6) 1번·2번 괄호 뒤의 다음 반복: 2번 괄호가 끝난 다음 마디부터
const e1 = '<barline location="left"><ending number="1" type="start"/></barline>'
const e2 = '<barline location="left"><ending number="2" type="start"/></barline>'
const e2stop = '<barline location="right"><ending number="2" type="discontinue"/></barline>'
x = score(rows(8, (i) => (i === 2 ? { left: e1, back: true, endStop: '<ending number="1" type="stop"/>' } : i === 3 ? { left: e2, right: e2stop } : i === 6 ? { back: true } : {})))
r = fixOrphanRepeats(x)
assert.deepEqual(r.added, [4])

// 7) 넣을 마디에 왼쪽 세로줄(괄호 시작)이 이미 있으면 그 안에 넣음 · 줄 바꿈(print)이 있어도 됨
x = score(rows(8, (i) => (i === 1 ? { back: true } : i === 2 ? { left: e1, print: true } : i === 5 ? { back: true } : {})))
r = fixOrphanRepeats(x)
assert.deepEqual(r.added, [2])
assert.match(r.xml, /<barline location="left"><bar-style>heavy-light<\/bar-style><ending number="1" type="start"\/><repeat direction="forward"\/><\/barline>/)
assert.equal((r.xml.match(/<barline location="left"/g) ?? []).length, 1)

// 8) 파트가 둘이면 둘 다
x = score(rows(12, (i) => ({ back: i === 3 || i === 7 || i === 11 })), 2)
r = fixOrphanRepeats(x)
assert.deepEqual(r.added, [4, 8])
assert.equal((r.xml.match(/direction="forward"/g) ?? []).length, 4)
assert.equal((r.xml.match(/<part-name>/g) ?? []).length, 2) // part-list는 안 건드림

// 9) 반복 횟수(times)는 그대로, 이미 고친 것을 다시 넣어도 더 안 바뀜
x = score(rows(12, (i) => ({ back: i === 3 || i === 7, times: 4 })))
r = fixOrphanRepeats(x)
assert.equal((r.xml.match(/times="4"/g) ?? []).length, 2)
assert.deepEqual(fixOrphanRepeats(r.xml).added, [])
assert.equal(fixOrphanRepeats(r.xml).xml, r.xml)

// 10) 반복이 없는 악보 · 파트가 없는 글
assert.equal(fixOrphanRepeats(score(rows(4, () => ({})))).xml, score(rows(4, () => ({}))))
assert.deepEqual(fixOrphanRepeats('<x/>').added, [])

// MIDI 길이
for (const [f, sec, noteSec] of [['p2.mid', 120, 119.99], ['p2rest.mid', 180, 119.99], ['p6.mid', 360, 359.99]]) {
  const p = `/home/claude/work/rtest/${f}`
  if (!fs.existsSync(p)) continue
  const v = midiSeconds(fs.readFileSync(p))
  assert.ok(Math.abs(v.sec - sec) < 0.02, `${f} sec ${v.sec}`)
  assert.ok(Math.abs(v.noteSec - noteSec) < 0.02, `${f} noteSec ${v.noteSec}`)
  assert.equal(v.chans, 1)
}
assert.equal(midiSeconds(Buffer.from('nope')), null)
assert.equal(renderNeedMb(120), 342); assert.equal(renderNeedMb(360), 806)
console.log('scorefix 시험 통과')

// 훑어보기 정보
{
  const { repeatInfo } = await import('./scorefix.mjs')
  const x1 = score(rows(30, (i) => ({ back: i === 6 || i === 16 || i === 26 })))
  assert.deepEqual(repeatInfo(x1), { m: 30, back: 3, fwd: 0, add: 2, at: [7, 17] })
  assert.deepEqual(repeatInfo(fixOrphanRepeats(x1).xml), { m: 30, back: 3, fwd: 2, add: 0, at: [] })
  assert.deepEqual(repeatInfo('<x/>'), { error: '파트 없음' })
  console.log('repeatInfo 시험 통과')
}
