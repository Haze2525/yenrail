// Type definitions for yenrail (sdk/yenrail.js)

export type Address = `0x${string}`;
export type Hex = `0x${string}`;
/** A decimal string in token units, e.g. "100" or "12.5". */
export type Amount = string;

export type DealStatus = 'none' | 'offered' | 'funded' | 'delivered' | 'closed';
export type Role = 'payer' | 'payee' | 'other';
export type ActionName =
  | 'accept' | 'cancel' | 'deliver' | 'release' | 'reject' | 'reclaim' | 'refund'
  | 'proposeSplit' | 'acceptSplit' | 'extend' | 'dispute' | 'releaseAfterReview';

/** An EIP-1193 provider (window.ethereum, or Yenrail.httpProvider(url)). */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<any>;
}

export interface RelayRequest { to: Address; data: Hex }
/** Delivers a signed transaction. Returns the transaction hash. It can refuse, but cannot change the content. */
export type Relay = (tx: RelayRequest) => Promise<string | { txHash: string }>;

export interface TokenConfig {
  token: Address;
  /** EIP-712 domain name of the token (for EIP-3009 and permit signatures). */
  tokenName?: string;
  tokenVersion?: string;
  decimals?: number;
  /** 'eip3009': one signature, no approval (USDC, JPYC). 'allowance': any ERC-20, approval + payment signature. */
  payMethod?: 'eip3009' | 'allowance';
  /** With payMethod 'allowance': the token supports ERC-2612 permit, so the approval is a signature too. */
  permit?: boolean;
  chainId?: number;
}

export interface YenrailConfig extends TokenConfig {
  /** The ServiceEscrow contract for this token. */
  contract: Address;
  /** Wallet provider. Defaults to window.ethereum. */
  provider?: Eip1193Provider;
  /** Read-only RPC endpoint (server side, or to avoid reading through the wallet). */
  rpcUrl?: string;
  /** Use this account instead of asking the wallet. */
  account?: Address;
  /** If set, users only sign and this function sends. If not set, users send their own transactions. */
  relay?: Relay;
  /** The relayer's address, used to simulate relayed calls before sending. */
  relayFrom?: Address;
  /** First block to scan for events (the contract's deployment block). */
  fromBlock?: number;
  /** Blocks per log query once a node refuses the whole range (default 5000, halved until the node answers). */
  logChunk?: number;
  pollMs?: number;
  timeoutMs?: number;
  /** How long a relayed action signature stays valid, in seconds. Default 3600. */
  actionValidSec?: number;
}

export interface TermsInput {
  /** Your order identifier. Hashed into the deal's `ref`; used only for matching. */
  orderId?: string;
  payee: Address;
  amount: Amount;
  fee?: Amount;
  feeRecipient?: Address;
  deliverInDays?: number;
  reviewDays?: number;
  revisionDays?: number;
  rejects?: number;
}

export interface Terms {
  payee: Address;
  amount: bigint;
  feeRecipient: Address;
  fee: bigint;
  deliverWithin: number;
  reviewPeriod: number;
  revisionPeriod: number;
  rejects: number;
  ref: Hex;
}

/** A 65-byte ECDSA signature split into parts, or the raw bytes of a smart-contract wallet signature. */
export type Signature = { v: number; r: Hex; s: Hex } | Hex;

export interface Offer {
  payer: Address;
  terms: Terms;
  offerDeadline: number;
  offerSig: Signature;
  digest: Hex;
}

export interface Payment extends Offer {
  method?: 'allowance';
  validAfter?: number;
  validBefore?: number;
  authSig?: { v: number; r: Hex; s: Hex };
  payDeadline?: number;
  paySig?: Signature;
}

export interface DirectInput { orderId?: string; payee: Address; amount: Amount; fee?: Amount; feeRecipient?: Address; validMinutes?: number; memo?: string; ahead?: boolean }
/** A payment through PaySplitter: one signature, the payee gets amount - fee and the fee recipient gets fee, in one transaction. */
export interface SplitInput { splitter: Address; orderId?: string; payee: Address; amount: Amount; fee?: Amount; feeRecipient?: Address; validMinutes?: number; memo?: string; ahead?: boolean }
export interface SplitPayment { splitter: Address; payer: Address; payee: Address; ref: Hex; total: bigint; fee: bigint; feeRecipient: Address; validBefore: number; nonce: Hex; sig: { v: number; r: Hex; s: Hex } }

