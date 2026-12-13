#!/usr/bin/env bash
# Build the image and check that the container starts, answers its probes and makes an invoice.
#   bash scripts/smoke-docker.sh
# It runs a local test chain on port 8555 for the container to read, and removes both when it is done.
# The keys below are the public test keys of the local chain: never use them anywhere else.
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash on Windows would rewrite /data and /tmp into Windows paths
cd "$(dirname "$0")/.."
PORT=18787
NAME=yenrail-smoke
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  [ -n "${NODE_PID:-}" ] && kill "$NODE_PID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker build -q -t yenrail:smoke . >/dev/null
node node_modules/hardhat/internal/cli/cli.js node --port 8555 --hostname 0.0.0.0 >/dev/null 2>&1 & # not through npx: the process to stop must be the node itself
NODE_PID=$!
for i in $(seq 1 60); do
  curl -s -o /dev/null -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' http://127.0.0.1:8555 && break
  sleep 1
done

docker run -d --name "$NAME" --add-host=host.docker.internal:host-gateway -p 127.0.0.1:$PORT:8787 --read-only --cap-drop ALL --tmpfs /tmp -v /data \
  -e RPC_URL=http://host.docker.internal:8555 -e CHAIN_ID=31337 \
  -e GAS_WALLET_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 \
  -e PAYEE=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 \
  -e TOKEN=0x5FbDB2315678afecb367f032d93F642f64180aa3 -e TOKEN_NAME="JPY Coin" -e TOKEN_VERSION=1 -e DECIMALS=18 \
  -e API_KEY=smoke-test-key-0123456789 -e PAY_ORIGINS='*' -e GAS_FLOOR=0.5 yenrail:smoke >/dev/null

B=http://127.0.0.1:$PORT
for i in $(seq 1 30); do
  curl -sf "$B/healthz" >/dev/null && break
  sleep 1
done
say() { printf '%-28s %s\n' "$1" "$2"; }
say "healthz" "$(curl -s $B/healthz)"
say "readyz" "$(curl -s $B/readyz)"
say "user in the container" "$(docker exec "$NAME" id -un)"
say "sdk" "$(curl -s -o /dev/null -w '%{http_code} %{content_type}' $B/sdk/yenrail.js)"
say "no key" "$(curl -s -o /dev/null -w '%{http_code}' $B/pay/v1/shop)"
INV=$(curl -s -X POST -H 'authorization: Bearer smoke-test-key-0123456789' -H 'content-type: application/json' -H 'idempotency-key: smoke-1' -d '{"amount":"1200","orderId":"smoke-1","taxRate":10}' $B/pay/v1/invoices)
say "invoice" "$INV"
ID=$(printf '%s' "$INV" | sed -n 's/.*"id":"\(inv_[0-9a-f]*\)".*/\1/p')
say "pay button view" "$(curl -s -H 'origin: https://shop.example' -o /dev/null -w '%{http_code}' $B/pay/invoice/$ID)"
say "health" "$(curl -s -H 'authorization: Bearer smoke-test-key-0123456789' $B/pay/v1/health)"
say "openapi" "$(docker exec "$NAME" node bin/yenrail.cjs openapi | head -c 40 | tr -d '\n')"
docker restart "$NAME" >/dev/null
for i in $(seq 1 30); do
  curl -sf "$B/healthz" >/dev/null && break
  sleep 1
done
say "after a restart" "$(curl -s -H 'authorization: Bearer smoke-test-key-0123456789' "$B/pay/v1/payments?orderId=smoke-1" | sed -n 's/.*"total":\([0-9]*\).*/total \1/p')"
say "log" "$(docker logs "$NAME" 2>&1 | tail -1)"
