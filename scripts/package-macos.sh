#!/bin/bash
set -euo pipefail

usage() {
  printf 'Usage: %s --local|--signed\n' "$0" >&2
}

if [[ $# -ne 1 || ( "$1" != --local && "$1" != --signed ) ]]; then
  usage
  exit 2
fi
mode=$1
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  printf 'Packaging requires a native Apple Silicon macOS shell.\n' >&2
  exit 1
fi

cd "$(dirname "$0")/.."
version=$(node -p 'require("./src-tauri/tauri.conf.json").version')
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  printf 'Invalid release version.\n' >&2
  exit 1
fi

python3 scripts/third-party-notices.py --check
target_dir=$(cargo metadata --locked --no-deps --format-version 1 --manifest-path src-tauri/Cargo.toml |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')
app="$target_dir/release/bundle/macos/typo.app"
output="$target_dir/release-artifacts"
filename="typo_${version}_aarch64.dmg"
if [[ "$mode" == --local ]]; then
  export APPLE_SIGNING_IDENTITY=-
  unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
  unset APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH
else
  : "${APPLE_SIGNING_IDENTITY:?Set a Developer ID Application signing identity}"
  : "${APPLE_API_KEY:?Set the App Store Connect Team key ID}"
  : "${APPLE_API_ISSUER:?Set the App Store Connect Team issuer ID}"
  : "${APPLE_API_KEY_PATH:?Set the path to the Team key}"
  if [[ "$APPLE_SIGNING_IDENTITY" == - || ! -s "$APPLE_API_KEY_PATH" ]]; then
    printf 'The signed build needs a Developer ID identity and a readable API key.\n' >&2
    exit 1
  fi
  unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
fi

npm run tauri build -- --ci --bundles app -- --locked
codesign --verify --deep --strict "$app"
if [[ "$mode" == --signed ]]; then
  signature=$(codesign -dv --verbose=4 "$app" 2>&1)
  if [[ "$signature" != *'Authority=Developer ID Application:'* ]]; then
    printf 'The application lacks a Developer ID Application signature.\n' >&2
    exit 1
  fi
  xcrun stapler validate "$app"
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/typo-package.XXXXXXXX")
mounted=0
cleanup() {
  if [[ "$mounted" == 1 ]]; then
    hdiutil detach -quiet "$scratch/mount" || return
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
mkdir "$scratch/stage" "$scratch/mount"
ditto "$app" "$scratch/stage/typo.app"
cp LICENSE THIRD_PARTY_NOTICES.txt "$scratch/stage/"
ln -s /Applications "$scratch/stage/Applications"
dmg="$scratch/$filename"
hdiutil create -quiet -format UDZO -fs HFS+ -volname "Typo $version" -srcfolder "$scratch/stage" "$dmg"

if [[ "$mode" == --signed ]]; then
  codesign --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$dmg"
  xcrun notarytool submit "$dmg" --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" \
    --issuer "$APPLE_API_ISSUER" --wait --timeout 30m --output-format json > "$scratch/notary.json"
  python3 - "$scratch/notary.json" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as file:
    result = json.load(file)
if result.get("status") != "Accepted":
    raise SystemExit(f"Notarization failed ({result.get('id', 'no submission ID')}).")
PY
  xcrun stapler staple "$dmg"
  xcrun stapler validate "$dmg"
fi

hdiutil verify -quiet "$dmg"
hdiutil attach -quiet -readonly -nobrowse -mountpoint "$scratch/mount" "$dmg"
mounted=1
mounted_app="$scratch/mount/typo.app"
actual_version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$mounted_app/Contents/Info.plist")
test "$actual_version" = "$version"
test "$(lipo -archs "$mounted_app/Contents/MacOS/typo")" = arm64
test "$(readlink "$scratch/mount/Applications")" = /Applications
codesign --verify --deep --strict "$mounted_app"
for notice in LICENSE THIRD_PARTY_NOTICES.txt; do
  cmp "$notice" "$scratch/mount/$notice"
  cmp "$notice" "$mounted_app/Contents/Resources/$notice"
done
if [[ "$mode" == --signed ]]; then
  spctl --assess --type execute --verbose=4 "$mounted_app"
fi
hdiutil detach -quiet "$scratch/mount"
mounted=0

mkdir -p "$output"
(cd "$scratch" && shasum -a 256 "$filename" > SHA256SUMS)
mv "$dmg" "$scratch/SHA256SUMS" "$output/"
printf 'Package: %s/%s\nChecksum: %s/SHA256SUMS\n' "$output" "$filename" "$output"