export interface CheckoutButtonOptions {
  /** Where checkout.handler is mounted. Default '/pay'. */
  endpoint?: string;
  /** The invoice id from checkout.createInvoice. */
  invoice: string;
  onPaid?: (invoice: object) => void;
  /** Signed ahead: the payment runs when the token reaches the buyer's wallet. */
  onReserved?: (invoice: object) => void;
  onError?: (e: EscrowError) => void;
  pollMs?: number;
  /** How to get the token. JPYC has a default; false hides the link. */
  helpUrl?: string | false;
  /** Transaction URL prefix. */
  explorer?: string;
  /** Show a link to the shop's receipt page once paid (<endpoint>/invoice/<id>/receipt). */
  receipt?: boolean;
  /** A wallet app (EIP-1193). Default: window.ethereum. */
  provider?: Eip1193Provider;
  /** URL of a passkey wallet (wallet/ in this package, on its own origin). Buyers with no wallet app pay with a passkey. */
  wallet?: string;
  /** Reads for the passkey wallet. Default: through the wallet window. */
  rpcUrl?: string;
  locale?: 'en' | 'ja';
  labels?: Record<string, string>;
}

/** The passkey wallet in a popup, as an EIP-1193 provider. */
export interface PasskeyWalletProvider extends Eip1193Provider {
  readonly isPasskeyWallet: true;
  /** Open the wallet window. Call it at the start of a click handler: browsers block popups opened later. */
  open(): Window;
  /** What the next signature pays for. The wallet checks it against what is signed before showing it. */
  describe(hint: { kind: 'split' | 'direct'; payee?: Address; ref?: Hex; fee?: string; feeRecipient?: Address; memo?: string; ahead?: boolean } | null): void;
  close(): void;
}
export interface DirectPayment { payer: Address; ref: Hex; validBefore: number; transfers: Array<{ to: Address; value: bigint; nonce: Hex; sig: { v: number; r: Hex; s: Hex } }> }

export interface OpenResult { dealId: string; txHash: Hex; ref: Hex }
export type CheckoutResult = OpenResult | { reserved: true; payment: Payment };

export interface CheckoutOptions {
  /** Sign now even if the balance is short; submit later with submitPayment when the funds arrive. */
  reserve?: boolean;
  /** Days the payment signature stays valid. Default 3. */
  validDays?: number;
  /** Approve only this deal's amount instead of an unlimited allowance. */
  approveExact?: boolean;
  onStep?: (step: 'approve' | 'permit' | 'sign' | 'open' | 'done') => void;
}

export interface Deal {
  id: string;
  exists: boolean;
  status: DealStatus;
  payer: Address;
  payee: Address;
  feeRecipient: Address;
  amount: Amount;
  fee: Amount;
  amountRaw: bigint;
  feeRaw: bigint;
  deliverBy: number;
  deliveredAt: number;
  reviewPeriod: number;
  revisionPeriod: number;
  rejectsLeft: number;
  disputed: boolean;
  reviewEndsAt: number | null;
  splitProposer: Address;
  splitPayeeAmount: Amount;
  ref: Hex;
  deliveryHash: Hex;
}

export interface DealState {
  deal: Deal;
  now: number;
  role: Role;
  /** Actions this account may take right now. */
  actions: ActionName[];
  reviewEndsAt: number | null;
  hasProposal: boolean;
}

export interface VerifyInput {
  dealId: string | number | bigint;
  orderId?: string;
  payer?: Address;
  payee?: Address;
  amount?: Amount;
  fee?: Amount;
  feeRecipient?: Address;
  status?: DealStatus | DealStatus[];
}
export interface VerifyResult { ok: boolean; problems: string[]; deal: Deal }

export interface EscrowEvent {
  type: 'Opened' | 'Schedule' | 'Acted' | 'Closed' | 'FeesPushed' | 'PayoutDeferred' | 'PayoutPushed';
  blockNumber: number;
  logIndex: number;
  txHash: Hex;
  dealId?: string;
  [field: string]: unknown;
}

export interface Reconciliation {
  /** True when the contract balance equals open deals + fees owed + deferred payouts. */
  ok: boolean;
  balance: Amount;
  openTotal: Amount;
  feesOwed: Amount;
  payoutsOwed: Amount;
  diff: Amount;
  openDeals: string[];
}

export interface BlockRange { fromBlock?: number; toBlock?: number | 'latest' }

