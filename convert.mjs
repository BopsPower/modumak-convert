// 모두의음악(modumak) 악보 변환 서버 — 모두플레이 변환 서버(BopsPower/moduplay converter, 2026-11-11 사본)에서 따로 관리
// - Supabase에서 convert_status = 'pending' 인 악보를 20초마다 확인
// - MuseScore 4로 PDF / PNG(페이지별) / MP3 / MusicXML 생성 → storage 'scores' 버킷에 업로드
// - 완료되면 scores 행을 갱신
// - 2026-11-12 소리 먼저(AUDIO_FIRST, 기본 켬): modumak 화면은 브라우저 SVG(Verovio)라 학생에게 필요한 건 소리(MP3)·마디 시각(measures.json)뿐
//   → 악보마다 소리·마디 시각만 먼저 만들어 'done', PDF·MIDI(관리자·유료 인쇄용)는 줄이 비었을 때. 쪽 그림(PNG)은 안 만듦
import { createClient } from '@supabase/supabase-js'
import WebSocket from 'ws'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { wavShift, mp3Kind } from './wavshift.mjs'

const run = promisify(execFile)
const SUPABASE_URL = process.env.SUPABASE_URL
const SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY
const MSCORE = process.env.MSCORE || '/opt/musescore/mscore'
const INTERVAL = Number(process.env.POLL_SECONDS || 20) * 1000
if (!SUPABASE_URL || !SERVICE_KEY) { console.error('SUPABASE_URL, SUPABASE_SERVICE_KEY 필요'); process.exit(1) }

const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false }, realtime: { transport: WebSocket } })
const log = (...a) => console.log(new Date().toISOString(), ...a)

// 라이브러리 경고(findlib/fallback 등)를 걷어내고 실제 메시지만 남김
const clean = (t) => String(t).split('\n').filter(l => l && !/findlib|fallback for library|^\/lib\/|^\/usr\/lib\//.test(l)).slice(-12).join('\n')

async function mscore(args, cwd, timeoutSec = 1500) {
  // 화면 없는 서버에서 MuseScore 실행 (xvfb-run으로 가상 화면). 페이지가 많으면 오래 걸리므로 기본 25분.
  const env = { ...process.env, HOME: cwd, XDG_RUNTIME_DIR: cwd }
  try {
    const { stdout, stderr } = await run('xvfb-run', ['-a', MSCORE, ...args], { cwd, env, timeout: timeoutSec * 1000, maxBuffer: 32 * 1024 * 1024 })
    await fs.writeFile('/tmp/last-mscore.log', stdout + stderr).catch(() => {})
    return stdout + stderr
  } catch (e) {
    const out = (e.stdout || '') + (e.stderr || '')
    await fs.writeFile('/tmp/last-mscore.log', out).catch(() => {})
    throw new Error(`MuseScore 종료코드 ${e.code ?? '?'}: ` + clean(out))
  }
}

// PNG 머리글에서 가로/세로 픽셀 읽기
async function pngSize(file) {
  const fh = await fs.open(file, 'r')
  try { const b = Buffer.alloc(24); await fh.read(b, 0, 24, 0); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } }
  finally { await fh.close() }
}

// MuseScore .mpos(XML) → 마디별 { page, x,y,w,h (페이지 비율 0~1), t: [시작초...] }
// mpos 좌표 단위는 MuseScore 내부 픽셀(MPOS_DPI). PNG는 PNG_DPI로 뽑았으므로 비율로 환산.
// 실측 보정: mpos 1단위 = 1/14400 인치 (하농 악보에서 오선 위치와 정확히 일치 확인)
const MPOS_DPI = Number(process.env.MPOS_DPI || 14400)
function parseMpos(xml, pngSizes) {
  const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w:-]+)="([^"]*)"/g)].map(m => [m[1], m[2]]))
  const els = [...xml.matchAll(/<element\s+([^>]*?)\/?>/g)].map(m => attrs(m[1]))
  const evs = [...xml.matchAll(/<event\s+([^>]*?)\/?>/g)].map(m => attrs(m[1]))
  const times = new Map()
  for (const e of evs) { const k = e.elid; if (!times.has(k)) times.set(k, []); times.get(k).push(Number(e.position) / 1000) }
  const pngDpi = Number(process.env.PNG_DPI || 150)
  const k = pngDpi / MPOS_DPI // mpos px → png px
  let maxX = 0, maxY = 0
  const measures = els.map((e, i) => {
    const page = Number(e.page || 0)
    const pg = pngSizes[page] || pngSizes[0] || { w: 1, h: 1 }
    const x = Number(e.x), y = Number(e.y), w = Number(e.sx), h = Number(e.sy)
    maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h)
    return { i, id: e.id, page, x: x * k / pg.w, y: y * k / pg.h, w: w * k / pg.w, h: h * k / pg.h, t: (times.get(e.id) || []).sort((a, b) => a - b) }
  })
  return { version: 1, pages: pngSizes, measures, raw: { maxX, maxY, count: els.length } }
}

const exists = (p) => fs.access(p).then(() => true, () => false)

async function upload(storagePath, localPath, contentType) {
  const data = await fs.readFile(localPath)
  const { error } = await sb.storage.from('scores').upload(storagePath, data, { contentType, upsert: true })
  if (error) throw new Error(`upload ${storagePath}: ${error.message}`)
}

const PNG_DPI = String(process.env.PNG_DPI || 150) // 150dpi: 화면용으로 충분
const isPage = (f) => /^page-\d+\.png$/.test(f)
const pageSort = (a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])

