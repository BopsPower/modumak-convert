// 새 소리(scores.snd = 'modu1') 악보의 파일을 구글 저장소(버킷)로 복사 — 대표 12/26 "모두플레이(학원)로 악보 소리를 클라우드끼리 옮기려고 해. 내가 허락한 일이야"
// - DB·보관함의 원래 파일은 읽기만 함(쓰는 코드가 없음). 넣는 것: <악보 id>/score.mp3 · measures.json · stems/*.mp3
// - 켜기: VM 커스텀 메타데이터 copyout = 버킷 이름 (먼저 넣을 악보: copyout-first = id 앞 8자를 쉼표로, copyout-only-first = 1이면 그것만). 없으면 아무 일도 안 함
// - 30초마다 메타데이터를 다시 봄 → 서버를 끄지 않고 '먼저 넣을 것만' → '나머지'로 이어 갈 수 있음. 값이 바뀔 때마다 한 번씩 돎
// - copyout-scores = 1이면 소리를 다 확인한 뒤 악보 원본도 넣음: <악보 id>/score.musicxml.gz (압축만, 풀면 우리 파일과 바이트까지 같음 — 대표 12/26 "똑같이 전사하려고 하는데")
//   + scores.csv(악보마다 원본의 md5·크기·마디 수·파트 수 — 받는 쪽이 견줘 보게)
// - copyout-force = 1이면 copyout-first에 적은 악보만, 크기가 같아도 새로 덮어씀(대표 12/28 "그래 넣고 알리는 글 줘" — 사이트에서 고친 악보·소리를 다시 넣을 때.
//   소리를 다시 만들어도 길이가 같으면 파일 크기까지 같아서, 크기만 보면 옛 파일이 그대로 남음). 옛 판에만 있던 악기 소리는 지우지 않고 '남은 옛 stems'로 알림
// - 이미 들어간 파일(크기 같음)은 건너뜀 → 다시 켜도 이어서. 진행은 직렬 포트 1에 'copyout' 줄로 남음
import { createClient } from '@supabase/supabase-js'
import { createHash } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import WebSocket from 'ws'

const META = 'http://metadata.google.internal/computeMetadata/v1/instance'
const meta = async (p) => { const r = await fetch(`${META}/${p}`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5000) }); return r.ok ? (await r.text()).trim() : '' }
const say = async (...a) => { const s = `copyout ${new Date().toISOString()} ${a.join(' ')}`; console.log(s); await appendFile('/dev/ttyS0', s + '\r\n').catch(() => {}) }
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const PAR = 6
// 버킷 안 이름은 이 꼴만(다른 파일이 섞이지 않게)
const NAME = /^[0-9a-f-]{36}\/(score\.mp3|measures\.json|stems\/[a-z]+\.mp3)$/

const XNAME = /^[0-9a-f-]{36}\/score\.(musicxml|xml|mxl|mscz|gp|gp3|gp4|gp5|gpx)\.gz$/
const gz = promisify(gzip)

let bucket = '', first = [], onlyFirst = false, withScores = false, force = false
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false }, realtime: { transport: WebSocket } })