export type JournalKind = 'deposit' | 'payout' | 'refund' | 'fee_accrued' | 'fee_paid' | 'payout_pushed';

/** One movement of money, for bookkeeping. */
export interface JournalRow {
  /** Block time, Unix seconds, and the same as an ISO 8601 string in UTC. */
  at: number;
  date: string;
  blockNumber: number;
  txHash: Hex;
  logIndex: number;
  /** Null for fee_paid and payout_pushed, which are per recipient, not per deal. */
  dealId: string | null;
  /** Hash of your order id (Yenrail.refOf). */
  ref: Hex | null;
  kind: JournalKind;
  from: Address;
  to: Address;
  amount: Amount;
  /** True when the tokens moved in that transaction. fee_accrued is always false (held in the contract until fee_paid). */
  settled: boolean;
  /** For payout, refund and fee_accrued: released, refunded, split, review-timeout, cancelled, reclaimed. */
  reason: string | null;
  token: Address;
  /** Only with opts.account. */
  direction?: 'in' | 'out';
}

export declare class EscrowError extends Error {
  /** Stable machine-readable code, e.g. 'not_payer', 'too_early', 'bad_signature', 'insufficient_balance', 'user_rejected'. */
  code: string;
  cause?: unknown;
}

export interface YenrailInstance {
  readonly contract: Address;
  readonly token: Address;
  readonly account: Address | null;

  connect(): Promise<Address>;
  terms(input: TermsInput): Promise<Terms>;

  /** Payee: agree to the terms (one signature, no gas). */
  signOffer(input: { payer: Address; terms: TermsInput; offerDeadline?: number; validDays?: number }): Promise<Offer>;
  /** Payer: sign the payment without submitting it. */
  signPayment(offer: Offer, opts?: { validDays?: number }): Promise<Payment>;
  /** Anyone: submit a signed payment and open the deal. */
  submitPayment(payment: Payment): Promise<OpenResult>;
  /** Payer: pay for an offer. */
  checkout(offer: Offer, opts?: CheckoutOptions): Promise<CheckoutResult>;
  /** Payer: cancel a payment that has not been used yet. */
  cancelPayment(payment: Payment): Promise<Hex>;
  /** Direct payment, no escrow: sign EIP-3009 transfers to the payee and (if any) the fee recipient. `amount` includes the fee. */
  signDirect(input: DirectInput): Promise<DirectPayment>;
  /** Anyone: submit signed direct transfers (payee first, then the fee). */
  submitDirect(payment: DirectPayment): Promise<{ txHashes: Hex[]; ref: Hex }>;
  /** Payer: pay directly. Nothing is held by any contract of yours. */
  payDirect(input: DirectInput, opts?: { onStep?: (step: 'sign' | 'send' | 'done') => void }): Promise<{ txHashes: Hex[]; ref: Hex }>;
  /** Payer: sign a PaySplitter payment without sending it (one signature for payee and fee). */
  signSplit(input: SplitInput): Promise<SplitPayment>;
  /** Anyone: send a signed PaySplitter payment. */
  submitSplit(payment: SplitPayment): Promise<{ txHash: Hex; ref: Hex }>;
  /** Token balance of an address, as a decimal string. */
  balance(who?: Address): Promise<Amount>;
  /** Server side: check the token's own Transfer events in the given transactions against your order. */
  verifyDirect(expect: { txHashes: Hex[]; payer: Address; payee: Address; amount: Amount; fee?: Amount; feeRecipient?: Address; confirmations?: number }): Promise<{ ok: boolean; problems: string[] }>;
  /** Server-side check of a split payment: the splitter's Paid event must match every term, the fee included. */
  verifySplit(expect: { txHash: Hex; splitter: Address; orderId?: string; ref?: Hex; payee: Address; amount: Amount; fee?: Amount; feeRecipient?: Address; payer?: Address; confirmations?: number; allowRefusedFee?: boolean }): Promise<{ ok: boolean; problems: string[]; payer?: Address; feePaid?: string; blockNumber?: number; pending?: boolean }>;

  /** Payer: open by sending transactions directly (approve + open). Starts as 'offered'. */
  open(input: TermsInput, opts?: { onStep?: (step: 'approve' | 'open' | 'done') => void }): Promise<OpenResult>;

