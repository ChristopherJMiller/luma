package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os/signal"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/ChristopherJMiller/luma/core/internal/agents"
	"github.com/ChristopherJMiller/luma/core/internal/attachments"
	"github.com/ChristopherJMiller/luma/core/internal/auth"
	"github.com/ChristopherJMiller/luma/core/internal/config"
	"github.com/ChristopherJMiller/luma/core/internal/internalauth"
	"github.com/ChristopherJMiller/luma/core/internal/janitor"
	"github.com/ChristopherJMiller/luma/core/internal/ledger"
	"github.com/ChristopherJMiller/luma/core/internal/link"
	"github.com/ChristopherJMiller/luma/core/internal/maintenance"
	"github.com/ChristopherJMiller/luma/core/internal/memory"
	"github.com/ChristopherJMiller/luma/core/internal/metrics"
	"github.com/ChristopherJMiller/luma/core/internal/protocol"
	"github.com/ChristopherJMiller/luma/core/internal/reconcile"
	"github.com/ChristopherJMiller/luma/core/internal/sessions"
	"github.com/ChristopherJMiller/luma/core/internal/store"
	"github.com/ChristopherJMiller/luma/core/internal/web"
)

// shutdownGrace bounds how long serve waits for in-flight requests after a
// signal.
const shutdownGrace = 20 * time.Second

