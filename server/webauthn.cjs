// Passkey sign-in checked on the server (WebAuthn, level 2), with no dependencies: a small CBOR reader, the
// authenticator data, and the signature checked with node:crypto. Used by the hosted console (server/hosted.cjs).
//
// What is checked: the challenge this server issued, the page's origin, the relying party (the site's domain), that
// the person was present and verified (fingerprint, face or PIN), and the signature with the public key saved at
// registration. Attestation is not asked for ("none"): which brand of authenticator signed is not needed here.
//
// Keys: ES256 (-7), EdDSA (-8) and RS256 (-257), the ones browsers make.
const crypto = require("node:crypto");

class WebAuthnError extends Error {
  constructor(message) {
    super(message);
    this.name = "WebAuthnError";
    this.code = "passkey_failed";
    this.status = 400;
  }
}
const fail = (m) => {
  throw new WebAuthnError(m);
};

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const fromB64u = (s, what) => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(s)) fail(`${what} must be base64url`);
  return Buffer.from(s, "base64url");
};

/** CBOR (RFC 8949), the parts WebAuthn uses: integers, byte and text strings, arrays, maps, true/false/null. */
function cborDecode(buf) {
  let p = 0;
  const need = (n) => {
    if (p + n > buf.length) fail("CBOR ends early");
  };
  const arg = (info) => {
    if (info < 24) return info;
    const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!size) fail("CBOR: indefinite or reserved length");
    need(size);
    let v = 0n;
    for (let i = 0; i < size; i++) v = (v << 8n) | BigInt(buf[p + i]);
    p += size;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail("CBOR: number too large");
    return Number(v);
  };
  const item = (depth) => {
    if (depth > 16) fail("CBOR nested too deep");
    need(1);
    const b = buf[p++];
    const major = b >> 5;
    const info = b & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      fail("CBOR: unsupported simple value");
    }
    const n = arg(info);
    if (major === 0) return n;
    if (major === 1) return -1 - n;
    if (major === 2 || major === 3) {
      need(n);
      const s = buf.subarray(p, p + n);
      p += n;
      return major === 2 ? Buffer.from(s) : s.toString("utf8");
    }
    if (major === 4) return Array.from({ length: n }, () => item(depth + 1));
    if (major === 5) {
      const m = new Map();
      for (let i = 0; i < n; i++) {
        const k = item(depth + 1);
        m.set(k, item(depth + 1));
      }
      return m;
    }
    fail("CBOR: tags are not used here");
  };
  const v = item(0);
  return { value: v, length: p };
}

/** The authenticator data: which site, flags, the signature counter, and at registration the new credential. */
function parseAuthData(buf) {
  if (buf.length < 37) fail("authenticator data too short");
  const flags = buf[32];
  const out = {
    rpIdHash: buf.subarray(0, 32), flags, up: !!(flags & 0x01), uv: !!(flags & 0x04), be: !!(flags & 0x08), bs: !!(flags & 0x10),
    signCount: buf.readUInt32BE(33), credentialId: null, publicKey: null,
  };
  if (flags & 0x40) {
    if (buf.length < 55) fail("credential data too short");
    const len = buf.readUInt16BE(53);
    if (buf.length < 55 + len) fail("credential id too short");
    out.credentialId = Buffer.from(buf.subarray(55, 55 + len));
    const { value, length } = cborDecode(buf.subarray(55 + len));
    out.publicKey = value;
    out.extraLength = buf.length - (55 + len + length);
  }
  return out;
}

/** A COSE public key as a node:crypto key, in SPKI DER (what is saved). */
function coseToSpki(cose) {
  if (!(cose instanceof Map)) fail("public key is not a COSE map");
  const kty = cose.get(1);
  const alg = cose.get(3);
  let jwk;
  if (kty === 2 && alg === -7) {
    if (cose.get(-1) !== 1) fail("only the P-256 curve is accepted for ES256");
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) fail("bad P-256 key");
    jwk = { kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y) };
  } else if (kty === 1 && alg === -8) {
    if (cose.get(-1) !== 6) fail("only Ed25519 is accepted for EdDSA");
    const x = cose.get(-2);
    if (!Buffer.isBuffer(x) || x.length !== 32) fail("bad Ed25519 key");
    jwk = { kty: "OKP", crv: "Ed25519", x: b64u(x) };
  } else if (kty === 3 && alg === -257) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) fail("bad RSA key (2048 bits at least)");
    jwk = { kty: "RSA", n: b64u(n), e: b64u(e) };
  } else {
    fail(`unsupported key type ${kty} / algorithm ${alg}`);
  }
  const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  return { alg, spki: key.export({ type: "spki", format: "der" }) };
}

// timingSafeEqual throws on different lengths; challenges are compared after a length check
const sameChallenge = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

function checkRp(auth, rpId, wantUv) {
  const want = crypto.createHash("sha256").update(rpId).digest();
  if (!crypto.timingSafeEqual(auth.rpIdHash, want)) fail("made for another site");
  if (!auth.up) fail("the person was not present");
  if (wantUv && !auth.uv) fail("the person was not verified (fingerprint, face or PIN)");
}

