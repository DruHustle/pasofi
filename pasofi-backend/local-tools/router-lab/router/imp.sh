#!/bin/sh
# imp.sh FILE : import one of PasoFi's router scripts as its README says, with the router named first
. /lab/router/lib.sh
n=$(basename $1); jq -n --arg n "$n" --rawfile c "$1" '{name:$n,contents:$c}' > /tmp/imp
id=$(g "file?name=$n&.proplist=.id" | jq -r '.[0].".id"//empty'); [ -n "$id" ] && q DELETE "file/$id"
q PUT file --data-binary @/tmp/imp; ros ":global pasofiRouter \"$SITE\"; /import file-name=$n verbose=no"