// 여러 형식을 MuseScore 한 번 실행으로 뽑음(작은 서버에서 실행 시간 절약).
// 한 번에 뽑기가 실패하거나 빠진 파일이 있으면 그 파일만 예전처럼 하나씩 다시 시도 → 최악이어도 예전 속도.
async function exportAll(inName, outs, work) {
  const errs = []
  const made = async (o) => o === 'page.png' ? (await fs.readdir(work)).some(isPage) : exists(path.join(work, o))
  try {
    await fs.writeFile(path.join(work, 'job.json'), JSON.stringify([{ in: inName, out: outs }]))
    await mscore(['-r', PNG_DPI, '-j', 'job.json'], work)
  } catch (e) { log('한 번에 내보내기 실패 → 하나씩 다시', e.message.split('\n')[0]) }
  for (const o of outs) {
    if (await made(o)) continue
    // mpos도 -r을 줘야 마디 위치 단위가 png와 맞음 (안 주면 8배 작은 단위로 나옴)
    try { await mscore([...(o.endsWith('.png') || o.endsWith('.mpos') ? ['-r', PNG_DPI] : []), '-o', o, inName], work) }
    catch (e) { errs.push(`${o}: ${e.message.split('\n')[0]}`) }
  }
  return errs
}

// 드럼인데 '타악기 음자리표 + 보통 음(pitch)'으로 적힌 파트(사운드슬라이스 등)는 MuseScore가 피아노로 연주함
// → 오선 자리를 GM 드럼 번호로 바꿔 <unpitched> + 드럼 악기(10번 채널)로 고침 (앱 sampler.ts 와 같은 표)
const DRUM_NAME = /drum|드럼|perc|kit|타악/i
const STAFF_DRUM = { 60: 36, 62: 44, 64: 36, 65: 36, 67: 41, 69: 43, 71: 45, 72: 38, 74: 45, 76: 48, 77: 51, 79: 42, 81: 49, 83: 49, 84: 49 }
const DRUM_LABEL = { 36: 'Bass Drum', 38: 'Snare', 41: 'Low Floor Tom', 42: 'Closed Hi-Hat', 43: 'High Floor Tom', 44: 'Pedal Hi-Hat', 45: 'Low Tom', 48: 'Hi-Mid Tom', 49: 'Crash Cymbal', 51: 'Ride Cymbal' }
const STEP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
function staffToDrum(n) {
  if (STAFF_DRUM[n]) return STAFF_DRUM[n]
  let best = 38, d = 99
  for (const k of Object.keys(STAFF_DRUM)) { const dd = Math.abs(Number(k) - n); if (dd < d) { d = dd; best = STAFF_DRUM[k] } }
  return best
}
function fixPitchedDrums(xml) {
  const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const plist = xml.match(/<part-list\b[^>]*>[\s\S]*?<\/part-list>/)?.[0]
  if (!plist) return xml
  let out = xml, newPlist = plist
  for (const m of plist.matchAll(/<score-part\b[^>]*\bid="([^"]+)"[^>]*>[\s\S]*?<\/score-part>/g)) {
    const [block, id] = m
    const name = [...block.matchAll(/<(?:part-name|instrument-name)[^>]*>([^<]*)</g)].map(x => x[1]).join(' ')
    if (!DRUM_NAME.test(name)) continue
    const bodyRe = new RegExp(`<part\\b[^>]*\\bid="${reEsc(id)}"[^>]*>[\\s\\S]*?<\\/part>`)
    const body = out.match(bodyRe)?.[0]
    if (!body || /<unpitched>/.test(body) || !/<pitch>/.test(body)) continue
    const used = new Set()
    const nb = body.replace(/<note\b[^>]*>[\s\S]*?<\/note>/g, (note) => {
      const pm = note.match(/<pitch>\s*<step>([A-G])<\/step>\s*(?:<alter>(-?\d+(?:\.\d+)?)<\/alter>\s*)?<octave>(-?\d+)<\/octave>\s*<\/pitch>/)
      if (!pm) return note
      const [, st, alt, oct] = pm
      const gm = staffToDrum((Number(oct) + 1) * 12 + STEP[st] + Math.round(Number(alt || 0)))
      used.add(gm)
      let n = note.replace(pm[0], `<unpitched><display-step>${st}</display-step><display-octave>${oct}</display-octave></unpitched>`)
      n = n.replace(/<instrument\b[^>]*\/>/g, '')
      const tag = `<instrument id="${id}-D${gm}"/>`
      if (/<voice>/.test(n)) n = n.replace(/<voice>/, `${tag}<voice>`)
      else if (/<type>/.test(n)) n = n.replace(/<type>/, `${tag}<type>`)
      else n = n.replace(/<\/note>$/, `${tag}</note>`)
      return n
    })
    if (!used.size) continue
    const insts = [...used].sort((a, b) => a - b)
    const si = insts.map(g => `<score-instrument id="${id}-D${g}"><instrument-name>${DRUM_LABEL[g] ?? 'Drum ' + g}</instrument-name></score-instrument>`).join('')
    const mi = insts.map(g => `<midi-instrument id="${id}-D${g}"><midi-channel>10</midi-channel><midi-program>1</midi-program><midi-unpitched>${g + 1}</midi-unpitched></midi-instrument>`).join('')
    const nblock = block.replace(/<score-instrument\b[\s\S]*?<\/score-instrument>|<midi-instrument\b[\s\S]*?<\/midi-instrument>|<midi-device\b[^>]*\/>|<midi-device\b[\s\S]*?<\/midi-device>|<player\b[\s\S]*?<\/player>/g, '')
      .replace(/<\/score-part>$/, `${si}${mi}</score-part>`)
    newPlist = newPlist.replace(block, () => nblock)
    out = out.replace(body, () => nb)
  }
  return newPlist === plist ? out : out.replace(plist, () => newPlist)
}

