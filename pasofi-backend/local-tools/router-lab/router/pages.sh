#!/bin/sh
# pages.sh SOURCE_FOLDER ROUTER_FOLDER : write pages into the router
. /lab/router/lib.sh
[ -n "$(g "file?name=$2&.proplist=.id" | jq -r '.[0].".id"//empty')" ] || q PUT file -d "{\"name\":\"$2\",\"type\":\"directory\"}"
for f in $1/*; do n=$2/$(basename $f); jq -n --arg n "$n" --rawfile c "$f" '{name:$n,contents:$c}' > /tmp/b
 id=$(g "file?name=$n&.proplist=.id" | jq -r '.[0].".id"//empty')
 if [ -n "$id" ]; then jq 'del(.name)' /tmp/b > /tmp/b2; q PATCH "file/$id" --data-binary @/tmp/b2; else q PUT file --data-binary @/tmp/b; fi; done
echo "$(g "file?.proplist=name" | jq -r '[.[]|select(.name|startswith("'$2'/"))]|length') files in $2, expected $(ls $1 | wc -l)"
