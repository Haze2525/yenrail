// A store in PostgreSQL, with the same calls as server/kv.cjs (get, set, del, list), all of them async. For a
// company that already runs, backs up and monitors a database, and for a standby server that takes over.
//
//   const { Pool } = require("pg");                       // npm install pg
//   const { postgresKv } = require("yenrail/kv-postgres");
//   const kv = postgresKv(new Pool({ connectionString: process.env.DATABASE_URL }));
//   await kv.init();                                      // creates the table if it is not there
//   createCheckout({ ..., store: scoped(kv, "shop:") });
//
// One table: id (text, primary key), value (jsonb), updated_at. Nothing else is needed: the money is on the chain,
// and this table holds only order numbers, descriptions, unpaid invoices, events and settings.
//
// One writer at a time. The servers keep small counters in memory (the next receiving address, the gas wallet's
// nonce), so two servers must not write for the same shop at once. leader() below makes that safe: every server
// asks for the same advisory lock, one gets it and serves, the others wait and take over when it stops.
"use strict";

const END = "\u{10FFFF}"; // sorts after every ASCII id under the "C" collation

/**
 * @param {{query:(text:string,params?:any[])=>Promise<{rows:any[]}>, connect?:()=>Promise<any>}} pool a pg Pool (or anything with the same query)
 * @param {{table?:string}} [o]
 */
function postgresKv(pool, o = {}) {
  const table = o.table || "yenrail_kv";
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table)) throw new Error("table must be a plain lower-case name");
  const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v); // pg parses jsonb itself; other clients may not
  return {
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (id text COLLATE "C" PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
    },
    async get(id) {
      const r = await pool.query(`SELECT value FROM ${table} WHERE id = $1`, [String(id)]);
      return r.rows.length ? parse(r.rows[0].value) : null;
    },
    async set(id, v) {
      await pool.query(`INSERT INTO ${table} (id, value) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [String(id), JSON.stringify(v)]);
    },
    async del(id) {
      await pool.query(`DELETE FROM ${table} WHERE id = $1`, [String(id)]);
    },
    async list(prefix = "") {
      const r = prefix ? await pool.query(`SELECT value FROM ${table} WHERE id >= $1 AND id < $2 ORDER BY id`, [String(prefix), String(prefix) + END]) : await pool.query(`SELECT value FROM ${table} ORDER BY id`);
      return r.rows.map((x) => parse(x.value));
    },
    flush() {},
    /**
     * Become the one server that writes. Resolves once this process holds the lock (it waits, asking every retryMs,
     * while another holds it). The lock lives on one connection: if that connection is lost, so is the lock, and
     * onLost is called; the process should then stop (its supervisor starts it again as a standby).
     * @param {string} name the same on every server of one deployment
     * @param {{retryMs?:number, onLost?:(e:Error)=>void, onWaiting?:()=>void}} [opt]
     * @returns {Promise<{release:()=>Promise<void>}>}
     */
    async leader(name, opt = {}) {
      if (!pool.connect) throw new Error("leader() needs a pg Pool (connect)");
      const retryMs = opt.retryMs || 5000;
      let told = false;
      for (;;) {
        const client = await pool.connect();
        let got = false;
        try {
          const r = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [String(name)]);
          got = r.rows[0].ok === true;
        } catch (e) {
          client.release(e);
          throw e;
        }
        if (got) {
          let released = false;
          const lost = (e) => {
            if (released) return;
            released = true;
            if (opt.onLost) opt.onLost(e || new Error("the database connection that held the lock ended"));
          };
          client.on("error", lost);
          client.on("end", () => lost());
          return {
            async release() {
              if (released) return;
              released = true;
              try {
                await client.query("SELECT pg_advisory_unlock(hashtext($1))", [String(name)]);
              } finally {
                client.release();
              }
            },
          };
        }
        client.release();
        if (!told && opt.onWaiting) opt.onWaiting();
        told = true;
        await new Promise((ok) => setTimeout(ok, retryMs));
      }
    },
  };
}

module.exports = { postgresKv };