const asList = (x) => (Array.isArray(x) ? x : [x]);

/**
 * Options for navigator.credentials.create, as JSON (byte fields in base64url; the page turns them into bytes).
 * user.id: bytes that identify the person to the authenticator (random, not an email).
 */
function registrationOptions({ rpId, rpName, userId, userName, displayName, challenge, exclude }) {
  return {
    challenge: b64u(challenge),
    rp: { id: rpId, name: rpName },
    user: { id: b64u(userId), name: userName, displayName: displayName || userName },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    excludeCredentials: (exclude || []).map((id) => ({ type: "public-key", id })),
    attestation: "none",
    timeout: 300000,
  };
}

/** Options for navigator.credentials.get. With no allow list the browser offers every passkey it holds for the site. */
function authenticationOptions({ rpId, challenge, allow }) {
  return { challenge: b64u(challenge), rpId, userVerification: "required", allowCredentials: (allow || []).map((id) => ({ type: "public-key", id })), timeout: 300000 };
}

/**
 * The page's answer to navigator.credentials.create.
 * response: { id, response: { clientDataJSON, attestationObject } } (base64url).
 * Gives what to save: { credentialId (base64url), publicKey (SPKI DER, base64url), alg, signCount }.
 */
function verifyRegistration({ credential, challenge, origin, rpId, requireUv = true }) {
  const r = credential && credential.response;
  if (!r) fail("no response");
  const clientData = fromB64u(r.clientDataJSON, "clientDataJSON");
  const c = (() => {
    let j;
    try {
      j = JSON.parse(clientData.toString("utf8"));
    } catch (e) {
      fail("client data is not JSON");
    }
    return j;
  })();
  if (c.type !== "webauthn.create") fail(`client data type is ${c.type}, not webauthn.create`);
  if (typeof c.challenge !== "string" || !sameChallenge(Buffer.from(c.challenge), Buffer.from(b64u(challenge)))) fail("challenge does not match");
  if (!asList(origin).includes(c.origin)) fail(`origin ${c.origin} is not this site`);
  if (c.crossOrigin === true) fail("registration from inside another site's frame");
  const att = cborDecode(fromB64u(r.attestationObject, "attestationObject")).value;
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get("authData"))) fail("attestation object has no authenticator data");
  const auth = parseAuthData(att.get("authData"));
  checkRp(auth, rpId, requireUv);
  if (!auth.credentialId || !auth.publicKey) fail("no new credential in the answer");
  const id = b64u(auth.credentialId);
  if (credential.id != null && credential.id !== id) fail("credential id does not match");
  const { alg, spki } = coseToSpki(auth.publicKey);
  return { credentialId: id, publicKey: b64u(spki), alg, signCount: auth.signCount, backedUp: auth.bs };
}

/**
 * The page's answer to navigator.credentials.get, checked against the saved credential.
 * credential: { id, response: { clientDataJSON, authenticatorData, signature, userHandle } } (base64url)
 * saved: { publicKey (SPKI DER base64url), alg, signCount }
 * Gives { signCount, userHandle (base64url or null) }. A counter that went backwards means a cloned authenticator.
 */
function verifyAuthentication({ credential, challenge, origin, rpId, saved, requireUv = true }) {
  const r = credential && credential.response;
  if (!r) fail("no response");
  const clientData = fromB64u(r.clientDataJSON, "clientDataJSON");
  let c;
  try {
    c = JSON.parse(clientData.toString("utf8"));
  } catch (e) {
    fail("client data is not JSON");
  }
  if (c.type !== "webauthn.get") fail(`client data type is ${c.type}, not webauthn.get`);
  if (typeof c.challenge !== "string" || !sameChallenge(Buffer.from(c.challenge), Buffer.from(b64u(challenge)))) fail("challenge does not match");
  if (!asList(origin).includes(c.origin)) fail(`origin ${c.origin} is not this site`);
  if (c.crossOrigin === true) fail("sign-in from inside another site's frame");
  const authData = fromB64u(r.authenticatorData, "authenticatorData");
  const auth = parseAuthData(authData);
  checkRp(auth, rpId, requireUv);
  const signed = Buffer.concat([authData, crypto.createHash("sha256").update(clientData).digest()]);
  const key = crypto.createPublicKey({ key: fromB64u(saved.publicKey, "publicKey"), format: "der", type: "spki" });
  const sig = fromB64u(r.signature, "signature");
  let ok = false;
  try {
    ok = saved.alg === -8 ? crypto.verify(null, signed, key, sig) : crypto.verify("sha256", signed, key, sig); // ES256: DER signature, as WebAuthn sends it
  } catch (e) {
    ok = false;
  }
  if (!ok) fail("signature does not match");
  if (saved.signCount > 0 || auth.signCount > 0) {
    if (auth.signCount <= saved.signCount) fail("signature counter went backwards (a copied authenticator?)");
  }
  return { signCount: auth.signCount, userHandle: r.userHandle ? r.userHandle : null };
}

module.exports = { registrationOptions, authenticationOptions, verifyRegistration, verifyAuthentication, cborDecode, parseAuthData, coseToSpki, WebAuthnError };
