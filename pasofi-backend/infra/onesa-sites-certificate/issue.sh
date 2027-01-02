#!/bin/bash
# The certificates for the Onesa sites that the PasoFi gateway answers itself.
#   pasofi-onesa-sites-cert [--manual] [--dry-run] app|others   issue or renew one group
#   pasofi-onesa-sites-cert                                     renew every group issued before
#   pasofi-onesa-sites-cert cleanup                             remove what a killed run left
# Public DNS leads these names to their web host, so the authority cannot check them over port 80.
# It checks a DNS value instead. This server answers for that value itself and only while Certbot
# waits for it, so no credential for the company's DNS is kept here. With --manual a person adds
# the values to the public DNS. A group that fails leaves the other group, the PasoFi certificate
# and the running gateway as they are.
set -euo pipefail
umask 077
export LC_ALL=C
lib=/usr/local/lib/pasofi-onesa-sites
run=/run/pasofi-onesa-sites
portfolio_lock=/var/lib/onesa/portfolio-deploy.lock
image=pamofi-certbot:5.9.0-arm64
image_id=sha256:bc93cb710b413e6b456d622f9b0133b3e109c0a78c2ed9976af43d209b0a1805
container=pasofi-onesa-sites-certbot
interface=enp0s6
address=10.245.242.10
port=53
zone=acme.onesa.eu
server=api.pasofi.mobile.onesa.eu
# shellcheck source=names.sh
. "$lib/names.sh"

fail() { echo "$*" >&2; exit 1; }

rule() { iptables -w 10 "$1" ONESA_WORKER_INPUT -i "$interface" -d "$address/32" -p "$2" --dport "$port" -m comment --comment pasofi-acme-dns-temporary -j ACCEPT; }
close_port() {
  local protocol
  for protocol in udp tcp; do
    while rule -C "$protocol" 2>/dev/null; do rule -D "$protocol" || return 1; done
  done
}

dns=
seen=
unpublish() {
  [ -z "$seen" ] || kill "$seen" 2>/dev/null || true
  if [ -n "$dns" ]; then
    kill "$dns" 2>/dev/null || true
    wait "$dns" 2>/dev/null || true
  fi
  dns='' seen=''
  close_port || { echo "Port $port may still be open in ONESA_WORKER_INPUT." >&2; return 1; }
}
cleanup() {
  result=$?
  trap - EXIT
  trap '' HUP INT TERM
  docker rm -f "$container" >/dev/null 2>&1 || true
  unpublish || result=1
  rm -rf "$run/app" "$run/others"
  exit "$result"
}

manual=false dry=false groups=()
for argument in "$@"; do
  case "$argument" in
    --manual) manual=true;;
    --dry-run) dry=true;;
    app|others|cleanup) groups+=("$argument");;
    *) echo 'Usage: pasofi-onesa-sites-cert [--manual] [--dry-run] [app|others] | cleanup' >&2; exit 2;;
  esac
done
[ "${#groups[@]}" -le 1 ] || fail 'Name one group, or none for all groups issued before.'
install -d -m 0755 "$run"
exec 7>"$run/lock"
if ! flock -n 7; then
  [ "${groups[*]-}" != cleanup ] || exit 0
  fail 'Another run is active.'
fi
# From here on this is the only run, so whatever carries our names is ours to remove.
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
docker rm -f "$container" >/dev/null 2>&1 || true
close_port || fail "An earlier run left port $port open and it cannot be closed."
rm -rf "$run/app" "$run/others"
[ "${groups[*]-}" != cleanup ] || exit 0

# Certbot allows one run at a time, and the PasoFi certificate matters more. Its own renewal
# starts between 04:10 and 04:40 UTC, and a manual run may wait for an hour.
case "$(date -u +%H)" in 03|04) fail 'The PasoFi certificate renews between 03:00 and 05:00 UTC. Start this at another time.';; esac
for unit in pamofi-cert-renew.service pasofi-cert-renew.service; do
  case "$(systemctl is-active "$unit" 2>/dev/null || true)" in active|activating) fail "$unit is running. Start this again when it has finished.";; esac
