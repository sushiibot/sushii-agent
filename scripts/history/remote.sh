#!/usr/bin/env bash
set -eu -o pipefail
cd "$(dirname "$0")/../.."
: "${HISTORY_HOST:?set HISTORY_HOST to the SSH destination}"
: "${HISTORY_RUN:?use a fresh random run name}"
[[ $HISTORY_RUN =~ ^[a-zA-Z0-9]{8,32}$ ]] || exit 2
case "$1" in
  scan|extract|clean) entry=$1; payload="" ;;
  verify|preview|apply|undo) entry=apply; if [[ $1 == verify ]]; then entry=verify; fi; payload=$(base64 -w0) ;;
  *) exit 2;;
esac
{
  printf 'process.env.HISTORY_PATH="/dev/shm/history-%s";process.env.HISTORY_MODE="%s";process.env.HISTORY_PAYLOAD="%s";\n' "$HISTORY_RUN" "$1" "$payload"
  bun build "scripts/history/$entry.ts" --target=bun --packages=external --external='*/src/config.ts' --external='*/src/secrets.ts' --external='*/src/core/stores/markdown.ts' --external='*/src/agent/client.ts' |
    sed -E 's!"(\.\./)+src/!"./src/!g'
} | ssh -i "$HISTORY_KEY" "$HISTORY_HOST" 'docker exec -i sushii_agent bun -'
