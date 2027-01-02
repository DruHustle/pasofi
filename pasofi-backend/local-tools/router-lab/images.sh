#!/bin/bash
# The container images of the lab: ./images.sh [now|live ...]   (default: now). Needs ./build.sh first. An image that is there for the same commit stays.
set -euo pipefail; cd "$(dirname "$0")"
project=$(sed -n "s/.*project = '\([a-z-]*\)'.*/\1/p" tools/config.mjs)
build(){ # the basic images come from Docker Hub and Alpine, which sometimes do not answer at once
  local n; for n in 1 2 3; do docker build --quiet --pull=false "$@" > /dev/null && return; echo "try $n did not work" >&2; sleep $((n*5)); done; return 1
}
image(){ # image NAME VERSION DOCKERFILE FOLDER
  local tag="$project-$1:$2" commit; commit=$(cat "src/$2/.commit")
  [ "$(docker image inspect -f '{{index .Config.Labels "pasofi.lab.commit"}}' "$tag" 2>/dev/null || true)" = "$commit" ] && return
  echo "image $tag"; build --label "pasofi.lab.commit=$commit" --tag "$tag" --file "$3" "$4"
}
echo "image $project-router"; build --tag "$project-router" --file tools/router.Dockerfile tools
for v in "${@:-now}"; do
  for s in identity prepaid-access network notification assistant; do image "$s" "$v" tools/service.Dockerfile "src/$v/pasofi-backend/services/$s-service"; done
  # The website's own Dockerfile wants the built pages and its nginx.conf side by side.
  rm -rf "build/$v/web"; mkdir "build/$v/web"; cp -R "build/$v/main" "build/$v/web/dist"; cp "src/$v/pasofi-frontend/web/nginx.conf" "build/$v/web/"
  image web "$v" "src/$v/pasofi-frontend/web/Dockerfile" "build/$v/web"; rm -rf "build/$v/web"
done
