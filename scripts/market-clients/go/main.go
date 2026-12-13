// The same scenario as the other check.* files, for examples/market/go.
package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"runtime"

	"example.com/yenrail"
)

func check(c bool, what string) {
	if !c {
		fmt.Fprintln(os.Stderr, "FAILED: "+what)
		os.Exit(1)
	}
}

func code(_ map[string]any, err error) string {
	var e *yenrail.Error
	if errors.As(err, &e) {
		return fmt.Sprintf("%s/%d", e.Code, e.Status)
	}
	return "none"
}

func main() {
	E := os.Getenv
	ctx := context.Background()
	m := yenrail.NewMarket(E("BASE"), E("KEY"))
	s, err := m.Session(ctx, E("PAYER"), 0)
	check(err == nil && len(s["token"].(string)) > 20, "session")
	u, err := m.User(ctx, E("PAYER"))
	check(err == nil && u["wallet"] != nil, "user wallet")
	terms := map[string]any{"orderId": E("ORDER"), "payerId": E("PAYER"), "payeeId": E("PAYEE"), "amount": "1200"}
	d, err := m.CreateDeal(ctx, terms)
	check(err == nil && d["status"] == "awaiting_offer" && d["amount"] == "1200.0", fmt.Sprint("create ", d, err))
	again, _ := m.CreateDeal(ctx, terms)
	check(again["id"] == d["id"], "retry gets the same deal")
	other := map[string]any{"orderId": E("ORDER"), "payerId": E("PAYER"), "payeeId": E("PAYEE"), "amount": "1300"}
	check(code(m.CreateDeal(ctx, other)) == "order_exists/409", "other terms refused")
	b, _ := m.DealByOrder(ctx, E("ORDER"))
	check(b["id"] == d["id"], "by order")
	check(code(m.Deal(ctx, "md_nope")) == "not_found/404", "not found")
	c, _ := m.CancelDeal(ctx, d["id"].(string))
	check(c["status"] == "cancelled", "cancel")
	_, err = m.Events(ctx, url.Values{"limit": {"5"}})
	check(err == nil, "events")
	w := code(yenrail.NewMarket(E("BASE"), "wrong-key-0123456789").Deal(ctx, d["id"].(string)))
	check(len(w) > 4 && w[len(w)-4:] == "/401", "wrong key")
	body := []byte(E("BODY"))
	check(yenrail.VerifyWebhook(body, E("HEADER"), []string{E("SECRET")}, 300), "webhook")
	check(yenrail.VerifyWebhook(body, E("HEADER"), []string{"new-0123456789abcdef", E("SECRET")}, 300), "webhook, two secrets")
	check(!yenrail.VerifyWebhook(append(body, ' '), E("HEADER"), []string{E("SECRET")}, 300) && !yenrail.VerifyWebhook(body, E("HEADER"), []string{"other-0123456789abcdef"}, 300), "forged")
	check(!yenrail.VerifyWebhook(body, E("OLD_HEADER"), []string{E("SECRET")}, 300), "stale")
	fmt.Println("go client ok " + runtime.Version())
}
