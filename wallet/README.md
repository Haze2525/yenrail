# Passkey wallet

A wallet with no app to install. The key is derived from a passkey (WebAuthn PRF), so nothing is stored and the same
passkey opens the same wallet on every device it syncs to. Shops open it in a popup through
`Yenrail.checkoutButton(..., { wallet: URL })` or `Yenrail.passkeyWallet({ url })`.

## Host it

1. Put a host name of its own in front of it (for example `wallet.example.com`). A passkey belongs to a host name:
   any other page served under the same host name could use the same passkeys.
2. Serve these files, with HTTPS:
   - `index.html`, `app.js`, `core.js` from this folder
   - `ethers.umd.min.js`, copied from `node_modules/ethers/dist/` (ethers 6)
   - `config.json`, written for your chain:

```json
{
  "name": "Wallet",
  "chainId": 137,
  "rpcUrl": "https://polygon-rpc.example/",
  "relayUrl": "https://relay.example/relay",
  "explorer": "https://polygonscan.com/tx/",
  "buyUrl": "https://jpyc.co.jp/",
  "historyBlocks": 50000,
  "tokens": [{ "address": "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29", "symbol": "JPYC", "name": "JPY Coin", "version": "1", "decimals": 18 }],
  "splitters": ["<your PaySplitter address>"],
  "escrows": ["<your ServiceEscrow address, if you use deals>"]
}
```

3. Run a relay (`server/pay-relay.cjs`) for sends, gift links and payment links, or point `relayUrl` at someone
   else's. Shop payments do not use it: the shop's own gas wallet sends those.

The wallet signs only what it can explain: the tokens in `tokens`, the chain in `chainId`, and `receiveWithAuthorization`
only to a contract in `splitters`, with the recipient and fee checked against the signed nonce.
For a contract in `escrows` it signs the payee's offer (only when this wallet is the payee), each step of a deal (only
when this wallet is the actor), and the payer's deposit only when the page sends the offer (`hint: { kind: 'escrow',
offer: { payer, terms, offerDeadline } }`) and that offer hashes to the signed nonce. `personal_sign` is shown as text
and signed only when it is readable text, never a 32-byte hash or raw bytes.

Where a browser has no PRF for passkeys, the wallet offers a key kept in that browser only, with a backup to copy.

## For a shop

The same wallet holds a shop's receiving key. "Shop receiving" shows the xpub to put in the server's `PAYEE_KEY`
(an address per order; the server can make addresses but never move what they hold), the balance of the receiving
addresses, and moves them into the wallet through the relay (its fee per address). The twelve words behind the xpub are
made from the wallet's key, so `scripts/refund.cjs` and `scripts/sweep.cjs` also work with them.

The shop's dashboard offers "Sign with the passkey wallet" for refunds and JPYC EX redemptions when the server has
`walletUrl`. The popup signs a plain transfer from one of the shop's receiving addresses only after showing the
amount, the recipient and which address it comes from; it never signs a payment through a contract for them.
