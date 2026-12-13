// Key-value stores for the hosted service (server/hosted.cjs): get(id), set(id, value), del(id), list(prefix).
// Values are plain JSON. For production: server/kv-sqlite.cjs (one file, every write on disk at once) or
// server/kv-postgres.cjs (your own database, and a standby server that takes over); or bring your own.
const fs = require("node:fs");
const path = require("node:path");

/** Kept in memory: gone when the process stops. For tests and demos. */
function memoryKv() {
  const m = new Map();
  const copy = (v) => (v == null ? null : JSON.parse(JSON.stringify(v))); // callers change what they get; the store keeps its own
  return {
    get: (id) => copy(m.get(id)),
    set: (id, v) => void m.set(id, copy(v)),
    del: (id) => void m.delete(id),
    list: (prefix = "") => [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => copy(v)),
  };
}

/**
 * One JSON file, read at start and written a moment after each change (to a temporary file, then renamed, so a crash
 * leaves the old file or the new one, never half of one). Fine for one process and a few thousand shops.
 */
function fileKv(file, { delayMs = 50 } = {}) {
  const m = new Map();
  if (fs.existsSync(file)) for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8") || "{}"))) m.set(k, v);
  let timer = null;
  const write = () => {
    timer = null;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    const fd = fs.openSync(tmp, "w", 0o600); // the owner only: it holds sign-ins and settings
    try {
      fs.writeSync(fd, JSON.stringify(Object.fromEntries(m)));
      fs.fsyncSync(fd); // on disk before it replaces the old file, so a power cut leaves one whole file
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  };
  const later = () => {
    if (!timer) timer = setTimeout(write, delayMs);
  };
  process.on("exit", () => timer && write());
  const copy = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));
  return {
    get: (id) => copy(m.get(id)),
    set: (id, v) => {
      m.set(id, copy(v));
      later();
    },
    del: (id) => {
      m.delete(id);
      later();
    },
    list: (prefix = "") => [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => copy(v)),
    flush: () => timer && (clearTimeout(timer), write()),
  };
}

/** The part of a store under one prefix, in the shape server/checkout.cjs takes (get, set, list). */
function scoped(kv, prefix) {
  return {
    get: (id) => kv.get(prefix + id),
    set: (id, v) => kv.set(prefix + id, v),
    del: kv.del ? (id) => kv.del(prefix + id) : undefined,
    list: (within = "") => kv.list(prefix + within),
  };
}

module.exports = { memoryKv, fileKv, scoped };