done
[ "$(docker image inspect "$image" --format '{{.Id}}')" = "$image_id" ] || fail 'Unexpected Certbot image.'
if [ "${#groups[@]}" -eq 0 ]; then
  for group in app others; do [ ! -e "$root/acme/config/live/onesa-$group" ] || groups+=("$group"); done
  [ "${#groups[@]}" -gt 0 ] || fail 'No group has a certificate yet. Name the group for its first certificate.'
fi

label() { if [ "$1" = "${zone#*.}" ]; then echo apex; else local short=${1%".${zone#*.}"}; echo "${short//./-}"; fi; }

# Make the values of this group public and wait until the public DNS shows them.
publish() {
  local folder=$1 options=(--seconds 300) file attempt
  if [ "$manual" = true ]; then
    options=(--seconds 3600 --zone "${zone#*.}")
    for file in "$folder"/values/*; do printf '%s.%s TXT %s\n' "$(label "${file##*/}")" "$zone" "$(cat "$file")"; done > "$folder/records.txt"
    echo "Add these records to the public DNS within an hour (also in $folder/records.txt):"
    cat "$folder/records.txt"
  else
    # It gets no other right than to use a low port. It stops after 15 minutes or once its
    # folder is gone, so it cannot outlive a killed run for long.
    setpriv --reuid=nobody --regid=nogroup --clear-groups --inh-caps=-all,+net_bind_service --ambient-caps=-all,+net_bind_service --bounding-set=-all,+net_bind_service --no-new-privs \
      /usr/bin/python3 -I -B "$lib/acme-dns.py" --address "$address" --port "$port" --zone "$zone" --server "$server" --values "$folder/values" --seconds 900 "${names[@]}" > "$folder/dns.log" 2>&1 7>&- &
    dns=$!
    for ((attempt = 0; attempt < 50; attempt++)); do
      if grep -qx ready "$folder/dns.log" || ! kill -0 "$dns" 2>/dev/null; then break; fi
      sleep 0.2
    done
    grep -qx ready "$folder/dns.log" || { echo "Port $port cannot be answered:" >&2; tail -n 3 "$folder/dns.log" >&2; return 1; }
    rule -I udp && rule -I tcp || return 1
  fi
  /usr/bin/python3 -I -B "$lib/dns-seen.py" "${options[@]}" "$folder/values" 7>&- &
  seen=$!
  # Waiting like this lets a signal end the script at once.
  if wait "$seen"; then seen=''; return 0; fi
  seen=''
  [ "$manual" = true ] || echo "Check the aliases, the NS record of $zone and that the cloud firewall lets UDP and TCP $port reach this server." >&2
  return 1
}

# Ask Certbot for the certificate of one group. It decides whether one is due.
issue() {
  local group=$1 folder=$run/$1 names args name certbot published='' result=0
  local cert=$root/acme/config/live/onesa-$1/fullchain.pem
  choose "$group"
  args=(certonly --non-interactive --manual --preferred-challenges dns --manual-auth-hook '/hooks/dns-hook.sh ask /exchange' --manual-cleanup-hook '/hooks/dns-hook.sh done /exchange' --cert-name "onesa-$group" --renew-with-new-domains)
  [ "$dry" = false ] || args+=(--dry-run)
  # Certbot waits for the last third of the lifetime, which gets shorter over the years. The
  # checks want 21 days, so insist from 30 days on.
  if [ -s "$cert" ] && ! openssl x509 -in "$cert" -noout -checkend 2592000 >/dev/null; then args+=(--force-renewal); else args+=(--keep-until-expiring); fi
  for name in "${names[@]}"; do args+=(-d "$name"); done
  install -d -m 0755 "$folder" "$folder/values"
  docker run --name "$container" --label eu.onesa.product=pasofi --rm --network host --memory 256m --pids-limit 100 \
    --mount "type=bind,source=$root/acme/config,target=/etc/letsencrypt" --mount "type=bind,source=$root/acme/log,target=/var/log/letsencrypt" --mount "type=bind,source=$root/acme/work,target=/var/lib/letsencrypt" \
    --mount "type=bind,source=$lib,target=/hooks,readonly" --mount "type=bind,source=$folder,target=/exchange" "$image" "${args[@]}" 7>&- &
  certbot=$!
  while kill -0 "$certbot" 2>/dev/null; do
    if [ -z "$published" ] && [ -e "$folder/asked" ]; then
      published=yes
      if publish "$folder"; then : > "$folder/go"; else docker rm -f "$container" >/dev/null 2>&1 || true; result=1; fi
    fi
    sleep 1
  done
  wait "$certbot" || result=1
  unpublish || result=1
  return "$result"
}

