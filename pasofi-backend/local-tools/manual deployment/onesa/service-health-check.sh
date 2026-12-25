#!/bin/bash
# PasoFi service, public HTTPS, certificate and disk check, installed by install-alerts.sh.
# A release replaces containers for some seconds, so a failing check is repeated for up to a
# minute. Only a problem that lasts fails the unit and alerts. --once checks a single time.
set -euo pipefail
if [ "${1:-}" != --once ]; then
    # The last check starts within a minute and is over before the unit's 2-minute limit.
    retry=${PASOFI_HEALTH_RETRY_SECONDS:-60}
    pause=${PASOFI_HEALTH_RETRY_PAUSE:-10}
    until /bin/bash "$0" --once; do
        [ $((SECONDS + pause)) -le "$retry" ] || exit 1
        echo "PasoFi check failed; checking again in $pause seconds." >&2
        sleep "$pause"
    done
    exit 0
fi
for service in postgres identity prepaid-access network notification assistant web internal-gateway gateway; do
 container="pamofi-production-$service-1"
 state=$(docker inspect "$container" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}')
 case "$state" in healthy|running) ;; *) echo "PasoFi $service is $state" >&2; exit 1;; esac
done
curl -fsS --max-time 15 https://api.pasofi.mobile.onesa.eu/health/live | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("status")=="ok" and d.get("service")=="gateway"'
curl -fsS --max-time 20 https://pasofi.mobile.onesa.eu/api/capabilities | python3 -c 'import json,sys; d=json.load(sys.stdin); assert isinstance(d.get("networkAccess"),bool) and isinstance(d.get("staffSales"),bool)'
openssl x509 -in /home/ubuntu/pamofi/production/secrets/public_tls_cert -noout -checkend 1209600 >/dev/null
available=$(df -Pk / | awk 'NR==2 {print $4}')
[ "$available" -ge 2097152 ] || { echo 'PasoFi host has less than 2 GiB free.' >&2; exit 1; }
echo 'PasoFi service, public HTTPS, certificate and disk checks passed.'
