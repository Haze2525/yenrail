// Checks the SDK's token presets (EIP-712 name, version, decimals) against the live chains.
//   node scripts/check-tokens.cjs    → reports/tokens.md
// It checks: decimals(), that DOMAIN_SEPARATOR() equals the value built from the preset, and that the EIP-3009 function exists.
const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");

const RPC = {
  1: ["https://eth.drpc.org", "https://ethereum-rpc.publicnode.com"],
  10: ["https://optimism.drpc.org", "https://optimism-rpc.publicnode.com"],
  137: ["https://polygon.drpc.org", "https://polygon-bor-rpc.publicnode.com"],
  8453: ["https://base.drpc.org", "https://base-rpc.publicnode.com"],
  42161: ["https://arbitrum.drpc.org", "https://arbitrum-one-rpc.publicnode.com"],
  80002: ["https://polygon-amoy.gateway.tenderly.co", "https://polygon-amoy-bor-rpc.publicnode.com", "https://polygon-amoy.drpc.org"],
};
const ABI = ["function decimals() view returns (uint8)", "function DOMAIN_SEPARATOR() view returns (bytes32)", "function name() view returns (string)", "function eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])"];
const RECEIVE = ethers.id("receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)").slice(2, 10);

(async () => {
  const lines = ["# SDK token presets checked against live chains", "", "| Chain | Token | Decimals | EIP-712 domain separator | EIP-3009 | Verdict |", "|---|---|---|---|---|---|"];
  let bad = 0;
  for (const [chain, tokens] of Object.entries(Yenrail.TOKENS)) {
    for (const [symbol, t] of Object.entries(tokens)) {
      let row = null;
      for (const url of RPC[chain]) {
        try {
          const p = new ethers.JsonRpcProvider(url, Number(chain), { staticNetwork: true });
          const c = new ethers.Contract(t.token, ABI, p);
          const [dec, code] = await Promise.all([c.decimals(), p.getCode(t.token)]);
          // tokens that do not expose the separator: compare through eip712Domain() (EIP-5267)
          let sep;
          try {
            sep = await c.DOMAIN_SEPARATOR();
          } catch (e) {
            try {
              const d = await c.eip712Domain();
              sep = ethers.TypedDataEncoder.hashDomain({ name: d[1], version: d[2], chainId: Number(d[3]), verifyingContract: d[4] });
            } catch (e2) {
              // tokens with neither (JPYC): sign an authorization with the preset's name and version and simulate it. A wrong domain stops at "invalid signature"; a right one stops at the balance check
              const w = ethers.Wallet.createRandom();
              const to = ethers.Wallet.createRandom().address;
              const dom = { name: t.tokenName, version: t.tokenVersion, chainId: Number(chain), verifyingContract: t.token };
              const msg = { from: w.address, to, value: 1n, validAfter: 0, validBefore: 9999999999, nonce: ethers.id("check") };
              const sig = ethers.Signature.from(await w.signTypedData(dom, { ReceiveWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] }, msg));
              const I = new ethers.Interface(["function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"]);
              let why = "";
              try {
                await p.call({ from: to, to: t.token, data: I.encodeFunctionData("receiveWithAuthorization", [msg.from, msg.to, msg.value, msg.validAfter, msg.validBefore, msg.nonce, sig.v, sig.r, sig.s]) });
              } catch (e3) {
                why = String(e3.reason || e3.shortMessage || e3.message) + " " + String((e3.info && e3.info.error && e3.info.error.message) || "");
              }
              const want0 = ethers.TypedDataEncoder.hashDomain(dom);
              sep = /invalid signature/i.test(why) || !/balance|amount exceeds/i.test(why) ? "0x" : want0;
            }
          }
          const want = ethers.TypedDataEncoder.hashDomain({ name: t.tokenName, version: t.tokenVersion, chainId: Number(chain), verifyingContract: t.token });
          // a proxy has no selector in its own code: call it and see whether it stops for a reason other than a missing function
          let has = code.includes(RECEIVE);
          if (!has) {
            try {
              await p.call({ to: t.token, data: "0x" + RECEIVE + "00".repeat(32 * 9) });
              has = true;
            } catch (e) {
              has = !!(e.data && e.data !== "0x") || /invalid|expired|caller|signature|authorization/i.test(String(e.reason || e.shortMessage || e.message));
            }
          }
          const ok = Number(dec) === t.decimals && sep === want && has;
          if (!ok) bad++;
          row = `| ${chain} | ${symbol} | ${dec}${Number(dec) === t.decimals ? "" : " != " + t.decimals} | ${sep === want ? "matches" : "differs"} | ${has ? "yes" : "no"} | ${ok ? "ok" : "**MISMATCH**"} |`;
          break;
        } catch (e) {
          row = `| ${chain} | ${symbol} | - | - | - | unreadable (${String(e.shortMessage || e.message).slice(0, 60)}) |`;
        }
      }
      if (/unreadable/.test(row)) bad++;
      console.log(row);
      lines.push(row);
    }
  }
  fs.writeFileSync(path.join(__dirname, "..", "reports", "tokens.md"), lines.join("\n") + "\n");
  process.exit(bad ? 1 : 0);
})();
