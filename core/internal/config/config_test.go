package config_test

import (
	"encoding/base64"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/ChristopherJMiller/luma/core/internal/config"
	"github.com/ChristopherJMiller/luma/core/internal/internalauth"
	"github.com/ChristopherJMiller/luma/core/internal/store"
)

// key32 is 32 synthetic bytes, standard base64.
var key32 = base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))

const principals = "conductor=system:serviceaccount:luma:luma-conductor," +
	"evals=system:serviceaccount:luma:luma-evals,reconcile=system:serviceaccount:luma:luma-usage-reconcile"

// base is every required C6 variable, with synthetic values.
func base() map[string]string {
	return map[string]string{
		"LUMA_PUBLIC_URL":          "https://luma.example.test",
		"LUMA_OIDC_ISSUER":         "https://auth.example.test/dex",
		"LUMA_OIDC_CLIENT_ID":      "luma-core",
		"LUMA_OIDC_CLIENT_SECRET":  "synthetic-client-secret",
		"LUMA_SESSION_SIGNING_KEY": key32,
		"LUMA_INTERNAL_PRINCIPALS": principals,
		"PGHOST":                   "luma-pg-rw",
		"PGPORT":                   "5432",
		"PGUSER":                   "luma_core",
		"PGPASSWORD":               "synthetic-pg-password",
		"PGSSLMODE":                "require",
	}
}

func load(t *testing.T, env map[string]string) (config.Config, error) {
	t.Helper()
	return config.Load(func(k string) string { return env[k] })
}

func with(kv ...string) map[string]string {
	env := base()
	for i := 0; i < len(kv); i += 2 {
		env[kv[i]] = kv[i+1]
	}
	return env
}

func mustFail(t *testing.T, env map[string]string, name string) error {
	t.Helper()
	_, err := load(t, env)
	if err == nil {
		t.Fatalf("Load accepted it; want an error naming %s", name)
	}
	if !strings.Contains(err.Error(), name) {
		t.Fatalf("error %q does not name %s", err, name)
	}
	return err
}

func TestConfigDefaults(t *testing.T) {
	c, err := load(t, base())
	if err != nil {
		t.Fatal(err)
	}
	checks := []struct {
		name      string
		got, want any
	}{
		{"PublicURL", c.PublicURL, "https://luma.example.test"},
		{"AllowedOrigins", c.AllowedOrigins, []string{"https://luma.example.test"}},
		{"Listen", c.Listen, ":8080"},
		{"InternalListen", c.InternalListen, ":8081"},
		{"MetricsListen", c.MetricsListen, ":9090"},
		{"AdminListen", c.AdminListen, "127.0.0.1:8082"},
		{"OIDCIssuer", c.OIDCIssuer, "https://auth.example.test/dex"},
		{"OIDCClientID", c.OIDCClientID, "luma-core"},
		{"OIDCClientSecret", c.OIDCClientSecret, "synthetic-client-secret"},
		{"SigningKey", string(c.SigningKey), "0123456789abcdef0123456789abcdef"},
		{"InternalAudience", c.InternalAudience, "luma-core-internal"},
		{"Principals", c.Principals, map[string]internalauth.Principal{
			"system:serviceaccount:luma:luma-conductor":       internalauth.PrincipalConductor,
			"system:serviceaccount:luma:luma-evals":           internalauth.PrincipalEvals,
			"system:serviceaccount:luma:luma-usage-reconcile": internalauth.PrincipalReconcile,
		}},
		{"KubeTokenFile", c.KubeTokenFile, "/var/run/secrets/luma/kube/token"},
		{"KubeCAFile", c.KubeCAFile, "/var/run/secrets/luma/kube/ca.crt"},
		{"PG", c.PG, store.PGConfig{Host: "luma-pg-rw", Port: "5432", Database: "luma", User: "luma_core",
			Password: "synthetic-pg-password", SSLMode: "require"}},
		{"ConductorDBRole", c.ConductorDBRole, "luma_conductor"},
		{"ConfigDir", c.ConfigDir, "/etc/luma/config"},
		{"RegistryFile", c.RegistryFile, "/etc/luma/registry/registry.yaml"},
		{"WebDir", c.WebDir, "/usr/share/luma/web"},
		{"TimezoneName", c.TimezoneName, "UTC"},
		{"Location", c.Location.String(), "UTC"},
		{"BudgetMonthlyUSD", c.BudgetMonthlyUSD, 200.0},
		{"BudgetWarnRatio", c.BudgetWarnRatio, 0.8},
		{"MaxTurnCostUSD", c.MaxTurnCostUSD, 5.0},
		{"EvalMaxCostUSD", c.EvalMaxCostUSD, 25.0},
		{"WebFetchDenyDomains", c.WebFetchDenyDomains, []string{}},
		{"TurnMax", c.TurnMax, 15 * time.Minute},
	}
	for _, ch := range checks {
		if !reflect.DeepEqual(ch.got, ch.want) {
			t.Errorf("%s = %#v, want %#v", ch.name, ch.got, ch.want)
		}
	}
}