// runServe is `luma-core serve`: load and check the config, build the
// reviewer (a bad CA or API server fails here, before the database or any
// listener), open the store, build Core and serve until SIGTERM or SIGINT.
func runServe(ctx context.Context, env func(string) string, stderr io.Writer) int {
	cfg, err := config.Load(env)
	if err != nil {
		fmt.Fprintf(stderr, "serve: config:\n%v\n", err)
		return 1
	}
	rev, err := newReviewer(cfg)
	if err != nil {
		fmt.Fprintf(stderr, "serve: %v\n", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	st, err := store.Open(ctx, cfg.PG)
	if err != nil {
		fmt.Fprintf(stderr, "serve: database: %v\n", err)
		return 1
	}
	defer st.Close()
	c, err := newCore(ctx, cfg, st, rev)
	if err != nil {
		fmt.Fprintf(stderr, "serve: %v\n", err)
		return 1
	}
	defer func() { _ = c.static.Close() }()
	if err := c.serve(ctx); err != nil {
		fmt.Fprintf(stderr, "serve: %v\n", err)
		return 1
	}
	return 0
}

// runConfigCheck is `luma-core config-check`: Load, and exit 0 if it is good.
func runConfigCheck(env func(string) string, stdout, stderr io.Writer) int {
	if _, err := config.Load(env); err != nil {
		fmt.Fprintf(stderr, "config-check:\n%v\n", err)
		return 1
	}
	fmt.Fprintln(stdout, "config ok")
	return 0
}

// newReviewer is the internal-auth reviewer for cfg (Task 8b review): a
// kubelet env that names no API server, an unusable CA or a non-https URL is
// a startup error.
func newReviewer(cfg config.Config) (*internalauth.KubeReviewer, error) {
	apiServer, err := internalauth.APIServerFromEnv(cfg.KubeServiceHost, cfg.KubeServicePort)
	if err != nil {
		return nil, fmt.Errorf("internal auth: %w", err)
	}
	rev := internalauth.NewKubeReviewer(apiServer, cfg.KubeCAFile, cfg.KubeTokenFile, cfg.InternalAudience)
	if err := rev.Err(); err != nil {
		return nil, fmt.Errorf("internal auth: %w", err)
	}
	return rev, nil
}

// core is a built, not yet serving, Core: its four handlers and the loops
// serve starts.
type core struct {
	cfg    config.Config
	st     *store.Store
	m      *metrics.Core
	live   *agents.Live
	bff    *auth.BFF
	svc    *sessions.Service
	jan    *janitor.Janitor
	static *web.Static

	public, internal, metrics, admin http.Handler
}

// newCore runs the start-up steps (S7: Migrate, GrantConductor,
// SweepOnStart, the ledger and reconcile gauges) and wires every service.
// A missing or broken catalog is not fatal: Core serves, /readyz fails until
// the watcher loads a good one. A registry that does not load is: BFF needs
// one, and a registry that admits nobody is refused anyway.
func newCore(ctx context.Context, cfg config.Config, st *store.Store, rev internalauth.Reviewer) (*core, error) {
	if err := st.Migrate(ctx); err != nil {
		return nil, fmt.Errorf("migrate: %w", err)
	}
	if err := st.GrantConductor(ctx, cfg.ConductorDBRole); err != nil {
		return nil, fmt.Errorf("grant conductor: %w", err)
	}
	promReg := prometheus.NewRegistry()
	promReg.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	m := metrics.NewCore(promReg)

	cat, err := agents.LoadCatalog(cfg.ConfigDir)
	if err != nil {
		slog.Error("agents: the catalog does not load; not ready until it does", "dir", cfg.ConfigDir, "err", err)
		cat = nil
	}
	live := agents.NewLive(cat)
	live.OnReload(func(err error) { // before Watch (Task 6 review)
		result := "ok"
		if err != nil {
			result = "error"
		}
		m.AgentsReloadTotal.WithLabelValues(result).Inc()
	})

	people, err := auth.LoadRegistry(cfg.RegistryFile)
	if err != nil {
		return nil, err
	}
	bff, err := auth.NewBFF(ctx, auth.BFFConfig{
		PublicURL: cfg.PublicURL, Issuer: cfg.OIDCIssuer, ClientID: cfg.OIDCClientID, ClientSecret: cfg.OIDCClientSecret,
		SigningKey: cfg.SigningKey, AllowedOrigins: cfg.AllowedOrigins,
	}, st, people)
	if err != nil {
		return nil, err
	}

	// The session service, the link and memory each need another: late is
	// the session service, set below, before anything is served.
	late := &lateSessions{}
	mem := memory.New(st, late, late, memory.WithMetrics(m))
	authAs := func(p internalauth.Principal) func(http.Handler) http.Handler {
		return internalauth.Middleware(rev, cfg.InternalAudience, cfg.Principals, p)
	}
	linkSrv := link.NewServer(link.Handlers{
		Auth: authAs(internalauth.PrincipalConductor), Sessions: late, RPC: link.MemoryRPC(st, mem), Metrics: m,
	})
	maint, err := maintenance.New(ctx, st, linkSrv, m)
	if err != nil {
		return nil, fmt.Errorf("maintenance: %w", err)
	}
	led := ledger.New(st, m, live, ledger.Config{
		MonthlyUSD: cfg.BudgetMonthlyUSD, WarnRatio: cfg.BudgetWarnRatio, MaxTurnCostUSD: cfg.MaxTurnCostUSD,
		Location: cfg.Location,
	})
	svc := sessions.NewService(st, live, linkSrv, mem, attachments.NewResolver(st, live),
		gates{maint, led.Budget()}, led, m, time.Now, sessions.Config{
			Location: cfg.Location, WebFetchDenyDomains: cfg.WebFetchDenyDomains, TurnMax: cfg.TurnMax,
		})
	late.svc.Store(svc)
	bff.OnSessionEnded(svc.WebSessionEnded)

	if err := svc.SweepOnStart(ctx); err != nil {
		return nil, fmt.Errorf("sweep on start: %w", err)
	}
	if err := led.InitGauges(ctx); err != nil {
		return nil, fmt.Errorf("ledger gauges: %w", err)
	}
	if err := reconcile.InitGauges(ctx, st, m); err != nil {
		return nil, fmt.Errorf("reconcile gauges: %w", err)
	}

	c := &core{cfg: cfg, st: st, m: m, live: live, bff: bff, svc: svc,
		jan: janitor.New(st, svc, bff, nil), static: web.NewStatic(cfg.WebDir)}

	pub := http.NewServeMux()
	bff.Routes(pub)
	svc.Routes(pub, bff.RequirePerson)
	mem.Routes(pub, bff.RequirePerson)
	attachments.NewHandler(st).Routes(pub, bff.RequirePerson)
	web.V1Routes(pub, bff.RequirePerson, web.V1Deps{Budget: led.Budget(), Maintenance: maint, Agents: live})
	pub.Handle("/", c.static)
	headers, err := web.Headers(cfg.PublicURL)
	if err != nil {
		return nil, err
	}
	// The guard wraps the whole mux once, so it runs before every
	// RequirePerson (S17); the headers go outside it, so a 403 carries them.
	c.public = headers(auth.UnsafeRequestGuard(cfg.AllowedOrigins)(pub))

	in := http.NewServeMux()
	linkSrv.Routes(in)
	in.Handle("GET /internal/v1/agents/{id}/spec", authAs(internalauth.PrincipalEvals)(specHandler(live, cfg)))
	in.Handle("POST /internal/v1/eval-runs", authAs(internalauth.PrincipalEvals)(ledger.EvalRunsHandler(led, st, cfg.EvalMaxCostUSD)))
	in.Handle("POST /internal/v1/usage-reconciliations", authAs(internalauth.PrincipalReconcile)(reconcile.Handler(st, m)))
	c.internal = in

	mx := http.NewServeMux()
	mx.Handle("GET /metrics", promhttp.HandlerFor(promReg, promhttp.HandlerOpts{Registry: promReg}))
	mx.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok\n") })
	mx.HandleFunc("GET /readyz", c.readyz)
	c.metrics = mx

	c.admin = maint.AdminHandler()
	return c, nil
}

// readyz is ready when the database answers and the catalog holds an agent.
// The registry needs no check: serve does not start without one, and a bad
// reload keeps the one in force.
func (c *core) readyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	var failed []string
	if err := c.st.Ping(ctx); err != nil {
		failed = append(failed, "database")
	}
	ready := false
	for _, a := range c.live.List() {
		if a.Kind == "agent" {
			ready = true
			break
		}
	}
	if !ready {
		failed = append(failed, "catalog")
	}
	if len(failed) > 0 {
		w.WriteHeader(http.StatusServiceUnavailable)
		for _, f := range failed {
			_, _ = fmt.Fprintf(w, "not ready: %s\n", f)
		}
		return
	}
	_, _ = io.WriteString(w, "ready\n")
}

// background starts the catalog and registry watchers and the janitor; they
// stop with ctx. The returned wait blocks until they have.
func (c *core) background(ctx context.Context) (wait func()) {
	var wg sync.WaitGroup
	wg.Go(func() {
		if err := c.live.Watch(ctx, c.cfg.ConfigDir); err != nil {
			slog.Error("agents: the catalog watcher stopped; reloads are off until a restart", "err", err)
		}
	})
	wg.Go(func() {
		if err := auth.WatchRegistry(ctx, c.cfg.RegistryFile, c.bff.SetRegistry); err != nil {
			slog.Error("auth: the registry watcher stopped; reloads are off until a restart", "err", err)
		}
	})
	wg.Go(func() { c.jan.Run(ctx, janitor.Interval) })
	return wg.Wait
}

// serve opens all four listeners first, so a taken port fails before any of
// them serves, then serves until ctx is done and shuts down gracefully.
func (c *core) serve(ctx context.Context) error {
	type endpoint struct {
		name string
		h    http.Handler
		ln   net.Listener
	}
	var eps []endpoint
	closeAll := func() {
		for _, e := range eps {
			_ = e.ln.Close()
		}
	}
	for _, e := range []struct {
		name, addr string
		h          http.Handler
	}{
		{"public", c.cfg.Listen, c.public},
		{"internal", c.cfg.InternalListen, c.internal},
		{"metrics", c.cfg.MetricsListen, c.metrics},
	} {
		ln, err := (&net.ListenConfig{}).Listen(ctx, "tcp", e.addr)
		if err != nil {
			closeAll()
			return fmt.Errorf("listen %s %s: %w", e.name, e.addr, err)
		}
		eps = append(eps, endpoint{e.name, e.h, ln})
	}
	ln, err := maintenance.ListenAdmin(c.cfg.AdminListen)
	if err != nil {
		closeAll()
		return fmt.Errorf("listen admin: %w", err)
	}
	eps = append(eps, endpoint{"admin", c.admin, ln})

	bgCtx, stopBg := context.WithCancel(ctx)
	waitBg := c.background(bgCtx)
	// Requests outlive the signal, so Shutdown lets them finish; base ends
	// after it, which closes the WebSockets (hijacked, so Shutdown does not
	// wait for them).
	base, endBase := context.WithCancel(context.WithoutCancel(ctx))
	defer endBase()
	errs := make(chan error, len(eps))
	servers := make([]*http.Server, 0, len(eps))
	for _, e := range eps {
		srv := &http.Server{Handler: e.h, ReadHeaderTimeout: 10 * time.Second, BaseContext: func(net.Listener) context.Context { return base }}
		servers = append(servers, srv)
		go func() {
			slog.Info("serve: listening", "listener", e.name, "addr", e.ln.Addr().String())
			if err := srv.Serve(e.ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
				errs <- fmt.Errorf("%s: %w", e.name, err)
			}
		}()
	}
	var serveErr error
	select {
	case <-ctx.Done():
		slog.Info("serve: shutting down")
	case serveErr = <-errs:
		slog.Error("serve: a listener failed; shutting down", "err", serveErr)
	}
	stopBg()
	shutCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), shutdownGrace)
	defer cancel()
	for _, srv := range servers {
		_ = srv.Shutdown(shutCtx)
	}
	endBase()
	waitBg()
	return serveErr
}

