#!/bin/sh
set -eu
umask 077

fail() { echo 'Vercel gateway startup refused: inspect the qualified hostname, token file and TLS files privately.' >&2; exit 1; }
test -f /run/secrets/vercel_proxy_token || fail
test ! -L /run/secrets/vercel_proxy_token || fail
test -f /run/secrets/public_tls_cert || fail
test -f /run/secrets/public_tls_key || fail
test -n "${PAMOFI_PUBLIC_HOST:-}" || fail
case "${PASOFI_HOTSPOT_PORTAL:-false}" in
  false) ;;
  true)
    test -f /opt/pasofi/hotspot-portal.conf || fail
    test -f /opt/pasofi/hotspot-web/index.html || fail
    test -f /opt/pasofi/hotspot-web/hotspot-build.json || fail
    grep -qx '{"apiPrefix":"/portal-api"}' /opt/pasofi/hotspot-web/hotspot-build.json || fail
    if [ -n "${PASOFI_ONESA_HOTSPOT_REDIRECT_URI:-}" ]; then
      test "$PASOFI_ONESA_HOTSPOT_REDIRECT_URI" = "https://${PASOFI_HOTSPOT_PUBLIC_HOST:-}/onesa-callback.html" || fail
      test -f /opt/pasofi/hotspot-web/onesa-callback.js || fail
      grep -Fq 'data-api-prefix="/portal-api"' /opt/pasofi/hotspot-web/hotspot-onesa-callback.html || fail
    fi
    ;;
  *) fail ;;
esac
signin_passthrough="${PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH:-false}"
case "$signin_passthrough" in
  false) ;;
  true) test "${PASOFI_HOTSPOT_PORTAL:-false}" = true || fail ;;
  *) fail ;;
esac
app_downloads=false
if [ -d /opt/pasofi/app/downloads ]; then app_downloads=true; fi
private=/tmp/pamofi-gateway
test ! -e "$private" || fail
mkdir -m 700 "$private"
# Workers need private temporary storage but cannot traverse the root-owned
# configuration directory. Keep those paths separate from the secret config.
for kind in body proxy fastcgi uwsgi scgi; do
  mkdir -m 700 "/tmp/pamofi-nginx-$kind"
  chown nginx:nginx "/tmp/pamofi-nginx-$kind"
done

# Read the credential inside awk: never place it in an environment variable or
# process argument. Refuse additional lines, carriage returns and non-hex data.
awk -v signin="$signin_passthrough" -v downloads="$app_downloads" '
BEGIN {
  # With the sign-in pass-through, the stream block below owns port 443 and
  # hands connections to this loopback port. Keep that port out of redirects.
  listen = signin == "true" ? "listen 127.0.0.1:8443 ssl;\n  port_in_redirect off;" : "listen 443 ssl;"
  host = ENVIRON["PAMOFI_PUBLIC_HOST"]
  portalHost = ENVIRON["PASOFI_HOTSPOT_PUBLIC_HOST"]
  portalAlias = ""
  portalRedirectMap = ""
  portalRequestMap = ""
  if (portalHost != "") {
    if (length(portalHost) + 8 > 253 || portalHost !~ /^[a-z0-9.-]+$/ || portalHost !~ /\./) exit 1
    pn = split(portalHost, portalLabels, /\./)
    if (length(portalLabels[pn]) < 2 || portalLabels[pn] !~ /^[a-z]+$/ ||
        portalLabels[pn] == "local" || portalLabels[pn] == "localhost") exit 1
    for (i = 1; i <= pn; i++) {
      if (length(portalLabels[i]) < 1 || length(portalLabels[i]) > 63 ||
          portalLabels[i] !~ /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/) exit 1
    }
    portalRequestMap = "  " portalHost " 1;"
    if (portalHost != host) {
      portalAlias = portalHost
      portalRedirectMap = "  " portalHost " " portalHost ";"
    }
  }
  if (length(host) + 8 > 253 || host !~ /^[a-z0-9.-]+$/ || host !~ /\./) exit 1
  n = split(host, labels, /\./)
  if (length(labels[n]) < 2 || labels[n] !~ /^[a-z]+$/ ||
      labels[n] == "local" || labels[n] == "localhost") exit 1
  for (i = 1; i <= n; i++) {
    if (length(labels[i]) < 1 || length(labels[i]) > 63 ||
        labels[i] !~ /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/) exit 1
  }
  file = "/run/secrets/vercel_proxy_token"
  if ((getline token < file) != 1 || length(token) != 64 ||
      token ~ /[^0-9a-f]/ || (getline extra < file) != 0) exit 1
  close(file)
}
# Lines for app downloads exist only while a downloads folder is mounted. nginx
# leaves a header out when its value is empty.
/^__PASOFI_APP_DOWNLOADS_ONLY__/ && downloads != "true" { next }
{
  sub(/^__PASOFI_APP_DOWNLOADS_ONLY__/, "")
  gsub(/__PASOFI_HTTPS_LISTEN__/, listen)
  gsub(/__PAMOFI_PUBLIC_HOST__/, host)
  gsub(/__PASOFI_HOTSPOT_PUBLIC_HOST__/, portalAlias)
  gsub(/__PASOFI_HOTSPOT_REDIRECT_MAP__/, portalRedirectMap)
  gsub(/__PASOFI_HOTSPOT_REQUEST_MAP__/, portalRequestMap)
  gsub(/__PAMOFI_PROXY_TOKEN__/, token)
  portal = ENVIRON["PASOFI_HOTSPOT_PORTAL"] == "true" ? "include /opt/pasofi/hotspot-portal.conf;" : ""
  gsub(/__PASOFI_HOTSPOT_PORTAL_INCLUDE__/, portal)
  print
}
' /etc/nginx/templates/default.conf.template > "$private/public.conf" || fail

