// Types for server/checkout.cjs (require("yenrail/checkout")). The reference for behaviour is docs/API.md.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Provider, Signer } from "ethers";

/** A decimal string in the token's units: "1200", "0.5". Never a float. */
export type Amount = string;
export type Address = string;

/** Where invoices, events and settings are kept. server/kv.cjs, kv-sqlite.cjs and kv-postgres.cjs make these. */
export interface Store {
  get(id: string): unknown | Promise<unknown>;
  set(id: string, value: unknown): void | Promise<void>;
  /** Everything whose id starts with prefix. Needed for the API's lists, events and refunds. */
  list?(prefix?: string): unknown[] | Promise<unknown[]>;
  /** Needed to drop old events and idempotency records. */
  del?(id: string): void | Promise<void>;
}

export interface WebhookEndpoint { url: string; secret: string; previousSecret?: string | null }
export interface Issuer { name: string; registrationNumber?: string; address?: string; contact?: string }

export interface CheckoutOptions {
  /** The shop's wallet: every invoice is paid here. Or give payeeKey. */
  payee?: Address;
  /** The shop's xpub: an address per order (or per customer). The server can make addresses and never move their funds. */
  payeeKey?: string;
  formerPayees?: Address[];
  formerPayeeKeys?: string[];
  /** Omit token, tokenName, tokenVersion and decimals to take JPYC on Polygon. */
  token?: Address;
  tokenName?: string;
  tokenVersion?: string;
  decimals?: number;
  chainId?: number;
  symbol?: string;
  rpcUrl?: string;
  provider?: Provider;
  /** Pays the gas so buyers pay nothing; holds the chain's coin only. */
  gasWallet?: Signer;
  confirmations?: number;
  onPaid?: (invoice: Invoice) => unknown;
  onReserved?: (invoice: Invoice) => unknown;
  /** true if this payer must be refused (sanctions lists). */
  screen?: (address: Address) => Promise<boolean>;
  rateLimit?: { perMinute?: number; trustProxy?: boolean | number };
  /** The register's key: it can only make payment links and read them. */
  registerKey?: string | string[];
  /** Relays whose fee on a payment link counts as a fee (the fee recipient and the gas wallet do already). A fee to anyone else counts as not received. */
  relays?: string[];
  store?: Store;
  /** A deployed PaySplitter: one signature pays the shop and the fee in one transaction. */
  splitter?: Address;
  fee?: Amount;
  feeRecipient?: Address;
  /** Turns on the API (<mount>/v1/*). A list while you change it: [new, old]. */
  apiKey?: string | string[];
  readKey?: string | string[];
  access?: (req: IncomingMessage) => "full" | "read" | null;
  dashboard?: boolean;
  apiOrigins?: string[];
  /** Sites whose pages may call the public pay routes ("*": any). */
  payOrigins?: string[] | "*";
  webhooks?: WebhookEndpoint[];
  webhookRetryMs?: number[];
  webhookGuard?: (url: string) => Promise<boolean>;
  eventKeepDays?: number;
  shopName?: string | (() => string);
  explorer?: string;
  walletUrl?: string;
  fromBlock?: number;
  historyBlocks?: number;
  logChunk?: number;
  /** Receipts (Japan: the qualified invoice issuer number is T and 13 digits). */
  issuer?: Issuer;
  taxRounding?: "floor" | "round" | "ceil";
  chainName?: string;
  /** Check the store against the chain this often while watch() runs (default 1 hour; 0: never). */
  verifyEveryMs?: number;
  onProblem?: (result: Verification) => unknown;
  /** The gas wallet's balance (in the chain's coin) under which health reports it low. */
  gasFloor?: string;
  /** Back to yen through JPYC EX (JPYC only). wallet: the one registered at JPYC EX. redemption.ready once a day at notifyAt (default "3000"). to: the only JPYC EX addresses allowed. */
  redeem?: { wallet: Address; notifyAt?: string; to?: Address[] };
  maxLagSeconds?: number;
}

export interface InvoiceItem { name: string; amount: Amount; taxRate?: 10 | 8 | 0; reduced?: boolean }
export interface InvoiceInput {
  /** Tax included. May be left out when items are given. */
  amount?: Amount;
  orderId?: string | null;
  memo?: string;
  expiresInMinutes?: number;
  /** Your id for the buyer: one address of their own (needs payeeKey). Stored as a hash. */
  customer?: string;
  taxRate?: 10 | 8 | 0;
  reduced?: boolean;
  items?: InvoiceItem[];
  metadata?: Record<string, string>;
}

/** An invoice as the store keeps it. */
export interface Invoice {
  id: string;
  amount: Amount;
  orderId: string | null;
  memo: string;
  status: "open" | "reserved" | "paid" | "cancelled";
  createdAt: number;
  expiresAt: number;
  paidAt: number | null;
  payer: Address | null;
  payee: Address;
  payeeIndex: number | null;
  txHash: string | null;
  feePaid?: Amount;
  metadata: Record<string, string> | null;
  [key: string]: unknown;
}

