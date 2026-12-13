#!/usr/bin/env bash
# The server types (server/*.d.ts) against a file that uses them the way a shop would. Needs a TypeScript compiler:
#   bash scripts/check-types.sh [path to tsc]        default: npx -y typescript@5 tsc
set -euo pipefail
cd "$(dirname "$0")/.."
TSC=${1:-"npx -y -p typescript@5 tsc"}
$TSC --noEmit --strict --module nodenext --moduleResolution nodenext --target es2022 --skipLibCheck --types node test/types/usage.ts
echo "types ok"
