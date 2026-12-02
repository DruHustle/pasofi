#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
android_dir="$(cd -- "$script_dir/../android" && pwd)"
log="$(mktemp)"
trap 'rm -f -- "$log"' EXIT

for attempt in 1 2 3; do
  if bash "$android_dir/gradlew" -p "$android_dir" --init-script "$script_dir/maven-central-ci.init.gradle" "$@" 2>&1 | tee "$log"; then
    exit 0
  else
    result=$?
  fi
  if [[ "$attempt" -eq 3 ]] || ! grep -Fq 'Received status code 429' "$log"; then
    exit "$result"
  fi
  echo '::warning::Maven rate limit (HTTP 429); waiting before repeating the same Gradle tasks.'
  sleep "$((attempt * 20))"
done
