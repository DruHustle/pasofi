#!/bin/bash
# Takes the two versions from Git and builds them: services, both websites, router pages. What is there already for the same commit stays.
#   NOW=COMMIT   the version under test (default: HEAD)      LIVE=COMMIT   the live version (default: origin/main)
#   PACKAGES=CHECKOUT   copies node_modules from that checkout instead of fetching them with "npm ci" (only if its lock files are the same)
# Afterwards ./images.sh makes the container images.
set -euo pipefail; cd "$(dirname "$0")"
lab=$PWD; repo=$(git rev-parse --show-toplevel); services="identity prepaid-access network notification assistant"
commit(){ git -C "$repo" rev-parse --verify "$1^{commit}"; }
# What the trials are about: the product's own files, without texts, tests and local tools. The same number means the same code.
code(){ git -C "$repo" ls-tree -r "$1" -- pasofi-backend pasofi-frontend/web | grep -vE '	.*(/local-tools/|/docs/|/test/|\.test\.|\.md$)' | git hash-object --stdin | cut -c1-10; }
copy(){ # copy FOLDER INTO [shared] : as a clone or, if "shared", with the same files behind both names, where the system can do that; otherwise a real copy
  local to; to="$2/$(basename "$1")"
  { [ "${3:-}" = shared ] && cp -al "$1" "$2/" 2>/dev/null; } || { rm -rf "$to"; cp -ac "$1" "$2/" 2>/dev/null; } || { rm -rf "$to"; cp -a "$1" "$2/"; }
}
source_of(){ # source_of VERSION COMMIT : the files of a commit, without its history
  [ "$(cat "src/$1/.commit" 2>/dev/null || true)" = "$2" ] && return
  echo "$1: files of ${2:0:8}"; rm -rf "src/$1" "build/$1"; mkdir -p "src/$1" "build/$1"
  git -C "$repo" archive "$2" pasofi-backend pasofi-frontend/web | tar -x -C "src/$1"; code "$2" > "src/$1/.code"; echo "$2" > "src/$1/.commit"
}
packages(){ # packages FOLDER : node_modules for both versions, fetched once where the lock files are the same
  local v f="$1"
  for v in now live; do
    [ -d "src/$v/$f/node_modules" ] && continue
    if [ "$v" = live ] && cmp -s "src/now/$f/package-lock.json" "src/live/$f/package-lock.json"; then copy "src/now/$f/node_modules" "src/live/$f" shared
    elif [ -n "${PACKAGES:-}" ]; then
      cmp -s "$PACKAGES/$f/package-lock.json" "src/$v/$f/package-lock.json" || { echo "$v: $f has another lock file than $PACKAGES" >&2; exit 1; }
      copy "$PACKAGES/$f/node_modules" "src/$v/$f"
    else echo "$v: packages of $f"; (cd "src/$v/$f" && npm ci --no-audit --no-fund --loglevel=error); fi
  done
}
website(){ # website VERSION NAME [SETTING] : nothing of this machine's settings gets into the pages
  [ -f "build/$1/$2/index.html" ] && return
  echo "$1: website ($2)"
  (cd "src/$1/pasofi-frontend/web" && rm -rf dist && env -i PATH="$PATH" HOME="$HOME" ${3:+"$3"} npm run --silent build) > "build/$1/$2.log" 2>&1 || { tail -30 "build/$1/$2.log"; exit 1; }
  mv "src/$1/pasofi-frontend/web/dist" "build/$1/$2"
}
version(){ # version NAME : everything that is built from its files
  local s
  for s in $services; do
    [ -f "src/$1/pasofi-backend/services/$s-service/dist/server.js" ] || { echo "$1: service $s"; (cd "src/$1/pasofi-backend/services/$s-service" && node node_modules/typescript/bin/tsc); }
  done
  website "$1" main; website "$1" portal VITE_PASOFI_HOTSPOT_PORTAL=1
  for s in K0 G0; do [ -d "build/$1/pages-$s" ] || node tools/pages.mjs "$lab/src/$1" "$lab/build/$1/pages-$s" "$s"; done
}
now=$(commit "${NOW:-HEAD}"); live=$(commit "${LIVE:-origin/main}")
source_of now "$now"; source_of live "$live"
for s in $services; do packages "pasofi-backend/services/$s-service"; done; packages pasofi-frontend/web
version now & a=$!; version live & b=$!; wait $a; wait $b
echo "built: version under test ${now:0:8} (code $(cat src/now/.code)), live version ${live:0:8} (code $(cat src/live/.code))"