# Refuse anything but the exact names, a matching key, 21 days and a chain to a public root.
usable() {
  local group=$1 names live=$root/acme/config/live/onesa-$1 expected found
  choose "$group"
  [ -s "$live/fullchain.pem" ] && [ -s "$live/privkey.pem" ] || { echo "$group: the certificate or its key is missing." >&2; return 1; }
  expected=$(printf 'DNS:%s\n' "${names[@]}" | sort)
  found=$(openssl x509 -in "$live/fullchain.pem" -noout -ext subjectAltName | tail -n +2 | tr -d ' ' | tr ',' '\n' | sort) || return 1
  [ "$found" = "$expected" ] || { echo "$group: the certificate is not for exactly the names of this group." >&2; return 1; }
  openssl x509 -in "$live/fullchain.pem" -noout -checkend 1814400 >/dev/null || { echo "$group: the certificate has less than 21 days left." >&2; return 1; }
  found=$(openssl x509 -in "$live/fullchain.pem" -noout -pubkey) && expected=$(openssl pkey -in "$live/privkey.pem" -pubout) || return 1
  [ "$found" = "$expected" ] || { echo "$group: the certificate and its key do not match." >&2; return 1; }
  openssl verify -purpose sslserver -untrusted "$live/fullchain.pem" "$live/fullchain.pem" >/dev/null || { echo "$group: the chain does not lead to a public root." >&2; return 1; }
}

