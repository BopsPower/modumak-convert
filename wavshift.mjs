// 두 WAV(16비트 PCM)가 같은 자리에서 시작하는지 확인 — MP3를 다시 만들 때 박자가 밀리지 않았는지 (2026-12-14)
// (대표 12/14 "지금 일어나는 문제에 대해서 다시 고찰해보고 너가 해결책을 찾아봐" → 기존 VBR MP3를 CBR로 바꾸는 일괄 작업의 안전장치)
// - a = 원래 MP3를 푼 것, b = 새로 만든 MP3를 푼 것. 곡의 15%·50%·85% 자리(조용하면 30%·70%도)에서 ±46ms 안으로 밀어 보며 가장 잘 겹치는 자리를 찾음
// - 돌려주는 값: { ok: true|false|null, lag(샘플, b가 a보다 늦으면 +), q(겹침 0~1), why }
//   ok = null → 소리가 거의 없어 확인 못 함(부르는 쪽에서 정함)
import { promises as fs } from 'node:fs'

async function wavInfo(fh) {
  const head = Buffer.alloc(65536)
  const { bytesRead } = await fh.read(head, 0, head.length, 0)
  if (bytesRead < 44 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') throw new Error('WAV 아님')
  let off = 12, ch = 0, rate = 0, bits = 0, dataOff = -1, dataLen = 0
  while (off + 8 <= bytesRead) {
    const id = head.toString('latin1', off, off + 4), len = head.readUInt32LE(off + 4)
    if (id === 'fmt ') { ch = head.readUInt16LE(off + 10); rate = head.readUInt32LE(off + 12); bits = head.readUInt16LE(off + 22) }
    else if (id === 'data') { dataOff = off + 8; dataLen = len; break }
    off += 8 + len + (len & 1)
  }
  if (dataOff < 0 || !ch || bits !== 16) throw new Error('WAV 형식을 못 읽음')
  const size = (await fh.stat()).size
  const bytes = Math.min(dataLen || size - dataOff, size - dataOff) // 길이를 모르는 채로 쓴 파일(0·0xFFFFFFFF)도
  return { ch, rate, dataOff, frames: Math.floor(bytes / (2 * ch)) }
}

// from 프레임부터 n 프레임을 모노(두 채널 합)로
async function readMono(fh, info, from, n) {
  const buf = Buffer.alloc(n * 2 * info.ch)
  const { bytesRead } = await fh.read(buf, 0, buf.length, info.dataOff + from * 2 * info.ch)
  const got = Math.floor(bytesRead / (2 * info.ch)), out = new Float32Array(n)
  for (let i = 0; i < got; i++) { let s = 0; for (let c = 0; c < info.ch; c++) s += buf.readInt16LE((i * info.ch + c) * 2); out[i] = s }
  return out
}

export async function wavShift(fileA, fileB, { win = 16384, maxLag = 2048, tolerate = 44 } = {}) {
  const fa = await fs.open(fileA, 'r'), fb = await fs.open(fileB, 'r')
  try {
    const A = await wavInfo(fa), B = await wavInfo(fb)
    if (A.rate !== B.rate) return { ok: false, why: `샘플 속도 다름 ${A.rate}/${B.rate}` }
    if (Math.abs(A.frames - B.frames) > A.rate * 0.2) return { ok: false, why: `길이 다름 ${(A.frames / A.rate).toFixed(2)}초/${(B.frames / B.rate).toFixed(2)}초` }
    const frames = Math.min(A.frames, B.frames)
    if (frames < win + 2 * maxLag + 1000) return { ok: null, why: '너무 짧음' }
    const found = []
    for (const f of [0.15, 0.5, 0.85, 0.3, 0.7]) {
      if (found.length >= 3) break
      const p = Math.max(maxLag, Math.min(frames - win - maxLag, Math.floor(frames * f)))
      const x = await readMono(fa, A, p, win), y = await readMono(fb, B, p - maxLag, win + 2 * maxLag)
      let ex = 0
      for (let i = 0; i < win; i += 2) ex += x[i] * x[i]
      if (ex / (win / 2) < 400) continue // 거의 무음(16비트 기준 약 -60dB)
      let best = -2, lag = 0
      for (let l = -maxLag; l <= maxLag; l++) {
        let s = 0, ey = 0
        const o = l + maxLag
        for (let i = 0; i < win; i += 2) { const v = y[o + i]; s += x[i] * v; ey += v * v }
        const q = s / Math.sqrt(ex * ey + 1e-9)
        if (q > best) { best = q; lag = l }
      }
      if (best > 0.6) found.push({ lag, q: best })
    }
    if (!found.length) return { ok: null, why: '소리가 거의 없어 확인 못 함' }
    const worst = found.reduce((m, r) => (Math.abs(r.lag) > Math.abs(m.lag) ? r : m))
    return { ok: Math.abs(worst.lag) <= tolerate, lag: worst.lag, q: Math.min(...found.map((r) => r.q)), n: found.length, why: Math.abs(worst.lag) <= tolerate ? '' : `${worst.lag}샘플(${(worst.lag / A.rate * 1000).toFixed(1)}ms) 밀림` }
  } finally { await fa.close(); await fb.close() }
}

// MP3 종류: LAME이 붙이는 머리표 — 'Info' = 고정 비트레이트(CBR), 'Xing'·'VBRI' = 가변(VBR), 없으면 '?'
export function mp3Kind(buf) {
  let off = 0
  if (buf.length > 10 && buf.toString('latin1', 0, 3) === 'ID3') off = 10 + ((buf[6] & 0x7f) << 21 | (buf[7] & 0x7f) << 14 | (buf[8] & 0x7f) << 7 | (buf[9] & 0x7f))
  const head = buf.subarray(off, off + 4096).toString('latin1')
  if (head.includes('Info')) return 'cbr'
  if (head.includes('Xing') || head.includes('VBRI')) return 'vbr'
  return '?'
}
