// Types for server/marketplace.cjs (require("yenrail/marketplace")): escrow between a site's own users, over HTTP.
// The reference for behaviour is docs/MARKETPLACE.md.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Signer } from "ethers";
import type { Store, WebhookEndpoint } from "./checkout";

export type Amount = string;
export type Address = string;
export type DealStatus = "awaiting_offer" | "offered" | "reserved" | "opening" | "funded" | "delivered" | "closed" | "expired" | "cancelled";

export interface MarketDeal {
  object: "deal";
  id: string;
  orderId: string;
  status: DealStatus;
  payerId: string;
  payeeId: string;
  payer: Address;
  payee: Address;
  /** "10000.0": the token's units. */
  amount: Amount;
  fee: Amount;
  /** The part of fee that goes to the project (fixed in the escrow at deployment). */
  projectFee: Amount;
  /** The price the deal was made for; amount = price + buyerFee is what the payer pays. */
  price: Amount;
  buyerFee: Amount;
  /** fee - buyerFee: the part of the fee out of the price. */
  sellerFee: Amount;
  /** amount - fee: what the payee receives when the deal is paid out in full. */
  payeeReceives: Amount;
  currency: string;
  feeRecipient: Address;
  deliverDays: number;
  reviewDays: number;
  revisionDays: number;
  rejects: number;
  offerDeadline: string | null;
  chainDealId: string | null;
  ref: string;
  deliverBy: string | null;
  deliveredAt: string | null;
  reviewEndsAt: string | null;
  rejectsLeft: number | null;
  disputed: boolean;
  reservedUntil: string | null;
  closed: { reason: string; toPayee: Amount; toPayer: Amount; fee: Amount; txHash: string } | null;
  openedTx: string | null;
  metadata: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface MarketEvent {
  id: string;
  type:
    | "deal.offered" | "deal.reserved" | "deal.funded" | "deal.delivered" | "deal.rejected" | "deal.disputed" | "deal.extended"
    | "deal.split_proposed" | "deal.closed" | "deal.payout_deferred" | "deal.reservation_cancelled" | "deal.reservation_ended"
    | "deal.cancelled" | "deal.expired" | "deal.reminder" | "wallet.change_requested";
  object: "event";
  createdAt: string;
  data: { deal?: MarketDeal; [k: string]: unknown };
}

export interface CreateDealInput {
  orderId: string;
  payerId: string;
  payeeId: string;
  amount: Amount;
  /** Overrides the fee rule for this deal (out of what the payee receives). */
  fee?: Amount;
  /** Overrides the buyer fee rule for this deal (paid by the payer on top of amount). */
  buyerFee?: Amount;
  deliverDays?: number;
  reviewDays?: number;
  revisionDays?: number;
  rejects?: number;
  offerDays?: number;
  metadata?: Record<string, string>;
}

export interface MarketplaceOptions {
  /** What the site's server sends (at least 16 characters). Sessions for pages are made from it. */
  apiKey: string;
  escrow: Address;
  token: Address;
  chainId: number;
  /** Pays gas only. Must have a provider. */
  relayer: Signer;
  rpcUrl?: string;
  eip1193?: { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
  store?: Store;
  /** The fee for a price, in raw units, out of what the payee receives. */
  fee?: (amount: bigint) => bigint;
  /** A fee the payer pays on top of the price, in raw units. */
  buyerFee?: (amount: bigint) => bigint;
  feeRecipient?: Address;
  /** What a user agrees to before using the escrow. A new version asks everyone again. */
  consent?: { version: string; items: string[] };
  /** The site's own rule: may this user pay or be paid? */
  eligible?: (userId: string, role: "payer" | "payee") => boolean | Promise<boolean>;
  /** true: this wallet may not use it (sanctions lists). */
  sanctions?: (address: Address) => boolean | Promise<boolean>;
  endpoints?: WebhookEndpoint[];
  reserveDays?: number;
  walletChangeHours?: number;
  defaults?: { deliverDays?: number; reviewDays?: number; revisionDays?: number; rejects?: number; offerDays?: number };
  limits?: { userOpenMax?: bigint; globalOpenMax?: bigint; maxPayerDays?: number };
  walletUrl?: string;
  publicRpcUrl?: string;
  /** Origins whose pages may call /config and /me/*. */
  allowedOrigins?: string[];
  appName?: string;
  fromBlock?: number;
  confirmations?: number;
  ledgerPath?: string;
  now?: () => number;
  decimals?: number;
  tokenName?: string;
  tokenVersion?: string;
  symbol?: string;
}

export declare class MarketError extends Error {
  code: string;
  status: number;
}

export interface Marketplace {
  /** The HTTP routes (/v1/* for the site's server, /config and /me/* for its pages). */
  handler(req: IncomingMessage, res: ServerResponse): void;
  /** One round: read the chain, send reminders and settle what is due, pay reservations, expire stale offers. */
  step(): Promise<void>;
  start(intervalMs?: number): void;
  stop(): void;
  mintSession(userId: string, minutes?: number): { token: string; expiresAt: string };
  createDeal(input: CreateDealInput): Promise<MarketDeal>;
  deal(id: string): Promise<MarketDeal | null>;
  readonly watcher: unknown;
  relay: unknown;
  reader: unknown;
}

export declare function createMarketplace(opts: MarketplaceOptions): Marketplace;