// specHandler is GET /internal/v1/agents/{id}/spec?tier= (C10): an agent
// compiled for a tier, with the helper model, both from ONE catalog snapshot
// (Task 6 review), and Core's zone and WebFetch deny list. Subagents are
// served too: their golden tasks run through it.
func specHandler(live *agents.Live, cfg config.Config) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, tier := r.PathValue("id"), r.URL.Query().Get("tier")
		cat := live.Load()
		if _, ok := cat.Agent(id); !ok {
			web.WriteError(w, http.StatusNotFound, protocol.CodeNotFound)
			return
		}
		if tier == "" {
			web.WriteError(w, http.StatusBadRequest, protocol.CodeInvalidRequest)
			return
		}
		spec, err := cat.Compile(id, tier)
		if err != nil {
			slog.Info("internal: spec refused", "agent", id, "tier", tier, "err", err)
			web.WriteError(w, http.StatusBadRequest, protocol.CodeInvalidRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(protocol.EvalSpec{
			Agent: spec, HelperModel: cat.Models().HelperModel, Timezone: cfg.Location.String(),
			WebfetchDenyDomains: cfg.WebFetchDenyDomains,
		})
	})
}

// gates checks each gate in order: maintenance, then the budget.
type gates []sessions.Gate

func (g gates) CheckNewTurn(ctx context.Context) *protocol.ErrorInfo {
	for _, gate := range g {
		if info := gate.CheckNewTurn(ctx); info != nil {
			return info
		}
	}
	return nil
}

