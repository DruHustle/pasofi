#!/bin/bash
# Daily check of the Onesa sites that the PasoFi gateway answers itself. It opens every name
# through the gateway's public address, as a phone without a bundle does, and expects our own
# certificate with 21 days left, an answer of the site, and a refusal of every other site.
# A group is checked once its certificate is installed. Nothing is changed.
# shellcheck disable=SC2329 # The checks are called by name at the end.
set -euo pipefail
export LC_ALL=C
lib=/usr/local/lib/pasofi-onesa-sites
gateway=hotspot.pasofi.mobile.onesa.eu:443
pause=20
# shellcheck source=names.sh
. "$lib/names.sh"

served() { timeout 15 openssl s_client -connect "$1" -servername "$2" </dev/null 2>/dev/null | openssl x509 -outform PEM 2>/dev/null; }
status() { curl --silent --max-time 15 --connect-to "::$gateway" --output /dev/null --write-out '%{http_code}' "$@" || true; }

# Prints what is wrong with one name.
look() {
  local certificate code
  if ! certificate=$(served "$gateway" "$2"); then echo "$2: no connection"; return; fi
  [ "$certificate" = "$(openssl x509 -in "$secrets/$1.crt" -outform PEM)" ] || { echo "$2: not answered with our certificate"; return; }
  openssl x509 -noout -checkend 1814400 <<< "$certificate" >/dev/null || echo "$2: the certificate has less than 21 days left"
  code=$(status "https://$2/")
  # A site may ask for a sign-in or have no first page, but its gateway must reach it.
  case "$code" in [234]??) [ "$code" != 421 ] || echo "$2: refused by the gateway";; *) echo "$2: no answer of the site ($code)";; esac
}
stranger() {
  local code
  code=$(status --header 'Host: example.com' "https://$1/")
  [ "$code" = 421 ] || echo "$1: a request for another site got $code instead of 421"
}
# Cloudflare renews its own certificate for this name with a value at the same place as ours. It
# starts 30 days before the end, so 14 days left means that our alias may be in its way.
apex() { served onesa.eu:443 onesa.eu | openssl x509 -noout -checkend 1209600 >/dev/null 2>&1 || echo 'onesa.eu: the public certificate has less than 14 days left or cannot be read. Remove the alias _acme-challenge.onesa.eu until Cloudflare has renewed it'; }

checks=() count=0
for group in app others; do
  if [ ! -e "$secrets/$group.crt" ]; then echo "$group: no certificate installed, so not checked."; continue; fi
  choose "$group"
  for name in "${names[@]}"; do checks+=("look $group $name"); count=$((count + 1)); done
  checks+=("stranger ${names[0]}")
  [ "$group" = app ] || checks+=(apex)
done
[ "$count" -gt 0 ] || { echo 'No Onesa sites certificate is installed.' >&2; exit 1; }
# One lost connection must not wake anybody: a finding counts if it is there three times.
for attempt in 1 2 3; do
  findings='' again=()
  for one in "${checks[@]}"; do
    read -r -a words <<< "$one"
    found=$("${words[@]}")
    [ -z "$found" ] || { findings+="$found"$'\n'; again+=("$one"); }
  done
  [ -n "$findings" ] || { echo "$count names answer with our certificate and refuse other sites."; exit 0; }
  checks=("${again[@]}")
  [ "$attempt" = 3 ] || sleep "$pause"
done
printf '%s' "$findings" >&2
exit 1
