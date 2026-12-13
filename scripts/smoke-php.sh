#!/usr/bin/env bash
# Runs examples/php/test.php in a PHP container against a checkout server started here (memory store, local chain).
#   bash scripts/smoke-php.sh
# Needs Docker. The key below is the public test key of the local chain: never use it anywhere else.
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
KEY=smoke-test-key-0123456789
SECRET=whsec-smoke-0123456789
cleanup() {
  [ -n "${SRV_PID:-}" ] && kill "$SRV_PID" >/dev/null 2>&1 || true
  [ -n "${NODE_PID:-}" ] && kill "$NODE_PID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

node node_modules/hardhat/internal/cli/cli.js node --port 8556 >/dev/null 2>&1 &
NODE_PID=$!
for i in $(seq 1 60); do
  curl -s -o /dev/null -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' http://127.0.0.1:8556 && break
  sleep 1
done
RPC_URL=http://127.0.0.1:8556 CHAIN_ID=31337 PORT=18790 HOST=0.0.0.0 STORE=memory: API_KEY=$KEY \
  GAS_WALLET_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 PAYEE=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 \
  TOKEN=0x5FbDB2315678afecb367f032d93F642f64180aa3 TOKEN_NAME="JPY Coin" TOKEN_VERSION=1 DECIMALS=18 \
  node bin/yenrail.cjs serve >/dev/null 2>&1 &
SRV_PID=$!
for i in $(seq 1 30); do
  curl -sf http://127.0.0.1:18790/healthz >/dev/null && break
  sleep 1
done

# a webhook body and its signature, made by the same code the server sends with
BODY='{"object":"event","id":"evt_0123456789abcdef0123456789abcdef","type":"payment.paid","data":{"object":"payment","id":"inv_x","memo":"日本語"}}'
printf '%s' "$BODY" > examples/php/.hook-body.json
HEADER=$(node -e "process.stdout.write(require('./server/shop-api.cjs').signWebhook(require('fs').readFileSync('examples/php/.hook-body.json','utf8'), '$SECRET'))")
docker run --rm --add-host=host.docker.internal:host-gateway -v "$(pwd -W 2>/dev/null || pwd)/examples/php:/app:ro" php:8.3-cli-alpine sh -c "php -l /app/yenrail.php && php /app/test.php http://host.docker.internal:18790/pay $KEY /app/.hook-body.json '$HEADER' $SECRET"
rm -f examples/php/.hook-body.json
