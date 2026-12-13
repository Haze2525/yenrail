// yenrail marketplace from Node (Express, Next.js, Nest, Fastify): one file, no dependency (Node 18+ fetch).
// For a site whose server is Node but that runs the marketplace server on its own (npx yenrail market). A site
// that prefers one process can use server/marketplace.cjs directly instead.
//
//   import { YenrailMarket } from "./yenrail-market.mjs";
//   const market = new YenrailMarket("https://market.example", process.env.YENRAIL_API_KEY);
//   const { token } = await market.session(String(user.id));             // give it to the user's page
//   const deal = await market.createDeal({ orderId: "A-1", payerId: "42", payeeId: "7", amount: "10000" });
//   // webhook: YenrailMarket.verifyWebhook(rawBody, req.headers["yenrail-signature"], process.env.YENRAIL_HOOK_SECRET)
import crypto from "node:crypto";

export class YenrailMarketError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = "YenrailMarketError";
    this.code = code;
    this.status = status;
  }
}

export class YenrailMarket {
  /** base: where the marketplace server answers, e.g. https://market.example */
  constructor(base, apiKey, { timeoutMs = 15000 } = {}) {
    this.base = String(base).replace(/\/+$/, "");
    this.key = apiKey;
    this.timeoutMs = timeoutMs;
  }
  /** A short-lived sign-in for one of your users' pages (minutes: 1 to 720, default 30). */
  session(userId, minutes) {
    return this.#call("POST", "/v1/sessions", { userId: String(userId), ...(minutes ? { minutes } : {}) });
  }
  user(userId) {
    return this.#call("GET", "/v1/users/" + encodeURIComponent(userId));
  }
  /** data: orderId, payerId, payeeId, amount (a string), and optionally fee, deliverDays, reviewDays, revisionDays, rejects, offerDays, metadata.
   *  The same request again (after a timeout) returns the same deal. */
  createDeal(data) {
    return this.#call("POST", "/v1/deals", data);
  }
  deal(id) {
    return this.#call("GET", "/v1/deals/" + encodeURIComponent(id));
  }
  dealByOrder(orderId) {
    return this.#call("GET", "/v1/deals?orderId=" + encodeURIComponent(orderId));
  }
  /** Before the money is in only. */
  cancelDeal(id) {
    return this.#call("POST", "/v1/deals/" + encodeURIComponent(id) + "/cancel", {});
  }
  events(query = {}) {
    const q = new URLSearchParams(query).toString();
    return this.#call("GET", "/v1/events" + (q ? "?" + q : ""));
  }
  /** True if rawBody (exactly as received) was signed with secret (or one of [new, old]) within toleranceSec. */
  static verifyWebhook(rawBody, header, secret, toleranceSec = 300) {
    let t = NaN;
    const sigs = [];
    for (const part of String(header || "").split(",")) {
      const i = part.indexOf("=");
      if (i <= 0) continue;
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      if (k === "t" && /^\d+$/.test(v)) t = Number(v);
      else if (k === "v1" && /^[0-9a-f]{64}$/.test(v) && sigs.length < 5) sigs.push(Buffer.from(v, "hex"));
    }
    if (!Number.isInteger(t) || !sigs.length || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
    const text = `${t}.${Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody)}`;
    let ok = false;
    for (const s of [].concat(secret).filter(Boolean)) {
      const want = crypto.createHmac("sha256", s).update(text).digest();
      for (const g of sigs) if (crypto.timingSafeEqual(g, want)) ok = true;
    }
    return ok;
  }
  async #call(method, path, body) {
    let r;
    try {
      r = await fetch(this.base + path, {
        method,
        headers: Object.assign({ authorization: "Bearer " + this.key, accept: "application/json" }, body ? { "content-type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new YenrailMarketError("yenrail was not reached: " + e.message, "network", 0);
    }
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new YenrailMarketError((j && j.error && j.error.message) || "HTTP " + r.status, (j && j.error && j.error.code) || "http_" + r.status, r.status);
    return j;
  }
}