func TestConfigReadsOverrides(t *testing.T) {
	c, err := load(t, with(
		"LUMA_LISTEN", "0.0.0.0:18080",
		"LUMA_ADMIN_LISTEN", "[::1]:9000",
		"LUMA_TIMEZONE", "America/Los_Angeles",
		"LUMA_BUDGET_MONTHLY_USD", "170",
		"LUMA_BUDGET_WARN_RATIO", "1",
		"LUMA_TURN_MAX_MINUTES", "30",
		"LUMA_WEBFETCH_DENY_DOMAINS", " Example.com, sub.example.org ,,",
		"KUBERNETES_SERVICE_HOST", "10.96.0.1",
		"KUBERNETES_SERVICE_PORT", "443",
	))
	if err != nil {
		t.Fatal(err)
	}
	if c.Listen != "0.0.0.0:18080" || c.AdminListen != "[::1]:9000" {
		t.Errorf("listeners = %q, %q", c.Listen, c.AdminListen)
	}
	if c.Location.String() != "America/Los_Angeles" || c.TimezoneName != "America/Los_Angeles" {
		t.Errorf("timezone = %q (%v)", c.TimezoneName, c.Location)
	}
	if c.BudgetMonthlyUSD != 170 || c.BudgetWarnRatio != 1 || c.TurnMax != 30*time.Minute {
		t.Errorf("budget %v, warn %v, turn max %v", c.BudgetMonthlyUSD, c.BudgetWarnRatio, c.TurnMax)
	}
	if !reflect.DeepEqual(c.WebFetchDenyDomains, []string{"example.com", "sub.example.org"}) {
		t.Errorf("deny domains = %q", c.WebFetchDenyDomains)
	}
	if c.KubeServiceHost != "10.96.0.1" || c.KubeServicePort != "443" {
		t.Errorf("kube service = %q:%q", c.KubeServiceHost, c.KubeServicePort)
	}
}

func TestConfigRequiresSecrets(t *testing.T) {
	err := mustFail(t, with("LUMA_OIDC_CLIENT_SECRET", ""), "LUMA_OIDC_CLIENT_SECRET")
	if strings.Contains(err.Error(), "synthetic") {
		t.Errorf("error %q carries another variable's value", err)
	}
	for _, name := range []string{
		"LUMA_PUBLIC_URL", "LUMA_OIDC_ISSUER", "LUMA_OIDC_CLIENT_ID", "LUMA_OIDC_CLIENT_SECRET",
		"LUMA_SESSION_SIGNING_KEY", "LUMA_INTERNAL_PRINCIPALS",
		"PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGSSLMODE",
	} {
		t.Run(name, func(t *testing.T) {
			missing := base()
			delete(missing, name)
			mustFail(t, missing, name)
			mustFail(t, with(name, "   "), name) // whitespace is empty
		})
	}
}

// Every problem comes back at once, so one config-check run shows them all.
func TestConfigReportsEveryProblem(t *testing.T) {
	env := with("LUMA_TIMEZONE", "Mars/Olympus", "LUMA_ADMIN_LISTEN", "0.0.0.0:8082")
	delete(env, "PGPASSWORD")
	err := mustFail(t, env, "LUMA_TIMEZONE")
	for _, name := range []string{"LUMA_ADMIN_LISTEN", "PGPASSWORD"} {
		if !strings.Contains(err.Error(), name) {
			t.Errorf("error %q does not name %s", err, name)
		}
	}
}

func TestConfigRejectsShortSigningKey(t *testing.T) {
	enc := base64.StdEncoding.EncodeToString
	mustFail(t, with("LUMA_SESSION_SIGNING_KEY", enc([]byte(strings.Repeat("k", 31)))), "LUMA_SESSION_SIGNING_KEY")
	c, err := load(t, with("LUMA_SESSION_SIGNING_KEY", enc([]byte(strings.Repeat("k", 32)))))
	if err != nil {
		t.Fatalf("32 bytes refused: %v", err)
	}
	if len(c.SigningKey) != 32 {
		t.Errorf("signing key is %d bytes, want 32", len(c.SigningKey))
	}
	// 44 characters but not standard base64: it decodes to nothing usable.
	notStd := "-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-="
	err = mustFail(t, with("LUMA_SESSION_SIGNING_KEY", notStd), "LUMA_SESSION_SIGNING_KEY")
	if strings.Contains(err.Error(), notStd) {
		t.Errorf("error %q prints the key", err)
	}
	// 32 raw characters, not base64 of 32 bytes: 24 bytes after decoding.
	mustFail(t, with("LUMA_SESSION_SIGNING_KEY", strings.Repeat("A", 32)), "LUMA_SESSION_SIGNING_KEY")
}

