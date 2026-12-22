package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/ChristopherJMiller/luma/core/internal/reconcile"
)

const defaultAnthropicAPIURL = "https://api.anthropic.com"

// runUsageReconcile is `luma-core usage-reconcile [--day YYYY-MM-DD]` (P22):
// the CronJob that posts the daily cost of the gateway's API keys to Core.
// The default day is two days back, UTC: the Analytics API can take up to
// 24 h to land a day. The key file and token file are read per run; neither
// is logged. now is injected for tests.
func runUsageReconcile(ctx context.Context, args []string, env func(string) string, now func() time.Time) error {
	fs := flag.NewFlagSet("usage-reconcile", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	dayFlag := fs.String("day", "", "the UTC day to reconcile, YYYY-MM-DD (default two days back)")
	if err := parse(fs, args); err != nil {
		return err
	}
	day := now().UTC().AddDate(0, 0, -2)
	if *dayFlag != "" {
		d, err := time.Parse("2006-01-02", *dayFlag)
		if err != nil {
			return fmt.Errorf("%w: --day must be YYYY-MM-DD", errUsage)
		}
		day = d
	}
	keyFile, coreURL, tokenFile := env("LUMA_ANTHROPIC_ADMIN_KEY_FILE"), env("LUMA_CORE_HTTP_URL"), env("LUMA_CORE_TOKEN_FILE")
	targets, err := parseTargets(env("LUMA_RECONCILE_KEYS"))
	switch {
	case keyFile == "":
		return fmt.Errorf("%w: LUMA_ANTHROPIC_ADMIN_KEY_FILE is not set", errUsage)
	case coreURL == "":
		return fmt.Errorf("%w: LUMA_CORE_HTTP_URL is not set", errUsage)
	case tokenFile == "":
		return fmt.Errorf("%w: LUMA_CORE_TOKEN_FILE is not set", errUsage)
	case err != nil:
		return err
	}
	apiURL := env("LUMA_ANTHROPIC_API_URL")
	if apiURL == "" {
		apiURL = defaultAnthropicAPIURL
	}
	hc := &http.Client{Timeout: 30 * time.Second}
	admin := &reconcile.AdminClient{BaseURL: apiURL, KeyFile: keyFile, HTTP: hc}
	return reconcile.Run(ctx, admin, hc, coreURL, tokenFile, day, targets)
}

// parseTargets reads LUMA_RECONCILE_KEYS: comma-separated target=key pairs,
// each target one of reconcile.Targets and each key the Console name of a
// gateway API key, for example "luma-all=luma-gateway" (one key for both
// classes) or "luma-interactive=luma-gateway-interactive,luma-ci=luma-gateway-ci".
// A target or key named twice, or luma-all beside another target, is refused:
// a key's spend would be compared twice, or with the wrong part of the ledger.
func parseTargets(v string) ([]reconcile.Target, error) {
	var out []reconcile.Target
	names, keys := map[string]bool{}, map[string]bool{}
	for _, pair := range strings.Split(v, ",") {
		if pair = strings.TrimSpace(pair); pair == "" {
			continue
		}
		name, key, ok := strings.Cut(pair, "=")
		name, key = strings.TrimSpace(name), strings.TrimSpace(key)
		if !ok || name == "" || key == "" {
			return nil, fmt.Errorf("%w: LUMA_RECONCILE_KEYS wants target=key pairs", errUsage)
		}
		if _, known := reconcile.Targets[name]; !known {
			return nil, fmt.Errorf("%w: LUMA_RECONCILE_KEYS: unknown target %q", errUsage, name)
		}
		if names[name] || keys[key] {
			return nil, fmt.Errorf("%w: LUMA_RECONCILE_KEYS names a target or a key twice", errUsage)
		}
		names[name], keys[key] = true, true
		out = append(out, reconcile.Target{Name: name, Key: key})
	}
	switch {
	case len(out) == 0:
		return nil, fmt.Errorf("%w: LUMA_RECONCILE_KEYS is not set", errUsage)
	case names["luma-all"] && len(out) > 1:
		return nil, fmt.Errorf("%w: LUMA_RECONCILE_KEYS: luma-all covers every class and stands alone", errUsage)
	}
	return out, nil
}
