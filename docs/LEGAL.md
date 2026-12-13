# Legal notes for integrators

**This is not legal advice.** It lists the questions you will need to answer with a lawyer in your own jurisdiction before you put real money through this software. The authors do not operate any relayer, do not hold anyone's funds, and give no advice on whether your use is lawful.

## Questions by role

### If you operate a site that uses the escrow

| Topic | Question to settle |
|---|---|
| Custody and money transmission | The escrow gives you no power to move funds. Does your regulator agree that this keeps you outside custody, money transmission, or payment-service licensing? Some regulators judge by substance; a relayer that can refuse but not redirect is a new pattern. |
| The token | Is the token you accept regulated where you and your users are (e-money, stablecoin, crypto-asset)? What do the issuer's terms allow (third-party contracts, prohibited goods, prohibited countries)? The issuer can usually freeze addresses. |
| Sanctions | Screen parties against the lists that bind you (for example OFAC, EU, UK, Japan's asset-freeze list). The reference relayer has a hook for this; do not remove it. |
| Customer identification | Whether you must identify users depends on your regulatory status. Identity checks are often needed anyway: for age, for disputes, for tax reporting. |
| Consumer protection | Terms of service, refunds, cancellation rights, and limits on disclaimers. Funds locked by a bug may be yours to make good. |
| Payment timing for freelancers | Some laws require payment within a fixed number of days of delivery. Review periods, rejections, and dispute extensions all add days. |
| Dispute handling | If you propose settlements, check whether that counts as legal services where you are. The escrow itself has no arbiter. |
| Privacy | On-chain data is public and permanent. Store only hashes and addresses on chain, never names, emails, or files. Tell users that their wallet address, amounts, and dates are public. |
| Advertising | Do not describe the escrow as "safe", "guaranteed", or "audited" unless it is audited. Fee claims must match what users actually pay. |
| Tax | Withholding on fees paid to individuals, VAT or consumption tax on your fee, and bookkeeping for gas paid in a native coin (often a disposal of a crypto-asset). |
| Minors | A minor's payment may be void or voidable and cannot be reversed on chain. |

### Signing ahead (deferred payment)

When a shop hands goods over at the signature, before the tokens arrive, it is selling on credit to its own customer. Questions to settle: what the shop must disclose about when payment is taken, whether instalment or consumer-credit rules apply where it is (in Japan: a single payment within two months is generally outside the Installment Sales Act, but confirm), and how unpaid promises are booked. Nobody advances money and nobody holds it, so this is not a buy-now-pay-later service run by a third party. Not yet reviewed by a lawyer.

### The per-payment fee

The default fee on Polygon (5 JPYC per payment to the maintainer's address) is paid on chain by the splitter contract out of the shop's receipts, in the same transaction as the payment. The maintainer never receives the payment itself. The maintainer's gas station gives the chain's coin to shops' gas wallets for free: no fee is owed for it, the fee is the same whether a shop uses it or not, and it never touches a payment. Questions to settle before turning it on with real money: whether receiving it makes the recipient an intermediary or payment-service provider where they are (in Japan: the Payment Services Act), how the recipient books and taxes many small receipts, and what the shop must disclose about it. Not yet reviewed by a lawyer.

### Payment links, gift links and the public relay

A gift link is a bearer instrument: whoever holds it can take what it holds. The public relay forwards signed payments between any two people for a fixed fee and pays the gas; it never holds tokens, and it cannot change or redirect a payment. Questions to settle: whether a relay that takes a fee on transfers between third parties is a funds-transfer or intermediary business where it runs (in Japan: the Payment Services Act, including the intermediary business from 2026-06-01, and the Act on Prevention of Transfer of Criminal Proceeds), whether the token issuer's terms allow relayed and link-based transfers (JPYC's terms forbid using JPYC on behalf of a third party), and what a wallet host must say about lost links. Not yet reviewed by a lawyer.

### If you run a relayer

You pay gas and submit other people's signed messages. You cannot change them. Check whether forwarding signed transactions is a regulated activity where you are, and keep the ledger the reference relayer writes.

### If you publish or fork the code

Publishing source code is generally treated differently from operating a service, but courts and regulators have not settled every case. In August 2025 a US jury convicted the developer of a crypto mixer on a charge of conspiring to run an unlicensed money transmitting business. That case involved a service built to obscure the origin of funds and a developer involved in running it.

## Japan

Notes for operators in Japan, in Japanese: [LEGAL.ja.md](LEGAL.ja.md) (facts with sources, the authors' reading marked as such, and what is still unconfirmed; not legal advice). Points that come up first: the Payment Services Act (whether a non-custodial escrow is "management" of electronic payment instruments), the intermediary business introduced on 2026-06-01, the Act on Prevention of Transfer of Criminal Proceeds, the Freelance Act (payment within 60 days of receipt), the Consumer Contract Act (limits on disclaimers), and the Specified Commercial Transactions Act (disclosure of payment methods).

## Software

- License: Apache-2.0. No warranty. See [LICENSE](../LICENSE).
- Third-party code: OpenZeppelin Contracts (MIT). See [NOTICE](../NOTICE).
- Export controls: the contracts use digital signatures for authentication only, not encryption for confidentiality.
