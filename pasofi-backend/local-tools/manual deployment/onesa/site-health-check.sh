#!/bin/bash
# Managed by pasofi install-site-health.sh
# Read-only PasoFi site checks for the Onesa backend VM. Modes:
#   site01 | site02   WireGuard handshake age and ping for the site's router
#                     peer, both RADIUS containers and the RADIUS ensure timer
#   router-access     the owner tunnel hub, its guard and both router-control
#                     services on this host, and a live owner tunnel to every
#                     router whose site is online
#   queues            infra/operations/check.mjs --queues (stuck grants, payment
#                     reviews, NAS without router control, services, HTTPS)
#   free-time         the server half of the free time by line speed, and a
#                     measurement within 45 minutes for every site that is
#                     online and whose router has ever asked it
#   radius-certs      expiry of the transport certificates mounted into the
#                     RADIUS containers
# A site or queue failure alerts only after consecutive failed runs, so a
# single dropped Starlink packet does not page anyone. It never restarts,
# reconfigures or prints key material.
# site01 and site02 write their own emails when the site itself is offline and
# when it is back (site-outage-mail.py): exit 3, which the unit accepts. Every
# other failure is exit 1 and uses the general alert.
set -euo pipefail
umask 077
mode=${1:-}
state_dir=${PASOFI_SITE_HEALTH_STATE_DIR:-/var/lib/pasofi-site-health}
checker=${PASOFI_SITE_HEALTH_CHECKER:-/usr/local/lib/pasofi-site-health/check.mjs}
outage_mail=${PASOFI_SITE_OUTAGE_MAIL:-/usr/local/lib/pasofi-site-health/site-outage-mail.py}
site01_name=${PASOFI_SITE01_NAME:-Kuwadzana}
site02_name=${PASOFI_SITE02_NAME:-Goromonzi}
problems=()
fail() { problems+=("$*"); }

positive() { # name value default
    local value=${2:-$3}
    [[ "$value" =~ ^[1-9][0-9]{0,5}$ ]] || { echo "Invalid $1" >&2; exit 2; }
    printf '%s' "$value"
}

container_ready() {
    local state
    if ! state=$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$1" 2>/dev/null); then
        fail "$1 missing"
        return
    fi
    case "$state" in
        'running healthy'|'running none') ;;
        *) fail "$1 is ${state% none}" ;;
    esac
}

