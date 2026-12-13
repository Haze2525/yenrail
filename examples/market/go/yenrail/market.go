// Package yenrail talks to the Yenrail marketplace server (npx yenrail market) from Go.
// One file, standard library only. Keep the API key on the server, never in a page.
//
//	m := yenrail.NewMarket("https://market.example", os.Getenv("YENRAIL_API_KEY"))
//	s, _ := m.Session(ctx, "42", 0)                         // s["token"] goes to the user's page (Yenrail.marketPanel)
//	d, _ := m.CreateDeal(ctx, map[string]any{"orderId": "A-1", "payerId": "42", "payeeId": "7", "amount": "10000"})
//	ok := yenrail.VerifyWebhook(rawBody, r.Header.Get("Yenrail-Signature"), []string{os.Getenv("YENRAIL_HOOK_SECRET")}, 300)
package yenrail

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Error is what the server answered with, or Code "network" when it was not reached.
type Error struct {
	Message string
	Code    string
	Status  int
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

type Market struct {
	Base   string
	Key    string
	Client *http.Client
}

func NewMarket(base, apiKey string) *Market {
	return &Market{Base: strings.TrimRight(base, "/"), Key: apiKey, Client: &http.Client{Timeout: 15 * time.Second}}
}

// Session is a short-lived sign-in for one of your users' pages (minutes 0: the server's default, 30).
func (m *Market) Session(ctx context.Context, userID string, minutes int) (map[string]any, error) {
	body := map[string]any{"userId": userID}
	if minutes > 0 {
		body["minutes"] = minutes
	}
	return m.call(ctx, "POST", "/v1/sessions", body)
}

func (m *Market) User(ctx context.Context, userID string) (map[string]any, error) {
	return m.call(ctx, "GET", "/v1/users/"+url.PathEscape(userID), nil)
}

// CreateDeal: orderId, payerId, payeeId, amount (a string); optionally fee, deliverDays, reviewDays, revisionDays,
// rejects, offerDays, metadata. The same request again (after a timeout) returns the same deal.
func (m *Market) CreateDeal(ctx context.Context, data map[string]any) (map[string]any, error) {
	return m.call(ctx, "POST", "/v1/deals", data)
}

func (m *Market) Deal(ctx context.Context, id string) (map[string]any, error) {
	return m.call(ctx, "GET", "/v1/deals/"+url.PathEscape(id), nil)
}

func (m *Market) DealByOrder(ctx context.Context, orderID string) (map[string]any, error) {
	return m.call(ctx, "GET", "/v1/deals?orderId="+url.QueryEscape(orderID), nil)
}

// CancelDeal works before the money is in only.
func (m *Market) CancelDeal(ctx context.Context, id string) (map[string]any, error) {
	return m.call(ctx, "POST", "/v1/deals/"+url.PathEscape(id)+"/cancel", map[string]any{})
}

func (m *Market) Events(ctx context.Context, query url.Values) (map[string]any, error) {
	q := ""
	if len(query) > 0 {
		q = "?" + query.Encode()
	}
	return m.call(ctx, "GET", "/v1/events"+q, nil)
}

var hexSig = regexp.MustCompile(`^[0-9a-f]{64}$`)

// VerifyWebhook is true if rawBody (exactly as received) was signed with one of secrets within toleranceSec.
func VerifyWebhook(rawBody []byte, header string, secrets []string, toleranceSec int64) bool {
	var t int64 = -1
	var sigs [][]byte
	for _, part := range strings.Split(header, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		if k == "t" {
			if n, err := strconv.ParseInt(v, 10, 64); err == nil && n >= 0 {
				t = n
			}
		} else if k == "v1" && hexSig.MatchString(v) && len(sigs) < 5 {
			b, _ := hex.DecodeString(v)
			sigs = append(sigs, b)
		}
	}
	if t < 0 || len(sigs) == 0 || math.Abs(float64(time.Now().Unix()-t)) > float64(toleranceSec) {
		return false
	}
	ok := false
	for _, s := range secrets {
		if s == "" {
			continue
		}
		mac := hmac.New(sha256.New, []byte(s))
		fmt.Fprintf(mac, "%d.", t)
		mac.Write(rawBody)
		want := mac.Sum(nil)
		for _, g := range sigs {
			if hmac.Equal(want, g) {
				ok = true
			}
		}
	}
	return ok
}

func (m *Market) call(ctx context.Context, method, path string, body map[string]any) (map[string]any, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, &Error{err.Error(), "bad_request", 0}
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, m.Base+path, rd)
	if err != nil {
		return nil, &Error{err.Error(), "bad_request", 0}
	}
	req.Header.Set("Authorization", "Bearer "+m.Key)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := m.Client.Do(req)
	if err != nil {
		return nil, &Error{"yenrail was not reached: " + err.Error(), "network", 0}
	}
	defer res.Body.Close()
	text, _ := io.ReadAll(res.Body)
	var parsed map[string]any
	jerr := json.Unmarshal(text, &parsed)
	if res.StatusCode < 200 || res.StatusCode > 299 || jerr != nil {
		e := &Error{fmt.Sprintf("HTTP %d", res.StatusCode), fmt.Sprintf("http_%d", res.StatusCode), res.StatusCode}
		if er, ok := parsed["error"].(map[string]any); ok {
			if s, ok := er["message"].(string); ok {
				e.Message = s
			}
			if s, ok := er["code"].(string); ok {
				e.Code = s
			}
		}
		return nil, e
	}
	return parsed, nil
}