export type PaymentStatus = "paid" | "reserved" | "open" | "expired" | "cancelled";
export interface Payment {
  object: "payment";
  id: string;
  status: PaymentStatus;
  source: "invoice" | "link" | "other";
  amount: Amount;
  fee: Amount;
  net: Amount;
  refunded: Amount;
  currency: string;
  orderId: string | null;
  memo: string;
  metadata: Record<string, string> | null;
  invoiceId: string | null;
  link: { id: string; memo: string; createdAt: string | null } | null;
  payer: Address | null;
  createdAt: string | null;
  reservedAt: string | null;
  paidAt: string | null;
  expiresAt: string | null;
  txHash: string | null;
  blockNumber: number | null;
  ref: string | null;
  explorerUrl: string | null;
}

export interface TypedData { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, string> }
export interface Refund {
  object: "refund";
  id: string;
  status: "open" | "refunded" | "expired" | "cancelled";
  payment: string;
  invoiceId: string | null;
  orderId: string | null;
  amount: Amount;
  currency: string;
  reason: string;
  from: Address;
  to: Address;
  createdAt: string | null;
  expiresAt: string | null;
  refundedAt: string | null;
  txHash: string | null;
  explorerUrl: string | null;
  /** While open: the transfer for the wallet at `from` to sign: signer.signTypedData(sign.domain, sign.types, sign.message). */
  sign: TypedData | null;
}

/** A transfer of the shop's JPYC to JPYC EX, which pays the same number of yen into the shop's bank account. */
export interface Redemption {
  object: "redemption";
  id: string;
  status: "open" | "sent" | "expired" | "cancelled";
  amount: Amount;
  currency: string;
  yen: Amount;
  /** The wallet registered at JPYC EX. */
  from: Address;
  /** The address JPYC EX showed for the booking. */
  to: Address;
  reference: string;
  deadline: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  sentAt: string | null;
  txHash: string | null;
  explorerUrl: string | null;
  /** While open: compare with the JPYC EX booking before signing. */
  check: { to: Address; amount: Amount; from: Address; deadline: string | null } | null;
  sign: TypedData | null;
}
export interface Redeemable { object: "redeemable"; wallet: Address; balance: Amount; booked: Amount; available: Amount; elsewhere: Amount; notifyAt: Amount; ready: boolean; service: string }

export interface List<T> { object: "list"; data: T[]; hasMore: boolean; next: string | null; total: number }
export interface PaymentList extends List<Payment> { counts: Record<"all" | PaymentStatus, number> }
export interface Delivery { url: string; status: "pending" | "ok" | "failed"; attempts: number; lastStatus: number | null; lastError: string | null; lastAt: string | null; nextAt: string | null }
export interface ShopEvent<T = unknown> {
  object: "event";
  id: string;
  type: "payment.paid" | "payment.reserved" | "payment.refunded" | "shop.problem" | "shop.gas_low" | "redemption.ready" | "redemption.sent" | "ping";
  createdAt: string;
  data: T;
  deliveries?: Delivery[];
}
export interface Verification { object: "verification"; checked: number; problems: { invoiceId: string; problem: "paid_in_store_only" | "paid_twice"; reason?: string; txHash: string | null }[]; fixed: string[] }
export interface Health {
  object: "health";
  ok: boolean;
  time: string;
  version: string;
  rpc: { ok: boolean; block?: number; lagSeconds?: number; ms?: number; error?: string };
  gas: { address: Address; balance: string; floor: string | null; low: boolean | null } | null;
  store: { ok: boolean; error?: string };
  webhooks: { endpoints: number; pending: number | null };
  verify: { at: string; checked: number; problems: number; fixed: number } | null;
}
export interface Receipt {
  object: "receipt";
  id: string;
  kind: "qualified_simplified_invoice" | "receipt";
  issuer: { name: string; registrationNumber: string | null; address: string | null; contact: string | null } | null;
  /** The calendar date in Japan. */
  date: string;
  paidAt: string;
  total: Amount;
  currency: string;
  orderId: string | null;
  memo: string;
  items: { name: string; amount: Amount; taxRate: number | null; reduced: boolean }[];
  tax: { rate: number; reduced: boolean; total: Amount; tax: Amount }[];
  refunded: Amount;
  payment: { method: string; payer: Address | null; txHash: string | null; explorerUrl: string | null };
}
export interface SignedPayment { invoiceId: string; payer: Address; validBefore: string | number; sig: { v: number; r: string; s: string } }
export interface ListQuery { from?: string | number; to?: string | number; limit?: number | string; startingAfter?: string }