let tok = '', tokEnd = 0
async function token() {
  if (Date.now() < tokEnd) return tok
  const t = JSON.parse(await meta('service-accounts/default/token'))
  tok = t.access_token; tokEnd = Date.now() + Math.max(30, t.expires_in - 120) * 1000
  return tok
}
async function gcs(url, init = {}) { return fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(300000) }) }
async function retry(what, f) {
  for (let i = 1; ; i++) {
    try { return await f() } catch (e) { if (i >= 5 || e.fatal) throw new Error(`${what}: ${e.message}`); await sleep(1000 * 2 ** i) }
  }
}
// 버킷에 이미 있는 것: 이름 → 크기
async function listBucket() {
  const have = new Map()
  for (let page = ''; ;) {
    const j = await retry('버킷 목록', async () => {
      const r = await gcs(`https://storage.googleapis.com/storage/v1/b/${bucket}/o?maxResults=1000&fields=nextPageToken,items(name,size)${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`)
      if (!r.ok) throw Object.assign(new Error(`${r.status}`), { fatal: r.status === 401 || r.status === 403 || r.status === 404 })
      return r.json()
    })
    for (const o of j.items ?? []) have.set(o.name, Number(o.size))
    if (!j.nextPageToken) return have
    page = j.nextPageToken
  }
}
async function scoresList() {
  const rows = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('scores').select('id, mp3_path, measures_path, stems').eq('snd', 'modu1').not('mp3_path', 'is', null).order('id').range(from, from + 999)
    if (error) throw new Error('악보 목록: ' + error.message)
    rows.push(...data)
    if (data.length < 1000) break
  }
  const at = (id) => { const i = first.indexOf(id.slice(0, 8)); return i < 0 ? 1e9 : i }
  rows.sort((a, b) => at(a.id) - at(b.id))
  return onlyFirst ? rows.filter((r) => at(r.id) < 1e9) : rows
}

