// Package config reads Core's process environment (C6) once, at startup,
// and refuses anything it cannot use: a missing or empty secret, a short
// signing key, a non-loopback admin listener, an unknown time zone, a bad
// origin or principal list. Errors name the variable, never a secret's value.
package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ChristopherJMiller/luma/core/internal/internalauth"
	"github.com/ChristopherJMiller/luma/core/internal/ledger"
	"github.com/ChristopherJMiller/luma/core/internal/maintenance"
	"github.com/ChristopherJMiller/luma/core/internal/store"
)

// MinSigningKeyBytes is the shortest LUMA_SESSION_SIGNING_KEY, measured after
// standard base64 decoding.
const MinSigningKeyBytes = 32

// Config is `luma-core serve`'s configuration.
type Config struct {
	// Public surface.
	PublicURL      string   // LUMA_PUBLIC_URL: http(s)://host[:port]
	AllowedOrigins []string // LUMA_ALLOWED_ORIGINS, parsed once; default the public URL's origin
	Listen         string   // LUMA_LISTEN
	InternalListen string   // LUMA_INTERNAL_LISTEN
	MetricsListen  string   // LUMA_METRICS_LISTEN
	AdminListen    string   // LUMA_ADMIN_LISTEN: loopback only

	// OIDC.
	OIDCIssuer, OIDCClientID, OIDCClientSecret string
	SigningKey                                 []byte // LUMA_SESSION_SIGNING_KEY, decoded

	// Internal auth (P20).
	InternalAudience string                            // LUMA_INTERNAL_AUDIENCE
	Principals       map[string]internalauth.Principal // LUMA_INTERNAL_PRINCIPALS: SA username -> principal
	KubeTokenFile    string                            // LUMA_KUBE_TOKEN_FILE
	KubeCAFile       string                            // LUMA_KUBE_CA_FILE
	// KUBERNETES_SERVICE_HOST and _PORT, set by the kubelet. serve turns them
	// into the API server URL; a bad pair is a startup error, not a config one.
	KubeServiceHost, KubeServicePort string

	// Database.
	PG              store.PGConfig
	ConductorDBRole string // LUMA_CONDUCTOR_DB_ROLE

	// Mounted config.
	ConfigDir    string // LUMA_CONFIG_DIR: *.agent.md and models.yaml, watched
	RegistryFile string // LUMA_REGISTRY_FILE, watched
	WebDir       string // LUMA_WEB_DIR: the built PWA

	// Behaviour.
	TimezoneName        string         // LUMA_TIMEZONE, as configured
	Location            *time.Location // LUMA_TIMEZONE, loaded
	BudgetMonthlyUSD    float64        // LUMA_BUDGET_MONTHLY_USD
	BudgetWarnRatio     float64        // LUMA_BUDGET_WARN_RATIO
	MaxTurnCostUSD      float64        // LUMA_MAX_TURN_COST_USD
	EvalMaxCostUSD      float64        // LUMA_EVAL_MAX_COST_USD
	WebFetchDenyDomains []string       // LUMA_WEBFETCH_DENY_DOMAINS: apexes, lower-cased
	TurnMax             time.Duration  // LUMA_TURN_MAX_MINUTES
}

// The C6 defaults.
const (
	defaultListen         = ":8080"
	defaultInternalListen = ":8081"
	defaultMetricsListen  = ":9090"
	defaultAdminListen    = "127.0.0.1:8082"
	defaultAudience       = "luma-core-internal"
	defaultKubeTokenFile  = "/var/run/secrets/luma/kube/token" //nolint:gosec // G101: a file path, not a credential
	defaultKubeCAFile     = "/var/run/secrets/luma/kube/ca.crt"
	defaultPGDatabase     = "luma"
	defaultConductorRole  = "luma_conductor"
	defaultConfigDir      = "/etc/luma/config"
	defaultRegistryFile   = "/etc/luma/registry/registry.yaml"
	defaultWebDir         = "/usr/share/luma/web"
	defaultTimezone       = "UTC"
	defaultTurnMaxMinutes = 15
)

