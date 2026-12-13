// A small per-client rate limit for the public routes (sign-in, paying, subscribing). Kept in memory only: it
// stores no addresses on disk, and a restart forgets them. Behind a reverse proxy pass trustProxy: true (or the
// number of proxies) so the address the nearest proxy saw is counted instead of the proxy's own.

/**
 * @param {object} [o]
 * @param {number} [o.perMinute] requests a client may make in a minute (default 120; 0 turns the limit off)
 * @param {boolean|number} [o.trustProxy] the number of reverse proxies in front (true = 1): the client is the address
 *        that many from the right of X-Forwarded-For. The left of that header is whatever the client sent, so it is never used
 * @param {() => number} [o.now]
 */
function createLimiter(o = {}) {
  const perMinute = o.perMinute == null ? 120 : Number(o.perMinute);
  const now = o.now || Date.now;
  const hits = new Map(); // client -> { start, n }
  let swept = now();
  const clientOf = (req) => {
    if (o.trustProxy) {
      const hops = o.trustProxy === true ? 1 : Math.max(1, Math.floor(Number(o.trustProxy)) || 1);
      const list = String((req.headers && req.headers["x-forwarded-for"]) || "").split(",").map((x) => x.trim()).filter(Boolean);
      const f = list[list.length - hops];
      if (f) return f.slice(0, 64);
    }
    return (req.socket && req.socket.remoteAddress) || "?";
  };
  return {
    /** The client this request counts against. */
    clientOf,
    /** true when this request is over the limit (the caller answers 429). */
    over(req, bucket = "") {
      if (!perMinute) return false;
      const t = now();
      if (t - swept > 60000 || hits.size > 100000) {
        for (const [k, v] of hits) if (t - v.start >= 60000) hits.delete(k);
        swept = t;
      }
      const key = bucket + "|" + clientOf(req);
      const h = hits.get(key);
      if (!h || t - h.start >= 60000) {
        hits.set(key, { start: t, n: 1 });
        return false;
      }
      h.n += 1;
      return h.n > perMinute;
    },
  };
}

module.exports = { createLimiter };
