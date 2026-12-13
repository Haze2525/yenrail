// Yesterday's sales as a few lines of text, from the shop API (docs/API.md). Send the output to a chat or an email.
//   YENRAIL_API=https://my-shop.example/pay/v1 YENRAIL_KEY=<readKey> node examples/daily-report.cjs
// A read-only key is enough. Node 20 or later; no packages.
const API = process.env.YENRAIL_API || "http://127.0.0.1:4174/pay/v1";
const KEY = process.env.YENRAIL_KEY;
const TZ = process.env.TZ_NAME || "Asia/Tokyo";

async function get(path) {
  const r = await fetch(API + path, { headers: { authorization: "Bearer " + KEY } });
  const body = await r.json();
  if (!r.ok) throw new Error(`${path}: ${body.error ? body.error.message : r.status}`);
  return body;
}

// midnight in TZ, `days` days from today
function midnight(days) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  const guess = Date.UTC(+parts.year, +parts.month - 1, +parts.day + days);
  const shown = new Date(new Date(guess).toLocaleString("en-US", { timeZone: TZ })).getTime();
  const utc = new Date(new Date(guess).toLocaleString("en-US", { timeZone: "UTC" })).getTime();
  return guess - (shown - utc);
}

(async () => {
  if (!KEY) throw new Error("Set YENRAIL_KEY");
  const from = midnight(-1);
  const to = midnight(0);
  const [shop, day, before, top] = await Promise.all([
    get("/shop"),
    get(`/summary?from=${from}&to=${to}&by=hour&tz=${TZ}`),
    get(`/summary?from=${from - 86400000}&to=${from}&tz=${TZ}`),
    get(`/customers?from=${from}&to=${to}&limit=3`),
  ]);
  const yen = (s) => Number(s).toLocaleString("ja-JP") + " " + shop.currency;
  const busiest = day.series.reduce((a, b) => (Number(b.gross) > Number(a.gross) ? b : a), day.series[0]);
  const hour = new Intl.DateTimeFormat("ja-JP", { timeZone: TZ, hour: "numeric" }).format(new Date(busiest.start));
  const change = Number(before.gross) ? Math.round((Number(day.gross) / Number(before.gross) - 1) * 100) : null;
  const lines = [
    `${shop.name || "お店"}の昨日の売上: ${yen(day.gross)}（${day.count} 件${change == null ? "" : `、前の日より ${change >= 0 ? "+" : ""}${change}%`}）`,
    `受け取った額 ${yen(day.net)}・手数料 ${yen(day.fee)}・平均 ${yen(Math.round(Number(day.average)))}`,
    `顧客 ${day.customers} 人（初めて ${day.newCustomers} 人）`,
    day.count ? `いちばん売れた時間: ${hour}（${yen(busiest.gross)}）` : null,
    ...top.data.map((c, i) => `${i + 1}. ${c.payer.slice(0, 6)}…${c.payer.slice(-4)} ${yen(c.total)}（${c.count} 件）`),
    `残高 ${yen(shop.balance)}${shop.waiting.count ? `・入金待ち ${yen(shop.waiting.amount)}` : ""}`,
  ].filter(Boolean);
  console.log(lines.join("\n"));
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
