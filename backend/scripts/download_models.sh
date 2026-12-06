#!/usr/bin/env bash
# Clone the pinned upstream source code the detectors need (weights: download_public_assets.sh models).
#
#   download_models.sh                 everything the app runs: core + poc-artifacts (default)
#   download_models.sh core            AASIST and DeepfakeBench only
#   download_models.sh poc-artifacts   CNNDetection, ASVspoof 2021 (LFCC-LCNN) and SOFTNet only
#   download_models.sh alternatives    Effort and Nes2Net, research alternatives used by experiments
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p vendor models/aasist models/efficientnetb4
clone_pinned() {
  local url="$1" target="$2" revision="$3"
  if [[ -e "$target" ]]; then
    if [[ "$(git -C "$target" rev-parse HEAD)" != "$revision" ]]; then
      printf 'Unexpected revision in %s; preserve it and choose a fresh checkout.\n' "$target" >&2
      exit 1
    fi
  else
    git clone "$url" "$target"
    git -C "$target" checkout --detach "$revision"
  fi
  git -C "$target" rev-parse HEAD > "$target/.deeptrace-revision"
}
core() {
  clone_pinned https://github.com/clovaai/aasist.git vendor/aasist a04c9863f63d44471dde8a6abcb3b082b07cd1d1
  clone_pinned https://github.com/SCLBD/DeepfakeBench.git vendor/DeepfakeBench f188b1c105465e2e5377eb536a95022ae0e4522d
}
poc_artifacts() {
  clone_pinned https://github.com/PeterWang512/CNNDetection.git vendor/CNNDetection ea0b5622365e3a9cd31d1b54b6b5971131a839ab
  clone_pinned https://github.com/asvspoof-challenge/2021.git vendor/asvspoof2021 9b33f5eca887bd3bf629e3fb79428cd9bb7ac972
  clone_pinned https://github.com/genbing99/SoftNet-SpotME.git vendor/SoftNet-SpotME dd43d1e1d5ae471998ceb3be3177e2d9517c58fd
}
alternatives() {
  mkdir -p models/effort models/nes2net
  clone_pinned https://github.com/YZY-stack/Effort-AIGI-Detection.git vendor/Effort-AIGI-Detection 96f5dea2b534d400cfd7003f053c7e93c8e16461
  clone_pinned https://github.com/Liu-Tianchi/Nes2Net_ASVspoof_ITW.git vendor/Nes2Net_ASVspoof_ITW c9fe1177f44040f002cb40def928332d2e261f1e
}
case "${1:-all}" in
  all) core; poc_artifacts ;;
  core) core ;;
  poc-artifacts) poc_artifacts ;;
  alternatives) alternatives ;;
  *) sed -n '2,7p' "$0" >&2; exit 2 ;;
esac
printf '%s\n' 'Pinned source installed. Next: bash backend/scripts/download_public_assets.sh models'
