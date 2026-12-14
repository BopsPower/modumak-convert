#!/usr/bin/env bash
# 새 렌더러(modu_render) 설치 — 변환 서버가 FluidSynth 대신 실제 악기 녹음 소리 + 믹서용 악기별 소리를 만들게 (대표 12/13·12/14)
# 보통은 변환 서버가 스스로 부름(convert.mjs ensureRender): 악보 보관함 render/modu-render-<판>.tgz 를 받아
#   /opt/modu-render/src/modu-render 에 풀어 둔 뒤  bash install-render.sh <판>
# 손으로 할 때: modu-lms/tools/modu-render 폴더(+ bmc-slap/*.flac)를 /opt/modu-render/src/modu-render 에 복사하고  sudo bash install-render.sh <판>
# 필요: 디스크 여유 약 15GB(악기 녹음 ~6GB + 받는 동안 2배 + 빌드), 메모리 2GB 이상(빌드 중).
# 받는 것은 모두 정해 둔 판(커밋) — 작업 공간에서 소리를 확인한 바로 그 판이라 결과가 같음.
# 녹음 출처·라이선스: modu-lms 저장소 tools/modu-render/README.md (CC0 · CC BY — 사이트 크레딧 필요한 것 있음)
set -euo pipefail
R="${MODU_RENDER_ROOT:-/opt/modu-render}"   # 시험할 때만 다른 폴더로
VER="${1:-manual}"
S=$R/src/modu-render
export DEBIAN_FRONTEND=noninteractive
echo "== $(date -u +%T) 1/6 빌드 도구"
# 켜진 직후에는 시스템 자동 업데이트가 apt를 잡고 있을 수 있어 잠금이 풀릴 때까지 기다림(최대 15분)
APT="apt-get -o DPkg::Lock::Timeout=900 -y -qq"
$APT update || echo "!! apt-get update 실패 — 이미 설치돼 있으면 계속"
# JUCE 보조 도구(juceaide)가 freetype2·fontconfig·X11 헤더를 씀 — fontconfig가 빠지면 freetype 헤더(ft2build.h)도 못 찾음(12/14 서버 첫 설치 실패 원인)
$APT install build-essential cmake git pkg-config patch unzip curl lame \
  libasound2-dev libfreetype-dev libfontconfig-dev libsndfile1-dev libx11-dev libxext-dev libxrender-dev \
  || echo "!! apt-get install 실패 — 이미 설치돼 있으면 계속"
$APT install libxrandr-dev libxinerama-dev libxcursor-dev libxcomposite-dev || echo "!! X11 덧붙임 패키지 설치 실패 — 없어도 되는 것"
pkg-config --exists freetype2 fontconfig alsa sndfile x11 xext || { echo "!! 개발 패키지가 모자람:"; pkg-config --print-errors --exists freetype2 fontconfig alsa sndfile x11 xext 2>&1 | head -6; exit 1; }
for c in g++ cmake git patch lame; do command -v $c >/dev/null || { echo "!! $c 가 없음"; exit 1; }; done
install -d $R/src $R/kits $R/configs
[ -f "$S/src/Main.cpp" ] || { echo "!! $S 에 소스가 없음"; exit 1; }

# 저장소의 정해 둔 판만 얕게 받기
fetch_at() { # 주소 폴더 커밋
  if [ -d "$2/.git" ] && [ "$(git -C "$2" rev-parse HEAD 2>/dev/null)" = "$3" ]; then return 0; fi
  rm -rf "$2"; mkdir -p "$2"
  git -C "$2" init -q
  git -C "$2" remote add origin "$1"
  git -C "$2" fetch -q --depth 1 origin "$3"
  git -C "$2" checkout -q FETCH_HEAD
}

echo "== $(date -u +%T) 2/6 소스(JUCE 8 · sfizz)"
cd $R/src
fetch_at https://github.com/juce-framework/JUCE.git JUCE 70ab2dbca5af5768dea1c1c2de71cff9f74e7c85
PATCH_SUM=$(sha256sum "$S/sfizz-wait-dispatch.patch" | cut -c1-16)
if [ ! -f "sfizz/.modu-patched-$PATCH_SUM" ]; then
  rm -rf sfizz
  fetch_at https://github.com/sfztools/sfizz.git sfizz f9336e5570d0e7c090904ebcceea1add9a49126b
  git -C sfizz submodule update -q --init --recursive --depth 1
  # 여러 개를 한꺼번에 렌더할 때 음이 끊기던 문제 고침(불러오기 요청이 아직 안 넘어간 것도 기다림) — modu-lms tools/modu-render/README.md
  patch -d sfizz -p1 < "$S/sfizz-wait-dispatch.patch"
  touch "sfizz/.modu-patched-$PATCH_SUM"