// lateSessions is the session service before it exists: the link and
// memory are built first and hold this, and newCore stores the service in it
// before anything is served. It is the link's Sessions, memory's TaintSource
// and memory's EventSink.
type lateSessions struct {
	svc atomic.Pointer[sessions.Service]
}

func (l *lateSessions) get() *sessions.Service {
	s := l.svc.Load()
	if s == nil {
		panic("luma-core: the session service was used before newCore set it")
	}
	return s
}

func (l *lateSessions) OnLinkEvent(sessionID, turnID string, ev protocol.LinkEvent) {
	l.get().OnLinkEvent(sessionID, turnID, ev)
}
func (l *lateSessions) OnHostState(hs protocol.HostState)   { l.get().OnHostState(hs) }
func (l *lateSessions) OnConductorLost(sessionIDs []string) { l.get().OnConductorLost(sessionIDs) }
func (l *lateSessions) RunningTurn(sessionID string) (string, bool) {
	return l.get().RunningTurn(sessionID)
}
func (l *lateSessions) EndedTurn(sessionID, turnID string) bool {
	return l.get().EndedTurn(sessionID, turnID)
}
func (l *lateSessions) Barrier(ctx context.Context) error { return l.get().Barrier(ctx) }
func (l *lateSessions) Tainted(ctx context.Context, sessionID string) (bool, error) {
	return l.get().Tainted(ctx, sessionID)
}
func (l *lateSessions) Taint(ctx context.Context, sessionID string) error {
	return l.get().Taint(ctx, sessionID)
}
func (l *lateSessions) Emit(ctx context.Context, sessionID, typ string, payload any) (int64, error) {
	return l.get().Sink().Emit(ctx, sessionID, typ, payload)
}

var (
	_ link.Sessions       = (*lateSessions)(nil)
	_ memory.TaintSource  = (*lateSessions)(nil)
	_ sessions.EventSink  = (*lateSessions)(nil)
	_ maintenance.Fleet   = (*link.Server)(nil)
	_ sessions.Conductor  = (*link.Server)(nil)
	_ sessions.Gate       = gates(nil)
	_ janitor.Store       = (*store.Store)(nil)
	_ janitor.Trees       = (*sessions.Service)(nil)
	_ janitor.WebSessions = (*auth.BFF)(nil)
	_ link.Sessions       = (*sessions.Service)(nil)
	_ http.Handler        = (*web.Static)(nil)
)