cat > "$private/nginx.conf" <<'NGINX'
user nginx;
worker_processes auto;
pid /tmp/pamofi-gateway/nginx.pid;
error_log /dev/stderr warn;
events { worker_connections 1024; }
http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;
  client_body_temp_path /tmp/pamofi-nginx-body;
  proxy_temp_path /tmp/pamofi-nginx-proxy;
  fastcgi_temp_path /tmp/pamofi-nginx-fastcgi;
  uwsgi_temp_path /tmp/pamofi-nginx-uwsgi;
  scgi_temp_path /tmp/pamofi-nginx-scgi;
  server {
    listen 127.0.0.1:8080;
    server_name localhost;
    access_log off;
    default_type application/json;
    location = /health/live { return 200 '{"status":"ok","service":"gateway"}'; }
    location / { return 404; }
  }
  include /tmp/pamofi-gateway/public.conf;
}
NGINX
if [ "$signin_passthrough" = true ]; then
  cat >> "$private/nginx.conf" <<'NGINX'
# A signed-out phone at a hotspot can reach only this server. Its router answers
# the names below with this server's address, and each connection is handed on,
# still encrypted, to the real host of the same name. Every other name gets the
# ordinary PasoFi pages.
stream {
  # Keep customer addresses and visited names out of the logs.
  access_log off;
  error_log /dev/stderr crit;
  resolver 127.0.0.11 valid=30s ipv6=off;
  resolver_timeout 5s;
  ssl_preread on;
  preread_timeout 15s;
  proxy_connect_timeout 5s;
  proxy_next_upstream_timeout 10s;
  proxy_timeout 60s;
  # Add a name only after review, never a wildcard and never cloudflare-ech.com,
  # which would open every site behind Cloudflare. Never add a name that Vercel
  # serves, such as pasofi.mobile.onesa.eu: Vercel answers for every site it hosts
  # on one connection, which would be free internet. A variable delays the DNS
  # lookup until a customer connects, so nginx also starts while DNS is down.
  map $ssl_preread_server_name $pasofi_signin_host {
    default "";
    auth.onesa.eu auth.onesa.eu:443;
    cdn.auth0.com cdn.auth0.com:443;
    onesa.eu onesa.eu:443;
  }
  # The first rule stops a loop: if a name ever resolves to this server itself,
  # the returning connection is answered here instead of being handed on again.
  map "$pasofi_signin_host|$remote_addr|$server_addr" $pasofi_next {
    default 127.0.0.1:8443;
    "~\|([^|]+)\|\1$" 127.0.0.1:8443;
    "~^[^|]" 127.0.0.1:8444;
  }
  server {
    listen 443;
    pass $pasofi_next;
  }
  # nginx counts connections before it reads the TLS name, so this second
  # listener keeps the limits away from the ordinary PasoFi pages. A whole site
  # shares one public address, so the limit for one address is generous. The
  # total leaves room for PasoFi within the 1024 connections of one worker.
  limit_conn_zone $binary_remote_addr zone=pasofi_signin_address:1m;
  limit_conn_zone all zone=pasofi_signin_total:32k;
  server {
    listen 127.0.0.1:8444;
    limit_conn pasofi_signin_address 200;
    limit_conn pasofi_signin_total 400;
    proxy_pass $pasofi_signin_host;
  }
}
NGINX
  # This gateway cannot hand on a name that it serves itself.
  for host in "$PAMOFI_PUBLIC_HOST" "${PASOFI_HOTSPOT_PUBLIC_HOST:-}"; do
    if grep -Fq " $host:443;" "$private/nginx.conf"; then fail; fi
  done
fi
chmod 600 "$private/nginx.conf" "$private/public.conf"
# Keep raw diagnostics private. Redact the validated token before printing any
# bounded excerpt, without putting the credential in arguments or environment.
if ! nginx -t -q -c "$private/nginx.conf" >"$private/validation.err" 2>&1; then
  awk '
    BEGIN {
      if ((getline token < "/run/secrets/vercel_proxy_token") != 1 || length(token) != 64 || token ~ /[^0-9a-f]/) exit 1
      close("/run/secrets/vercel_proxy_token")
    }
    NR <= 8 { gsub(token, "[redacted]"); print substr($0, 1, 512) }
  ' "$private/validation.err" >&2
  fail
fi
rm "$private/validation.err"
exec nginx -c "$private/nginx.conf" -g 'daemon off;'