  accept(id: string | number | bigint): Promise<Hex>;
  cancel(id: string | number | bigint): Promise<Hex>;
  deliver(id: string | number | bigint, deliveryHash?: Hex): Promise<Hex>;
  release(id: string | number | bigint): Promise<Hex>;
  reject(id: string | number | bigint): Promise<Hex>;
  reclaim(id: string | number | bigint): Promise<Hex>;
  refund(id: string | number | bigint): Promise<Hex>;
  dispute(id: string | number | bigint): Promise<Hex>;
  extend(id: string | number | bigint, newDeliverBy: number): Promise<Hex>;
  proposeSplit(id: string | number | bigint, payeeAmount: Amount): Promise<Hex>;
  acceptSplit(id: string | number | bigint, payeeAmount: Amount): Promise<Hex>;

  /** Anyone: pay the payee once the review period is over. */
  releaseAfterReview(id: string | number | bigint): Promise<Hex>;
  /** Anyone: send accrued fees to their recipient. */
  pushFees(recipient?: Address): Promise<Hex>;
  /** Anyone: send a deferred payout to its owner. */
  pushPayout(recipient?: Address): Promise<Hex>;

  getDeal(id: string | number | bigint): Promise<Deal>;
  state(id: string | number | bigint, account?: Address): Promise<DealState>;
  /** Server side: compare the on-chain deal with your order. Never trust a deal id reported by a browser. */
  verify(input: VerifyInput): Promise<VerifyResult>;
  events(range?: BlockRange): Promise<EscrowEvent[]>;
  /** The deal's history: who acted, who relayed, where the money went. */
  trace(id: string | number | bigint, range?: BlockRange): Promise<Array<EscrowEvent & { at?: number; sender?: Address; relayed?: boolean }>>;
  reconcile(range?: BlockRange): Promise<Reconciliation>;
  /** Every movement of money, one row each, oldest first. With opts.account, only that address's rows. */
  journal(range?: BlockRange | null, opts?: { account?: Address }): Promise<JournalRow[]>;
  feesOwed(recipient?: Address): Promise<Amount>;
  payoutsOwed(recipient?: Address): Promise<Amount>;
  now(): Promise<number>;
  offerDigest(payer: Address, terms: Terms, offerDeadline: number): Promise<Hex>;

  /** Browser: turn an element into a pay button. */
  payButton(target: string | Element, offer: Offer, opts?: CheckoutOptions & { label?: string; onSuccess?: (r: CheckoutResult) => void; onError?: (e: EscrowError) => void }): { destroy(): void };
  /** Browser: render the deal's state and the actions this account may take. */
  mount(target: string | Element, opts: { dealId: string | number | bigint; account?: Address; pollMs?: number; deliveryHash?: () => Promise<Hex> | Hex; onChange?: (s: DealState) => void }): { refresh(): Promise<void>; destroy(): void };
}

