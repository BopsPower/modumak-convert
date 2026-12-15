# modumak-convert — 모두의음악 악보 변환 서버

모두의음악 새 사이트(modumak.co.kr)의 **모두 엔진** 악보를 만드는 서버. 모두플레이 변환 서버(BopsPower/moduplay `converter/`, 2026-11-11)에서 복사해 **따로 관리**(대표 11/11).
학원(모두플레이)과 계정·키·서버·Supabase를 같이 쓰지 않음.

## 하는 일 (2026-11-12부터 소리 먼저)
- 화면은 사이트가 브라우저에서 SVG로 그림(Verovio) → 변환 서버는 **소리(MP3) + 마디 시각(measures.json)** 을 먼저 만들어 `done`(AUDIO_FIRST, 기본 켬)
- 줄이 비면 PDF·MIDI(관리자 내려받기·유료 인쇄·실제 악기 소리용). 쪽 그림(PNG)은 안 만듦. `AUDIO_FIRST=0`이면 예전(모두플레이) 방식

## 예전 방식(AUDIO_FIRST=0)
- Supabase(modu-lms) `scores` 표에서 `convert_status = 'pending'`인 악보를 20초마다 가져옴
- 1단계: MuseScore 4 → PDF + 쪽 그림(PNG 150dpi) + 마디 위치표(`measures.json`) → `mark_converted`
- 2단계: MIDI · MusicXML · mscz · MP3
- 결과는 비공개 버킷 `scores`의 `out/<악보 id>/…` (볼 수 있는 회원만 읽음 — 31_songs.sql 보안 규칙)
- `hold` = 기다림(가져오기만 하고 변환 안 함)

## 설치 (GCP 프로젝트 modumak-score, VM modumak-convert, e2-small, 서울)
```
curl -fsSL https://raw.githubusercontent.com/BopsPower/modumak-convert/main/install.sh | sudo bash
sudo nano /etc/modumak-convert.env     # SUPABASE_SERVICE_KEY 는 대표가 직접 붙여넣기
sudo systemctl restart modumak-convert && sudo journalctl -u modumak-convert -f
```
비밀 키는 이 저장소에 절대 넣지 않음.

## 코드 갱신
VM 메타데이터 `startup-script`가 부팅할 때마다 `git pull` + 재시작 → GCP 콘솔에서 VM **재설정(Reset)** 만 누르면 최신 코드.
재설정 때 '그리는 중(converting)'이던 악보는 SQL로 `pending`으로 되돌림.

## 기존 VBR MP3 → CBR 바꾸기 (2026-12-14)
가변 비트레이트(VBR) MP3는 브라우저가 중간으로 옮길 때 실제 소리가 수백 ms~1초 넘게 어긋남(악보 싱크). 새로 만드는 MP3는 모두 `lame --cbr`.
11/12~12/13에 만든 12,852개는 할 일이 없을 때 하나씩 풀어서 CBR 128k로 다시 만들어 같은 자리에 덮어씀(`fixVbrSome`, 안전장치는 코드 주석).
- 진행: `select mp3_fmt is not null as done, count(*) from scores where mp3_path is not null group by 1;` · 실패: `mp3_fmt like 'fail:%'`
- CPU가 4개 이상이면 CPU 수만큼 한꺼번에(`FIX_VBR_PAR`로 바꿈). 끄기: `/etc/modumak-convert.env`에 `FIX_VBR=0`
- 빨리 끝내려면 VM을 잠깐 큰 것으로(중지 → 머신 유형 변경 → 시작), 끝나면 e2-small로 되돌림(결제 변경 = 대표 확인)

## 시작 반복표 없는 끝 반복표 · 긴 곡 (2026-12-15)
- 사운드슬라이스에서 내보낸 MusicXML에는 끝 반복표(:|)만 있고 시작 반복표(|:)가 없는 악보가 있음. MuseScore는 그때마다 **곡 맨 처음으로** 돌아가서
  하농 39번(360마디, 끝 반복표 36개)이 6,912마디·1시간 55분으로 불어났음. → 소리·마디 시각을 만들 때는 변환 전에 '앞의 끝 반복표 다음 마디'에
  시작 반복표를 넣음(`scorefix.mjs` `fixOrphanRepeats`, MuseScore에 넘기는 사본에만 · PDF는 원본 그대로). 사이트 화면의 연주 순서(`playedSeq`)와 같은 읽기.
- 시험: `node test-scorefix.mjs` (서버를 켜지 않음)
- 이미 변환해 둔 악보 중 같은 문제가 있는 것 세기: `convert_ctl` 'repsurvey' = `{"on": true}` → `score_rep_info`(modu-lms supabase/168). 읽기만 함.
  고치려면 그 악보를 `pending`으로(소리·마디 시각을 처음부터 다시 만듦).
- 소리 만들기가 시간 제한에 걸리면 만들다 만 MP3를 지움(전에는 앞부분만 있는 파일이 그대로 올라갔음). FluidSynth·lame 시간 제한 30분.
- 새 렌더러는 곡 전체를 메모리에 올림: 피아노 1대 1분에 약 116MB, 악기 하나 늘 때마다 1분에 약 37MB(+기본 110MB). 모자랄 것 같으면 건너뛰고
  `snd = 'fail:mem'`(새 악보는 FluidSynth 소리로 공개). 켜질 때 스왑이 없으면 8GB 스왑 파일(`/swapfile`)을 만듦(`SWAP_GB=0`이면 안 만듦) → e2-small(2GB)에서 피아노 약 28분 · 악기 7개 밴드 약 9분까지(스왑으로 넘어가면 느림, 렌더 시간 제한 60분). 큰 서버에서 다시 돌리려면 그 악보를 `pending`으로.
- 서버가 다시 켜질 때 '변환 중'으로 남은 악보는 스스로 정리함(소리가 있으면 `done`, 없으면 `failed` — 자동으로 다시 줄 세우지 않음).
