#!/usr/bin/env bash
# 새 렌더러(modu_render) 설치 — 변환 서버가 FluidSynth 대신 실제 악기 녹음 소리 + 믹서용 악기별 소리를 만들게 (대표 12/13·12/14)
# 사용(서버에서, 1회): sudo bash install-render.sh
# 필요: 디스크 여유 약 20GB(악기 녹음 ~14GB + 빌드), 메모리 2GB 이상(빌드 중). 끝나면 systemctl restart modumak-convert
# 녹음 출처·라이선스: modu-lms 저장소 tools/modu-render/README.md (CC0 · CC BY — 사이트 크레딧 필요한 것 있음)
set -euo pipefail
R=/opt/modu-render
export DEBIAN_FRONTEND=noninteractive
echo "== 1/5 빌드 도구"
apt-get update -qq
apt-get install -y -qq build-essential cmake git pkg-config libasound2-dev libfreetype-dev libsndfile1-dev lame unzip curl
install -d $R/src $R/kits $R/configs

echo "== 2/5 소스(JUCE 8 · sfizz · modu-render)"
cd $R/src
[ -d JUCE ] || git clone -q --depth 1 --branch 8.0.4 https://github.com/juce-framework/JUCE.git
[ -d sfizz ] || git clone -q --recursive https://github.com/sfztools/sfizz.git
# modu-lms는 비공개 저장소 → tools/modu-render 폴더만 이 서버에 복사해 둘 것(scp 또는 콘솔 업로드): $R/src/modu-render
[ -d modu-render ] || { echo "!! $R/src/modu-render 가 없음 — modu-lms/tools/modu-render 를 복사해 주세요"; exit 1; }

echo "== 3/5 sfizz 정적 라이브러리"
cd $R/src/sfizz && cmake -B build -DCMAKE_BUILD_TYPE=Release -DSFIZZ_JACK=OFF -DSFIZZ_RENDER=OFF -DSFIZZ_LV2=OFF -DSFIZZ_VST=OFF -DSFIZZ_AU=OFF -DSFIZZ_SHARED=OFF -DSFIZZ_TESTS=OFF -DSFIZZ_DEMOS=OFF -DSFIZZ_BENCHMARKS=OFF >/dev/null
cmake --build build -j"$(nproc)" >/dev/null

echo "== 4/5 modu_render"
cd $R/src/modu-render && cmake -B build -DCMAKE_BUILD_TYPE=Release -DJUCE_DIR=$R/src/JUCE -DSFIZZ_DIR=$R/src/sfizz -DSFIZZ_BUILD=$R/src/sfizz/build >/dev/null
cmake --build build -j"$(nproc)" >/dev/null
install -m 755 build/modu_render_artefacts/Release/modu_render $R/modu_render

echo "== 5/5 악기 녹음(공개 저장소)"
cd $R/kits
clone() { [ -d "$2" ] || git clone -q --depth 1 "https://github.com/sfzinstruments/$1.git" "$2"; }
clone DrumGizmo.MuldjordKit muldjord
clone SMDrums smdrums
clone virtuosity_drums virtuosity
clone karoryfer.black-and-blue-basses blackblue
clone karoryfer.growlybass growlybass
clone karoryfer.emilyguitar emilyguitar
clone Discord-SFZ-GM-Bank discord-gm
clone SalamanderGrandPiano salamander
clone GregSullivan.E-Pianos gs-epianos
# 모두의음악이 만든 sfz(신스·패드·가이드 등)와 사본(핑거·피크·슬랩 손질본)
mkdir -p modu-synth bmc-slap
cp $R/src/modu-render/kits-extra/{guide,organ,pad,strings,lead,synthbass}.sfz modu-synth/
cp $R/src/modu-render/kits-extra/emily_modu_pad.sfz emilyguitar/modu_pad.sfz
cp $R/src/modu-render/kits-extra/blackblue/modu-darkblack_pluck.sfz blackblue/Programs/
cp $R/src/modu-render/kits-extra/blackblue/maps/*.sfz blackblue/Programs/maps/
cp $R/src/modu-render/kits-extra/growlybass/modu_growlybass_dirty.sfz growlybass/
cp $R/src/modu-render/kits-extra/bmc_modu_slap.sfz bmc-slap/modu_slap.sfz
echo "!! 슬랩 녹음(BMC slap bass samples, CC BY 3.0, ccMixter)은 $R/kits/bmc-slap/ 에 flac 30개를 직접 넣어 주세요(대표 맥 다운로드 폴더에 받은 zip)"
cp $R/src/modu-render/configs/presets.json $R/configs/presets.json
cp $R/src/modu-render/configs/auto-site.json $R/configs/auto-site.json
echo "끝. 시험: $R/modu_render --config $R/configs/auto-site.json --midi 아무.mid --out /tmp/t.wav --stems /tmp/st"
echo "그다음: sudo systemctl restart modumak-convert (로그에 '새 렌더러 켜짐')"