export interface YenrailStatic {
  (config: YenrailConfig): YenrailInstance;
  EscrowError: typeof EscrowError;
  /** Known tokens by chain id and symbol. Verified against live chains (reports/tokens.md). */
  TOKENS: Record<number, Record<string, TokenConfig>>;
  token(chainId: number, symbol: string): TokenConfig & { chainId: number };
  /** What the terms mean in days: the longest the payer alone can delay payment after delivery. */
  schedule(terms: Partial<TermsInput> | Terms): { reviewDays: number; rejects: number; disputeDays: number; payerDaysMax: number; afterLastDeliveryDaysMax: number };
  refOf(orderId: string): Hex;
  /** Rows as CSV (RFC 4180, CRLF). Cells a spreadsheet would run as a formula get a leading quote mark. */
  toCsv(rows: object[], columns?: string[]): string;
  hashBytes(bytes: Uint8Array | ArrayBuffer): Hex;
  keccak256(bytes: Uint8Array): Uint8Array;
  httpProvider(url: string): Eip1193Provider;
  parseUnits(value: Amount, decimals: number): bigint;
  formatUnits(raw: bigint | string, decimals: number): Amount;
  ACT: readonly string[];
  /** Browser: the pay button for an invoice from server/checkout.cjs. */
  checkoutButton(target: string | Element, opts: CheckoutButtonOptions): { ready: Promise<void>; readonly invoice: object | null; destroy(): void };
  /** Priced in yen, paid in any coin the shop takes (server/coin-checkout.cjs): shows the amount per coin and pays with the buyer's wallet app. */
  coinButton(target: string | Element, opts: { endpoint?: string; invoice: string; provider?: Eip1193Provider; locale?: 'en' | 'ja'; labels?: Record<string, string>; explorer?: string; pollMs?: number; refreshMs?: number; onPaid?: (invoice: object) => void; onError?: (e: EscrowError) => void }): { ready: Promise<void>; readonly invoice: object | null; pay(symbol: string): Promise<void>; destroy(): void };
  /** A subscription button for server/subscriptions.cjs: shows the plan, asks for the permit and the mandate, and lets the buyer cancel. */
  subscribeButton(target: string | Element, opts: {
    endpoint?: string; subscription: string; wallet?: string; rpcUrl?: string; provider?: Eip1193Provider; locale?: 'ja' | 'en';
    labels?: Record<string, unknown>; onActive?: (sub: object) => void; onCancelled?: (sub: object) => void;
  }): { reload(): Promise<object> };
  /** Browser: a site's own users on the marketplace server (server/marketplace.cjs). token: the short sign-in the site's server got from POST /v1/sessions, or a function that fetches a new one. */
  market(opts: { endpoint?: string; token: string | (() => string | Promise<string>); provider?: Eip1193Provider; wallet?: string; rpcUrl?: string }): MarketClient;
  /** Browser: one deal's state and the steps the signed-in user may take, with the consent list and wallet registration first when needed. */
  marketPanel(target: string | Element, opts: {
    endpoint?: string; token?: string | (() => string | Promise<string>); market?: MarketClient; dealId: string; provider?: Eip1193Provider; wallet?: string; rpcUrl?: string;
    locale?: 'en' | 'ja'; labels?: Record<string, unknown>; pollMs?: number; deliveryHash?: (deal: MarketDealView) => Hex | Promise<Hex>; onChange?: (result: unknown) => void;
  }): { refresh(): Promise<void>; destroy(): void };
  /** Browser: the passkey wallet (no app to install) as an EIP-1193 provider. */
  passkeyWallet(opts: { url: string; rpcUrl?: string }): PasskeyWalletProvider;
  /** 'en' (default) or 'ja'. */
  locale: 'en' | 'ja';
}

export interface MarketDealView {
  id: string; orderId: string; status: string; role: 'payer' | 'payee'; amount: Amount; fee: Amount; currency: string;
  chainDealId: string | null; actions: string[]; deliverBy: string | null; reviewEndsAt: string | null; reservedUntil: string | null;
  hasProposal?: boolean; splitPayeeAmount?: Amount | null; /** the payee's view, with a receiving key: which receiving address this deal uses */ receiveIndex?: number; [k: string]: unknown;
}
export interface MarketClient {
  config(): Promise<{ escrow: Address; token: Address; chainId: number; decimals: number; walletUrl: string | null; rpcUrl: string | null; consent: { version: string; items: string[] } | null; [k: string]: unknown }>;
  call(method: string, path: string, body?: object): Promise<any>;
  provider(): Promise<Eip1193Provider>;
  usesPasskey(): Promise<boolean>;
  me(): Promise<{ userId: string; wallet: Address | null; /** a receiving key is set: each deal pays this user at a new address */ receivingKey: boolean; consentCurrent: boolean; consent: { version: string; items: string[] } | null; [k: string]: unknown }>;
  /** One signed message (no gas, no money) proves the wallet is the user's. */
  /** With the passkey wallet it also gives the site a receiving key (a new address per deal), unless receivingKey is false. */
  registerWallet(input?: { consent?: string; receivingKey?: boolean }): Promise<object>;
  consent(version: string): Promise<object>;
  deal(id: string): Promise<MarketDealView>;
  /** The payee agrees to the deal's terms (no gas). */
  agree(id: string): Promise<MarketDealView>;
  /** The payer pays (no gas). reserved: the wallet was short, and the server pays when the tokens arrive. */
  pay(id: string): Promise<{ reserved: boolean; txHash: string | null; deal: MarketDealView }>;
  /** Voids the payment signed ahead on chain (the deal ends). */
  cancelReservation(id: string): Promise<{ txHash: string; deal: MarketDealView }>;
  act(id: string, name: 'deliver' | 'release' | 'reject' | 'reclaim' | 'refund' | 'dispute' | 'extend' | 'proposeSplit' | 'acceptSplit', arg?: string | number): Promise<unknown>;
}

declare const Yenrail: YenrailStatic;
export default Yenrail;