// 베이스인데 높은음자리표로 적힌 오선(사운드슬라이스 등) → 낮은음자리표로 (원장님 2026-11-09 "May This Be Love 베이스가 높은음자리표")
// - 음 높이·조옮김·TAB 줄은 그대로, 음자리표만 바꿈 → 소리 같음
// - 베이스 파트 = 이름이 bass/베이스(베이스 클라리넷·베이스 드럼 등 제외), 또는 전공 '베이스' 자료에서 음 있는 파트가 하나뿐
// - 음 대부분이 낮을 때만(가운데 음이 C4보다 아래). 높은 솔로를 일부러 높은음자리표로 적은 경우는 그대로
const BASS_NAME = /\bbass\b|basse|bajo|베이스/i
const NOT_BASS = /drum|clarinet|trombone|sax|flute|tuba|bassoon|baritone|voice|vocal|보컬|드럼|클라리넷|트롬본/i
const OTHER_INST = /guitar|gtr|piano|keys|keyboard|organ|synth|melody|lead|trumpet|violin|string|기타|피아노|건반|멜로디/i
function fixBassClef(xml, major) {
  const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const plist = xml.match(/<part-list\b[^>]*>[\s\S]*?<\/part-list>/)?.[0]
  if (!plist) return xml
  const parts = [...plist.matchAll(/<score-part\b[^>]*\bid="([^"]+)"[^>]*>[\s\S]*?<\/score-part>/g)].map(m => {
    const name = [...m[0].matchAll(/<(?:part-name|instrument-name)[^>]*>([^<]*)</g)].map(x => x[1]).join(' ')
    const body = xml.match(new RegExp(`<part\\b[^>]*\\bid="${reEsc(m[1])}"[^>]*>[\\s\\S]*?<\\/part>`))?.[0] ?? ''
    // 오선 파트 = 음이 있고, 음자리표가 모두 TAB·타악기인 파트(타브 줄)는 아님
    const clefs = body.match(/<clef\b[\s\S]*?<\/clef>/g) ?? []
    const staff = /<pitch>/.test(body) && !(clefs.length && clefs.every(c => /<sign>(?:TAB|percussion)<\/sign>/.test(c)))
    return { id: m[1], name, body, staff }
  })
  const staffParts = parts.filter(p => p.staff)
  let out = xml
  for (const p of staffParts) {
    const isBass = BASS_NAME.test(p.name) ? !NOT_BASS.test(p.name)
      : major === '베이스' && staffParts.length === 1 && !NOT_BASS.test(p.name) && !OTHER_INST.test(p.name)
    if (!isBass || !/<sign>G<\/sign>/.test(p.body)) continue
    const ps = [...p.body.matchAll(/<pitch>\s*<step>([A-G])<\/step>\s*(?:<alter>(-?\d+(?:\.\d+)?)<\/alter>\s*)?<octave>(-?\d+)<\/octave>/g)]
      .map(x => (Number(x[3]) + 1) * 12 + STEP[x[1]] + Math.round(Number(x[2] || 0))).sort((a, b) => a - b)
    if (!ps.length || ps[Math.floor(ps.length / 2)] >= 60) continue
    const nb = p.body.replace(/<clef\b([^>]*)>([\s\S]*?)<\/clef>/g, (c, attrs, inner) =>
      /<sign>G<\/sign>/.test(inner) && !/<line>(?!2<)\d<\/line>/.test(inner) ? `<clef${attrs}><sign>F</sign><line>4</line></clef>` : c)
    if (nb !== p.body) out = out.replace(p.body, () => nb)
  }
  return out
}

// 원본을 작업 폴더에 받음 (+ MusicXML 제목/작곡가 보정)
async function prepare(score, work) {
  const { data, error } = await sb.storage.from('scores').download(score.file_path)
  if (error || !data) throw new Error('원본 파일을 받지 못했어요: ' + (error?.message ?? ''))
  // 원본 확장자 유지 (.mscz / .musicxml / .mxl / .xml / .gp 등 모두 MuseScore가 읽음)
  const ext = (score.file_path.match(/\.(mscz|musicxml|mxl|xml|mid|midi|gp|gp3|gp4|gp5|gpx|pdf)$/i)?.[1] ?? 'mscz').toLowerCase()
  const inName = `score.${ext}`
  const src = path.join(work, inName)
  await fs.writeFile(src, Buffer.from(await data.arrayBuffer()))
  await fs.copyFile(src, `/tmp/last-input.${ext}`).catch(() => {})
  // MusicXML에 제목/작곡가가 없으면(예: Soundslice 내보내기) 선생님이 적은 제목·작곡가를 넣어서 악보 위에 찍히게 함
  if (ext === 'xml' || ext === 'musicxml') {
    let xml = await fs.readFile(src, 'utf8')
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    let changed = false
    if (!/<work-title>|<movement-title>/.test(xml) && score.title) {
      xml = xml.replace(/(<score-partwise[^>]*>)/, `$1\n  <work><work-title>${esc(score.title)}</work-title></work>`); changed = true
    }
    if (!/<creator\b/.test(xml) && score.composer) {
      if (/<identification>/.test(xml)) xml = xml.replace('<identification>', `<identification>\n    <creator type="composer">${esc(score.composer)}</creator>`)
      else xml = xml.replace(/(<\/work>)/, `$1\n  <identification><creator type="composer">${esc(score.composer)}</creator></identification>`)
      changed = true
    }
    const fixed = fixPitchedDrums(xml)
    if (fixed !== xml) { xml = fixed; changed = true; log('드럼(보통 음으로 적힘) → 드럼 악기로 바꿈', score.id) }
    const bass = fixBassClef(xml, score.major)
    if (bass !== xml) { xml = bass; changed = true; log('베이스 높은음자리표 → 낮은음자리표', score.id) }
    if (changed) { await fs.writeFile(src, xml); log('MusicXML 보정', score.id) }
  }
  return { ext, inName }
}

