#!/bin/bash
# Fetches MikroTik's free test router (CHR, the version in tools/config.mjs) from MikroTik's own download server and checks it twice: against the checksum that
# MikroTik publishes beside it, and against the one written down here. The image stays in download/, which Git ignores. It is never passed on.
set -euo pipefail; cd "$(dirname "$0")"
version=$(sed -n "s/.*routerVersion = '\([0-9.]*\)'.*/\1/p" tools/config.mjs)
case $(uname -m) in
  x86_64) name=chr-$version.img.zip want=c78e8e24ca78d7f13496140e600702df07fe5c57d1a5d6d025654c8476ed2ed2;;
  arm64|aarch64) name=chr-$version-arm64.img.zip want=205e8408c61eeb0da7554e81b7ec508294b54b6d1a66d7e90fa57cd3f123a77e;;
  *) echo "no test router for $(uname -m)" >&2; exit 1;;
esac
sum(){ if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
file=download/$name; mkdir -p download
if [ -f "$file" ] && [ "$(sum "$file")" = "$want" ]; then echo "$name is here and its checksum is right"; exit 0; fi
fetch(){ curl --fail --silent --show-error --proto '=https' --retry 4 --retry-delay 3 --retry-all-errors --connect-timeout 15 --max-time 300 "https://download.mikrotik.com/routeros/$version/$1" -o "$2"; }
trap 'rm -f "$file.part" "$file.sha256"' EXIT
fetch "$name" "$file.part"; fetch "$name.sha256" "$file.sha256"
got=$(sum "$file.part"); published=$(grep -oE '^[0-9a-f]{64}' "$file.sha256")
if [ "$got" != "$published" ]; then echo "$name: the checksum differs from the one that MikroTik publishes" >&2; exit 1; fi
if [ "$got" != "$want" ]; then echo "$name: MikroTik now publishes another image than the one the trials were written for. Look into it, then write its checksum here: $got" >&2; exit 1; fi
mv "$file.part" "$file"; echo "$name: fetched from MikroTik, both checksums are right"