let files = 0, bytes = 0, skipped = 0, same = 0
let bad = [], ss = []
async function put(have, name, src, size, type) {
  if (!NAME.test(name)) throw new Error('이름이 이상함 ' + name)
  if (!force && size != null && have.get(name) === size) { skipped++; return }
  await retry(name, async () => {
    const { data, error } = await sb.storage.from('scores').download(src)
    if (error) throw new Error('읽기 ' + (error.message || error.name))
    const buf = Buffer.from(await data.arrayBuffer())
    if (!buf.length) throw new Error('빈 파일')
    if (type === 'audio/mpeg' && !(buf[0] === 0xff || buf.toString('latin1', 0, 3) === 'ID3')) throw new Error('MP3가 아님')
    const js = type === 'application/json' ? JSON.parse(buf.toString('utf8')) : null
    const r = await gcs(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&fields=size,md5Hash&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': type }, body: buf })
    if (!r.ok) throw Object.assign(new Error('쓰기 ' + r.status), { fatal: r.status === 403 })
    const o = await r.json()
    if (o.md5Hash !== createHash('md5').update(buf).digest('base64')) throw new Error('내용이 다름')
    files++; bytes += buf.length
    if (force && have.get(name) === buf.length) same++
    if (js?.order === 'ss') ss.push(name.slice(0, 8))
  })
}
async function one(have, s) {
  const dir = s.mp3_path.slice(0, s.mp3_path.lastIndexOf('/'))
  const ls = async (d) => retry('폴더 ' + d, async () => { const { data, error } = await sb.storage.from('scores').list(d, { limit: 100 }); if (error) throw new Error(error.message); return new Map((data ?? []).filter((x) => x.metadata).map((x) => [x.name, x.metadata.size])) })
  const top = await ls(dir)
  await put(have, `${s.id}/score.mp3`, s.mp3_path, top.get(s.mp3_path.slice(dir.length + 1)), 'audio/mpeg')
  if (s.measures_path) {
    const m = s.measures_path.slice(s.measures_path.lastIndexOf('/') + 1), md = s.measures_path.slice(0, s.measures_path.lastIndexOf('/'))
    await put(have, `${s.id}/measures.json`, s.measures_path, md === dir ? top.get(m) : null, 'application/json')
  } else bad.push(`${s.id} measures.json 없음`)
  const st = new Set()
  if (s.stems?.length) for (const [n, size] of await ls(`${dir}/stems`)) if (/^[a-z]+\.mp3$/.test(n) && n !== 'score.mp3') { await put(have, `${s.id}/stems/${n}`, `${dir}/stems/${n}`, size, 'audio/mpeg'); st.add(n) }
  if (force) for (const n of have.keys()) if (n.startsWith(`${s.id}/stems/`) && !st.has(n.slice(43))) bad.push(`남은 옛 stems ${n}`)
}

// ── 악보 원본 ──
const md5 = (b, enc) => createHash('md5').update(b).digest(enc)
async function upload(name, buf, contentType, metadata) {
  const b = 'copyout' + Math.random().toString(36).slice(2)
  const head = Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, contentType, metadata })}\r\n--${b}\r\nContent-Type: ${contentType}\r\n\r\n`)
  const r = await gcs(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=multipart&fields=size,md5Hash`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body: Buffer.concat([head, buf, Buffer.from(`\r\n--${b}--`)]) })
  if (!r.ok) throw Object.assign(new Error('쓰기 ' + r.status), { fatal: r.status === 403 })
  if ((await r.json()).md5Hash !== md5(buf, 'base64')) throw new Error('내용이 다름')
}
async function listScoresIn() {
  const have = new Map()
  for (let page = ''; ;) {
    const j = await retry('악보 목록(버킷)', async () => {
      const r = await gcs(`https://storage.googleapis.com/storage/v1/b/${bucket}/o?maxResults=1000&matchGlob=${encodeURIComponent('*/score.*.gz')}&fields=nextPageToken,items(name,size,metadata)${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`)
      if (!r.ok) throw new Error(`${r.status}`)
      return r.json()
    })
    for (const o of j.items ?? []) if (XNAME.test(o.name)) have.set(o.name.slice(0, 36), { name: o.name, gz: Number(o.size), ...(o.metadata ?? {}) })
    if (!j.nextPageToken) return have
    page = j.nextPageToken
  }
}
async function runScores() {
  files = 0; bytes = 0; skipped = 0; bad = []
  const rows = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('scores').select('id, slice_hash, parent_id, part, file_path').eq('snd', 'modu1').not('mp3_path', 'is', null).order('id').range(from, from + 999)
    if (error) throw new Error('악보 목록: ' + error.message)
    rows.push(...data)
    if (data.length < 1000) break
  }
  const todo = onlyFirst ? rows.filter((r) => first.includes(r.id.slice(0, 8))) : rows
  const have = await listScoresIn()
  await say('악보 시작', bucket, '악보', todo.length, '이미 있는 악보', have.size)
  let i = 0, done = 0, stop = false
  await Promise.all(Array.from({ length: PAR }, async () => {
    while (i < todo.length && !stop) {
      const s = todo[i++]
      try {
        const ext = s.file_path?.match(/\.(musicxml|xml|mxl|mscz|gp|gp3|gp4|gp5|gpx)$/i)?.[1]?.toLowerCase()
        if (!ext) throw new Error('악보 파일 없음')
        const name = `${s.id}/score.${ext}.gz`
        if (!XNAME.test(name)) throw new Error('이름이 이상함 ' + name)
        if (!force && have.get(s.id)?.md5) skipped++
        else await retry(name, async () => {
          const { data, error } = await sb.storage.from('scores').download(s.file_path)
          if (error) throw new Error('읽기 ' + (error.message || error.name))
          const buf = Buffer.from(await data.arrayBuffer())
          if (!buf.length) throw new Error('빈 파일')
          const x = /xml$/.test(ext) ? buf.toString('utf8') : ''
          const one = x ? x.slice(x.search(/<part[\s>]/), x.indexOf('</part>')) : ''
          const z = await gz(buf, { level: 9 })
          await upload(name, z, 'application/gzip', { md5: md5(buf, 'hex'), bytes: String(buf.length), bars: String((one.match(/<measure[\s>]/g) ?? []).length), parts: String((x.match(/<score-part\s/g) ?? []).length) })
          files++; bytes += z.length
        })
      } catch (e) { bad.push(`${s.id} ${e.message}`); if (/쓰기 403/.test(e.message)) stop = true }
      if (++done % 1000 === 0) await say('악보 진행', `${done}/${todo.length}`, '파일', files, `${(bytes / 1e6).toFixed(0)}MB(압축)`, '건너뜀', skipped, '문제', bad.length)
    }
  }))
  const end = await listScoresIn()
  const q = (v) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t }
  const csv = ['사운드슬라이스 번호,악보 id,원본 악보 id,나눈 악기,파일,원본 크기,원본 md5,마디 수,파트 수', ...rows.filter((r) => end.has(r.id)).map((r) => { const m = end.get(r.id); return [r.slice_hash, r.id, r.parent_id, r.part, m.name, m.bytes, m.md5, m.bars, m.parts].map(q).join(',') })].join('\r\n') + '\r\n'
  if (!stop) await retry('scores.csv', () => upload('scores.csv', Buffer.from('\ufeff' + csv), 'text/csv; charset=utf-8', {}))
  if (force) await say('새로 넣은 악보', files, '/', todo.length)
  await say(stop ? '악보 멈춤(쓰기 권한 없음)' : '악보 끝', '악보', end.size, '압축 용량', [...end.values()].reduce((a, b) => a + b.gz, 0), '원본 용량', [...end.values()].reduce((a, b) => a + Number(b.bytes || 0), 0), '문제', bad.length)
  for (const b of bad.slice(0, 60)) await say('악보 문제', b)
}

