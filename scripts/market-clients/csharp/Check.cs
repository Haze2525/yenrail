// The same scenario as the other check.* files, for examples/market/csharp.
using System;
using System.Collections.Generic;
using System.Threading.Tasks;

static class Check
{
    static void Ok(bool c, string what) { if (!c) { Console.Error.WriteLine("FAILED: " + what); Environment.Exit(1); } }
    static async Task<string> Code(Func<Task> f) { try { await f(); return "none"; } catch (YenrailMarketException e) { return e.Code + "/" + e.Status; } }
    static async Task Main()
    {
        string E(string k) => Environment.GetEnvironmentVariable(k)!;
        var m = new YenrailMarket(E("BASE"), E("KEY"));
        Ok((await m.SessionAsync(E("PAYER"))).GetProperty("token").GetString()!.Length > 20, "session");
        Ok((await m.UserAsync(E("PAYER"))).GetProperty("wallet").GetString() != null, "user wallet");
        var terms = new Dictionary<string, object> { ["orderId"] = E("ORDER"), ["payerId"] = E("PAYER"), ["payeeId"] = E("PAYEE"), ["amount"] = "1200" };
        var d = await m.CreateDealAsync(terms);
        var id = d.GetProperty("id").GetString()!;
        Ok(d.GetProperty("status").GetString() == "awaiting_offer" && d.GetProperty("amount").GetString() == "1200.0", "create " + d);
        Ok((await m.CreateDealAsync(terms)).GetProperty("id").GetString() == id, "retry gets the same deal");
        var other = new Dictionary<string, object>(terms) { ["amount"] = "1300" };
        Ok(await Code(() => m.CreateDealAsync(other)) == "order_exists/409", "other terms refused");
        Ok((await m.DealByOrderAsync(E("ORDER"))).GetProperty("id").GetString() == id, "by order");
        Ok(await Code(() => m.DealAsync("md_nope")) == "not_found/404", "not found");
        Ok((await m.CancelDealAsync(id)).GetProperty("status").GetString() == "cancelled", "cancel");
        await m.EventsAsync(5);
        Ok((await Code(() => new YenrailMarket(E("BASE"), "wrong-key-0123456789").DealAsync(id))).EndsWith("/401"), "wrong key");
        Ok(YenrailMarket.VerifyWebhook(E("BODY"), E("HEADER"), new[] { E("SECRET") }), "webhook");
        Ok(YenrailMarket.VerifyWebhook(E("BODY"), E("HEADER"), new[] { "new-0123456789abcdef", E("SECRET") }), "webhook, two secrets");
        Ok(!YenrailMarket.VerifyWebhook(E("BODY") + " ", E("HEADER"), new[] { E("SECRET") }) && !YenrailMarket.VerifyWebhook(E("BODY"), E("HEADER"), new[] { "other-0123456789abcdef" }), "forged");
        Ok(!YenrailMarket.VerifyWebhook(E("BODY"), E("OLD_HEADER"), new[] { E("SECRET") }), "stale");
        Console.WriteLine("csharp client ok " + Environment.Version);
    }
}
