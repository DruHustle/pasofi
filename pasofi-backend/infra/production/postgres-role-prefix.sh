#!/bin/sh
# Use the same names, default and validation as the Node production entrypoints.
resolve_role_prefix() (
  if [ "${PASOFI_ROLE_PREFIX+x}" = x ] && [ "${PAMOFI_ROLE_PREFIX+x}" = x ] &&
     [ "$PASOFI_ROLE_PREFIX" != "$PAMOFI_ROLE_PREFIX" ]; then
    echo 'Conflicting configuration for PASOFI_ROLE_PREFIX and PAMOFI_ROLE_PREFIX.' >&2
    return 1
  fi
  prefix=${PASOFI_ROLE_PREFIX-${PAMOFI_ROLE_PREFIX-}}
  prefix=${prefix:-pamofi}
  case "$prefix" in
    [!abcdefghijklmnopqrstuvwxyz]*|*[!abcdefghijklmnopqrstuvwxyz0123456789_]*) prefix= ;;
  esac
  if [ -z "$prefix" ] || [ "${#prefix}" -gt 25 ]; then
    echo 'Explicit valid database role prefix required.' >&2
    return 1
  fi
  printf '%s\n' "$prefix"
)