// apexRE is a lower-case DNS name of two or more labels.
var apexRE = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// Load reads C6 through env (os.Getenv in production). Every problem is
// reported, joined, so one run of `luma-core config-check` shows them all.
func Load(env func(string) string) (Config, error) {
	l := loader{env: env}
	c := Config{
		PublicURL:        l.required("LUMA_PUBLIC_URL"),
		Listen:           l.listen("LUMA_LISTEN", defaultListen),
		InternalListen:   l.listen("LUMA_INTERNAL_LISTEN", defaultInternalListen),
		MetricsListen:    l.listen("LUMA_METRICS_LISTEN", defaultMetricsListen),
		AdminListen:      l.or("LUMA_ADMIN_LISTEN", defaultAdminListen),
		OIDCIssuer:       l.required("LUMA_OIDC_ISSUER"),
		OIDCClientID:     l.required("LUMA_OIDC_CLIENT_ID"),
		OIDCClientSecret: l.required("LUMA_OIDC_CLIENT_SECRET"),
		InternalAudience: l.or("LUMA_INTERNAL_AUDIENCE", defaultAudience),
		KubeTokenFile:    l.or("LUMA_KUBE_TOKEN_FILE", defaultKubeTokenFile),
		KubeCAFile:       l.or("LUMA_KUBE_CA_FILE", defaultKubeCAFile),
		KubeServiceHost:  strings.TrimSpace(env("KUBERNETES_SERVICE_HOST")),
		KubeServicePort:  strings.TrimSpace(env("KUBERNETES_SERVICE_PORT")),
		PG: store.PGConfig{
			Host:     l.required("PGHOST"),
			Port:     l.required("PGPORT"),
			Database: l.or("PGDATABASE", defaultPGDatabase),
			User:     l.required("PGUSER"),
			Password: l.required("PGPASSWORD"),
			SSLMode:  l.required("PGSSLMODE"),
		},
		ConductorDBRole: l.or("LUMA_CONDUCTOR_DB_ROLE", defaultConductorRole),
		ConfigDir:       l.or("LUMA_CONFIG_DIR", defaultConfigDir),
		RegistryFile:    l.or("LUMA_REGISTRY_FILE", defaultRegistryFile),
		WebDir:          l.or("LUMA_WEB_DIR", defaultWebDir),
		TimezoneName:    l.or("LUMA_TIMEZONE", defaultTimezone),
	}
	c.SigningKey = l.signingKey("LUMA_SESSION_SIGNING_KEY")
	c.AllowedOrigins = l.origins("LUMA_ALLOWED_ORIGINS", c.PublicURL)
	if err := maintenance.CheckAdminAddr(c.AdminListen); err != nil {
		l.fail("LUMA_ADMIN_LISTEN", err)
	}
	if raw := l.required("LUMA_INTERNAL_PRINCIPALS"); raw != "" {
		p, err := internalauth.ParsePrincipals(raw)
		if err != nil {
			l.fail("LUMA_INTERNAL_PRINCIPALS", err)
		}
		c.Principals = p
	}
	c.Location = l.location("LUMA_TIMEZONE", c.TimezoneName)
	c.BudgetMonthlyUSD = l.positive("LUMA_BUDGET_MONTHLY_USD", ledger.DefaultMonthlyUSD)
	c.BudgetWarnRatio = l.positive("LUMA_BUDGET_WARN_RATIO", ledger.DefaultWarnRatio)
	if c.BudgetWarnRatio > 1 {
		l.fail("LUMA_BUDGET_WARN_RATIO", fmt.Errorf("%v is above 1", c.BudgetWarnRatio))
	}
	c.MaxTurnCostUSD = l.positive("LUMA_MAX_TURN_COST_USD", ledger.DefaultMaxTurnCostUSD)
	c.EvalMaxCostUSD = l.positive("LUMA_EVAL_MAX_COST_USD", ledger.DefaultMaxEvalCostUSD)
	c.TurnMax = l.minutes("LUMA_TURN_MAX_MINUTES", defaultTurnMaxMinutes)
	c.WebFetchDenyDomains = l.domains("LUMA_WEBFETCH_DENY_DOMAINS")
	if err := errors.Join(l.errs...); err != nil {
		return Config{}, err
	}
	return c, nil
}