inspect() { docker inspect --format "$1" "$gateway"; }
label_of() { inspect "{{ index .Config.Labels \"com.docker.compose.$1\" }}"; }
find_gateway() {
  gateway=$(docker ps --filter label=com.docker.compose.project=pamofi-production --filter label=com.docker.compose.service=gateway --format '{{.ID}}')
  case "$gateway" in ''|*[!0-9a-f]*) fail 'Expected exactly one running PasoFi gateway; its certificates stay as they are.';; esac
}
# The release tool keeps its own settings file of a release in the home folder of root.
known_path() { case "$1" in /var/lib/onesa/pasofi-release-*|/root/.local/share/pasofi-releases/*|/home/ubuntu/pamofi/releases/*|/home/ubuntu/pamofi/production|/home/ubuntu/pamofi/production/*) [ ! -L "$1" ];; *) return 1;; esac; }
# The same rules as the renewal of the PasoFi certificate: the gateway is replaced only by an
# identical one, from the files it was started with, and never during a release.
prepare_compose() {
  local project workdir files path expected actual lockfile
  project=$(label_of project) workdir=$(label_of project.working_dir)
  [ "$project" = pamofi-production ] && known_path "$workdir" && [ -d "$workdir" ] || fail 'Unexpected Compose folder of the gateway; its certificates stay as they are.'
  lockfile="$workdir/.pasofi-release-$project.lock"
  [ -e "$lockfile" ] || install -o ubuntu -g ubuntu -m 0600 /dev/null "$lockfile"
  [ -f "$lockfile" ] && [ ! -L "$lockfile" ] || fail 'The release lock of the gateway is unavailable or linked.'
  exec 9<>"$lockfile"
  flock -n 9 || fail 'A PasoFi release is in progress; the next run installs the certificates.'
  compose=(docker compose --project-name "$project" --project-directory "$workdir" --profile '*')
  IFS=, read -r -a files <<< "$(label_of project.environment_file)"
  [ "${#files[@]}" -gt 0 ] || fail 'The gateway does not name its environment files.'
  for path in "${files[@]}"; do
    [ "$path" = /dev/null ] || { known_path "$path" && [ -f "$path" ]; } || fail 'Unexpected environment file of the gateway.'
    compose+=(--env-file "$path")
  done
  IFS=, read -r -a files <<< "$(label_of project.config_files)"
  [ "${#files[@]}" -gt 0 ] || fail 'The gateway does not name its Compose files.'
  for path in "${files[@]}"; do
    known_path "$path" && [ -f "$path" ] || fail 'Unexpected Compose file of the gateway.'
    compose+=(-f "$path")
  done
  expected=$(label_of config-hash)
  actual=$("${compose[@]}" config --hash gateway | awk '$1 == "gateway" { print $2 }')
  [ -n "$expected" ] && [ "$actual" = "$expected" ] || fail 'The Compose configuration differs from the running gateway; its certificates stay as they are.'
}

failed=() ready=() changed=()
for group in "${groups[@]}"; do
  if ! issue "$group"; then echo "$group: no new certificate; the installed one stays." >&2; failed+=("$group")
  elif [ "$dry" = true ]; then echo "$group: the rehearsal passed."
  elif usable "$group"; then ready+=("$group")
  else failed+=("$group"); fi
done
if [ "${#ready[@]}" -gt 0 ]; then
  for group in "${ready[@]}"; do
    live=$root/acme/config/live/onesa-$group
    cmp -s "$live/fullchain.pem" "$secrets/$group.crt" && cmp -s "$live/privkey.pem" "$secrets/$group.key" || changed+=("$group")
  done
  find_gateway
  uses=false
  if inspect '{{range .Config.Env}}{{println .}}{{end}}' | grep -qx 'PASOFI_HOTSPOT_ONESA_SITES=true'; then uses=true; fi
  # The note is for a run that installed files and then failed. A server restart clears it,
  # and it also restarts the gateway.
  if [ "${#changed[@]}" -gt 0 ] || { [ "$uses" = true ] && [ -e "$run/restart-needed" ]; }; then
    [ ! -L "$portfolio_lock" ] || fail 'The server lock is linked.'
    exec 8<>"$portfolio_lock"
    flock -w 600 8 || fail 'Another release holds the server lock; the next run installs the certificates.'
    find_gateway
    if [ "$uses" = true ]; then prepare_compose; : > "$run/restart-needed"; fi
    # The files are readable like the PasoFi certificate; the closed folders around them protect them.
    install -d -o ubuntu -g ubuntu -m 0700 "$secrets"
    for group in ${changed[@]+"${changed[@]}"}; do
      live=$root/acme/config/live/onesa-$group
      install -o ubuntu -g ubuntu -m 0444 "$live/fullchain.pem" "$secrets/$group.crt.next"
      install -o ubuntu -g ubuntu -m 0444 "$live/privkey.pem" "$secrets/$group.key.next"
      mv -f "$secrets/$group.crt.next" "$secrets/$group.crt"
      mv -f "$secrets/$group.key.next" "$secrets/$group.key"
    done
    if [ "$uses" = true ]; then
      "${compose[@]}" up -d --no-deps --force-recreate --wait --wait-timeout 120 gateway
      rm -f "$run/restart-needed"
      find_gateway
    fi
  fi
  if [ "$uses" = true ]; then
    log=$(docker logs --since "$(inspect '{{.State.StartedAt}}')" "$gateway" 2>&1)
    for group in "${ready[@]}"; do
      if grep -qF "Onesa sites group '$group' is OFF" <<< "$log"; then echo "$group: the gateway left this group out." >&2; failed+=("$group"); fi
    done
  else
    echo 'The gateway has the Onesa sites switched off, so it was not restarted.'
  fi
fi
[ "${#failed[@]}" -eq 0 ] || fail "Failed: ${failed[*]}"
echo "Up to date: ${groups[*]}"
