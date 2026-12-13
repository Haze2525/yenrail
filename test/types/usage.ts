// Compiled by scripts/check-types.sh (tsc --noEmit): the types in server/*.d.ts fit how a shop's server uses the package.
import { createCheckout, verifyWebhook, CheckoutError, type Payment, type Refund, type ShopEvent } from "yenrail/checkout";
import { sqliteKv } from "yenrail/kv-sqlite";
import { postgresKv } from "yenrail/kv-postgres";
import { scoped } from "yenrail/kv";
import { createStandalone } from "yenrail/standalone";
import { Wallet } from "ethers";

const checkout = createCheckout({
  payeeKey: "xpub…", rpcUrl: "https://rpc.example", gasWallet: new Wallet("0x" + "11".repeat(32)),
  apiKey: ["new-key-0123456789", "old-key-0123456789"], store: scoped(sqliteKv("./data/shop.db"), "shop:"),
  webhooks: [{ url: "https://shop.example/hook", secret: "whsec-0123456789abcdef" }],
  issuer: { name: "Example K.K.", registrationNumber: "T1234567890123" }, taxRounding: "floor",
  payOrigins: ["https://shop.example"], gasFloor: "0.5", verifyEveryMs: 3600000,
  onProblem: (v) => console.error(v.problems.map((p) => p.invoiceId)),
  screen: async (address) => address.startsWith("0x000"),
});

export async function sell(orderId: string): Promise<string> {
  const invoice = await checkout.createInvoice({ items: [{ name: "Book", amount: "1100", taxRate: 10 }, { name: "Lunch", amount: "540", taxRate: 8 }], orderId, metadata: { cart: "c-1" } });
  return invoice.id;
}

export async function refundHalf(paymentId: string, shopWallet: Wallet): Promise<Refund> {
  const p: Payment = await checkout.api.payment(paymentId);
  const refund = await checkout.api.createRefund({ payment: p.id, amount: "500", reason: "One line was wrong" });
  if (!refund.sign) throw new Error("not open");
  const signature = await shopWallet.signTypedData(refund.sign.domain, refund.sign.types, refund.sign.message);
  return checkout.api.submitRefund(refund.id, { signature });
}

export async function onWebhook(raw: Buffer, header: string | undefined): Promise<void> {
  if (!verifyWebhook(raw, header, ["new-secret-0123456789", "old-secret-0123456789"])) throw new CheckoutError("bad signature");
  const event = JSON.parse(raw.toString("utf8")) as ShopEvent<Payment>;
  if (event.type === "payment.paid" && (await checkout.api.payment(event.data.id)).status === "paid") console.log(event.data.orderId, event.data.net);
}

export async function operations(): Promise<void> {
  const h = await checkout.api.health();
  if (!h.ok || (h.gas && h.gas.low)) console.error(h.rpc.lagSeconds, h.webhooks.pending);
  const receipt = await checkout.api.receipt("inv_x");
  console.log(receipt.kind === "qualified_simplified_invoice", receipt.tax.map((t) => [t.rate, t.tax]));
  const events = await checkout.api.events({ type: "payment.paid,payment.refunded", limit: 50 });
  for (const e of events.data) for (const d of e.deliveries || []) if (d.status === "failed") await checkout.api.resendEvent(e.id);
  const stop = checkout.watch();
  await checkout.idle();
  stop();
}

export async function withPostgres(pool: { query(text: string, params?: unknown[]): Promise<{ rows: any[] }>; connect(): Promise<any> }): Promise<void> {
  const kv = postgresKv(pool);
  await kv.init();
  const lead = await kv.leader("yenrail:/pay", { onLost: () => process.exit(1) });
  const server = await createStandalone({ API_KEY: "k".repeat(20), STORE: "memory:" });
  console.log(await server.start(), server.config.store, server.isActive());
  await server.stop();
  await lead.release();
}

// @ts-expect-error amounts are strings, never numbers
checkout.createInvoice({ amount: 1200 });
// @ts-expect-error only 10, 8 or 0
checkout.createInvoice({ amount: "1200", taxRate: 5 });

// the marketplace server: escrow between a site's own users
import { createMarketplace, type MarketDeal, type MarketEvent } from "yenrail/marketplace";
import { createMarketStandalone } from "yenrail/market-standalone";
import Yenrail from "yenrail";

const market = createMarketplace({
  apiKey: "market-key-0123456789", escrow: "0x" + "22".repeat(20), token: "0x" + "33".repeat(20), chainId: 137,
  relayer: new Wallet("0x" + "11".repeat(32)), rpcUrl: "https://rpc.example", store: sqliteKv("./data/market.db"),
  fee: (amount) => amount / 100n + 10n ** 18n, feeRecipient: "0x" + "44".repeat(20),
  consent: { version: "2026-12-13", items: ["The site does not judge disputes."] },
  eligible: async (userId, role) => userId !== "banned" || role === "payee",
  endpoints: [{ url: "https://site.example/hook", secret: "whsec-0123456789abcdef" }], allowedOrigins: ["https://site.example"],
});
export async function order(buyer: string, seller: string): Promise<MarketDeal> {
  const d = await market.createDeal({ orderId: "A-1", payerId: buyer, payeeId: seller, amount: "10000", deliverDays: 7 });
  const s: { token: string; expiresAt: string } = market.mintSession(buyer, 30);
  void s;
  return d;
}
export function onEvent(e: MarketEvent): string | undefined {
  return e.type === "deal.closed" ? e.data.deal?.closed?.toPayee : undefined;
}
export async function own(): Promise<number> {
  const s = await createMarketStandalone({ RPC_URL: "https://rpc.example", ESCROW: "0x" + "22".repeat(20), API_KEY: "market-key-0123456789" });
  return s.start();
}
export async function page(dealId: string): Promise<void> {
  const m = Yenrail.market({ endpoint: "/market", token: async () => "t" });
  const me = await m.me();
  if (!me.wallet) await m.registerWallet({ consent: me.consent?.version });
  const v = await m.deal(dealId);
  if (v.actions.includes("pay")) {
    const r = await m.pay(dealId);
    if (r.reserved) await m.cancelReservation(dealId);
  }
  Yenrail.marketPanel("#deal", { market: m, dealId, locale: "ja" }).destroy();
}