# Two sites that lose contact at the same moment point to this server's own
# connection, or to the whole area, and not to either site.
lost_together() { # handshake of this site; prints the other site's name, or nothing
    local name=$site02_name age apart
    local interface=${PASOFI_SITE02_INTERFACE:-pfi-site02} peer=${PASOFI_SITE02_PEER:-10.77.254.5}
    if [[ "$mode" == site02 ]]; then
        name=$site01_name interface=${PASOFI_SITE01_INTERFACE:-pfi-site01} peer=${PASOFI_SITE01_PEER:-10.77.254.2}
    fi
    age=$(handshake_age "$interface" "$peer")
    [[ -n "$age" && "$1" =~ ^[1-9][0-9]*$ ]] || return 0
    apart=$(( $(date +%s) - age - $1 ))
    if (( age > max_age && ${apart#-} <= max_age )); then printf '%s' "$name"; fi
}

check_site() { # name nas-id interface peer ensure-timer container...
    local name=$1 nas_id=$2 interface=$3 peer=$4 timer=$5 key handshake='' age count contact=unsure together=''
    shift 5
    # Only the public key, allowed IPs and handshake time are read; the private
    # and preshared keys are never requested.
    if ! key=$(wg show "$interface" allowed-ips 2>/dev/null | awk -v want="$peer/32" '{for(i=2;i<=NF;i++) if($i==want) print $1}'); then
        fail "$interface is not up"
    else
        count=$(printf '%s' "$key" | grep -c . || true)
        if [[ "$count" != 1 ]]; then
            fail "$interface has $count peers for $peer"
        else
            handshake=$(wg show "$interface" latest-handshakes | awk -v key="$key" '$1==key {print $2}')
            if [[ ! "$handshake" =~ ^[0-9]+$ || "$handshake" == 0 ]]; then
                contact=lost
                echo "$interface peer $peer has never completed a handshake"
            else
                age=$(( $(date +%s) - handshake ))
                contact=online
                (( age <= max_age )) || { contact=lost; echo "$interface peer $peer last handshake ${age}s ago (limit ${max_age}s)"; }
            fi
        fi
    fi
    # A silent router is offline only when the handshake says so too. A ping
    # that fails on a live tunnel stays a problem of its own.
    if [[ "$contact" != lost && "${PASOFI_SITE_PING:-1}" != 0 ]] && ! ping -n -q -c 3 -W 2 "$peer" >/dev/null 2>&1; then
        contact=unsure
        fail "$peer did not answer ping through $interface"
    fi
    for container in "$@"; do container_ready "$container"; done
    if [[ -n "$timer" ]]; then
        systemctl is-active --quiet "$timer" || fail "$timer is not active, so stopped RADIUS containers are not recovered"
    fi
    if [[ "$contact" == lost ]]; then
        offline=1
        together=$(lost_together "$handshake")
    fi
    PASOFI_SITE_LOST_TOGETHER_WITH=$together PASOFI_SITE_NAME=$name PASOFI_SITE_NAS_ID=$nas_id PASOFI_SITE_HEALTH_STATE_DIR=$state_dir \
        PASOFI_SITE_FAILURES_BEFORE_ALERT=$site_failures PASOFI_SITE_STEADY_MINUTES=$steady_minutes \
        python3 "$outage_mail" "$mode" "$contact" "$handshake" || outage=$?
    # Anything but "offline, and the email is out" goes to the general alert.
    if (( outage != 0 && outage != 3 )); then
        fail "the emails about $name do not work"
        site_failures=1
    fi
}

handshake_age() { # interface peer; prints seconds, or nothing without a handshake
    local key handshake
    key=$(wg show "$1" allowed-ips 2>/dev/null | awk -v want="$2/32" '{for(i=2;i<=NF;i++) if($i==want) print $1}') || return 0
    [[ -n "$key" ]] || return 0
    handshake=$(wg show "$1" latest-handshakes 2>/dev/null | awk -v key="$key" '$1==key {print $2}') || return 0
    [[ "$handshake" =~ ^[1-9][0-9]*$ ]] || return 0
    echo $(( $(date +%s) - handshake ))
}

check_owner_tunnels() { # name site-interface site-peer owner-peer...
    local name=$1 site_age age peer hub=$owner_interface
    site_age=$(handshake_age "$2" "$3")
    # An offline site already alerts on its own; do not report it twice.
    [[ -n "$site_age" ]] && (( site_age <= max_age )) || return 0
    shift 3
    for peer in "$@"; do
        age=$(handshake_age "$hub" "$peer")
        if [[ -z "$age" ]]; then
            fail "$name is online but its owner tunnel $peer has no handshake"
        elif (( age > max_age )); then
            fail "$name is online but its owner tunnel $peer was last seen ${age}s ago (limit ${max_age}s)"
        fi
    done
}

check_router_access() {
    local unit rules tag
    for unit in pasofi-owner-hub-guard.service "wg-quick@$owner_interface.service" \
        onesa-pasofi-k0-controller-egress.service onesa-pasofi-g0-controller-egress.service; do
        systemctl is-active --quiet "$unit" || fail "$unit is not active"
    done
    # These services stay "active" after they finish, so check what they set up.
    # The guard can also close the tunnel by taking the link down.
    if [[ -z "$(ip -o link show dev "$owner_interface" up 2>/dev/null)" ]]; then
        fail "$owner_interface is not up"
        return
    fi
    rules=$(nft list table inet pfi_owner_hub 2>/dev/null) || rules=''
    for tag in pasofi-k0-controller-egress pasofi-g0-controller-egress; do
        [[ "$rules" == *"comment \"$tag\""* ]] || fail "$tag firewall rules are missing"
    done
    check_owner_tunnels "$site01_name" "${PASOFI_SITE01_INTERFACE:-pfi-site01}" "${PASOFI_SITE01_PEER:-10.77.254.2}" \
        ${PASOFI_SITE01_OWNER_PEERS:-10.78.254.4 10.78.254.5}
    check_owner_tunnels "$site02_name" "${PASOFI_SITE02_INTERFACE:-pfi-site02}" "${PASOFI_SITE02_PEER:-10.77.254.5}" \
        ${PASOFI_SITE02_OWNER_PEERS:-10.78.254.2}
}

check_measurements() { # name site site-interface site-peer
    local name=$1 site=$2 file="$state_dir/$mode.$2" now last='' site_age newest lines
    if [[ " ${PASOFI_FREE_TIME_SITES-K0 G0} " != *" $site "* ]]; then
        rm -f "$file"
        return
    fi
    now=$(date +%s)
    # The file holds the last moment when this site was known to be in order.
    # Without it the router has never asked: nothing to watch yet.
    if [[ -f "$file" ]]; then last=$(<"$file"); fi
    [[ "$last" =~ ^[0-9]+$ ]] || last=''
    if ! lines=$(journalctl --unit "$free_time_unit" --since "@$(( now - (measurement_minutes + 15) * 60 ))" --output short-unix --no-pager --quiet 2>/dev/null); then
        fail "the journal of $free_time_unit is not readable"
        return
    fi
    newest=$(printf '%s\n' "$lines" | awk -v site="\"site\": \"$site\"" 'index($0, site) && index($0, "\"counts\": true") {last=int($1)} END {if (last) print last}')
    if [[ -n "$newest" && ( -z "$last" || "$newest" -gt "$last" ) ]]; then last=$newest; fi
    [[ -n "$last" ]] || return 0
    # An offline site already alerts on its own. When it is back, its router
    # gets the full time again.
    site_age=$(handshake_age "$3" "$4")
    if [[ -z "$site_age" ]] || (( site_age > max_age )); then last=$now; fi
    install -d -m 0700 "$state_dir"
    printf '%s\n' "$last" >"$file"
    (( now - last <= measurement_minutes * 60 )) ||
        fail "$name is online but its line was last measured $(( (now - last) / 60 )) minutes ago (limit $measurement_minutes), so its free time keeps the last number"
}

check_free_time() {
    if ! systemctl is-active --quiet "$free_time_unit"; then
        fail "$free_time_unit is not active, so free time keeps its last number"
        return
    fi
    check_measurements "$site01_name" K0 "${PASOFI_SITE01_INTERFACE:-pfi-site01}" "${PASOFI_SITE01_PEER:-10.77.254.2}"
    check_measurements "$site02_name" G0 "${PASOFI_SITE02_INTERFACE:-pfi-site02}" "${PASOFI_SITE02_PEER:-10.77.254.5}"
}

check_queues() {
    local node=${PASOFI_NODE:-node} output summary args errors
    args=(--queues "--uncertain-grant-minutes=$uncertain_minutes" "--stale-accounting-minutes=$accounting_minutes")
    [[ -z "${PASOFI_ROUTER_CONTROL_FILE:-}" ]] || args+=("--router-control-file=$PASOFI_ROUTER_CONTROL_FILE")
    errors=$(mktemp)
    output=$(timeout 150 "$node" "$checker" "${args[@]}" 2>"$errors") || true
    printf '%s\n' "$output"
    [[ ! -s "$errors" ]] || sed 's/^/checker: /' "$errors" >&2
    # The report holds counts and problem codes only. Only an explicit
    # "ok": true report passes; empty or unreadable output is a failure.
    summary=$(printf '%s' "${output:-$(cat "$errors")}" | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    print("check_unavailable"); sys.exit()
if d.get("ok") is True and not d.get("problems"): print("ok")
else: print(" ".join(d.get("problems") or [d.get("error") or "check_failed"]))' 2>/dev/null || echo check_unavailable)
    rm -f "$errors"
    [[ "$summary" == ok ]] || fail "queues: $summary"
}

check_certificates() {
    local days=$warn_days seconds container destination source end seen=''
    seconds=$(( days * 86400 ))
    for container in ${PASOFI_RADIUS_CONTAINERS:-pamofi-production-radius-1 pamofi-production-radius-api-1 pasofi-radius-site02-radius-site02-1 pasofi-radius-site02-radius-api-site02-1}; do
        local found=0 mounts
        if ! mounts=$(docker inspect --format '{{range .Mounts}}{{.Destination}}{{"\t"}}{{.Source}}{{"\n"}}{{end}}' "$container" 2>/dev/null); then
            fail "$container missing"
            continue
        fi
        while IFS=$'\t' read -r destination source; do
            case "$destination" in
                /run/secrets/radius_ca|/run/secrets/radius_server_cert|/run/secrets/radius_client_cert) ;;
                *) continue ;;
            esac
            found=1
            # The CA file is mounted into both containers of a site; check it once.
            if printf '%s' "$seen" | grep -Fxq -- "$source"; then continue; fi
            seen+="$source"$'\n'
            if ! end=$(openssl x509 -in "$source" -noout -enddate 2>/dev/null); then
                fail "$container ${destination##*/} unreadable"
            elif ! openssl x509 -in "$source" -noout -checkend "$seconds" >/dev/null 2>&1; then
                fail "$container ${destination##*/} expires ${end#notAfter=} (within ${days} days)"
            fi
        done <<<"$mounts"
        (( found )) || fail "$container has no mounted RADIUS certificate"
    done
}

finish() { # failures needed before alerting
    local needed=$1 file count=0
    install -d -m 0700 "$state_dir"
    file="$state_dir/$mode.failures"
    if (( ${#problems[@]} == 0 )); then
        rm -f "$file"
        # A site without contact never passes; its helper has said the rest.
        (( ! offline )) || exit "$outage"
        echo "PasoFi $mode checks passed."
        exit 0
    fi
    if [[ -f "$file" ]]; then count=$(<"$file"); fi
    [[ "$count" =~ ^[0-9]+$ ]] || count=0
    count=$(( count + 1 ))
    printf '%s\n' "$count" >"$file"
    if (( count < needed )); then
        printf 'PasoFi %s: failure %s of %s before alerting: %s\n' "$mode" "$count" "$needed" "$(IFS=';'; echo "${problems[*]}")"
        exit "$outage"
    fi
    printf 'PasoFi %s failed %s consecutive runs: %s\n' "$mode" "$count" "$(IFS=';'; echo "${problems[*]}")" >&2
    exit 1
}

# Validate every setting first: a bad value is a configuration error (exit 2),
# not a site failure.
site_failures=$(positive PASOFI_SITE_FAILURES_BEFORE_ALERT "${PASOFI_SITE_FAILURES_BEFORE_ALERT:-}" 2)
queue_failures=$(positive PASOFI_QUEUE_FAILURES_BEFORE_ALERT "${PASOFI_QUEUE_FAILURES_BEFORE_ALERT:-}" 2)
max_age=$(positive PASOFI_HANDSHAKE_MAX_AGE_SECONDS "${PASOFI_HANDSHAKE_MAX_AGE_SECONDS:-}" 180)
uncertain_minutes=$(positive PASOFI_UNCERTAIN_GRANT_MINUTES "${PASOFI_UNCERTAIN_GRANT_MINUTES:-}" 15)
accounting_minutes=$(positive PASOFI_STALE_ACCOUNTING_MINUTES "${PASOFI_STALE_ACCOUNTING_MINUTES:-}" 5)
warn_days=$(positive PASOFI_RADIUS_CERT_WARN_DAYS "${PASOFI_RADIUS_CERT_WARN_DAYS:-}" 45)
steady_minutes=$(positive PASOFI_SITE_STEADY_MINUTES "${PASOFI_SITE_STEADY_MINUTES:-}" 15)
outage=0 offline=0
measurement_minutes=$(positive PASOFI_FREE_TIME_MAX_MINUTES "${PASOFI_FREE_TIME_MAX_MINUTES:-}" 45)
free_time_unit=pasofi-free-time.service
owner_interface=${PASOFI_OWNER_INTERFACE:-pfi-owner-hub}
case "$mode" in
    site01)
        check_site "$site01_name" "${PASOFI_SITE01_NAS_ID-dac88db6-0c0a-41ef-a118-36211473ce21}" \
            "${PASOFI_SITE01_INTERFACE:-pfi-site01}" "${PASOFI_SITE01_PEER:-10.77.254.2}" "${PASOFI_SITE01_ENSURE_TIMER-pamofi-radius-ensure.timer}" \
            pamofi-production-radius-1 pamofi-production-radius-api-1
        finish "$site_failures" ;;
    site02)
        check_site "$site02_name" "${PASOFI_SITE02_NAS_ID-b98ffb54-bafb-41d4-8562-0f601d780a96}" \
            "${PASOFI_SITE02_INTERFACE:-pfi-site02}" "${PASOFI_SITE02_PEER:-10.77.254.5}" "${PASOFI_SITE02_ENSURE_TIMER-pasofi-radius-site02-ensure.timer}" \
            pasofi-radius-site02-radius-site02-1 pasofi-radius-site02-radius-api-site02-1
        finish "$site_failures" ;;
    router-access)
        check_router_access
        finish "$site_failures" ;;
    free-time)
        check_free_time
        finish "$site_failures" ;;
    queues)
        check_queues
        finish "$queue_failures" ;;
    radius-certs)
        check_certificates
        finish 1 ;;
    *)
        echo 'Usage: pasofi-site-health site01|site02|router-access|free-time|queues|radius-certs' >&2
        exit 2 ;;
esac
