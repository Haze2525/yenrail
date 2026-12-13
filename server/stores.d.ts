// Types for the stores and the standalone server: yenrail/kv, /kv-sqlite, /kv-postgres, /standalone.
import type { Server } from "node:http";
import type { Checkout, Store } from "./checkout";

export interface Kv extends Required<Store> {
  flush?(): void;
}
export function memoryKv(): Kv;
export function fileKv(file: string, options?: { delayMs?: number }): Kv;
/** The part of a store under one prefix, in the shape createCheckout takes. */
export function scoped(kv: Store, prefix: string): Store;

export interface SqliteKv extends Kv {
  /** A copy of the whole database in one file, safe to take while the server runs. */
  backup(to: string): void;
  close(): void;
}
export function sqliteKv(file: string): SqliteKv;

export interface PgPool {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  connect?(): Promise<any>;
}
export interface PostgresKv {
  init(): Promise<void>;
  get(id: string): Promise<unknown>;
  set(id: string, value: unknown): Promise<void>;
  del(id: string): Promise<void>;
  list(prefix?: string): Promise<unknown[]>;
  flush(): void;
  /** Become the one server that writes: resolves once this process holds the lock. */
  leader(name: string, options?: { retryMs?: number; onLost?: (e: Error) => void; onWaiting?: () => void }): Promise<{ release(): Promise<void> }>;
}
export function postgresKv(pool: PgPool, options?: { table?: string }): PostgresKv;

export interface Standalone {
  server: Server;
  checkout: Checkout;
  config: { chainId: number; mount: string; store: "sqlite" | "postgres" | "file" | "memory"; receiving: "per_order" | "one_address"; gasWallet: string; fee: string };
  /** Listens, then serves (with PostgreSQL: once it holds the lock). Resolves with the port. */
  start(): Promise<number>;
  stop(): Promise<void>;
  isActive(): boolean;
  readonly leading: Promise<void>;
}
export function createStandalone(env?: Record<string, string | undefined>, options?: { provider?: unknown; gasWallet?: unknown; log?: (row: Record<string, unknown>) => void; exit?: boolean }): Promise<Standalone>;
export function makeScreen(env: Record<string, string | undefined>, log?: (row: Record<string, unknown>) => void): ((address: string) => Promise<boolean>) | undefined;