// 1단계(빠름): PDF + 페이지 그림 + 마디 위치 → 'done' 처리해서 학생이 바로 볼 수 있게 함
// 성공하면 2단계 작업 정보를 돌려줌
async function phase1(score) {
  const id = score.id
  // 같은 묶음으로 가져온 사이에 상태가 바뀌었으면(예: 앱이 이미 처리) 건너뜀
  const { data: now } = await sb.from('scores').select('convert_status').eq('id', id).maybeSingle()
  if (!now || now.convert_status !== 'pending') { log('건너뜀(이미 처리됨)', id, score.title); return 'skip' }
  // PDF는 변환하지 않음: 앱이 브라우저에서 바로 그려서 보여줌 (500쪽 책도 기다림 없음)
  if (/\.pdf$/i.test(score.file_path)) {
    await sb.from('scores').update({ convert_status: 'done', pdf_path: score.file_path, converted_at: new Date().toISOString(),
      convert_error: 'PDF 원본: 보기·인쇄만 가능 (재생·마디 이동·MIDI 변환 없음)' }).eq('id', id)
    log('PDF는 변환 없이 공개', id, score.title)
    return null
  }
  log('1단계 시작', id, score.title)
  await sb.from('scores').update({ convert_status: 'converting', convert_error: null }).eq('id', id)
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-'))
  try {
    const { ext, inName } = await prepare(score, work)
    const base = `out/${id}`
    const t0 = Date.now()
    const errors = await exportAll(inName, ['score.pdf', 'page.png', 'score.mpos'], work)
    try { await mscore(['-o', 'meta.json', inName], work) } catch (e) { errors.push('meta.json: ' + e.message.split('\n')[0]) }

    const files = await fs.readdir(work)
    const pngs = files.filter(isPage).sort(pageSort)
    if (!files.includes('score.pdf') || pngs.length === 0) throw new Error('MuseScore 출력 없음: ' + errors.join(' | '))
    let meta = {}
    try { meta = JSON.parse(await fs.readFile(path.join(work, 'meta.json'), 'utf8')) } catch { /* 없어도 진행 */ }

    await upload(`${base}/score.pdf`, path.join(work, 'score.pdf'), 'application/pdf')
    await Promise.all(pngs.map((f, i) => upload(`${base}/page-${i + 1}.png`, path.join(work, f), 'image/png')))
    if (files.includes('meta.json')) await upload(`${base}/meta.json`, path.join(work, 'meta.json'), 'application/json')

    // 마디 데이터 → measures.json (페이지 PNG 크기 기준으로 좌표 정규화)
    let measuresPath = null
    if (files.includes('score.mpos')) {
      try {
        const pngSizes = await Promise.all(pngs.map(f => pngSize(path.join(work, f))))
        const mj = parseMpos(await fs.readFile(path.join(work, 'score.mpos'), 'utf8'), pngSizes)
        await fs.writeFile(path.join(work, 'measures.json'), JSON.stringify(mj))
        await upload(`${base}/measures.json`, path.join(work, 'measures.json'), 'application/json')
        measuresPath = `${base}/measures.json`
        log('마디 데이터', id, `${mj.measures.length}마디, 원본 단위 최대 x=${mj.raw.maxX} y=${mj.raw.maxY}, png=${pngSizes[0]?.w}x${pngSizes[0]?.h}`)
      } catch (e) { errors.push('measures: ' + e.message) }
    }

    const { error: e2 } = await sb.rpc('mark_converted', {
      p_score_id: id, p_pdf: `${base}/score.pdf`, p_mp3: null, p_xml: null,
      p_pages: pngs.length, p_duration: meta.duration ?? null, p_title: meta.title ?? '', p_composer: meta.composer ?? '',
    })
    if (e2) throw new Error('DB 갱신 실패: ' + e2.message)
    if (measuresPath) await sb.from('scores').update({ measures_path: measuresPath }).eq('id', id)
    log('1단계 완료', id, `${pngs.length}쪽, ${Math.round((Date.now() - t0) / 1000)}초 — 학생 열람 가능`)
    return { score, work, ext, inName, base, errors }
  } catch (err) {
    log('변환 실패', id, err.message)
    await sb.from('scores').update({ convert_status: 'failed', convert_error: String(err.message).slice(0, 500) }).eq('id', id)
    await fs.rm(work, { recursive: true, force: true })
    return null
  }
}

// 2단계(느림): 학생 다운로드용 MIDI / MusicXML / MuseScore 파일 / MP3(소리) — 줄 선 악보들의 1단계가 모두 끝난 뒤에 함
async function phase2(job) {
  const { score } = job
  const id = score.id
  let { work, ext, inName, base, errors } = job
  try {
    if (!work || !(await exists(path.join(work, inName ?? 'x')))) { // 서버 재시작 등으로 작업 폴더가 없으면 다시 받음
      work = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-'))
      ;({ ext, inName } = await prepare(score, work))
      base = `out/${id}`; errors = []
    }
    log('2단계 시작', id, score.title)
    const t0 = Date.now()
    const outs = ['score.mid', 'score.musicxml']
    if (ext !== 'mscz') outs.push('score.mscz')
    outs.push('score.mp3')
    errors.push(...await exportAll(inName, outs, work))
    const patch = {}
    const put = async (f, type, key) => { if (await exists(path.join(work, f))) { await upload(`${base}/${f}`, path.join(work, f), type); patch[key] = `${base}/${f}` } }
    await put('score.mid', 'audio/midi', 'midi_path')
    await put('score.musicxml', 'application/vnd.recordare.musicxml+xml', 'xml_path')
    await put('score.mscz', 'application/octet-stream', 'mscz_path')
    await put('score.mp3', 'audio/mpeg', 'mp3_path')
    if (ext === 'mscz') patch.mscz_path = score.file_path
    if (!patch.mp3_path) patch.mp3_path = null
    if (errors.length) patch.convert_error = ('일부 형식 실패 — ' + errors.join(' | ')).slice(0, 500)
    else if (!patch.mp3_path) patch.convert_error = '소리 파일을 만들지 못했어요'
    await sb.from('scores').update(patch).eq('id', id)
    log('2단계 완료', id, patch.mp3_path ? '소리 포함' : '소리 없음', `${Math.round((Date.now() - t0) / 1000)}초`, errors.length ? `(실패 ${errors.length}개)` : '')
  } catch (err) {
    log('2단계 실패', id, err.message)
    await sb.from('scores').update({ convert_error: ('소리·다운로드 파일 실패 — ' + err.message).slice(0, 500) }).eq('id', id)
  } finally {
    if (work) await fs.rm(work, { recursive: true, force: true })
  }
}