/** The same answers over HTTP (<mount>/v1/*) and from Node. */
export interface ShopApi {
  shop(access?: "full" | "read"): Promise<Record<string, unknown>>;
  verify(): Promise<Verification>;
  health(): Promise<Health>;
  metrics(): Promise<string>;
  payments(q?: ListQuery & { status?: string; source?: string; payer?: Address; orderId?: string; q?: string }): Promise<PaymentList>;
  paymentsCsv(q?: Record<string, unknown>): Promise<string>;
  payment(id: string): Promise<Payment>;
  summary(q?: { from?: string | number; to?: string | number; by?: "hour" | "day" | "week" | "month" | "auto" | "none"; tz?: string }): Promise<Record<string, unknown>>;
  customers(q?: ListQuery & { sort?: "total" | "count" | "last" | "first" }): Promise<List<Record<string, unknown>>>;
  links(): Promise<List<Record<string, unknown>>>;
  link(id: string): Promise<Record<string, unknown>>;
  createLink(input: { amount: Amount; memo?: string }): Promise<Record<string, unknown>>;
  createInvoice(input: InvoiceInput): Promise<Payment>;
  cancelInvoice(id: string): Promise<Payment>;
  createRefund(input: { payment: string; amount?: Amount; reason?: string; from?: Address }): Promise<Refund>;
  submitRefund(id: string, body: { signature: string } | { sig: { v: number; r: string; s: string } }): Promise<Refund>;
  confirmRefund(id: string, body: { txHash: string }): Promise<Refund>;
  cancelRefund(id: string): Promise<Refund>;
  refund(id: string): Promise<Refund>;
  refunds(q?: ListQuery & { status?: string; payment?: string }): Promise<List<Refund>>;
  refundsCsv(q?: Record<string, unknown>): Promise<string>;
  redeemable(): Promise<Redeemable>;
  createRedemption(input: { to: Address; amount: Amount; deadline: string | number; reference?: string }): Promise<Redemption>;
  submitRedemption(id: string, body: { signature: string } | { sig: { v: number; r: string; s: string } }): Promise<Redemption>;
  confirmRedemption(id: string, body: { txHash: string }): Promise<Redemption>;
  cancelRedemption(id: string): Promise<Redemption>;
  redemption(id: string): Promise<Redemption>;
  redemptions(q?: ListQuery & { status?: string }): Promise<List<Redemption>>;
  receipt(paymentId: string): Promise<Receipt>;
  receiptHtml(paymentId: string, nonce?: string): Promise<string>;
  events(q?: ListQuery & { type?: string }): Promise<List<ShopEvent>>;
  event(id: string): Promise<ShopEvent>;
  resendEvent(id: string): Promise<ShopEvent>;
  testWebhooks(): Promise<{ object: "list"; data: { url: string; ok: boolean; status?: number; error?: string }[] }>;
}

export interface Checkout {
  /** A Node HTTP handler. Mount it under a path (express: app.use("/pay", handler)). */
  handler(req: IncomingMessage, res: ServerResponse, next?: () => void): Promise<void>;
  createInvoice(input: InvoiceInput): Promise<Invoice>;
  cancelInvoice(id: string): Promise<Invoice>;
  get(id: string): Promise<Invoice>;
  status(id: string): Promise<Invoice>;
  publicView(invoice: Invoice): Record<string, unknown>;
  submit(body: SignedPayment): Promise<Invoice>;
  reserve(body: SignedPayment): Promise<Invoice>;
  confirm(body: { invoiceId: string; txHash: string }): Promise<Invoice>;
  settle(id: string): Promise<Invoice>;
  settlePending(): Promise<void>;
  /** Settles signed-ahead payments, sends webhooks, checks the store against the chain. Returns a function that stops it. */
  watch(everyMs?: number): () => void;
  tick(): Promise<void>;
  /** Resolves when the work in flight is done. Call it before closing the store. */
  idle(): Promise<void>;
  /** Is this one of the shop's receiving addresses? For createPayRelay({ payees }). */
  ownsAddress(address: Address): Promise<boolean>;
  createLink(input: { amount: Amount; memo?: string }): Promise<Record<string, unknown>>;
  createRefund: ShopApi["createRefund"];
  submitRefund: ShopApi["submitRefund"];
  confirmRefund: ShopApi["confirmRefund"];
  cancelRefund: ShopApi["cancelRefund"];
  createRedemption: ShopApi["createRedemption"];
  submitRedemption: ShopApi["submitRedemption"];
  confirmRedemption: ShopApi["confirmRedemption"];
  cancelRedemption: ShopApi["cancelRedemption"];
  redeemable: ShopApi["redeemable"];
  receipt: ShopApi["receipt"];
  api: ShopApi;
  /** The event log (null when the shop has neither webhooks nor an API). */
  events: { stop(): void; prune(): Promise<number>; pending(): Promise<number> } | null;
}

export class CheckoutError extends Error {
  code: string;
  status: number;
}
export function createCheckout(options: CheckoutOptions): Checkout;
/** True if body (the raw request body, as received) was signed within toleranceSec by secret, or by any of several secrets. */
export function verifyWebhook(body: string | Buffer, header: string | undefined, secret: string | string[], toleranceSec?: number): boolean;
export const PROJECT_FEE: { symbol: string; amount: string; recipient: Address | null; chains: number[] };
