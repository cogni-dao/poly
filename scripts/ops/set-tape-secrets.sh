#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
#
# set-tape-secrets.sh — one-time hand-over of the market-tape bucket keys
# (task.1791071223, design: https://poly.cognidao.org/knowledge/hosted-market-tape).
#
# Run it once yourself, in your own terminal:  bash scripts/ops/set-tape-secrets.sh
# It prompts, without echo, for the Cloudflare R2 account id, the bucket name,
# the write key pair and the read key pair. Then it:
#   1. writes POLY_TAPE_S3_{ENDPOINT,BUCKET,WRITE_KEY_ID,WRITE_SECRET} for the
#      paper-trader sidecar on preview and candidate-a through the operator
#      secrets API (POST /api/v1/nodes/poly/secrets);
#   2. sets the GitHub Actions secrets POLY_TAPE_S3_READ_KEY_ID and
#      POLY_TAPE_S3_READ_SECRET, and the variables POLY_TAPE_S3_ENDPOINT and
#      POLY_TAPE_S3_BUCKET, on cogni-dao/poly (for the hosted backtest runner).
# It prints only written, version and path per key. No value goes to argv, a
# log, the screen or shell history: values reach curl and gh on stdin.
#
# Needs: a Cogni API key with the `secrets_manager` grant on node poly
# (`developer` alone answers 403), `gh` signed in with admin on cogni-dao/poly,
# curl and jq. Akash does not reload secrets: the values take effect at the
# sidecar's next real deployment (a flight or promotion that changes it).
# See https://cognidao.org/knowledge/node-self-serve-secrets and
# https://cognidao.org/knowledge/akash-secret-needs-redeploy.

set -euo pipefail
umask 077

OPERATOR_URL="${OPERATOR_URL:-https://cognidao.org}"
NODE="${NODE:-poly}"
REPO="${REPO:-cogni-dao/poly}"
ENVS=(preview candidate-a)

for tool in curl jq gh; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done
gh auth status >/dev/null 2>&1 || { echo "gh is not signed in (run: gh auth login)" >&2; exit 1; }

ask() { # ask VAR "prompt": read without echo, refuse empty
  local __v
  IFS= read -rs -p "$2: " __v </dev/tty; echo >&2
  [ -n "$__v" ] || { echo "empty value for $1" >&2; exit 1; }
  printf -v "$1" '%s' "$__v"
}

if [ -z "${COGNI_SECRETS_API_KEY:-}" ]; then
  ask COGNI_SECRETS_API_KEY "Cogni API key with secrets_manager on $NODE"
fi
ask R2_ACCOUNT_ID "Cloudflare R2 account id"
ask R2_BUCKET "R2 bucket name"
ask WRITE_KEY_ID "R2 write Access Key ID"
ask WRITE_SECRET "R2 write Secret Access Key"
ask READ_KEY_ID "R2 read Access Key ID"
ask READ_SECRET "R2 read Secret Access Key"
R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

echo "Will write 4 keys each to: ${ENVS[*]} (node $NODE via $OPERATOR_URL),"
echo "and 2 secrets + 2 variables to GitHub $REPO."
IFS= read -r -p "Proceed? [y/N] " ok </dev/tty
[ "$ok" = "y" ] || { echo "aborted"; exit 1; }

# The bearer header reaches curl through a private temp file (-H @file), never argv.
HDR="$(mktemp)"
trap 'rm -f "$HDR"' EXIT
printf 'Authorization: Bearer %s\n' "$COGNI_SECRETS_API_KEY" > "$HDR"

put_secret() { # put_secret ENV KEY VALUE
  local env="$1" key="$2" value="$3" resp status
  resp="$(printf '%s' "$value" \
    | jq -Rs --arg env "$env" --arg key "$key" '{env: $env, key: $key, value: ., op: "set"}' \
    | curl -sS --max-time 30 -X POST "$OPERATOR_URL/api/v1/nodes/$NODE/secrets" \
        -H "@$HDR" -H 'content-type: application/json' --data-binary @- -w '\n%{http_code}')"
  status="${resp##*$'\n'}"
  resp="${resp%$'\n'*}"
  if [ "$status" != "200" ] && [ "$status" != "201" ]; then
    printf '%-12s %-28s FAILED http=%s code=%s\n' "$env" "$key" "$status" \
      "$(printf '%s' "$resp" | jq -r '.errorCode // .code // .error // "unknown"' 2>/dev/null || echo unknown)"
    return 1
  fi
  printf '%s' "$resp" | jq -r --arg env "$env" --arg key "$key" \
    '"\($env)\t\($key)\twritten=\(.written)\tversion=\(.version)\tpath=\(.path // .logicalPath // "?")"'
  if [ "$(printf '%s' "$resp" | jq -r '(.written == true) and ((.version // 0) > 0)')" != "true" ]; then
    echo "  ^ not a valid receipt (needs written=true and version>0)" >&2
    return 1
  fi
}

fail=0
for env in "${ENVS[@]}"; do
  put_secret "$env" POLY_TAPE_S3_ENDPOINT "$R2_ENDPOINT" || fail=1
  put_secret "$env" POLY_TAPE_S3_BUCKET "$R2_BUCKET" || fail=1
  put_secret "$env" POLY_TAPE_S3_WRITE_KEY_ID "$WRITE_KEY_ID" || fail=1
  put_secret "$env" POLY_TAPE_S3_WRITE_SECRET "$WRITE_SECRET" || fail=1
done

gh_secret() { # value on stdin; gh prints nothing we keep
  if printf '%s' "$2" | gh secret set "$1" -R "$REPO" >/dev/null 2>&1; then
    printf 'github\t%s\tsecret set\n' "$1"
  else
    printf 'github\t%s\tFAILED\n' "$1"; fail=1
  fi
}
gh_variable() {
  if printf '%s' "$2" | gh variable set "$1" -R "$REPO" >/dev/null 2>&1; then
    printf 'github\t%s\tvariable set\n' "$1"
  else
    printf 'github\t%s\tFAILED\n' "$1"; fail=1
  fi
}
gh_secret POLY_TAPE_S3_READ_KEY_ID "$READ_KEY_ID"
gh_secret POLY_TAPE_S3_READ_SECRET "$READ_SECRET"
gh_variable POLY_TAPE_S3_ENDPOINT "$R2_ENDPOINT"
gh_variable POLY_TAPE_S3_BUCKET "$R2_BUCKET"

unset COGNI_SECRETS_API_KEY WRITE_SECRET READ_SECRET WRITE_KEY_ID READ_KEY_ID
if [ "$fail" -ne 0 ]; then
  echo "Some writes failed; rerun is safe (each write is a versioned set)." >&2
  exit 1
fi
echo "Done. The sidecar uses the keys from its next deployment on each lane."
