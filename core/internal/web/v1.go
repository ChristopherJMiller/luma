package web

import (
	"context"
	"net/http"
	"time"

	"github.com/ChristopherJMiller/luma/core/internal/agents"
	"github.com/ChristopherJMiller/luma/core/internal/auth"
	"github.com/ChristopherJMiller/luma/core/internal/protocol"
)

// V1Deps is what /v1/me and /v1/agents read.
type V1Deps struct {
	Budget interface {
		Status(ctx context.Context, now time.Time) protocol.BudgetStatus
	}
	Maintenance interface{ Enabled() bool }
	Agents      *agents.Live
	Clock       func() time.Time
}

// V1Routes registers GET /v1/me, GET /v1/agents and GET /v1/agents/{id},
// each behind requirePerson (S1).
func V1Routes(mux *http.ServeMux, requirePerson func(http.Handler) http.Handler, d V1Deps) {
	if d.Clock == nil {
		d.Clock = time.Now
	}
	mux.Handle("GET /v1/me", requirePerson(http.HandlerFunc(d.me)))
	mux.Handle("GET /v1/agents", requirePerson(http.HandlerFunc(d.list)))
	mux.Handle("GET /v1/agents/{id}", requirePerson(http.HandlerFunc(d.one)))
}

func (d V1Deps) me(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.PersonFrom(r.Context())
	if !ok {
		http.Error(w, "unauthenticated", http.StatusUnauthorized) // not behind RequirePerson: refuse as auth would (S41)
		return
	}
	writeJSON(w, http.StatusOK, protocol.Me{
		Person:      protocol.MePerson{ID: p.ID, DisplayName: p.DisplayName, Tier: p.Tier},
		Budget:      d.Budget.Status(r.Context(), d.Clock()),
		Maintenance: d.Maintenance.Enabled(),
	})
}

func (d V1Deps) list(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.PersonFrom(r.Context())
	if !ok {
		http.Error(w, "unauthenticated", http.StatusUnauthorized) // not behind RequirePerson: refuse as auth would (S41)
		return
	}
	out := protocol.AgentList{Agents: []protocol.AgentSummary{}}
	for _, a := range d.Agents.List() {
		if s, ok := Summary(a, p.Tier); ok {
			out.Agents = append(out.Agents, s)
		}
	}
	writeJSON(w, http.StatusOK, out) // List is sorted by id
}

func (d V1Deps) one(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.PersonFrom(r.Context())
	if !ok {
		http.Error(w, "unauthenticated", http.StatusUnauthorized) // not behind RequirePerson: refuse as auth would (S41)
		return
	}
	a, found := d.Agents.Agent(r.PathValue("id"))
	s, ok := Summary(a, p.Tier)
	if !found || !ok {
		WriteError(w, http.StatusNotFound, protocol.CodeNotFound)
		return
	}
	writeJSON(w, http.StatusOK, s)
}

// Summary is an agent as a person of personTier sees it (C1), and whether
// they see it at all: only kind agent, only if its audience admits them, and
// deep only for an admin. The default tier is the first one left, so an
// agent whose list starts with deep defaults a family member to the next.
// AGENT.md has no display name, so the name is the id.
func Summary(a agents.AgentFile, personTier string) (protocol.AgentSummary, bool) {
	if a.Kind != "agent" || !a.Admits(personTier) {
		return protocol.AgentSummary{}, false
	}
	tiers := []string{}
	for _, t := range a.Tiers {
		if t == "deep" && personTier != "admin" {
			continue
		}
		tiers = append(tiers, t)
	}
	if len(tiers) == 0 {
		return protocol.AgentSummary{}, false
	}
	return protocol.AgentSummary{ID: a.Name, Name: a.Name, Description: a.Description, Tiers: tiers, DefaultTier: tiers[0]}, true
}
