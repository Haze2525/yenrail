# yenrail serve in a container: the checkout server, set up with environment variables (.env.example).
#   docker build -t yenrail .
#   docker run --rm -p 8787:8787 --env-file .env -e HOST=0.0.0.0 -v yenrail-data:/data yenrail
# The image holds the servers, the SDK, the wallet page and the dashboard: no contracts, tests or build tools.
FROM node:22-alpine AS deps
WORKDIR /app
# the two runtime dependencies, at the versions the tests ran with
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund ethers@6.17.0 pg@8.23.1

FROM node:22-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 STORE=sqlite:/data/yenrail.db
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json LICENSE NOTICE ./
COPY bin ./bin
COPY sdk ./sdk
COPY server ./server
COPY wallet ./wallet
COPY dashboard ./dashboard
COPY console ./console
COPY scripts/init.cjs scripts/receiving-key.cjs scripts/sweep.cjs scripts/refund.cjs ./scripts/
COPY docs/openapi.json ./docs/openapi.json
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:8787/readyz || exit 1
CMD ["node", "bin/yenrail.cjs", "serve"]