fi

echo "== $(date -u +%T) 3/6 sfizz 정적 라이브러리"
cd $R/src/sfizz
export CPM_SOURCE_CACHE=$R/src/.cpm
cmake -B build -DCMAKE_BUILD_TYPE=Release -DENABLE_LTO=OFF -DSFIZZ_JACK=OFF -DSFIZZ_RENDER=ON -DSFIZZ_SHARED=OFF -DSFIZZ_STATIC=ON -DSFIZZ_INSTALL=OFF >/dev/null
cmake --build build -j"$(nproc)" >/dev/null

echo "== $(date -u +%T) 4/6 modu_render"
cd "$S"
rm -rf build
cmake -B build -DCMAKE_BUILD_TYPE=Release -DJUCE_DIR=$R/src/JUCE -DSFIZZ_DIR=$R/src/sfizz -DSFIZZ_BUILD=$R/src/sfizz/build >/dev/null
cmake --build build -j"$(nproc)" >/dev/null
install -m 755 build/modu_render_artefacts/Release/modu_render $R/modu_render.new

echo "== $(date -u +%T) 5/6 악기 녹음(공개 저장소, 정해 둔 판)"
cd $R/kits
kit() { # 저장소 폴더 커밋 — 받은 뒤 .git은 지움(디스크 절반)
  [ -f "$2/.modu-$3" ] && return 0
  echo "   $2"
  fetch_at "https://github.com/sfzinstruments/$1.git" "$2" "$3"
  rm -rf "$2/.git"
  touch "$2/.modu-$3"
}
kit DrumGizmo.MuldjordKit           muldjord    fc165714974aa843125ce88597f341b31376e1d5
kit SalamanderGrandPiano            salamander  3382bf9496bba2486f5ab0de55a264d1dfc38404
kit karoryfer.black-and-blue-basses blackblue   6e7d674cdb41be7a54dbccb15472401ad01099b9
kit Discord-SFZ-GM-Bank             discord-gm  7a9c478fe331f94f246d33332f0adedb25bbbe27
kit karoryfer.emilyguitar           emilyguitar b4920dc662fd9cad6dcaccdeecffdd91c8725d8c
kit karoryfer.fashionbass           fashionbass 0703973b300a6bacb837602be9b588ab64732a72
# 모두의음악이 만든 sfz(신스·패드·안내 멜로디 등)와 손질본(핑거·피크·슬랩·기타: 앞 공백·음높이 맞춤)
X="$S/kits-extra"
mkdir -p modu-synth bmc-slap
cp "$X"/{guide,organ,pad,strings,lead,synthbass}.sfz modu-synth/
cp "$X/emily_modu_pad.sfz" emilyguitar/modu_pad.sfz
cp "$X"/emilyguitar/*.sfz emilyguitar/
cp "$X/blackblue/modu-darkblack_pluck.sfz" blackblue/Programs/
cp "$X"/blackblue/maps/*.sfz blackblue/Programs/maps/
cp "$X/fashionbass/modu_fashionbass_pick.sfz" fashionbass/
cp "$X/bmc_modu_slap.sfz" bmc-slap/modu_slap.sfz
# 슬랩 녹음(BMC slap bass samples, Bruce H. McCosar, CC BY 3.0)은 소스 묶음에 같이 들어 있음
if ls "$S"/bmc-slap/*.flac >/dev/null 2>&1; then cp "$S"/bmc-slap/*.flac bmc-slap/; else echo "!! 슬랩 녹음(bmc-slap/*.flac)이 묶음에 없음 — 슬랩 베이스 악보는 소리가 비게 됨"; fi
cp "$S/configs/presets.json" "$S/configs/auto-site.json" $R/configs/

echo "== $(date -u +%T) 6/6 시험 렌더"
T=$(mktemp -d)
for m in "$S"/selftest/*.mid; do
  [ -f "$m" ] || continue
  n=$(basename "$m" .mid)
  $R/modu_render.new --config $R/configs/auto-site.json --midi "$m" --out "$T/$n.wav" --stems "$T/st-$n" > "$T/$n.json"
  sz=$(stat -c %s "$T/$n.wav")
  [ "$sz" -gt 200000 ] || { echo "!! 시험 렌더 실패: $n ($sz 바이트)"; exit 1; }
  if grep -q '"skippedChannels": {"' "$T/$n.json"; then echo "!! 시험 렌더: 소리를 못 낸 채널 — $n"; tail -c 300 "$T/$n.json"; exit 1; fi
  echo "   $n ok ($sz 바이트)"
done
rm -rf "$T"
mv -f $R/modu_render.new $R/modu_render
echo "$VER" > $R/VERSION
df -h / | tail -1
echo "== $(date -u +%T) 끝. 판 $VER"
