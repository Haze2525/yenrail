// Types for server/market-standalone.cjs (require("yenrail/market-standalone")): the marketplace server from environment variables.
import type { Server } from "node:http";
import type { Marketplace } from "./marketplace";

export declare function createMarketStandalone(
  env?: Record<string, string | undefined>,
  opts?: { provider?: object; gasWallet?: object; eip1193?: object },
): Promise<{ market: Marketplace; server: Server; start(): Promise<number>; stop(): Promise<void> }>;
/** A fee rule from <prefix>_RATE or <prefix>_TIERS, <prefix>_FIXED, <prefix>_MIN, <prefix>_MAX (prefix "FEE" or "BUYER_FEE"). */
export declare function feeFromEnv(env: Record<string, string | undefined>, decimals: number, prefix?: "FEE" | "BUYER_FEE"): ((amount: bigint) => bigint) | undefined;
