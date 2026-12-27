// 모두의음악(modumak) 악보 변환 서버 — 모두플레이 변환 서버(BopsPower/moduplay converter, 2026-11-11 사본)에서 따로 관리
// - Supabase에서 convert_status = 'pending' 인 악보를 20초마다 확인
// - MuseScore 4로 PDF / PNG(페이지별) / MP3 / MusicXML 생성 → storage 'scores' 버킷에 업로드
// - 완료되면 scores 행을 갱신
// - 2026-11-12 소리 먼저(AUDIO_FIRST, 기본 켬): modumak 화면은 브라우저 SVG(Verovio)라 학생에게 필요한 건 소리(MP3)·마디 시각(measures.json)뿐
//   → 악보마다 소리·마디 시각만 먼저 만들어 'done', PDF·MIDI(관리자·유료 인쇄용)는 줄이 비었을 때. 쪽 그림(PNG)은 안 만듦
import { createClient } from '@supabase/supabase-js'
import WebSocket from 'ws'
import { execFile, spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { wavShift, mp3Kind } from './wavshift.mjs'
import { fixOrphanRepeats, midiSeconds, renderNeedMb, repeatInfo } from './scorefix.mjs'
import { expandRests, multiRests, playedOrder, reorder, sameOrder } from './reorder.mjs'
import { dropLoneEndings, fixTempo } from './tempofix.mjs'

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

// 큰 서버(코어 8개 이상)에서는 새로 올라온 악보도 여러 개를 같이 변환(2026-12-28: 빈 음을 되살린 기타·밴드 71곡을 한꺼번에 다시 만들 때).
// 작은 서버(e2-small)는 예전처럼 하나씩. 가상 화면 번호가 겹치지 않게 시작 번호를 벌려 줌.
const PAR_NEW = os.cpus().length >= 8 ? Math.min(12, Math.floor(os.cpus().length / 2.5)) : 1
let xslot = 0

async function mscore(args, cwd, timeoutSec = 1500) {
  // 화면 없는 서버에서 MuseScore 실행 (xvfb-run으로 가상 화면). 페이지가 많으면 오래 걸리므로 기본 25분.
  const env = { ...process.env, HOME: cwd, XDG_RUNTIME_DIR: cwd }
  try {
    const { stdout, stderr } = await run('xvfb-run', ['-a', ...(PAR_NEW > 1 ? ['-n', String(100 + 20 * (xslot++ % 40))] : []), MSCORE, ...args], { cwd, env, timeout: timeoutSec * 1000, maxBuffer: 32 * 1024 * 1024 })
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
// repeats: 소리·마디 시각을 만들 때만 켬(시작 반복표 없는 끝 반복표 손보기 — scorefix.mjs). PDF(인쇄·내려받기)는 원본 그대로
async function prepare(score, work, { repeats = false } = {}) {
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
    if (repeats) {
      const le = dropLoneEndings(xml) // 1번 없이 곡 전체를 덮은 '2번 괄호' → MuseScore가 첫 바퀴에 그 마디들을 건너뜀(2026-12-27)
      if (le.joined) { xml = le.xml; changed = true; log(`뜻 없는 2번 괄호 뺌 ${le.joined}개`, score.id) }
      const rp = fixOrphanRepeats(xml)
      if (rp.added.length) { xml = rp.xml; changed = true; log(`시작 반복표 넣음 ${rp.added.length}곳(마디 ${rp.added.slice(0, 8).map((n) => n + 1).join(',')}${rp.added.length > 8 ? '…' : ''})`, score.id) }
    }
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
// 소리만 미리 보기(--plan): 채널마다 어떤 소리가 쓰일지(녹음은 불러오지 않음, 금방 끝남)
async function moduPlan(work) {
  const { stdout } = await run(MODU_RENDER, ['--config', MODU_RENDER_CFG, '--midi', 'score.mid', '--plan'], { cwd: work, timeout: 120000, maxBuffer: 4 * 1024 * 1024 })
  return JSON.parse(stdout.slice(stdout.indexOf('{'))).auto || {}
}
// 이 악보를 새 소리로 만들어도 되는지(2026-12-14, 대표 "오늘 새로 만든 소리를 다 바꾸는 작업").
// 실제 녹음(피아노·EP·기타·베이스·드럼)이나 대표가 고른 합성 소리(오르간·클라비·신스·패드)가 있는 소리 번호만.
// 현악기·관악기·건반 타악기·하프시코드·아코디언·민속 악기(합성음으로 대신하면 예전보다 나빠짐)와 우쿨렐레(녹음 없음),
// 노래 멜로디만 있는 악보(안내음만 남음)는 예전 소리 그대로 둠.
function moduVerdict(auto) {
  const rows = Object.entries(auto || {}).map(([ch, v]) => {
    const m = /^(\S+) \(prog (-?\d+), ?(.*)\)$/s.exec(String(v))
    return m ? { ch: Number(ch), preset: m[1], prog: Number(m[2]), name: m[3] } : { ch: Number(ch), preset: String(v), prog: -1, name: '' }
  })
  if (!rows.length) return { ok: false, why: 'empty' }
  for (const r of rows) {
    if (/ukulele|우쿨/i.test(r.name)) return { ok: false, why: 'ukulele' }
    if (r.ch === 10 || r.preset === 'guide-vocal') continue
    const p = r.prog
    const fine = (p >= 0 && p <= 5) || p === 7 || (p >= 16 && p <= 20) || (p >= 24 && p <= 39) || (p >= 80 && p <= 103)
    if (!fine) return { ok: false, why: `prog${p}` }
  }
  if (!rows.some((r) => r.preset !== 'guide-vocal')) return { ok: false, why: 'vocal-only' }
  return { ok: true, rows }
}
// 새 렌더러는 곡 전체를 메모리에 올려 만듦 → 긴 곡·악기 많은 곡은 작은 서버(2GB)에서 메모리가 모자라 죽고,
// 그러면 systemd가 서비스를 통째로 다시 켜서 그 악보가 '변환 중'으로 남았음(2026-12-15 하농 39번 등).
// → 만들기 전에 어림해 보고 모자라면 새 소리를 건너뜀(표시 fail:mem — 큰 서버로 키웠을 때 다시 돌림)
const MEM_SHARE = Number(process.env.RENDER_MEM_SHARE) || 0.72
// 스왑(디스크를 메모리처럼 씀): 작은 서버(2GB)는 4분짜리 밴드 곡(약 1.5GB)도 빠듯해서, 켜질 때 스왑이 없으면 만들어 둠(ensureSwap).
// 스왑으로 넘어가면 느려지므로 어림에는 절반만, 그것도 메모리 크기까지만 쳐 줌(2GB 서버 → 약 3.4GB: 피아노 28분 · 악기 7개 밴드 9분)
let SWAP_MB = 0
const readSwapMb = () => fs.readFile('/proc/meminfo', 'utf8').then((t) => Number(/SwapTotal:\s+(\d+)/.exec(t)?.[1] ?? 0) / 1024, () => 0)
async function ensureSwap() {
  try {
    SWAP_MB = await readSwapMb()
    if (SWAP_MB > 0 || process.env.SWAP_GB === '0' || process.getuid?.() !== 0) return
    const gb = Number(process.env.SWAP_GB) || 8
    const st = await fs.statfs('/')
    const freeGb = (Number(st.bavail) * Number(st.bsize)) / 1e9
    const have = await exists('/swapfile')
    if (!have && freeGb < gb + 15) { log('스왑 안 만듦: 디스크 여유', Math.round(freeGb) + 'GB'); return }
    const make = async (how) => {
      if (how === 'dd') { await fs.rm('/swapfile', { force: true }); await run('dd', ['if=/dev/zero', 'of=/swapfile', 'bs=1M', `count=${gb * 1024}`, 'status=none'], { timeout: 1800000 }) }
      else await run('fallocate', ['-l', `${gb}G`, '/swapfile'])
      await fs.chmod('/swapfile', 0o600)
      await run('mkswap', ['/swapfile'])
    }
    if (!have) await make('fallocate')
    try { await run('swapon', ['/swapfile']) } catch { await make('dd'); await run('swapon', ['/swapfile']) }
    SWAP_MB = await readSwapMb()
    log('스왑 켬', Math.round(SWAP_MB) + 'MB')
  } catch (e) { log('스왑 켜기 실패', String(e.stderr || e.message).slice(0, 200)) }
}
function renderFits(seconds, instruments) {
  const ram = os.totalmem() / 1048576
  const need = renderNeedMb(seconds, instruments), have = Math.round(ram * MEM_SHARE + Math.min(SWAP_MB, ram) * 0.5)
  return { ok: need <= have, need, have }
}
class MemError extends Error {}
function checkMem(midi, instruments) {
  const ms = midiSeconds(midi)
  if (!ms) return null
  const fit = renderFits(ms.noteSec + 6, Math.max(1, instruments || ms.chans))
  if (!fit.ok) throw new MemError(`메모리 부족: ${Math.round(ms.noteSec / 60)}분 · 악기 ${Math.max(1, instruments || ms.chans)} → 약 ${fit.need}MB 필요(쓸 수 있는 것 ${fit.have}MB)`)
  return ms
}
// 보관함 파일 한 개 한도는 50MB — 반복을 바로 펼친 아주 긴 연습곡 모음(1시간 50분~3시간 24분)은 128k로 만들면 넘어서
// 올리지 못했음(12/15 'The object exceeded the maximum allowed size' 4개). 48MiB 안에 들도록 그 파일만 비트레이트를 낮춤(lame CBR 단계에서).
// 52분이 안 되는 보통 곡은 그대로(128k·160k). 스템은 모두 길이가 같아 같은 값이 나옴(악기끼리 프레임 자리 같음)
const MP3_MAX = 48 * 1024 * 1024
const CBR_STEPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160]
async function wavSeconds(file) {
  const fh = await fs.open(file, 'r')
  try {
    const buf = Buffer.alloc(4096)
    const { bytesRead } = await fh.read(buf, 0, 4096, 0)
    let i = 12, byteRate = 0, dataLen = 0
    while (i + 8 <= bytesRead) {
      const id = buf.toString('ascii', i, i + 4), len = buf.readUInt32LE(i + 4)
      if (id === 'fmt ') byteRate = buf.readUInt32LE(i + 16)
      if (id === 'data') { dataLen = len; break }
      i += 8 + len + (len & 1)
    }
    if (!byteRate) return 0
    const { size } = await fh.stat()
    return Math.max(dataLen, size - i - 8) / byteRate // 4GB 넘는 WAV는 길이 칸이 넘쳐서 파일 크기로
  } finally { await fh.close() }
}
async function fitKbps(wav, want) {
  const sec = await wavSeconds(wav).catch(() => 0)
  if (!sec) return String(want)
  const cap = Math.floor(MP3_MAX * 8 / sec / 1000)
  if (cap >= want) return String(want)
  const k = [...CBR_STEPS].reverse().find((b) => b <= cap) ?? 32
  log('긴 소리: 비트레이트 낮춤', `${Math.round(sec / 60)}분 · ${want}k → ${k}k`)
  return String(k)
}
// 렌더 시간 제한: 작은 서버 60분(스왑을 쓰면 느려짐), 코어가 8개 이상이면(잠깐 키운 큰 서버) 3시간 — 긴 연습곡 모음
const RENDER_TIMEOUT = (os.cpus().length >= 8 ? 180 : 60) * 60000
async function midiToMp3Modu(work, cfg = MODU_RENDER_CFG) {
  // 6분 곡이 2코어에서 약 1.5~5분 — 넉넉히 30분
  // 스템 앞 1초 무음(--stems-lead 1): 사이트 믹서가 소리를 끈 채 먼저 돌려 악기끼리 맞춘 뒤 켬 — 곡 맨 앞에서도(대표 12/14 시작 싱크)
  const { stdout } = await run(MODU_RENDER, ['--config', cfg, '--midi', 'score.mid', '--out', 'score.wav', '--stems', 'stems', '--stems-lead', '1'], { cwd: work, timeout: RENDER_TIMEOUT, maxBuffer: 16 * 1024 * 1024 })
  const groups = []
  for (const g of ['vocal', 'guitar', 'bass', 'drums', 'keys']) if (await exists(path.join(work, 'stems', `${g}.wav`))) groups.push(g)
  // 악기 종류가 둘 이상일 때만 믹서용 소리를 둠(하나뿐이면 전체 소리와 같은 파일 — 저장 공간만 씀). 전체 소리는 여럿이면 160k, 하나면 128k
  const multi = groups.length >= 2
  // 고정 비트레이트(CBR)로 — 가변(VBR, -V)이면 브라우저가 중간으로 옮길 때 자리를 어림짐작해서 실제 소리가 최대 1~2초 어긋남
  // (2026-12-14 대표 "재생을 처음 시작하는 음들의 싱크가 안맞고, 악보 역시 싱크를 따라가지 못하는" → 재 보니 VBR −678~+171ms·악기마다 다름, CBR 0~27ms)
  await run('lame', ['--quiet', '--cbr', '-b', await fitKbps(path.join(work, 'score.wav'), multi ? 160 : 128), 'score.wav', 'score.mp3'], { cwd: work, timeout: 1800000 })
  await fs.rm(path.join(work, 'score.wav'), { force: true })
  const stems = []
  for (const g of groups) {
    const w = path.join(work, 'stems', `${g}.wav`)
    if (multi) {
      await run('lame', ['--quiet', '--cbr', '-b', await fitKbps(w, 128), w, path.join(work, 'stems', `${g}.mp3`)], { cwd: work, timeout: 1800000 }) // 스템은 모두 같은 비트레이트(같은 프레임 자리 → 옮겨도 서로 같음)
      stems.push(g)
    }
    await fs.rm(w, { force: true })
  }
  let rep = null
  try { rep = JSON.parse(stdout.slice(stdout.lastIndexOf('{"seconds"') >= 0 ? stdout.lastIndexOf('{"seconds"') : stdout.indexOf('{'))) } catch { /* 요약 없음 */ }
  return { stems, rep }
}
async function midiToMp3(work) {
  // 시간 제한 30분(전에는 5분 — 1시간 넘는 연습곡 모음이 걸려 MuseScore MP3로 넘어갔고 그것도 잘렸음). 실패하면 만들다 만 파일을 지움
  try {
    await run('fluidsynth', ['-ni', '-g', '0.8', '-r', '44100', '-F', 'score.wav', SF2, 'score.mid'], { cwd: work, timeout: 1800000, maxBuffer: 8 * 1024 * 1024 })
    await run('lame', ['--quiet', '--cbr', '-b', await fitKbps(path.join(work, 'score.wav'), 128), 'score.wav', 'score.mp3'], { cwd: work, timeout: 1800000 }) // CBR: 위 midiToMp3Modu 설명 참고(VBR은 중간 재생이 어긋남)
  } catch (e) { await fs.rm(path.join(work, 'score.mp3'), { force: true }); throw e } finally { await fs.rm(path.join(work, 'score.wav'), { force: true }) }
}

// ── 소리를 악보의 실제 연주 순서로 (2026-12-27, 대표 12/26 "every breath you take … 악보와 음원이 안맞아" → 12/27 "좋아") ──
// MuseScore는 D.S.·D.C.·코다를 따라가지 않는 악보가 있어 소리가 악보보다 짧거나 순서가 다름. 실제 순서(scores.ss_marks.o)가 저장된 악보는
// MIDI를 마디째 그 순서로 이어 붙여(reorder.mjs) 새로 연주하고, 마디 시각(measures.json)에 order:'ss'를 적음 → 사이트가 그 순서로 따라감.
// 순서가 이미 같거나, 저장된 순서가 없거나, 마디 수가 다르면(악보를 바꾼 뒤 등) 손대지 않음(null). 못 이으면 { why }
// 여러 마디 쉼표(MuseScore는 한 마디로 셈)가 있는 악보는 악보의 마디 수대로 나눠 놓고 견줌
async function toScoreOrder(id, midi, mj) {
  if (!mj?.measures?.length || mj.order === 'ss') return null
  const { data, error } = await sb.from('scores').select('file_path, o:ss_marks->o, n:ss_marks->n').eq('id', id).maybeSingle()
  if (error) throw new Error('연주 순서 읽기 실패: ' + error.message)
  const o = data?.o
  if (!Array.isArray(o) || !o.length) return null
  if (data.n != null && Number(data.n) !== mj.measures.length) {
    if (!/\.(musicxml|xml)$/i.test(data.file_path ?? '') || Number(data.n) < mj.measures.length) return null
    const { data: b } = await sb.storage.from('scores').download(data.file_path)
    const wide = b && expandRests(mj, multiRests(await b.text()), Number(data.n))
    if (!wide) return null
    mj = wide
  }
  if (sameOrder(playedOrder(mj), o)) return null
  return reorder(midi, mj, o)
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
    const { inName } = await prepare(score, work, { repeats: true })
    const base = `out/${id}`
    const t0 = Date.now()
    if (FLUID === null) { FLUID = await hasFluid(); log('소리 만들기 방식', FLUID ? 'FluidSynth(MIDI → MP3)' : 'MuseScore MP3') }
    if (MODU === null) { MODU = await hasModu(); log('새 렌더러', MODU ? `켜짐(${MODU_RENDER})` : '없음 — FluidSynth') }
    const errors = await exportAll(inName, FLUID || MODU ? ['score.mpos', 'score.mid'] : ['score.mpos', 'score.mp3'], work)
    // 마디 시각을 먼저 만들고, 소리가 악보의 되돌이를 건너뛰는 악보면 MIDI를 악보 순서로 이어 붙임(소리는 아래에서 그 MIDI로 만듦)
    let mj = null
    if (await exists(path.join(work, 'score.mpos'))) {
      try {
        mj = parseMpos(await fs.readFile(path.join(work, 'score.mpos'), 'utf8'), [{ w: 1, h: 1 }])
        mj.coords = false // 화면은 SVG가 그림 → 좌표는 안 씀, 마디 시각(t)만 씀
      } catch (e) { errors.push('measures: ' + e.message) }
    }
    // 되돌이표에서 되돌아갈 때 MuseScore MIDI는 빠르기를 되돌리지 않음(마디 시각은 맞음) → MIDI의 빠르기를 마디 시각에 맞게 다시 적음
    // (2026-12-27 대표 "전수조사 해서 알아바" — One Piece #3151은 두 번째 바퀴가 절반 빠르기였음). 악보 순서로 잇기 전에 해야 자리가 맞음
    if (mj && (await exists(path.join(work, 'score.mid'))) && /\.(musicxml|xml)$/i.test(inName)) {
      try {
        const m0 = await fs.readFile(path.join(work, 'score.mid'))
        const ft = fixTempo(m0.buffer.slice(m0.byteOffset, m0.byteOffset + m0.length), mj, await fs.readFile(path.join(work, inName), 'utf8'))
        if (ft) { await fs.writeFile(path.join(work, 'score.mid'), ft.midi); log('MIDI 빠르기 고침', id, `가장 큰 차이 ${ft.was.toFixed(2)}초 → ${ft.now.toFixed(2)}초`) }
      } catch (e) { errors.push('tempo: ' + String(e.message).split('\n')[0]) }
    }
    if (mj && (await exists(path.join(work, 'score.mid')))) {
      try {
        const ro = await toScoreOrder(id, await fs.readFile(path.join(work, 'score.mid')), mj)
        if (ro?.midi) { await fs.writeFile(path.join(work, 'score.mid'), ro.midi); mj = ro.mj; log('악보 순서로 이음', id, `${ro.bars}마디 · ${ro.segs}토막 · ${ro.seconds.toFixed(0)}초`) }
        else if (ro?.why) log('악보 순서로 못 이음', id, ro.why)
      } catch (e) { errors.push('order: ' + String(e.message).split('\n')[0]) }
    }
    let stems = []
    let snd = null // 소리 표시(modu-lms supabase/157_resound.sql): modu1 = 새 소리, keep:… = 예전 소리 그대로 두는 악기, fail:… = 새 소리 실패
    if (MODU && (await exists(path.join(work, 'score.mid')))) {
      try {
        const pr = await planRender(id, work)
        if (pr.ok) {
          checkMem(await fs.readFile(path.join(work, 'score.mid')), pr.n)
          const r = await midiToMp3Modu(work, pr.cfg)
          const skipped = Object.keys(r.rep?.skippedChannels ?? {}).filter((c) => !pr.quiet.includes(Number(c)))
          if (skipped.length) throw new Error('소리를 못 낸 채널: ' + skipped.join(','))
          stems = r.stems; snd = 'modu1'
        } else snd = pr.why
      } catch (e) { errors.push('modu-render: ' + String(e.message).split('\n')[0]); stems = []; snd = e instanceof MemError ? 'fail:mem' : 'fail:render'; await fs.rm(path.join(work, 'score.mp3'), { force: true }); await fs.rm(path.join(work, 'score.wav'), { force: true }) }
    }
    if (!(await exists(path.join(work, 'score.mp3'))) && FLUID && (await exists(path.join(work, 'score.mid')))) {
      try { await midiToMp3(work) } catch (e) { errors.push('fluidsynth: ' + String(e.message).split('\n')[0]) }
    }
    if (!(await exists(path.join(work, 'score.mp3')))) {
      // FluidSynth가 안 되면 MuseScore로 한 번 더. 시간 제한에 걸리면 만들다 만(앞부분만 있는) 파일이 남으므로 지움
      // — 전에는 그 잘린 파일이 그대로 올라갔음(하농·체르니 모음 7개, 2026-12-15 찾음)
      // 악보 순서로 이은 MIDI가 있으면 뮤즈스코어 소리는 순서가 다르므로 쓰지 않음
      if (mj?.order === 'ss') errors.push('악보 순서로 이은 소리를 만들지 못함')
      else try { await mscore(['-o', 'score.mp3', inName], work) } catch (e) { errors.push('score.mp3: ' + e.message.split('\n')[0]); await fs.rm(path.join(work, 'score.mp3'), { force: true }) }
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
    if (MODU) patch.snd = snd
    if (files.includes('score.mid')) patch.midi_path = `${base}/score.mid`
    // MP3 형식 표시(156_mp3_cbr.sql): 고정 비트레이트면 'cbr', 아니면(뮤즈스코어가 직접 만든 것 등) 비워 둬서 아래 'CBR 바꾸기'가 나중에 손봄
    try { patch.mp3_fmt = mp3Kind(await fs.readFile(path.join(work, 'score.mp3'))) === 'cbr' ? 'cbr' : null } catch { patch.mp3_fmt = null }
    if (mj) {
      try {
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

// ── 변환 서버 조종·상태(modu-lms supabase/157_resound.sql의 convert_ctl) ──
// 'resound' = {"mode": "off" | "pilot" | "all", "par": 동시에 몇 개}  ← 관리자가 SQL 편집기에서 바꿈(서버에 들어오지 않고 조종)
// 'render'  = 이 서버가 적는 상태(설치된 렌더러 판·설치 기록 끝부분·바꾸기 진행)
let ctlCache = { at: 0, v: { mode: 'off' } }
async function resoundCtl() {
  if (Date.now() - ctlCache.at > 30000) {
    const { data, error } = await sb.from('convert_ctl').select('value').eq('key', 'resound').maybeSingle()
    if (!error) ctlCache = { at: Date.now(), v: data?.value ?? { mode: 'off' } }
  }
  return ctlCache.v
}
async function setStatus(patch) {
  try {
    const { data } = await sb.from('convert_ctl').select('value').eq('key', 'render').maybeSingle()
    const value = { ...(data?.value ?? {}), ...patch, at: new Date().toISOString(), cpus: os.cpus().length }
    await sb.from('convert_ctl').upsert({ key: 'render', value, updated_at: new Date().toISOString() })
  } catch { /* 상태 기록은 없어도 됨 */ }
}

// ── 새 렌더러를 스스로 설치·갱신 (2026-12-14) ──
// modu-lms(비공개 저장소)의 tools/modu-render 소스 묶음을 관리자가 악보 보관함 render/modu-render-<판>.tgz 에 올려 두면,
// 서버가 시작할 때 설치된 판(/opt/modu-render/VERSION)과 다르면 받아서 install-render.sh 로 빌드하고 악기 녹음을 받음.
// 설치하는 동안에도 새 악보는 예전 방식(FluidSynth)으로 계속 변환함. 끄기: RENDER_AUTO=0
const RENDER_VER = process.env.RENDER_VER || '2026-12-14b'
const RENDER_DIR = '/opt/modu-render'
let renderInstalling = false
async function ensureRender() {
  if (process.env.RENDER_AUTO === '0') return
  let cur = ''
  try { cur = (await fs.readFile(path.join(RENDER_DIR, 'VERSION'), 'utf8')).trim() } catch { /* 아직 없음 */ }
  if (cur === RENDER_VER) { await setStatus({ ver: cur, state: 'ready', error: null }); return }
  renderInstalling = true
  const logFile = '/var/log/modu-render-install.log'
  // 단계 표시(==)와 경고(!!) 줄은 따로 모아 앞에 붙임 — 끝부분만 보면 앞에서 난 경고(apt 실패 등)를 놓침
  const tailLog = async () => { try { const t = await fs.readFile(logFile, 'utf8'); const marks = t.split('\n').filter((l) => /^(==|!!)/.test(l)).join('\n').slice(-900); return marks + '\n…\n' + t.slice(-1500) } catch { return '' } }
  try {
    log('새 렌더러 설치 시작', RENDER_VER, cur ? `(지금 ${cur})` : '(처음)')
    await setStatus({ ver: cur || null, want: RENDER_VER, state: 'installing', log: '', error: null })
    const { data: blob, error } = await sb.storage.from('scores').download(`render/modu-render-${RENDER_VER}.tgz`)
    if (error || !blob) throw new Error('소스 묶음 받기 실패: ' + (error?.message ?? '빈 파일'))
    const src = path.join(RENDER_DIR, 'src', 'modu-render')
    await fs.rm(src, { recursive: true, force: true })
    await fs.mkdir(src, { recursive: true })
    const tgz = path.join(RENDER_DIR, 'src', 'modu-render.tgz')
    await fs.writeFile(tgz, Buffer.from(await blob.arrayBuffer()))
    await run('tar', ['-xzf', tgz, '-C', src], { timeout: 120000 })
    const here = path.dirname(new URL(import.meta.url).pathname)
    const timer = setInterval(() => { tailLog().then((t) => setStatus({ state: 'installing', log: t })) }, 60000)
    try {
      await run('bash', ['-c', `bash "${path.join(here, 'install-render.sh')}" "${RENDER_VER}" > ${logFile} 2>&1`], { timeout: 4 * 3600000, maxBuffer: 1024 * 1024 })
    } finally { clearInterval(timer) }
    MODU = null // 다음 변환에서 다시 확인
    log('새 렌더러 설치 끝', RENDER_VER)
    await setStatus({ ver: RENDER_VER, state: 'ready', log: await tailLog() })
  } catch (e) {
    log('새 렌더러 설치 실패', String(e.message).split('\n')[0])
    await setStatus({ state: 'install-failed', error: String(e.message).slice(0, 400), log: await tailLog() })
  } finally { renderInstalling = false }
}

// ── 기존 악보 소리를 새 소리로 바꾸기 (2026-12-14, 대표 "일단, 오늘 새로 만든 소리를 다 바꾸는 작업이 더 급한 작업이야") ──
// 순서: DB 함수 convert_next_snd('want' 먼저 → 합본, 많이 본 곡부터). 표시: scores.snd (modu-lms supabase/157_resound.sql)
// 보관함의 MIDI(변환 때 소리를 만든 바로 그 파일)를 받아 새 렌더러로 다시 만듦 → 마디 시각(measures.json)은 그대로 맞음.
// 안전장치: ① 소리 번호를 미리 보고 실제 녹음이 없는 악기는 그대로 둠(keep) ② 음을 못 낸 채널이 있거나 길이가 예전과 크게 다르면 올리지 않음(fail)
//          ③ 그사이 악보가 다시 변환됐으면 덮어쓰지 않음 ④ 8번 연속 실패하면 멈춤 ⑤ 새 악보 변환이 늘 먼저
// 조종: convert_ctl 'resound' {"mode": "pilot"} = snd가 'want'인 것만, {"mode": "all"} = 전부, {"mode": "off"} = 멈춤
let rsQueue = [], rsWaitUntil = 0, rsFailRun = 0, rsStop = false, rsDone = 0, rsKeep = 0, rsFail = 0, rsSecs = 0, rsLastStatus = 0
const rsSeen = new Map()
let rsTmpDir = os.tmpdir()
async function markSnd(id, snd, extra = {}) {
  const { error } = await sb.from('scores').update({ snd, ...extra }).eq('id', id)
  if (error) throw new Error('표시 실패: ' + error.message)
}
// 예전 MP3 길이(초): 모두 128k CBR(= 1초에 16,000바이트)로 바꿔 둔 것이라 파일 크기로 앎. 믹서 시범처럼 160k면 조금 길게 나오지만 확인 폭 안
async function oldSeconds(mp3Path) {
  try {
    const { data } = await sb.storage.from('scores').list(path.posix.dirname(mp3Path), { limit: 100 })
    const size = (data ?? []).find((x) => x.name === path.posix.basename(mp3Path))?.metadata?.size
    // 믹서용 소리 폴더(stems)가 있으면 새 렌더러가 160k로 만든 전체 소리(1초에 20,000바이트) — 다시 만들 때 길이를 잘못 재지 않게
    const multi = (data ?? []).some((x) => x.name === 'stems')
    return size ? size / (multi ? 20000 : 16000) : null
  } catch { return null }
}
// 이 악보를 어떤 소리로 만들지 정함: 악기·톤 고르기 규칙(convert_ctl 'inst_rules')이 켜져 있으면 그것으로(악보마다 설정 파일을 만들어 렌더러에 넘김),
// 아니면 렌더러 자동 배정(소리 번호·이름)으로. 새로 올린 악보(phaseAudio)와 기존 악보 바꾸기(resoundOne)가 같이 씀.
async function planRender(id, work, midi = null, dry = false) {
  const rules = await instRules()
  if (!rules?.on) {
    const v = moduVerdict(await moduPlan(work))
    return v.ok ? { ok: true, cfg: MODU_RENDER_CFG, quiet: [], picked: null, n: v.rows.length } : { ok: false, why: 'keep:' + v.why }
  }
  const info = midiInfo(midi ?? await fs.readFile(path.join(work, 'score.mid')))
  if (!info) throw new Error('MIDI를 읽지 못함')
  const { instruments, silent, ...plan } = instPlan(info, (await scoreCtx([id])).get(id), rules, await moduPresets())
  if (!dry) await sb.from('score_midi_info').upsert({ score_id: id, info, plan, plan_at: new Date().toISOString() })
  if (plan.verdict !== 'ok') return { ok: false, why: plan.verdict }
  const base = JSON.parse(await fs.readFile(MODU_RENDER_CFG, 'utf8'))
  delete base.auto // 채널은 모두 위에서 정함(자동 배정이 켜져 있으면 쌍둥이 채널까지 소리 냄)
  const cfg = path.join(work, 'config.json')
  await fs.writeFile(cfg, JSON.stringify({ ...base, presets: path.join(path.dirname(MODU_RENDER_CFG), 'presets.json'), instruments }))
  return { ok: true, cfg, quiet: silent ?? [], picked: Object.values(plan.ch).map((x) => String(x).split(' ')[0]).join(','), n: instruments.length }
}
// 악보 순서로 이어야 하는 악보인지 보고, 맞으면 이은 MIDI·마디 시각을 돌려줌(toScoreOrder 설명 참고). measures.json은 소리와 짝인 파일
async function orderedMidi(s, midi) {
  const { data: r } = await sb.from('scores').select('measures_path, stems').eq('id', s.id).maybeSingle()
  if (!r?.measures_path) return null
  const { data: blob } = await sb.storage.from('scores').download(r.measures_path)
  if (!blob) return null
  const ro = await toScoreOrder(s.id, midi, JSON.parse(await blob.text()))
  if (ro?.why) throw new Error('악보 순서로 못 이음: ' + ro.why)
  return ro ? { ...ro, measuresPath: r.measures_path, hadStems: !!r.stems?.length } : null
}
// 악보 순서로 바꾸기 전의 파일을 한 번만 옆에 남겨 둠(되돌릴 때: before-order/ 안의 것을 제자리로)
async function keepBefore(base) {
  const box = sb.storage.from('scores')
  // 이미 남긴 파일은 건너뜀(남기기가 모두 끝난 뒤에만 새 파일을 올리므로, 중간에 끊겼다 다시 해도 옛 파일이 새 파일로 덮이지 않음)
  const [{ data: h1 }, { data: h2 }] = await Promise.all([box.list(`${base}/before-order`, { limit: 100 }), box.list(`${base}/before-order/stems`, { limit: 20 })])
  const had = new Set([...(h1 ?? []).map((x) => x.name), ...(h2 ?? []).map((x) => `stems/${x.name}`)])
  const { data: top } = await box.list(base, { limit: 100 })
  const { data: st } = await box.list(`${base}/stems`, { limit: 20 })
  const names = [...(top ?? []).map((x) => x.name).filter((n) => ['score.mp3', 'score.mid', 'measures.json'].includes(n)), ...(st ?? []).filter((x) => /\.mp3$/.test(x.name)).map((x) => `stems/${x.name}`)]
  if (!names.includes('score.mp3') || !names.includes('measures.json')) throw new Error('예전 파일을 찾지 못해 바꾸지 않음')
  for (const n of names) {
    if (had.has(n)) continue
    const { error } = await box.copy(`${base}/${n}`, `${base}/before-order/${n}`)
    if (error) throw new Error(`예전 파일 남기기 실패(${n}): ` + error.message)
  }
}
async function resoundOne(s) {
  const work = await fs.mkdtemp(path.join(rsTmpDir, 'rs-'))
  try {
    const { data: blob, error } = await sb.storage.from('scores').download(s.midi_path)
    if (error || !blob) throw new Error('MIDI 받기 실패: ' + (error?.message ?? '빈 파일'))
    let midi = Buffer.from(await blob.arrayBuffer())
    const ro = await orderedMidi(s, midi)
    if (ro) midi = ro.midi
    await fs.writeFile(path.join(work, 'score.mid'), midi)
    const pr = await planRender(s.id, work, midi)
    // 새 소리로 만들지 않는 악기(우쿨렐레 등)나 메모리가 모자란 긴 곡: 순서를 바꿀 것이 없으면 예전 그대로.
    // 순서를 바꿔야 하면 예전과 같은 기본 소리로 — 단, 지금 믹서 소리가 있는 곡은 더 나빠지므로 그대로 두고 표시만(작업 공간에서 따로 만들어 올림)
    let basic = pr.ok ? null : pr.why
    if (pr.ok) try { checkMem(midi, pr.n) } catch (e) { if (!(e instanceof MemError)) throw e; if (!ro || ro.hadStems) { await markSnd(s.id, 'fail:mem'); return 'fail:mem ' + e.message } basic = 'fail:mem' }
    if (basic && !ro) { await markSnd(s.id, basic); return basic }
    const { cfg, quiet, picked } = pr
    const oldSec = ro ? null : await oldSeconds(s.mp3_path)
    if (basic) {
      if (FLUID === null) FLUID = await hasFluid()
      if (!FLUID) throw new Error('기본 소리를 만들 수 없음')
      await midiToMp3(work)
    }
    const { stems, rep } = basic ? { stems: [], rep: { seconds: ro.seconds } } : await midiToMp3Modu(work, cfg)
    if (!rep || !(rep.seconds > 1)) throw new Error('렌더 요약 없음')
    const skipped = Object.keys(rep.skippedChannels ?? {}).filter((c) => !quiet.includes(Number(c)))
    if (skipped.length) throw new Error('소리를 못 낸 채널: ' + skipped.join(','))
    if (ro && (rep.seconds < ro.seconds - 60 || rep.seconds > ro.seconds + 45)) throw new Error(`길이가 다름: 악보 순서 ${ro.seconds.toFixed(1)}초 · 새 ${rep.seconds.toFixed(1)}초`)
    const mp3 = await fs.readFile(path.join(work, 'score.mp3'))
    if (mp3Kind(mp3) !== 'cbr') throw new Error('만든 파일이 CBR이 아님')
    // 새 소리는 'MIDI 끝'까지는 반드시 나옴(렌더러가 보장). 예전 소리(FluidSynth)는 끝에 여운·빈 마디가 더 붙어 12~20초 긴 악보가 있어(피아노 4,000개 중 2개) 아래쪽은 10%까지 봐 줌
    if (oldSec && (rep.seconds < oldSec * 0.9 - 8 || rep.seconds > oldSec * 1.3 + 45)) throw new Error(`길이가 다름: 예전 ${oldSec.toFixed(1)}초 · 새 ${rep.seconds.toFixed(1)}초`)
    const { data: now } = await sb.from('scores').select('convert_status, converted_at, mp3_path, snd').eq('id', s.id).maybeSingle()
    if (!now || now.convert_status !== 'done' || now.mp3_path !== s.mp3_path || !sameTime(now.converted_at, s.converted_at) || (now.snd && now.snd !== 'want')) return '그사이 바뀜(건너뜀)'
    // 믹서용 소리 먼저 → 전체 소리 → 표시(중간에 끊겨도 전체 소리와 표시는 짝이 맞음)
    const base = path.posix.dirname(s.mp3_path)
    if (ro) await keepBefore(base)
    for (const g of stems) await upload(`${base}/stems/${g}.mp3`, path.join(work, 'stems', `${g}.mp3`), 'audio/mpeg')
    const { error: e2 } = await sb.storage.from('scores').upload(s.mp3_path, mp3, { contentType: 'audio/mpeg', upsert: true })
    if (e2) throw new Error('올리기 실패: ' + e2.message)
    if (ro) { // 소리와 마디 시각은 짝 — 소리 바로 다음에
      await fs.writeFile(path.join(work, 'measures.json'), JSON.stringify(ro.mj))
      await upload(ro.measuresPath, path.join(work, 'measures.json'), 'application/json')
      await upload(s.midi_path, path.join(work, 'score.mid'), 'audio/midi')
    }
    await markSnd(s.id, basic ?? 'modu1', { stems: stems.length ? [...stems, 'lead1000'] : null, mp3_fmt: 'cbr' })
    return `새 소리 ${ro ? `(악보 순서 ${ro.bars}마디 · ${ro.segs}토막) ` : ''}${basic ? `기본 소리[${basic}] ` : ''}${rep.seconds.toFixed(0)}초 · ${(mp3.length / 1e6).toFixed(1)}MB${stems.length ? ' · 믹서 ' + stems.join('+') : ''} · ${picked ?? Object.values(rep.auto ?? {}).map((x) => String(x).split(' ')[0]).join(',')}`
  } finally { await fs.rm(work, { recursive: true, force: true }) }
}
// 작업 폴더: 메모리(/dev/shm)에 넉넉히 자리가 있으면 거기(큰 서버에서 디스크가 병목이 되지 않게), 아니면 디스크
async function rsTmp() {
  try { const st = await fs.statfs('/dev/shm'); if (Number(st.bavail) * Number(st.bsize) > 6e9) return '/dev/shm' } catch { /* 없음 */ }
  return os.tmpdir()
}
const rsActive = new Set()
async function rsRefill(mode, par) {
  const { data, error } = await sb.rpc('convert_next_snd', { p_n: Math.max(20, par * 4), p_mode: mode })
  if (error) { log('새 소리로 바꾸기: 차례 조회 실패', error.message); return false }
  const have = new Set(rsQueue.map((x) => x.id))
  for (const r of data ?? []) if (!have.has(r.id) && !rsActive.has(r.id)) rsQueue.push(r)
  return true
}
// 'par'개를 쉬지 않고 돌림(하나가 끝나면 바로 다음 것). 새로 올라온 악보 변환(tick)과는 따로 돎.
// (12/14: 처음엔 90초마다 멈춰 '돌던 것이 다 끝나기'를 기다렸는데, 긴 곡 하나가 몇 분 걸리면 그동안 나머지 30자리가 놀았음 → 멈추지 않게 바꿈)
let rsRunning = false, rsT0 = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function resoundRun() {
  if (rsRunning || rsStop || renderInstalling || Date.now() < rsWaitUntil) return
  rsRunning = true
  try {
    let c = await resoundCtl()
    if (c.mode !== 'pilot' && c.mode !== 'all') return
    if (MODU === null) MODU = await hasModu()
    if (!MODU) { rsWaitUntil = Date.now() + 60000; return }
    rsTmpDir = await rsTmp()
    const running = new Set()
    const startOne = (s, par) => {
      rsActive.add(s.id)
      const t0 = Date.now()
      const seen = (rsSeen.get(s.id) ?? 0) + 1
      rsSeen.set(s.id, seen)
      const p = (async () => {
        try {
          if (seen > 3) throw new Error('같은 악보가 계속 돌아옴')
          const r = await resoundOne(s)
          rsFailRun = 0
          if (r.startsWith('keep:')) rsKeep++; else if (r.startsWith('새 소리')) { rsDone++; rsSecs += (Date.now() - t0) / 1000 }
          log('새 소리로 바꾸기', s.id, r, `${Math.round((Date.now() - t0) / 1000)}초`, `(바꿈 ${rsDone} · 그대로 ${rsKeep} · 실패 ${rsFail} · 동시에 ${par})`)
        } catch (e) {
          rsFailRun++; rsFail++
          const why = String(e.message).split('\n')[0].slice(0, 150)
          log('새 소리로 바꾸기 실패', s.id, why)
          await sb.from('scores').update({ snd: 'fail:' + why }).eq('id', s.id).then(() => {}, () => {})
        } finally { rsActive.delete(s.id); running.delete(p) }
      })()
      running.add(p)
    }
    if (!rsT0) rsT0 = Date.now()
    let par = 1
    const status = (extra = {}) => setStatus({ resound: { mode: c.mode, par, done: rsDone, keep: rsKeep, fail: rsFail, avgSec: rsDone ? Math.round(rsSecs / rsDone) : null, perMin: Math.round((rsDone + rsKeep) / Math.max(1, (Date.now() - rsT0) / 60000)), running: running.size, stopped: rsStop || undefined, ...extra } })
    for (;;) {
      c = await resoundCtl() // 30초마다 새로 읽음 → 조종 값을 off로 바꾸면 새로 시작하지 않고, 돌던 것만 마침
      const on = !rsStop && (c.mode === 'pilot' || c.mode === 'all')
      par = Math.max(1, Math.min(64, Number(c.par) || Math.max(1, os.cpus().length - 1)))
      if (on && rsQueue.length < par && !(await rsRefill(c.mode, par))) await sleep(5000)
      while (on && running.size < par && rsQueue.length) startOne(rsQueue.shift(), par)
      if (!running.size) {
        if (on) { log(`새 소리로 바꾸기(${c.mode}): 남은 것 없음 — 이번에 바꿈 ${rsDone} · 그대로 둠 ${rsKeep} · 실패 ${rsFail}`); rsWaitUntil = Date.now() + 2 * 60000 }
        await status({ idle: true })
        break
      }
      await Promise.race(running)
      if (rsFailRun >= 8) rsStop = true
      if (Date.now() - rsLastStatus > 60000) { rsLastStatus = Date.now(); await status() }
    }
    if (rsStop) log('새 소리로 바꾸기: 연속 실패 → 멈춤(원인을 고친 뒤 서비스를 다시 시작하면 이어서 함)')
  } finally { rsRunning = false }
}
setInterval(() => { resoundRun().catch((e) => log('새 소리로 바꾸기 오류', e.message)) }, 15000)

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
      const { data, error } = await sb.from('scores').select('id, title, composer, file_path, major').eq('convert_status', 'pending').order('created_at').limit(PAR_NEW > 1 ? PAR_NEW * 6 : 5)
      if (error) { log('조회 실패', error.message); break }
      const fresh = (data ?? []).filter(s => !seen.has(s.id))
      if (fresh.length) {
        const one = async (s) => {
          seen.add(s.id)
          const job = AUDIO_FIRST ? await phaseAudio(s) : await phase1(s)
          // 건너뛴 악보는 '이번 차례 처리함'에서 빼 둠 → 그사이 다시 공개(pending)되면 같은 차례 안에서도 바로 잡음
          if (job === 'skip') seen.delete(s.id)
          else if (job) later.push(job)
        }
        if (PAR_NEW === 1) for (const s of fresh) await one(s)
        else await Promise.all(Array.from({ length: PAR_NEW }, async () => { while (fresh.length) await one(fresh.shift()) }))
        continue
      }
      if (!(data ?? []).length && await promoteHold()) continue
      // 새 소리로 바꾸기는 따로 돎(resoundRun) — 여기서는 새로 올라온 악보와 나중 단계만
      const job = later.shift()
      // 할 일이 없으면 기존 VBR MP3를 CBR로(한 묶음) — 끝나면 이 차례를 마치고 바로 다음 차례
      if (!job) { again = await fixVbrSome(); break }
      if (job.extras) await Promise.all([job, ...(PAR_NEW > 1 ? later.filter((x) => x.extras).slice(0, PAR_NEW - 1) : [])].map((x, k) => { if (k) later.splice(later.indexOf(x), 1); return phaseExtras(x) }))
      else await phase2(job)
    }
  } catch (e) { log('차례 오류', e.message) } finally { busy = false }
  if (again) setImmediate(tick)
}

// ── 악보 MIDI 훑어보기 (2026-12-14) ──
// 기타·베이스·밴드 악보의 MIDI는 소리 번호가 전부 0(피아노)이라, 새 소리로 바꿀 때 악기·톤을 파트 이름·음역·곡 분류로 골라야 함
// (대표 12/14 "오늘 새로 만든 소리를 다 바꾸는 작업"). 기준을 정하려고 먼저 모든 악보의 채널별 이름·소리 번호·음 수·음역·동시 발음 수를
// score_midi_info 표에 모음(modu-lms supabase/159). 켜기: convert_ctl 'survey' = {"on": true}. 소리·파일은 건드리지 않음(읽기만).
function midiInfo(m) {
  if (m.length < 22 || m.toString('latin1', 0, 4) !== 'MThd') return null
  const ntr = m.readUInt16BE(10), div = m.readUInt16BE(12)
  let p = 8 + m.readUInt32BE(4)
  const ch = {}, prog = {}, tracks = []
  const get = (c) => (ch[c] ??= { name: null, track: null, n: 0, lo: 127, hi: 0, poly: 0, sum: 0 })
  for (let t = 0; t < ntr && p + 8 <= m.length; t++) {
    if (m.toString('latin1', p, p + 4) !== 'MTrk') break
    const len = m.readUInt32BE(p + 4)
    let q = p + 8
    const end = Math.min(m.length, q + len)
    let rs = 0, nm = '', notes = 0, muted = false
    const now = {} // 채널별 지금 울리는 음 수
    const vlq = () => { let v = 0, b; do { b = m[q++]; v = (v << 7) | (b & 127) } while ((b & 128) && q < end); return v }
    while (q < end) {
      vlq()
      let st = m[q]
      if (st & 128) { q++; if (st < 0xf0) rs = st } else st = rs
      if (st === 0xff) { const ty = m[q++]; const l = vlq(); if (ty === 3) nm = m.toString('utf8', q, Math.min(end, q + l)).slice(0, 60); q += l }
      else if (st === 0xf0 || st === 0xf7) { const l = vlq(); q += l }
      else if (st < 0x80) break // 깨진 트랙
      else {
        const hi = st & 0xf0, c = (st & 15) + 1
        if (hi === 0xc0) { if (!(c in prog)) prog[c] = m[q]; q += 1 }
        else if (hi === 0xd0) q += 1
        else {
          const a = m[q], b = m[q + 1]
          if (hi === 0x90 && b > 0) {
            notes++
            if (!muted) { // 소리 끈 쌍둥이 트랙의 음은 세지 않음
              const o = get(c)
              if (o.name == null) { o.name = nm; o.track = t }
              o.n++; o.sum += a; if (a < o.lo) o.lo = a; if (a > o.hi) o.hi = a
              now[c] = (now[c] ?? 0) + 1; if (now[c] > o.poly) o.poly = now[c]
            }
          } else if (hi === 0x80 || hi === 0x90) { if (now[c] > 0) now[c]-- }
          else if (hi === 0xb0 && a === 7 && notes === 0) muted = b === 0 // 첫 음 전 볼륨 0 = 뮤즈스코어 TAB 쌍둥이 트랙(렌더러가 건너뜀)
          q += 2
        }
      }
    }
    tracks.push({ name: nm, notes, muted })
    p = end
  }
  const out = {}
  for (const [c, o] of Object.entries(ch)) out[c] = { name: o.name, track: o.track, prog: prog[c] ?? null, n: o.n, lo: o.lo, hi: o.hi, avg: Math.round(o.sum / o.n), poly: o.poly }
  return { ntr, div, ch: out, tracks: tracks.slice(0, 40) }
}
let surveyBusy = false
async function surveySome() {
  if (surveyBusy) return
  surveyBusy = true
  try {
    const { data: c } = await sb.from('convert_ctl').select('value').eq('key', 'survey').maybeSingle()
    if (!c?.value?.on) return
    let total = 0
    for (let round = 0; round < 60; round++) {
      const { data, error } = await sb.rpc('convert_next_midi_info', { p_n: 300 })
      if (error) { log('훑어보기: 목록 실패', error.message); return }
      if (!data?.length) {
        await sb.from('convert_ctl').upsert({ key: 'survey', value: { on: false, done: true, at: new Date().toISOString() }, updated_at: new Date().toISOString() })
        log('훑어보기 끝', total)
        return
      }
      const rows = []
      let i = 0
      await Promise.all(Array.from({ length: 12 }, async () => {
        for (;;) {
          const s = data[i++]
          if (!s) return
          try {
            const { data: blob, error: e } = await sb.storage.from('scores').download(s.midi_path)
            if (e || !blob) throw new Error(e?.message ?? '파일 없음')
            rows.push({ score_id: s.id, info: midiInfo(Buffer.from(await blob.arrayBuffer())) ?? { error: 'MIDI 아님' } })
          } catch (e) { rows.push({ score_id: s.id, info: { error: String(e.message).slice(0, 120) } }) }
        }
      }))
      const { error: e2 } = await sb.from('score_midi_info').upsert(rows)
      if (e2) { log('훑어보기: 저장 실패', e2.message); return }
      total += rows.length
    }
  } finally { surveyBusy = false }
}
setInterval(() => { surveySome().catch((e) => log('훑어보기 오류', e.message)) }, 30000)

// ── 악보 반복표 훑어보기 (2026-12-15) ──
// 시작 반복표 없는 끝 반복표(scorefix.mjs 설명)가 있는 악보가 몇 개인지 — 모든 MusicXML 원본을 읽어 score_rep_info 표에 모음(modu-lms supabase/168).
// 켜기: convert_ctl 'repsurvey' = {"on": true}. 소리·파일은 건드리지 않음(읽기만).
let repBusy = false
async function repSurveySome() {
  if (repBusy) return
  repBusy = true
  try {
    const { data: c } = await sb.from('convert_ctl').select('value').eq('key', 'repsurvey').maybeSingle()
    if (!c?.value?.on) return
    let total = 0
    for (let round = 0; round < 60; round++) {
      const { data, error } = await sb.rpc('convert_next_rep_info', { p_n: 200 })
      if (error) { log('반복표 훑어보기: 목록 실패', error.message); return }
      if (!data?.length) {
        await sb.from('convert_ctl').upsert({ key: 'repsurvey', value: { on: false, done: true, at: new Date().toISOString() }, updated_at: new Date().toISOString() })
        log('반복표 훑어보기 끝', total)
        return
      }
      const rows = []
      let i = 0
      await Promise.all(Array.from({ length: 8 }, async () => {
        for (;;) {
          const s = data[i++]
          if (!s) return
          try {
            const { data: blob, error: e } = await sb.storage.from('scores').download(s.file_path)
            if (e || !blob) throw new Error(e?.message ?? '파일 없음')
            rows.push({ score_id: s.id, info: repeatInfo(Buffer.from(await blob.arrayBuffer()).toString('utf8')) })
          } catch (e) { rows.push({ score_id: s.id, info: { error: String(e.message).slice(0, 120) } }) }
        }
      }))
      const { error: e2 } = await sb.from('score_rep_info').upsert(rows)
      if (e2) { log('반복표 훑어보기: 저장 실패', e2.message); return }
      total += rows.length
    }
  } finally { repBusy = false }
}
setInterval(() => { repSurveySome().catch((e) => log('반복표 훑어보기 오류', e.message)) }, 30000)

// ── 악기·톤 고르기 (2026-12-14) ──
// 사이트 악보 MIDI는 소리 번호가 거의 다 0(피아노) → 채널마다 파트 이름·음역·곡 분류·장르로 악기 종류(kind)와 톤(preset)을 고름.
// 규칙은 DB에 둠(convert_ctl 'inst_rules') — 서버를 다시 켜지 않고 다듬을 수 있게. 규칙 모양·지금 값: modu-lms supabase/160.
//   kinds: 위에서부터 처음 맞는 규칙의 kind (keep = 이 악보는 예전 소리 그대로 · @prog = 소리 번호를 믿음)
//   tones[kind]: 위에서부터 처음 맞는 규칙의 preset, 없으면 defaults[kind]
//   조건(모두 선택, 함께 맞아야 함): name·notName(정규식, 대소문자 무시) · cat(곡·강의 분류 중 하나) · genre · notGenre ·
//     progMin/Max · avgMin/Max · loMin/Max · hiMin/Max · polyMin/Max · nMin/Max · sameMin/Max(같은 종류 채널 수) · othersMin/Max(다른 종류 채널 수, 톤 규칙에서만) · chansMin/Max(드럼·쌍둥이 뺀 채널 수) · drumsMin/Max(드럼 있으면 1)
//   고르는 순서: first 표시 규칙 → 이름 규칙(이름 앞 12자 — 이름이 깨져 뒤에 다른 악기 글자가 붙은 악보가 있음) → 이름 규칙(전체 이름) → 이름 조건 없는 규칙.
const rxCache = new Map()
// 규칙의 정규식에는 역슬래시를 쓰지 않음(SQL·JSON에 옮길 때 깨지기 쉬움): 낱말 경계는 < 와 > 로 적음 — '<gt>' = 낱말 gt
const rx = (p) => { let r = rxCache.get(p); if (!r) { r = new RegExp(String(p).replace(/[<>]/g, '\\b'), 'iu'); rxCache.set(p, r) } return r }
function ruleHit(r, f, name) {
  if (r.name != null && !rx(r.name).test(name)) return false
  if (r.notName != null && rx(r.notName).test(f.name)) return false // 빼는 조건은 늘 전체 이름으로
  if (r.cat && !r.cat.some((c) => f.cats.includes(c))) return false
  if (r.genre && !r.genre.some((g) => f.genres.includes(g))) return false
  if (r.notGenre && r.notGenre.some((g) => f.genres.includes(g))) return false
  for (const k of ['prog', 'avg', 'lo', 'hi', 'poly', 'n', 'same', 'others', 'chans', 'drums']) {
    if (r[k + 'Max'] != null && !(f[k] <= r[k + 'Max'])) return false
    if (r[k + 'Min'] != null && !(f[k] >= r[k + 'Min'])) return false
  }
  return true
}
// 고르는 순서: ① first 표시가 있는 규칙(위에서부터) ② 이름 규칙을 이름 앞 12자로 ③ 이름 규칙을 전체 이름으로 ④ 이름 조건이 없는 규칙(위에서부터)
const pickRule = (list, f) => {
  const L = list ?? [], head = f.name.slice(0, 12)
  return L.find((r) => r.first && ruleHit(r, f, f.name))
    ?? L.find((r) => !r.first && r.name != null && ruleHit(r, f, head))
    ?? (head === f.name ? null : L.find((r) => !r.first && r.name != null && ruleHit(r, f, f.name)))
    ?? L.find((r) => !r.first && r.name == null && ruleHit(r, f, f.name))
    ?? null
}
// 소리 번호(Program) → 소리 묶음. 실제 녹음·대표가 고른 합성 소리가 있는 번호만(moduVerdict와 같은 범위)
const progFine = (p) => (p >= 0 && p <= 5) || p === 7 || (p >= 16 && p <= 20) || (p >= 24 && p <= 39) || (p >= 80 && p <= 103)
const kindOf = (preset) => (/^(bass|synth-bass)/.test(preset) ? 'bass' : /^guitar/.test(preset) ? 'guitar' : /vocal/.test(preset) ? 'vocal' : 'keys')
function instPlan(info, ctx, rules, presets) {
  const own = [...new Set([...(ctx?.cats ?? []), ...(ctx?.course_cats ?? [])])]
  const cats = own.length ? own : (ctx?.root_cats ?? [])
  const genres = ctx?.genres ?? []
  const chans = Object.entries(info?.ch ?? {}).map(([c, v]) => ({ ch: Number(c), name: String(v.name ?? '').trim(), track: v.track ?? 0, prog: v.prog ?? 0, n: v.n, lo: v.lo, hi: v.hi, avg: v.avg, poly: v.poly, cats, genres })).sort((a, b) => a.ch - b.ch)
  const out = { v: rules.version ?? 0, cats, genres, ch: {} }
  if (!chans.length) return { ...out, verdict: 'keep:empty' }
  // 채널 10은 드럼. 다만 이름이 분명히 다른 악기면(채널 10에 피아노가 들어 있는 악보가 드물게 있음) 드럼으로 치지 않음 — rules.notDrums
  const isDrum = (c) => c.ch === 10 && !(rules.notDrums && rx(rules.notDrums).test(c.name))
  const hasDrums = chans.some(isDrum)
  let pitched = chans.filter((c) => !isDrum(c))
  // 쌍둥이 채널: 오선과 TAB이 서로 다른 채널에 같은 음으로 들어 있는 악보가 많음(5천여 개) → 하나만 소리 냄(안 그러면 모든 음이 두 번 울림)
  //  ① 이름·음 수·음역이 모두 같음 ② 이름이 같고 바로 옆 트랙이며 음 수가 10% 안, 음역이 같음(붙임줄 등으로 음 수만 조금 다른 TAB)
  const twin = new Map()
  const near = (a, b) => a.name === b.name && Math.abs(a.track - b.track) === 1 && Math.abs(a.n - b.n) * 10 <= Math.max(a.n, b.n)
  for (let i = 0; i < pitched.length; i++) for (let j = i + 1; j < pitched.length; j++) {
    const a = pitched[i], b = pitched[j]
    if (twin.has(a.ch) || twin.has(b.ch) || a.name !== b.name) continue
    if ((a.n === b.n && a.lo === b.lo && a.hi === b.hi && a.avg === b.avg) || (near(a, b) && a.lo === b.lo && a.hi === b.hi)) twin.set(b.ch, a.ch)
  }
  pitched = pitched.filter((c) => !twin.has(c.ch))
  for (const f of pitched) {
    f.chans = pitched.length; f.drums = hasDrums ? 1 : 0
    const k = pickRule(rules.kinds, f)
    f.kind = k?.kind ?? rules.defaultKind ?? 'keys'
    f.why = k?.id ?? 'default'
  }
  //  ③ 베이스: 이름이 같고 바로 옆 트랙, 음 수가 10% 안인데 음역만 다름(TAB 쪽을 옥타브 옮겨 적은 악보) → 낮은 쪽이 실제 소리
  for (let i = 0; i < pitched.length; i++) for (let j = i + 1; j < pitched.length; j++) {
    const a = pitched[i], b = pitched[j]
    if (twin.has(a.ch) || twin.has(b.ch) || a.kind !== 'bass' || b.kind !== 'bass' || !near(a, b)) continue
    if (a.avg <= b.avg) twin.set(b.ch, a.ch); else twin.set(a.ch, b.ch)
  }
  pitched = pitched.filter((c) => !twin.has(c.ch))
  for (const f of pitched) { f.chans = pitched.length; f.same = pitched.filter((x) => x.kind === f.kind).length; f.others = f.chans - f.same }
  let keep = null
  for (const f of pitched) {
    if (f.kind === 'keep') { keep ??= 'keep:' + f.why; f.preset = '-'; continue }
    if (f.kind === '@prog') {
      const r = (presets?.programs ?? []).find((x) => f.prog >= x.from && f.prog <= x.to)
      if (!r || (r.preset !== 'guide-vocal' && !progFine(f.prog))) { keep ??= 'keep:prog' + f.prog; f.preset = '-'; continue }
      f.preset = r.preset
      f.kind = kindOf(f.preset)
      continue
    }
    // 실제 녹음이 없는 악기의 소리 번호(현악기·관악기 등)가 들어 있으면 예전 소리 그대로 둠 — 이름이 기타·베이스·보컬이면 이름을 믿음(번호가 틀린 악보가 있음)
    if (f.prog >= 1 && !progFine(f.prog) && (f.kind === 'keys' || f.kind === 'other')) { keep ??= 'keep:prog' + f.prog; f.preset = '-'; continue }
    // 소리 번호가 들어 있고(0이 아님) 이름으로 고른 종류와 같은 종류의 소리면 그 번호의 톤을 씀(기타프로에서 온 악보: 29 오버드라이브·30 디스토션 등)
    const pr = f.prog >= 1 && progFine(f.prog) ? (presets?.programs ?? []).find((x) => f.prog >= x.from && f.prog <= x.to) : null
    if (pr && kindOf(pr.preset) === f.kind) { f.preset = pr.preset; f.why += '/prog'; continue }
    const t = pickRule(rules.tones?.[f.kind], f)
    f.preset = t?.preset ?? rules.defaults?.[f.kind] ?? 'piano'
    f.why += '/' + (t?.id ?? 'default')
    if (presets && !presets[f.preset]) { keep ??= 'keep:nopreset-' + f.preset }
  }
  const drumPreset = rules.defaults?.drums ?? 'drums-rock'
  for (const f of chans) out.ch[f.ch] = isDrum(f) ? drumPreset : twin.has(f.ch) ? `= ${twin.get(f.ch)} [twin] ${f.name.slice(0, 24)}` : `${f.preset} [${f.why}] ${f.name.slice(0, 24)}`
  if (keep) return { ...out, verdict: keep }
  if (!hasDrums && !pitched.some((f) => f.preset !== 'guide-vocal')) return { ...out, verdict: 'keep:vocal-only' }
  // 렌더러에 넘길 악기 목록 — 채널을 모두 여기서 정함(렌더러 자동 배정은 끔 → 쌍둥이 채널은 소리 안 남). 자리(pan)는 렌더러 자동 배정과 같은 방식:
  // 첫 기타가 겹쳐 치는(double) 톤이면 좌우 두 벌, 그 뒤 기타는 좌우 번갈아, 패드·스트링은 살짝 좌우
  const instruments = []
  let guitarSeen = 0, padSeen = 0
  for (const f of pitched) {
    const base = { preset: f.preset, channels: [f.ch] }
    const isG = f.preset.startsWith('guitar')
    if (isG && presets?.[f.preset]?.double && guitarSeen === 0) {
      instruments.push({ ...base, name: `${f.ch}-${f.preset}-L`, pan: -0.75 }, { ...base, name: `${f.ch}-${f.preset}-R`, pan: 0.75 })
    } else {
      const o = { ...base, name: `${f.ch}-${f.preset}` }
      if (isG) o.pan = guitarSeen % 2 === 1 ? 0.4 : -0.4
      else if (/^(pad|strings)/.test(f.preset)) o.pan = padSeen++ % 2 === 0 ? -0.3 : 0.3
      instruments.push(o)
    }
    if (isG) guitarSeen++
  }
  if (hasDrums) instruments.push({ name: `10-${drumPreset}`, preset: drumPreset, channels: [10] })
  return { ...out, verdict: 'ok', instruments, silent: [...twin.keys()] }
}
let rulesCache = { at: 0, v: null }, presetsCache = null
async function instRules() {
  if (Date.now() - rulesCache.at > 30000) {
    const { data, error } = await sb.from('convert_ctl').select('value').eq('key', 'inst_rules').maybeSingle()
    if (!error) rulesCache = { at: Date.now(), v: data?.value ?? null }
  }
  return rulesCache.v
}
async function moduPresets() {
  if (!presetsCache) presetsCache = JSON.parse(await fs.readFile(path.join(path.dirname(MODU_RENDER_CFG), 'presets.json'), 'utf8'))
  return presetsCache
}
async function scoreCtx(ids) {
  const { data, error } = await sb.rpc('convert_score_ctx', { p_ids: ids })
  if (error) throw new Error('곡 분류 읽기 실패: ' + error.message)
  return new Map((data ?? []).map((r) => [r.id, r]))
}
// 미리 보기만(소리는 안 만듦): convert_ctl 'plan' = {"on": true} → score_midi_info.plan 에 판정을 적음. 규칙을 고친 뒤 다시 보려면 plan을 null로.
let planBusy = false
async function planSome() {
  if (planBusy) return
  planBusy = true
  try {
    const { data: c } = await sb.from('convert_ctl').select('value').eq('key', 'plan').maybeSingle()
    if (!c?.value?.on) return
    const rules = await instRules()
    if (!rules) { log('미리 보기: 규칙(inst_rules)이 없음'); return }
    const presets = await moduPresets()
    let total = 0
    for (let round = 0; round < 80; round++) {
      const { data, error } = await sb.rpc('convert_next_plan', { p_n: 400 })
      if (error) { log('미리 보기: 목록 실패', error.message); return }
      if (!data?.length) {
        await sb.from('convert_ctl').upsert({ key: 'plan', value: { on: false, done: true, n: total, at: new Date().toISOString() }, updated_at: new Date().toISOString() })
        log('미리 보기 끝', total)
        return
      }
      const ctx = await scoreCtx(data.map((r) => r.id))
      const at = new Date().toISOString()
      const rows = data.map((r) => { const p = instPlan(r.info, ctx.get(r.id), rules, presets); delete p.instruments; delete p.silent; return { score_id: r.id, info: r.info, plan: p, plan_at: at } })
      const { error: e2 } = await sb.from('score_midi_info').upsert(rows)
      if (e2) { log('미리 보기: 저장 실패', e2.message); return }
      total += rows.length
    }
  } finally { planBusy = false }
}
setInterval(() => { planSome().catch((e) => log('미리 보기 오류', e.message)) }, 20000)

// 서버가 2단계 도중에 재시작됐던 악보(페이지는 있는데 소리·오류 기록이 없음)를 다시 줄에 세움
// 서버가 다시 켜졌을 때 '변환 중'으로 남은 악보: 켜진 직후에는 아무것도 돌고 있지 않으므로 모두 멈춘 것.
// 자동으로 다시 줄 세우지는 않음(그 악보가 서버를 죽이는 것이면 끝없이 되풀이됨) — 소리가 있으면 그대로 'done', 없으면 'failed'
async function unstick() {
  const { data } = await sb.from('scores').select('id, title, mp3_path').eq('convert_status', 'converting').limit(200)
  for (const s of data ?? []) {
    const patch = s.mp3_path ? { convert_status: 'done', convert_error: '변환하다 서버가 다시 켜짐 — 예전 소리 그대로(다시 하려면 pending)' } : { convert_status: 'failed', convert_error: '변환하다 서버가 다시 켜짐(다시 하려면 pending)' }
    await sb.from('scores').update(patch).eq('id', s.id).eq('convert_status', 'converting')
    log('멈춰 있던 변환 정리', s.id, s.title, '→', patch.convert_status)
  }
}
async function recover() {
  await unstick().catch((e) => log('멈춘 변환 정리 실패', e.message))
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
await ensureSwap()
// 서버 상태를 DB에 남김(SQL 편집기에서 봄 — convert_ctl 'render'): 켜진 때·코드 판·메모리·스왑·새 소리가 들어가는 한도
await setStatus({ boot: { at: new Date().toISOString(), code: await run('git', ['rev-parse', '--short', 'HEAD']).then((r) => r.stdout.trim(), () => '?'), ramMb: Math.round(os.totalmem() / 1048576), swapMb: Math.round(SWAP_MB), root: process.getuid?.() === 0, fitMb: renderFits(0, 1).have, timeoutMin: RENDER_TIMEOUT / 60000 } })
ensureRender().catch(e => log('새 렌더러 확인 실패', e.message))
// 새 소리 파일을 구글 저장소로 복사(대표 12/26) — VM 메타데이터 copyout이 있을 때만 일함. 읽기만 하고, 따로 도는 프로그램이라 멈춰도 변환에는 영향 없음
// 자가 점검(대표 12/26 "켠 뒤에 원래 하던 소리 만들기가 잘 되는지 먼저 확인해 줘"): VM 메타데이터 selfcheck = 악보 id(쉼표로 여럿).
// 원본 악보를 받아 소리 단계와 같은 순서(MuseScore → 악기 고르기 → 새 렌더러 → MP3)로 임시 폴더에만 만들어 봄 — DB·보관함에는 아무것도 쓰지 않음.
// 결과는 직렬 포트 1에 'selfcheck' 줄로. 지금 사이트에 있는 소리의 크기(= 길이)와 견줌
let checkLast = ''
async function selfCheck() {
  const say = async (...a) => { log('selfcheck', ...a); await fs.appendFile('/dev/ttyS0', `selfcheck ${new Date().toISOString()} ${a.join(' ')}\r\n`).catch(() => {}) }
  const m = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/attributes/selfcheck', { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.text() : ''), () => '')
  const v = m.trim()
  if (!v || v === checkLast) return
  checkLast = v
  for (const id of v.split(',').map((x) => x.trim()).filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 5)) {
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'chk-'))
    const t0 = Date.now()
    try {
      const { data: s } = await sb.from('scores').select('id, title, composer, file_path, major, mp3_path').eq('id', id).maybeSingle()
      if (!s) throw new Error('악보 없음')
      if (!(await hasModu())) throw new Error('새 렌더러 없음')
      const { inName } = await prepare(s, work, { repeats: true })
      const errs = await exportAll(inName, ['score.mpos', 'score.mid'], work)
      const mj = parseMpos(await fs.readFile(path.join(work, 'score.mpos'), 'utf8'), [{ w: 1, h: 1 }])
      const bars = mj.measures.length
      const ro = await toScoreOrder(id, await fs.readFile(path.join(work, 'score.mid')), mj)
      if (ro?.midi) await fs.writeFile(path.join(work, 'score.mid'), ro.midi)
      const pr = await planRender(id, work, null, true)
      if (!pr.ok) throw new Error('악기 고르기: ' + pr.why)
      const r = await midiToMp3Modu(work, pr.cfg)
      const size = (await fs.stat(path.join(work, 'score.mp3'))).size
      const { data: ls } = await sb.storage.from('scores').list(path.posix.dirname(s.mp3_path), { limit: 100 })
      const now = (ls ?? []).find((x) => x.name === path.posix.basename(s.mp3_path))?.metadata?.size
      await say('성공', id.slice(0, 8), `마디 ${bars}`, ro ? `악보 순서 ${ro.why ?? `${ro.bars}마디·${ro.segs}토막·${ro.seconds.toFixed(0)}초`}` : '순서 그대로', `악기 ${pr.n}(${pr.picked ?? '-'})`, `스템 ${r.stems.length}`, `MP3 ${size}바이트`, `사이트 것 ${now}바이트`, `${Math.round((Date.now() - t0) / 1000)}초`, errs.length ? '경고 ' + errs.join(' | ').slice(0, 200) : '')
    } catch (e) { await say('실패', id.slice(0, 8), String(e.message).slice(0, 300)) } finally { await fs.rm(work, { recursive: true, force: true }) }
  }
  await say('끝')
}
setInterval(() => { selfCheck().catch((e) => log('자가 점검 오류', e.message)) }, 30000)
spawn(process.execPath, ['copyout.mjs'], { stdio: 'inherit' }).on('error', (e) => log('복사 프로그램을 켜지 못함', e.message))
recover().catch(e => log('복구 확인 실패', e.message)).finally(() => { tick(); setInterval(tick, INTERVAL) })