async function runOnce() {
  files = 0; bytes = 0; skipped = 0; same = 0; bad = []; ss = []
  try {
    const [have, rows] = [await listBucket(), await scoresList()]
    await say('시작', bucket, '악보', rows.length, '이미 있는 파일', have.size, force ? '덮어쓰기' : '')
    if (force) for (const f of first) if (!rows.some((r) => r.id.startsWith(f))) bad.push(`목록에 없음 ${f}`)
    let i = 0, done = 0, stop = false
    await Promise.all(Array.from({ length: PAR }, async () => {
      while (i < rows.length && !stop) {
        const s = rows[i++]
        try { await one(have, s) } catch (e) { bad.push(`${s.id} ${e.message}`); if (/쓰기 403/.test(e.message)) stop = true }
        if (++done === first.length || done % 250 === 0) await say('진행', `${done}/${rows.length}`, '파일', files, `${(bytes / 1e9).toFixed(2)}GB`, '건너뜀', skipped, '문제', bad.length)
      }
    }))
    const end = await listBucket()
    const k = (re) => [...end.keys()].filter((n) => re.test(n)).length
    if (force) await say('새로 넣은 파일', files, `${(bytes / 1e9).toFixed(2)}GB`, '그중 크기가 옛것과 같던 것', same)
    if (force) for (let k = 0; k < ss.length; k += 30) await say('order ss', ss.length, ss.slice(k, k + 30).join(' '))
    await say(stop ? '멈춤(쓰기 권한 없음)' : '끝', '악보', k(/\/score\.mp3$/), 'measures', k(/\/measures\.json$/), 'stems', k(/\/stems\//), '전체 파일', end.size, '용량', [...end.values()].reduce((a, b) => a + b, 0), '문제', bad.length)
    for (const b of bad.slice(0, 60)) await say('문제', b)
  } catch (e) { await say('실패', e.message) }
}

for (let last = ''; ;) {
  try {
    bucket = await meta('attributes/copyout')
    first = (await meta('attributes/copyout-first')).split(',').map((x) => x.trim()).filter((x) => /^[0-9a-f]{8}$/.test(x))
    onlyFirst = (await meta('attributes/copyout-only-first')) === '1'
    withScores = (await meta('attributes/copyout-scores')) === '1'
    force = (await meta('attributes/copyout-force')) === '1' && first.length > 0
    if (force) onlyFirst = true // 덮어쓰기는 적어 둔 악보만
    const key = [bucket, first, onlyFirst, withScores, force].join('|')
    if (/^[a-z0-9][a-z0-9-]{2,62}$/.test(bucket) && key !== last) { last = key; await runOnce(); if (withScores) await runScores().catch((e) => say('악보 실패', e.message)) }
  } catch { /* 메타데이터를 못 읽으면 다음에 다시 */ }
  if (process.env.COPYOUT_ONCE) process.exit(0)
  await sleep(30000)
}