// loader collects every problem.
type loader struct {
	env  func(string) string
	errs []error
}

func (l *loader) fail(name string, err error) {
	l.errs = append(l.errs, fmt.Errorf("%s: %w", name, err))
}

func (l *loader) get(name string) string { return strings.TrimSpace(l.env(name)) }

func (l *loader) or(name, def string) string {
	if v := l.get(name); v != "" {
		return v
	}
	return def
}

// required reports a missing or empty variable; a secret's error names it
// and nothing else.
func (l *loader) required(name string) string {
	v := l.get(name)
	if v == "" {
		l.fail(name, errors.New("required, and missing or empty"))
	}
	return v
}

func (l *loader) listen(name, def string) string {
	v := l.or(name, def)
	if _, _, err := net.SplitHostPort(v); err != nil {
		l.fail(name, fmt.Errorf("%q is not host:port", v))
	}
	return v
}

func (l *loader) signingKey(name string) []byte {
	v := l.required(name)
	if v == "" {
		return nil
	}
	key, err := base64.StdEncoding.DecodeString(v)
	switch {
	case err != nil:
		l.fail(name, errors.New("not standard base64"))
		return nil
	case len(key) < MinSigningKeyBytes:
		l.fail(name, fmt.Errorf("%d bytes after decoding, want at least %d", len(key), MinSigningKeyBytes))
		return nil
	}
	return key
}

// origins parses the comma list once; empty is the public URL's origin. The
// public URL itself is checked here as BFF checks it, so config-check catches
// what serve would. An origin may carry one trailing slash, as auth allows;
// the stored form has none and is lower-case.
func (l *loader) origins(name, publicURL string) []string {
	var def string
	if publicURL != "" {
		u, err := url.Parse(publicURL)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" ||
			(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
			l.fail("LUMA_PUBLIC_URL", fmt.Errorf("%q: want http(s)://host[:port]", publicURL))
		} else {
			def = u.Scheme + "://" + u.Host
		}
	}
	raw := l.get(name)
	if raw == "" {
		if def == "" {
			return nil
		}
		return []string{def}
	}
	var out []string
	for _, o := range strings.Split(raw, ",") {
		o = strings.TrimSuffix(strings.TrimSpace(o), "/")
		if o == "" {
			continue
		}
		u, err := url.Parse(o)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Path != "" ||
			u.RawQuery != "" || u.Fragment != "" || u.User != nil || u.Opaque != "" {
			l.fail(name, fmt.Errorf("%q: want scheme://host[:port]", o))
			continue
		}
		out = append(out, strings.ToLower(o))
	}
	if len(out) == 0 {
		l.fail(name, errors.New("no origins in the list"))
	}
	return out
}

func (l *loader) location(name, tz string) *time.Location {
	if tz == "Local" {
		l.fail(name, errors.New(`"Local" is not a time zone name`))
		return nil
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		l.fail(name, fmt.Errorf("unknown time zone %q", tz))
		return nil
	}
	return loc
}

func (l *loader) positive(name string, def float64) float64 {
	v := l.get(name)
	if v == "" {
		return def
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 {
		l.fail(name, fmt.Errorf("%q is not a positive number", v))
		return def
	}
	return f
}

func (l *loader) minutes(name string, def int) time.Duration {
	v := l.get(name)
	if v == "" {
		return time.Duration(def) * time.Minute
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 || n > 24*60 {
		l.fail(name, fmt.Errorf("%q is not a whole number of minutes from 1 to 1440", v))
		return time.Duration(def) * time.Minute
	}
	return time.Duration(n) * time.Minute
}

func (l *loader) domains(name string) []string {
	out := []string{}
	for _, d := range strings.Split(l.get(name), ",") {
		d = strings.ToLower(strings.TrimSpace(d))
		if d == "" {
			continue
		}
		if !apexRE.MatchString(d) {
			l.fail(name, fmt.Errorf("%q is not a domain name (an apex, like example.com; it also denies subdomains)", d))
			continue
		}
		out = append(out, d)
	}
	return out
}
