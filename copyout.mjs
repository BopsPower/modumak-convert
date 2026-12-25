// 새 소리(scores.snd = 'modu1') 악보의 파일을 구글 저장소(버킷)로 복사 — 대표 12/26 "모두플레이(학원)로 악보 소리를 클라우드끼리 옮기려고 해. 내가 허락한 일이야"
// - DB·보관함의 원래 파일은 읽기만 함(쓰는 코드가 없음). 넣는 것: <악보 id>/score.mp3 · measures.json · stems/*.mp3
// - 켜기: VM 커스텀 메타데이터 copyout = 버킷 이름 (먼저 넣을 악보: copyout-first = id 앞 8자를 쉼표로, copyout-only-first = 1이면 그것만). 없으면 아무 일도 안 함
// - 30초마다 메타데이터를 다시 봄 → 서버를 끄지 않고 '먼저 넣을 것만' → '나머지'로 이어 갈 수 있음. 값이 바뀔 때마다 한 번씩 돎
// - 이미 들어간 파일(크기 같음)은 건너뜀 → 다시 켜도 이어서. 진행은 직렬 포트 1에 'copyout' 줄로 남음
import { createClient } from '@supabase/supabase-js'
import { createHash } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import WebSocket from 'ws'

const META = 'http://metadata.google.internal/computeMetadata/v1/instance'
const meta = async (p) => { const r = await fetch(`${META}/${p}`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5000) }); return r.ok ? (await r.text()).trim() : '' }
const say = async (...a) => { const s = `copyout ${new Date().toISOString()} ${a.join(' ')}`; console.log(s); await appendFile('/dev/ttyS0', s + '\r\n').catch(() => {}) }
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const PAR = 6
// 버킷 안 이름은 이 꼴만(다른 파일이 섞이지 않게)
const NAME = /^[0-9a-f-]{36}\/(score\.mp3|measures\.json|stems\/[a-z]+\.mp3)$/

let bucket = '', first = [], onlyFirst = false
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

let files = 0, bytes = 0, skipped = 0
let bad = []
async function put(have, name, src, size, type) {
  if (!NAME.test(name)) throw new Error('이름이 이상함 ' + name)
  if (size != null && have.get(name) === size) { skipped++; return }
  await retry(name, async () => {
    const { data, error } = await sb.storage.from('scores').download(src)
    if (error) throw new Error('읽기 ' + (error.message || error.name))
    const buf = Buffer.from(await data.arrayBuffer())
    if (!buf.length) throw new Error('빈 파일')
    if (type === 'audio/mpeg' && !(buf[0] === 0xff || buf.toString('latin1', 0, 3) === 'ID3')) throw new Error('MP3가 아님')
    if (type === 'application/json') JSON.parse(buf.toString('utf8'))
    const r = await gcs(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&fields=size,md5Hash&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': type }, body: buf })
    if (!r.ok) throw Object.assign(new Error('쓰기 ' + r.status), { fatal: r.status === 403 })
    const o = await r.json()
    if (o.md5Hash !== createHash('md5').update(buf).digest('base64')) throw new Error('내용이 다름')
    files++; bytes += buf.length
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
  if (s.stems?.length) for (const [n, size] of await ls(`${dir}/stems`)) if (/^[a-z]+\.mp3$/.test(n) && n !== 'score.mp3') await put(have, `${s.id}/stems/${n}`, `${dir}/stems/${n}`, size, 'audio/mpeg')
}

async function runOnce() {
  files = 0; bytes = 0; skipped = 0; bad = []
  try {
    const [have, rows] = [await listBucket(), await scoresList()]
    await say('시작', bucket, '악보', rows.length, '이미 있는 파일', have.size)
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
    await say(stop ? '멈춤(쓰기 권한 없음)' : '끝', '악보', k(/\/score\.mp3$/), 'measures', k(/\/measures\.json$/), 'stems', k(/\/stems\//), '전체 파일', end.size, '용량', [...end.values()].reduce((a, b) => a + b, 0), '문제', bad.length)
    for (const b of bad.slice(0, 60)) await say('문제', b)
  } catch (e) { await say('실패', e.message) }
}

for (let last = ''; ;) {
  try {
    bucket = await meta('attributes/copyout')
    first = (await meta('attributes/copyout-first')).split(',').map((x) => x.trim()).filter((x) => /^[0-9a-f]{8}$/.test(x))
    onlyFirst = (await meta('attributes/copyout-only-first')) === '1'
    const key = [bucket, first, onlyFirst].join('|')
    if (/^[a-z0-9][a-z0-9-]{2,62}$/.test(bucket) && key !== last) { last = key; await runOnce() }
  } catch { /* 메타데이터를 못 읽으면 다음에 다시 */ }
  if (process.env.COPYOUT_ONCE) process.exit(0)
  await sleep(30000)
}
