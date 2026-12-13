// yenrail marketplace from .NET (ASP.NET Core, .NET 6+): one file, no package (System.Text.Json and HttpClient).
// Talks to the marketplace server (npx yenrail market). Keep the API key on the server, never in a page.
//
//   var market = new YenrailMarket("https://market.example", Environment.GetEnvironmentVariable("YENRAIL_API_KEY")!);
//   var token = (await market.SessionAsync(user.Id.ToString())).GetProperty("token").GetString(); // to the user's page
//   var deal = await market.CreateDealAsync(new { orderId = "A-1", payerId = "42", payeeId = "7", amount = "10000" });
//   YenrailMarket.VerifyWebhook(rawBody, Request.Headers["Yenrail-Signature"], new[] { hookSecret });
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

public sealed class YenrailMarketException : Exception
{
    /// <summary>The API's error code (no_wallet, not_found, ...) or "network".</summary>
    public string Code { get; }
    /// <summary>The HTTP status, 0 when the server was not reached.</summary>
    public int Status { get; }
    public YenrailMarketException(string message, string code, int status) : base(message) { Code = code; Status = status; }
}

public sealed class YenrailMarket
{
    private readonly string _base;
    private readonly string _key;
    private readonly HttpClient _http;

    public YenrailMarket(string baseUrl, string apiKey, HttpClient? http = null)
    {
        _base = baseUrl.TrimEnd('/');
        _key = apiKey;
        _http = http ?? new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
    }

    /// <summary>A short-lived sign-in for one of your users' pages.</summary>
    public Task<JsonElement> SessionAsync(string userId, int? minutes = null) =>
        CallAsync("POST", "/v1/sessions", minutes is int m ? new Dictionary<string, object> { ["userId"] = userId, ["minutes"] = m } : new Dictionary<string, object> { ["userId"] = userId });

    public Task<JsonElement> UserAsync(string userId) => CallAsync("GET", "/v1/users/" + Uri.EscapeDataString(userId));

    /// <summary>orderId, payerId, payeeId, amount (a string); optionally fee, deliverDays, reviewDays, revisionDays, rejects, offerDays, metadata.
    /// The same request again (after a timeout) returns the same deal.</summary>
    public Task<JsonElement> CreateDealAsync(object data) => CallAsync("POST", "/v1/deals", data);

    public Task<JsonElement> DealAsync(string id) => CallAsync("GET", "/v1/deals/" + Uri.EscapeDataString(id));

    public Task<JsonElement> DealByOrderAsync(string orderId) => CallAsync("GET", "/v1/deals?orderId=" + Uri.EscapeDataString(orderId));

    /// <summary>Before the money is in only.</summary>
    public Task<JsonElement> CancelDealAsync(string id) => CallAsync("POST", "/v1/deals/" + Uri.EscapeDataString(id) + "/cancel", new Dictionary<string, object>());

    public Task<JsonElement> EventsAsync(int limit = 50) => CallAsync("GET", "/v1/events?limit=" + limit);

    private static readonly Regex HexSig = new Regex("^[0-9a-f]{64}$");

    /// <summary>True if rawBody (exactly as received) was signed with one of secrets within the tolerance.</summary>
    public static bool VerifyWebhook(string rawBody, string? header, IEnumerable<string> secrets, int toleranceSeconds = 300)
    {
        long t = -1;
        var sigs = new List<byte[]>();
        foreach (var part in (header ?? "").Split(','))
        {
            var i = part.IndexOf('=');
            if (i <= 0) continue;
            var k = part.Substring(0, i).Trim();
            var v = part.Substring(i + 1).Trim();
            if (k == "t" && long.TryParse(v, NumberStyles.None, CultureInfo.InvariantCulture, out var n)) t = n;
            else if (k == "v1" && HexSig.IsMatch(v) && sigs.Count < 5) sigs.Add(Convert.FromHexString(v));
        }
        if (t < 0 || sigs.Count == 0 || Math.Abs(DateTimeOffset.UtcNow.ToUnixTimeSeconds() - t) > toleranceSeconds) return false;
        var ok = false;
        foreach (var s in secrets)
        {
            if (string.IsNullOrEmpty(s)) continue;
            using var mac = new HMACSHA256(Encoding.UTF8.GetBytes(s));
            var want = mac.ComputeHash(Encoding.UTF8.GetBytes(t.ToString(CultureInfo.InvariantCulture) + "." + rawBody));
            foreach (var g in sigs) if (CryptographicOperations.FixedTimeEquals(want, g)) ok = true;
        }
        return ok;
    }

    private async Task<JsonElement> CallAsync(string method, string path, object? body = null)
    {
        using var req = new HttpRequestMessage(new HttpMethod(method), _base + path);
        req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + _key);
        req.Headers.TryAddWithoutValidation("Accept", "application/json");
        if (body != null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        HttpResponseMessage res;
        try { res = await _http.SendAsync(req).ConfigureAwait(false); }
        catch (Exception e) { throw new YenrailMarketException("yenrail was not reached: " + e.Message, "network", 0); }
        using (res)
        {
            var text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
            var status = (int)res.StatusCode;
            JsonElement? parsed = null;
            try { parsed = JsonDocument.Parse(text).RootElement.Clone(); } catch (JsonException) { }
            if (status < 200 || status > 299 || parsed is not { ValueKind: JsonValueKind.Object } p)
            {
                string message = "HTTP " + status, code = "http_" + status;
                if (parsed is { ValueKind: JsonValueKind.Object } q && q.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.Object)
                {
                    if (e.TryGetProperty("message", out var mm) && mm.ValueKind == JsonValueKind.String) message = mm.GetString()!;
                    if (e.TryGetProperty("code", out var cc) && cc.ValueKind == JsonValueKind.String) code = cc.GetString()!;
                }
                throw new YenrailMarketException(message, code, status);
            }
            return p;
        }
    }
}