const AUDIO_FIRST = process.env.AUDIO_FIRST !== '0'
// 소리 만들기: MuseScore MP3 내보내기는 이 작은 서버에서 곡당 1~3분(11/12 측정) → MIDI를 FluidSynth(GM 사운드폰트)로 몇 초 만에 소리로.
// 마디 시각(mpos)과 MIDI는 같은 MuseScore가 만들어 박자가 같음. FluidSynth가 없으면 예전처럼 MuseScore MP3
const SF2 = process.env.SF2 || '/usr/share/sounds/sf2/FluidR3_GM.sf2'
async function hasFluid() {
  try { await run('which', ['fluidsynth']); await run('which', ['lame']); await fs.access(SF2); return true } catch { return false }
}
let FLUID = null

// 새 렌더러(2026-12-14, 대표 12/13 "실제 악기 녹음 소리로 … juce로 만들어서 우리 서버에서" · 12/14 "m3으로 그리고 가자")
// - modu-lms 저장소 tools/modu-render: JUCE + sfizz, 공개 녹음(CC0·CC BY) 악기. 같은 MIDI라 마디 시각(mpos)과 박자가 같음
// - 전체 score.mp3 + 악기 종류별 stems/<vocal|guitar|bass|drums|keys>.mp3(합치면 전체와 같음) → 곡 화면 믹서(M 뮤트·S 솔로)
// - 설치돼 있을 때만(MODU_RENDER 파일이 있을 때) 씀. 실패하면 FluidSynth로
const MODU_RENDER = process.env.MODU_RENDER || '/opt/modu-render/modu_render'
const MODU_RENDER_CFG = process.env.MODU_RENDER_CFG || '/opt/modu-render/configs/auto-site.json'
let MODU = null
async function hasModu() { try { await fs.access(MODU_RENDER); await fs.access(MODU_RENDER_CFG); await run('which', ['lame']); return true } catch { return false } }
async function midiToMp3Modu(work) {
  // 6분 곡이 2코어에서 약 1.5~5분 — 넉넉히 30분
  // 스템 앞 1초 무음(--stems-lead 1): 사이트 믹서가 소리를 끈 채 먼저 돌려 악기끼리 맞춘 뒤 켬 — 곡 맨 앞에서도(대표 12/14 시작 싱크)
  const { stdout } = await run(MODU_RENDER, ['--config', MODU_RENDER_CFG, '--midi', 'score.mid', '--out', 'score.wav', '--stems', 'stems', '--stems-lead', '1'], { cwd: work, timeout: 1800000, maxBuffer: 16 * 1024 * 1024 })
  // 고정 비트레이트(CBR)로 — 가변(VBR, -V)이면 브라우저가 중간으로 옮길 때 자리를 어림짐작해서 실제 소리가 최대 1~2초 어긋남
  // (2026-12-14 대표 "재생을 처음 시작하는 음들의 싱크가 안맞고, 악보 역시 싱크를 따라가지 못하는" → 재 보니 VBR −678~+171ms·악기마다 다름, CBR 0~27ms)
  await run('lame', ['--quiet', '--cbr', '-b', '160', 'score.wav', 'score.mp3'], { cwd: work, timeout: 300000 })
  await fs.rm(path.join(work, 'score.wav'), { force: true })
  const stems = []
  for (const g of ['vocal', 'guitar', 'bass', 'drums', 'keys']) {
    const w = path.join(work, 'stems', `${g}.wav`)
    if (!(await exists(w))) continue
    await run('lame', ['--quiet', '--cbr', '-b', '128', w, path.join(work, 'stems', `${g}.mp3`)], { cwd: work, timeout: 300000 }) // 스템은 모두 같은 비트레이트(같은 프레임 자리 → 옮겨도 서로 같음)
    await fs.rm(w, { force: true })
    stems.push(g)
  }
  let rep = null
  try { rep = JSON.parse(stdout.slice(stdout.indexOf('{'))) } catch { /* 요약 없음 */ }
  return { stems, rep }
}
async function midiToMp3(work) {
  await run('fluidsynth', ['-ni', '-g', '0.8', '-r', '44100', '-F', 'score.wav', SF2, 'score.mid'], { cwd: work, timeout: 300000, maxBuffer: 8 * 1024 * 1024 })
  await run('lame', ['--quiet', '--cbr', '-b', '128', 'score.wav', 'score.mp3'], { cwd: work, timeout: 300000 }) // CBR: 위 midiToMp3Modu 설명 참고(VBR은 중간 재생이 어긋남)
  await fs.rm(path.join(work, 'score.wav'), { force: true })
}

