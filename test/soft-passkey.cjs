// A software passkey for tests: answers navigator.credentials.create / get the way a browser does, with real
// ES256 signatures, so server/webauthn.cjs and server/hosted.cjs are checked without a browser. No tests here.
const crypto = require("node:crypto");

const b64u = (b) => Buffer.from(b).toString("base64url");

/** CBOR for what an authenticator writes: unsigned and negative integers, byte and text strings, maps. */
function cbor(v) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  };
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === "string") {
    const b = Buffer.from(v, "utf8");
    return Buffer.concat([head(3, b.length), b]);
  }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("cbor: " + typeof v);
}

/**
 * One authenticator holding passkeys for one site. create(options) and get(options) take the JSON options the server
 * sends and give the JSON the page sends back. tamper lets a test break one part on purpose.
 */
function softAuthenticator({ origin, rpId }) {
  const keys = new Map(); // credential id (base64url) -> { privateKey, userHandle, count }
  const rpHash = (id) => crypto.createHash("sha256").update(id || rpId).digest();
  function create(options, tamper = {}) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const credId = crypto.randomBytes(16);
    const id = b64u(credId);
    keys.set(id, { privateKey, userHandle: options.user.id, count: tamper.count ?? 0 });
    const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]);
    const flags = tamper.flags ?? 0x45; // user present, verified, credential data
    const count = Buffer.alloc(4);
    count.writeUInt32BE(tamper.count ?? 0);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(credId.length);
    const authData = Buffer.concat([rpHash(tamper.rpId || options.rp.id), Buffer.from([flags]), count, Buffer.alloc(16), len, credId, cbor(cose)]);
    const clientData = Buffer.from(JSON.stringify({ type: tamper.type || "webauthn.create", challenge: tamper.challenge || options.challenge, origin: tamper.origin || origin, crossOrigin: false }));
    return { id, rawId: id, type: "public-key", response: { clientDataJSON: b64u(clientData), attestationObject: b64u(cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]))) } };
  }
  function get(options, tamper = {}) {
    const allow = (options.allowCredentials || []).map((c) => c.id);
    const id = tamper.id || (allow.length ? allow.find((x) => keys.has(x)) : [...keys.keys()].pop());
    const k = keys.get(id);
    if (!k) throw new Error("no passkey for this site");
    k.count += tamper.countStep ?? 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(tamper.count ?? k.count);
    const authData = Buffer.concat([rpHash(tamper.rpId || options.rpId), Buffer.from([tamper.flags ?? 0x05]), count]);
    const clientData = Buffer.from(JSON.stringify({ type: tamper.type || "webauthn.get", challenge: tamper.challenge || options.challenge, origin: tamper.origin || origin, crossOrigin: false }));
    const signed = Buffer.concat([authData, crypto.createHash("sha256").update(clientData).digest()]);
    let signature = crypto.sign("sha256", signed, k.privateKey);
    if (tamper.badSignature) signature = crypto.sign("sha256", Buffer.from("something else"), k.privateKey);
    return { id, rawId: id, type: "public-key", response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature), userHandle: k.userHandle } };
  }
  return { create, get, keys };
}

module.exports = { softAuthenticator, cbor };