func TestConfigRejectsUnknownTimezone(t *testing.T) {
	mustFail(t, with("LUMA_TIMEZONE", "Mars/Olympus"), "LUMA_TIMEZONE")
	mustFail(t, with("LUMA_TIMEZONE", "Local"), "LUMA_TIMEZONE")
}

func TestConfigRejectsNonLoopbackAdmin(t *testing.T) {
	for _, addr := range []string{"0.0.0.0:8082", ":8082", "10.0.0.1:8082", "localhost:8082", "127.0.0.1"} {
		t.Run(addr, func(t *testing.T) { mustFail(t, with("LUMA_ADMIN_LISTEN", addr), "LUMA_ADMIN_LISTEN") })
	}
	for _, addr := range []string{"127.0.0.1:9000", "[::1]:8082"} {
		if _, err := load(t, with("LUMA_ADMIN_LISTEN", addr)); err != nil {
			t.Errorf("%s refused: %v", addr, err)
		}
	}
}

func TestConfigRejectsBadPrincipals(t *testing.T) {
	for _, p := range []string{
		"conductor=bob",
		"nobody=system:serviceaccount:luma:x",
		"conductor=system:serviceaccount:luma:a,evals=system:serviceaccount:luma:a",
		",",
	} {
		t.Run(p, func(t *testing.T) { mustFail(t, with("LUMA_INTERNAL_PRINCIPALS", p), "LUMA_INTERNAL_PRINCIPALS") })
	}
}

func TestConfigRejectsBadOrigin(t *testing.T) {
	for _, o := range []string{
		"https://a.example/app", "ftp://a.example", "https://", "a.example", "https://a.example?x=1",
		"https://u@a.example", "https://a.example,https://b.example/x", ",",
	} {
		t.Run(o, func(t *testing.T) { mustFail(t, with("LUMA_ALLOWED_ORIGINS", o), "LUMA_ALLOWED_ORIGINS") })
	}
	c, err := load(t, with("LUMA_ALLOWED_ORIGINS", " https://A.example/ , http://b.example:8080"))
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"https://a.example", "http://b.example:8080"}; !reflect.DeepEqual(c.AllowedOrigins, want) {
		t.Errorf("origins = %q, want %q", c.AllowedOrigins, want)
	}
	for _, u := range []string{"https://luma.example.test/app", "luma.example.test", "ws://luma.example.test"} {
		t.Run("public "+u, func(t *testing.T) { mustFail(t, with("LUMA_PUBLIC_URL", u), "LUMA_PUBLIC_URL") })
	}
	c, err = load(t, with("LUMA_PUBLIC_URL", "http://localhost:5173/"))
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"http://localhost:5173"}; !reflect.DeepEqual(c.AllowedOrigins, want) {
		t.Errorf("default origins = %q, want %q", c.AllowedOrigins, want)
	}
}

func TestConfigRejectsBadValues(t *testing.T) {
	for _, tc := range [][2]string{
		{"LUMA_LISTEN", "8080"},
		{"LUMA_INTERNAL_LISTEN", "luma"},
		{"LUMA_BUDGET_MONTHLY_USD", "-1"},
		{"LUMA_BUDGET_MONTHLY_USD", "NaN"},
		{"LUMA_BUDGET_WARN_RATIO", "1.5"},
		{"LUMA_MAX_TURN_COST_USD", "0"},
		{"LUMA_EVAL_MAX_COST_USD", "lots"},
		{"LUMA_TURN_MAX_MINUTES", "0"},
		{"LUMA_TURN_MAX_MINUTES", "2.5"},
		{"LUMA_WEBFETCH_DENY_DOMAINS", "*.example.com"},
		{"LUMA_WEBFETCH_DENY_DOMAINS", "localhost"},
		{"LUMA_WEBFETCH_DENY_DOMAINS", "https://example.com"},
	} {
		t.Run(tc[0]+"="+tc[1], func(t *testing.T) { mustFail(t, with(tc[0], tc[1]), tc[0]) })
	}
}
