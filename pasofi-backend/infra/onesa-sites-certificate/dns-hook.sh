#!/bin/sh
# Certbot runs this inside its container, once for each name: "ask" before and "done" after the
# authority has looked. It only writes the value into a folder of the host. The host publishes it
# and then allows Certbot to go on. Certbot goes on even if this fails, so if a value cannot be
# published the host removes the whole container and the authority is never asked to look.
set -eu
umask 022
folder=$2
case "$CERTBOT_DOMAIN" in ''|[!a-z0-9]*|*[!a-z0-9.-]*) echo 'Unexpected name' >&2; exit 1;; esac
case "$1" in
  ask)
    printf '%s\n' "$CERTBOT_VALIDATION" > "$folder/values/$CERTBOT_DOMAIN"
    [ "$CERTBOT_REMAINING_CHALLENGES" = 0 ] || exit 0
    : > "$folder/asked"
    # Never wait for ever: a forgotten container would keep the other certificates from renewing.
    left=4200
    until [ -e "$folder/go" ]; do
      left=$((left - 1))
      [ "$left" -gt 0 ] || { echo 'Nobody published the values' >&2; exit 1; }
      sleep 1
    done
    ;;
  done) rm -f "$folder/values/$CERTBOT_DOMAIN" ;;
  *) exit 2 ;;
esac