// 소리 단계(빠른 공개): 소리(MP3) + 마디 시각(measures.json) → 'done'. 작업 폴더는 바로 지움(수천 개 줄 서도 디스크가 안 참)
async function phaseAudio(score) {
  const id = score.id
  const { data: now } = await sb.from('scores').select('convert_status').eq('id', id).maybeSingle()
  if (!now || now.convert_status !== 'pending') { log('건너뜀(이미 처리됨)', id, score.title); return 'skip' }
  if (/\.pdf$/i.test(score.file_path)) {
    await sb.from('scores').update({ convert_status: 'done', pdf_path: score.file_path, converted_at: new Date().toISOString(),
      convert_error: 'PDF 원본: 보기만 가능 (재생·마디 이동 없음)' }).eq('id', id)
    return null
  }
  log('소리 단계 시작', id, score.title)
  await sb.from('scores').update({ convert_status: 'converting', convert_error: null }).eq('id', id)
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-'))
  try {
    const { inName } = await prepare(score, work)
    const base = `out/${id}`
    const t0 = Date.now()
    if (FLUID === null) { FLUID = await hasFluid(); log('소리 만들기 방식', FLUID ? 'FluidSynth(MIDI → MP3)' : 'MuseScore MP3') }
    if (MODU === null) { MODU = await hasModu(); log('새 렌더러', MODU ? `켜짐(${MODU_RENDER})` : '없음 — FluidSynth') }
    const errors = await exportAll(inName, FLUID || MODU ? ['score.mpos', 'score.mid'] : ['score.mpos', 'score.mp3'], work)
    let stems = []
    if (MODU && (await exists(path.join(work, 'score.mid')))) {
      try { ({ stems } = await midiToMp3Modu(work)) } catch (e) { errors.push('modu-render: ' + String(e.message).split('\n')[0]); stems = [] }
    }
    if (!(await exists(path.join(work, 'score.mp3'))) && FLUID && (await exists(path.join(work, 'score.mid')))) {
      try { await midiToMp3(work) } catch (e) { errors.push('fluidsynth: ' + String(e.message).split('\n')[0]) }
    }
    if (!(await exists(path.join(work, 'score.mp3')))) {
      // FluidSynth가 안 되면 MuseScore로 한 번 더
      try { await mscore(['-o', 'score.mp3', inName], work) } catch (e) { errors.push('score.mp3: ' + e.message.split('\n')[0]) }
    }
    const files = await fs.readdir(work)
    if (!files.includes('score.mp3')) throw new Error('소리 파일 없음: ' + errors.join(' | '))
    if (files.includes('score.mid')) { await upload(`${base}/score.mid`, path.join(work, 'score.mid'), 'audio/midi') }
    await upload(`${base}/score.mp3`, path.join(work, 'score.mp3'), 'audio/mpeg')
    const patch = { convert_status: 'done', convert_error: null, mp3_path: `${base}/score.mp3`, converted_at: new Date().toISOString() }
    // 믹서용 악기 종류별 소리(SQL 155: scores.stems, 학생 읽기 out/<id>/stems/<묶음>.mp3)
    const upStems = []
    for (const g of stems) {
      try { await upload(`${base}/stems/${g}.mp3`, path.join(work, 'stems', `${g}.mp3`), 'audio/mpeg'); upStems.push(g) } catch (e) { errors.push(`stems/${g}: ` + e.message) }
    }
    patch.stems = upStems.length ? [...upStems, 'lead1000'] : null // lead1000 = 스템 앞 무음 1초(사이트가 X-Score-Stems-Lead로 씀)
    if (files.includes('score.mid')) patch.midi_path = `${base}/score.mid`
    // MP3 형식 표시(156_mp3_cbr.sql): 고정 비트레이트면 'cbr', 아니면(뮤즈스코어가 직접 만든 것 등) 비워 둬서 아래 'CBR 바꾸기'가 나중에 손봄
    try { patch.mp3_fmt = mp3Kind(await fs.readFile(path.join(work, 'score.mp3'))) === 'cbr' ? 'cbr' : null } catch { patch.mp3_fmt = null }
    if (files.includes('score.mpos')) {
      try {
        const mj = parseMpos(await fs.readFile(path.join(work, 'score.mpos'), 'utf8'), [{ w: 1, h: 1 }])
        mj.coords = false // 화면은 SVG가 그림 → 좌표는 안 씀, 마디 시각(t)만 씀
        await fs.writeFile(path.join(work, 'measures.json'), JSON.stringify(mj))
        await upload(`${base}/measures.json`, path.join(work, 'measures.json'), 'application/json')
        patch.measures_path = `${base}/measures.json`
      } catch (e) { errors.push('measures: ' + e.message) }
    }
    if (errors.length) patch.convert_error = ('일부 형식 실패 — ' + errors.join(' | ')).slice(0, 500)
    const { error } = await sb.from('scores').update(patch).eq('id', id)
    if (error) throw new Error('DB 갱신 실패: ' + error.message)
    log('소리 단계 완료', id, `${Math.round((Date.now() - t0) / 1000)}초 — 학생 재생 가능`)
    return { score, work: null, extras: true }
  } catch (err) {
    log('변환 실패', id, err.message)
    await sb.from('scores').update({ convert_status: 'failed', convert_error: String(err.message).slice(0, 500) }).eq('id', id)
    return null
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}

// 나중 단계(줄이 비었을 때): PDF·MIDI — 관리자 내려받기·유료 인쇄·실제 악기 소리(샘플)용. 소리·상태는 건드리지 않음
async function phaseExtras(job) {
  const { score } = job
  const id = score.id
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-'))
  try {
    const { inName } = await prepare(score, work)
    const base = `out/${id}`
    const t0 = Date.now()
    const errors = await exportAll(inName, ['score.pdf'], work)
    const patch = {}
    if (await exists(path.join(work, 'score.pdf'))) { await upload(`${base}/score.pdf`, path.join(work, 'score.pdf'), 'application/pdf'); patch.pdf_path = `${base}/score.pdf` }
    if (await exists(path.join(work, 'score.mid'))) { await upload(`${base}/score.mid`, path.join(work, 'score.mid'), 'audio/midi'); patch.midi_path = `${base}/score.mid` }
    if (Object.keys(patch).length) await sb.from('scores').update(patch).eq('id', id)
    log('나중 단계 완료', id, Object.keys(patch).join(','), `${Math.round((Date.now() - t0) / 1000)}초`, errors.length ? `(실패 ${errors.length}개)` : '')
  } catch (err) {
    log('나중 단계 실패', id, err.message)
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}

// 대표 11/12 04:5x "이어서 변환": 곡 악보(pending)가 다 끝나면, 모두플레이에서 가져와 보류(hold)해 둔 악보를 50개씩 pending으로
// — 파트(밴드곡 '내 악기 빼고 듣기'용) 먼저, 그다음 곡에 안 묶인 원본. 11/12에 가져온 묶음만(그 뒤에 보류한 악보는 그대로 보류)
const PROMOTE_BEFORE = '2026-11-12T16:00:00Z'
let promoteDone = false
async function promoteHold() {
  if (promoteDone) return 0
  for (const parts of [true, false]) {
    let q = sb.from('scores').select('id').eq('convert_status', 'hold').like('file_path', 'src/ss/%').lt('created_at', PROMOTE_BEFORE)
    q = parts ? q.not('parent_id', 'is', null) : q.is('parent_id', null)
    const { data, error } = await q.order('created_at').limit(50)
    if (error) { log('보류 악보 조회 실패', error.message); return 0 }
    if (data?.length) {
      const { error: e2 } = await sb.from('scores').update({ convert_status: 'pending' }).in('id', data.map(r => r.id)).eq('convert_status', 'hold')
      if (e2) { log('보류 악보 올리기 실패', e2.message); return 0 }
      log('보류 악보 차례로 올림', parts ? '파트' : '원본', data.length, '개')
      return data.length
    }
  }
  promoteDone = true
  log('보류 악보 모두 올림(끝)')
  return 0
}

// ── 기존 VBR MP3 → CBR 바꾸기 (2026-12-14, 대표 "진행해") ──
// 왜: 가변 비트레이트(VBR) MP3는 브라우저가 중간으로 옮길 때 자리를 어림짐작해서 실제 소리가 수백 ms~1초 넘게 어긋남(악보·악기끼리 싱크).
//     고정(CBR)은 0~27ms. 11/12~12/13에 만든 12,852개(29.6GB)가 전부 VBR(-V 5) → 할 일이 없을 때 하나씩 풀어서 CBR로 다시 만들어 같은 자리에 덮어씀.
// 순서: DB 함수 convert_next_vbr(합본 먼저, 많이 본 곡부터). 표시: scores.mp3_fmt = 'cbr' | 'fail:…' (modu-lms supabase/156_mp3_cbr.sql)
// 안전장치: ① 다시 만든 MP3를 풀어 원래 것과 같은 자리에서 시작하는지 확인(wavshift.mjs — 처음 20개는 모두, 그 뒤 25개마다. 1ms 넘게 밀리면 올리지 않음)
//          ② 그사이 악보가 다시 변환됐으면 덮어쓰지 않음 ③ 5번 연속 실패하면 멈춤(서비스 다시 시작하면 이어서)
// 큰 서버에서는 CPU 수만큼 한꺼번에(FIX_VBR_PAR). 끄기: FIX_VBR=0
const FIX_VBR = process.env.FIX_VBR !== '0'
const FIX_PAR = Math.max(1, Number(process.env.FIX_VBR_PAR) || (os.cpus().length >= 4 ? os.cpus().length : 1))
const FIX_KBPS = String(process.env.FIX_VBR_KBPS || 128)
let vbrQueue = [], vbrWaitUntil = 0, vbrFailRun = 0, vbrStop = false, vbrCount = 0, vbrVerified = 0, vbrSecs = 0
const vbrSeen = new Map()
const sameTime = (a, b) => (a == null && b == null) || new Date(a).getTime() === new Date(b).getTime()
async function markFmt(id, fmt) {
  const { error } = await sb.from('scores').update({ mp3_fmt: fmt }).eq('id', id)
  if (error) throw new Error('표시 실패: ' + error.message)
}
// 작업 폴더는 메모리(/dev/shm)에 — 곡마다 WAV 수십 MB를 썼다 지우는데, 작은 디스크(20GB 균형 PD ≈ 5MB/초)가 병목이 되지 않게
const FIX_TMP = await fs.access('/dev/shm').then(() => '/dev/shm', () => os.tmpdir())
async function fixVbrOne(s) {
  const work = await fs.mkdtemp(path.join(FIX_TMP, 'cbr-'))
  try {
    const { data: blob, error } = await sb.storage.from('scores').download(s.mp3_path)
    if (error || !blob) throw new Error('받기 실패: ' + (error?.message ?? '빈 파일'))
    const buf = Buffer.from(await blob.arrayBuffer())
    if (buf.length < 2000) throw new Error('파일이 너무 작음')
    if (mp3Kind(buf) === 'cbr') { await markFmt(s.id, 'cbr'); return '이미 CBR' }
    await fs.writeFile(path.join(work, 'in.mp3'), buf)
    await run('lame', ['--quiet', '--decode', 'in.mp3', 'a.wav'], { cwd: work, timeout: 600000 })
    await run('lame', ['--quiet', '--cbr', '-b', FIX_KBPS, 'a.wav', 'out.mp3'], { cwd: work, timeout: 1800000 })
    const out = await fs.readFile(path.join(work, 'out.mp3'))
    if (mp3Kind(out) !== 'cbr') throw new Error('만든 파일이 CBR이 아님')
    if (vbrVerified < 20 || vbrCount % 25 === 0) {
      await run('lame', ['--quiet', '--decode', 'out.mp3', 'b.wav'], { cwd: work, timeout: 600000 })
      const chk = await wavShift(path.join(work, 'a.wav'), path.join(work, 'b.wav'))
      if (chk.ok === false) throw new Error('박자 확인 실패: ' + chk.why)
      if (chk.ok === null && vbrVerified < 5) throw new Error('박자 확인 못 함: ' + chk.why)
      if (chk.ok) vbrVerified++
    }
    const { data: now } = await sb.from('scores').select('convert_status, converted_at, mp3_path, mp3_fmt').eq('id', s.id).maybeSingle()
    if (!now || now.convert_status !== 'done' || now.mp3_path !== s.mp3_path || now.mp3_fmt || !sameTime(now.converted_at, s.converted_at)) return '그사이 바뀜(건너뜀)'
    const { error: e2 } = await sb.storage.from('scores').upload(s.mp3_path, out, { contentType: 'audio/mpeg', upsert: true })
    if (e2) throw new Error('올리기 실패: ' + e2.message)
    await markFmt(s.id, 'cbr')
    return `바꿈 ${(buf.length / 1e6).toFixed(1)}→${(out.length / 1e6).toFixed(1)}MB`
  } finally { await fs.rm(work, { recursive: true, force: true }) }
}
async function fixVbrSome() {
  if (!FIX_VBR || vbrStop || Date.now() < vbrWaitUntil) return false
  if (vbrQueue.length < FIX_PAR) {
    const { data, error } = await sb.rpc('convert_next_vbr', { p_n: Math.max(20, FIX_PAR * 4) })
    if (error) { log('CBR 바꾸기: 차례 조회 실패', error.message); vbrWaitUntil = Date.now() + 10 * 60000; return false }
    const have = new Set(vbrQueue.map((x) => x.id))
    for (const r of data ?? []) if (!have.has(r.id)) vbrQueue.push(r)
    if (!vbrQueue.length) { log(`CBR 바꾸기: 남은 것 없음(이번에 ${vbrCount}개)`); vbrWaitUntil = Date.now() + 6 * 3600000; return false }
  }
  const batch = vbrQueue.splice(0, FIX_PAR)
  await Promise.all(batch.map(async (s) => {
    const t0 = Date.now()
    const seen = (vbrSeen.get(s.id) ?? 0) + 1
    vbrSeen.set(s.id, seen)
    try {
      if (seen > 3) throw new Error('같은 악보가 계속 돌아옴')
      const r = await fixVbrOne(s)
      vbrFailRun = 0; vbrCount++; vbrSecs += (Date.now() - t0) / 1000
      log('CBR 바꾸기', s.id, r, `${Math.round((Date.now() - t0) / 1000)}초`, `(이번에 ${vbrCount}개 · 평균 ${(vbrSecs / vbrCount).toFixed(1)}초 · 동시에 ${FIX_PAR})`)
    } catch (e) {
      vbrFailRun++
      const why = String(e.message).split('\n')[0].slice(0, 150)
      log('CBR 바꾸기 실패', s.id, why)
      await sb.from('scores').update({ mp3_fmt: 'fail:' + why }).eq('id', s.id).then(() => {}, () => {})
    }
  }))
  if (vbrFailRun >= 5) { vbrStop = true; log('CBR 바꾸기: 연속 실패 → 멈춤(원인을 고친 뒤 서비스를 다시 시작하면 이어서 함. 실패 표시는 mp3_fmt를 null로 되돌려야 다시 잡음)') }
  return !vbrStop
}

// 줄 서기: 새로 올라온 악보의 1단계를 항상 먼저. 2단계(소리)는 1단계 줄이 비었을 때 하나씩.
const later = []
let busy = false
async function tick() {
  if (busy) return
  busy = true
  let again = false
  try {
    const seen = new Set() // 이번 차례에 이미 손댄 악보는 다시 잡지 않음 (무한 반복 방지)
    for (;;) {
      const { data, error } = await sb.from('scores').select('id, title, composer, file_path, major').eq('convert_status', 'pending').order('created_at').limit(5)
      if (error) { log('조회 실패', error.message); break }
      const fresh = (data ?? []).filter(s => !seen.has(s.id))
      if (fresh.length) {
        for (const s of fresh) {
          seen.add(s.id)
          const job = AUDIO_FIRST ? await phaseAudio(s) : await phase1(s)
          // 건너뛴 악보는 '이번 차례 처리함'에서 빼 둠 → 그사이 다시 공개(pending)되면 같은 차례 안에서도 바로 잡음
          if (job === 'skip') seen.delete(s.id)
          else if (job) later.push(job)
        }
        continue
      }
      if (!(data ?? []).length && await promoteHold()) continue
      const job = later.shift()
      // 할 일이 없으면 기존 VBR MP3를 CBR로(한 묶음) — 끝나면 이 차례를 마치고 바로 다음 차례(새로 올라온 악보를 항상 먼저 보게)
      if (!job) { again = await fixVbrSome(); break }
      if (job.extras) await phaseExtras(job)
      else await phase2(job)
    }
  } catch (e) { log('차례 오류', e.message) } finally { busy = false }
  if (again) setImmediate(tick)
}

// 서버가 2단계 도중에 재시작됐던 악보(페이지는 있는데 소리·오류 기록이 없음)를 다시 줄에 세움
async function recover() {
  if (AUDIO_FIRST) {
    // 소리는 있는데 PDF·MIDI가 아직 없는 악보 → 나중 단계 줄에 (재시작해도 이어서)
    for (let from = 0; ; from += 1000) {
      const { data } = await sb.from('scores').select('id, title, composer, file_path, major')
        .eq('convert_status', 'done').not('mp3_path', 'is', null).is('pdf_path', null).order('created_at').range(from, from + 999)
      for (const s of data ?? []) if (!/\.pdf$/i.test(s.file_path)) later.push({ score: s, work: null, extras: true })
      if (!data || data.length < 1000) break
    }
    if (later.length) log('나중 단계 줄 세움', later.length, '개')
    return
  }
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString()
  const { data } = await sb.from('scores').select('id, title, composer, file_path, major')
    .eq('convert_status', 'done').is('mp3_path', null).is('convert_error', null).gte('created_at', since)
  for (const s of data ?? []) if (!/\.pdf$/i.test(s.file_path) && !s.file_path.startsWith('demo/')) later.push({ score: s })
  if (data?.length) log('2단계 다시 줄 세움', later.length, '개')
}

// 악기 나누기 서버 깨우기: stem_jobs에 대기 중인 일이 있으면 꺼져 있는 악기 나누기 서버를 켬
// (STEM_VM·STEM_ZONE이 설정됐을 때만. 이 서버에 '인스턴스 시작' 권한이 있어야 함. 이미 켜져 있으면 아무 일 없음)
const STEM_VM = process.env.STEM_VM, STEM_ZONE = process.env.STEM_ZONE
let lastWake = 0
async function wakeStems() {
  if (!STEM_VM || !STEM_ZONE || Date.now() - lastWake < 120000) return
  const { count, error } = await sb.from('stem_jobs').select('id', { count: 'exact', head: true }).in('status', ['queued', 'working'])
  if (error || !count) return
  lastWake = Date.now()
  try {
    const { stdout } = await run('gcloud', ['compute', 'instances', 'describe', STEM_VM, '--zone', STEM_ZONE, '--format=value(status)'], { timeout: 60000 })
    if (stdout.trim() === 'RUNNING') return
    log('악기 나누기 서버 켜기', STEM_VM, `(대기 ${count}개)`)
    await run('gcloud', ['compute', 'instances', 'start', STEM_VM, '--zone', STEM_ZONE, '--quiet'], { timeout: 180000 })
  } catch (e) { log('악기 나누기 서버 켜기 실패', String(e.stderr || e.message).slice(0, 300)) }
}
setInterval(() => { wakeStems().catch(() => {}) }, 30000)

log('변환 서버 시작, MuseScore:', MSCORE, FIX_VBR ? `· CBR 바꾸기 켜짐(동시에 ${FIX_PAR}, ${FIX_KBPS}k)` : '')
recover().catch(e => log('복구 확인 실패', e.message)).finally(() => { tick(); setInterval(tick, INTERVAL) })
