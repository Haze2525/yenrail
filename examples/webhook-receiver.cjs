// A webhook endpoint for the shop API (docs/API.md): check the signature against the raw body, then act once per event.
//   YENRAIL_HOOK_SECRET=<the secret in the checkout's webhooks> node examples/webhook-receiver.cjs
// Give the checkout webhooks: [{ url: "http://127.0.0.1:4300/yenrail-hook", secret }]. Node 20 or later.
const http = require("node:http");
const { verifyWebhook } = require("../server/checkout.cjs"); // require("yenrail/checkout") in your project

const SECRET = process.env.YENRAIL_HOOK_SECRET;
const PORT = Number(process.env.PORT || 4300);
const done = new Set(); // event ids already handled. Keep these in your database: an event can arrive twice

http
  .createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/yenrail-hook") return res.writeHead(404).end();
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      if (!verifyWebhook(raw, req.headers["yenrail-signature"], SECRET)) return res.writeHead(400).end("bad signature");
      const event = JSON.parse(raw);
      res.writeHead(200).end(); // answer first (within 10 seconds); do slow work afterwards
      if (done.has(event.id)) return;
      done.add(event.id);
      const p = event.data;
      if (event.type === "payment.paid") {
        // hand the goods over: p.orderId is your order number (null for a payment link or a payment made elsewhere)
        console.log(`paid: ${p.amount} ${p.currency} from ${p.payer} for ${p.orderId || p.memo || p.id} (tx ${p.txHash})`);
      } else if (event.type === "payment.reserved") {
        console.log(`signed, waiting for funds: ${p.amount} ${p.currency} for ${p.orderId || p.id}`);
      } else if (event.type === "ping") {
        console.log("ping");
      }
    });
  })
  .listen(PORT, () => console.log(`webhooks: http://127.0.0.1:${PORT}/yenrail-hook`));
