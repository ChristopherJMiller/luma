package main

import (
	"strings"
	"testing"
)

// TestGatewayTokenCheck: `luma-core gateway-token-check` is the gateway
// Deployment's token-guard initContainer (Task 26b). Equal or missing route
// bearers stop the pod, and no output ever carries a token.
func TestGatewayTokenCheck(t *testing.T) {
	const (
		interactive = "1f0c2a9d7b4e6f8a0c1d3e5f7a9b0c2d4e6f8a1b3c5d7e9f0a2b4c6d8e0f1a2b"
		ci          = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d"
		msg         = "GATEWAY_TOKEN_INTERACTIVE and GATEWAY_TOKEN_CI must both be set and differ"
	)
	for _, tc := range []struct {
		name        string
		interactive string
		ci          string
		want        int
	}{
		{"distinct", interactive, ci, 0},
		{"equal", interactive, interactive, 1},
		{"interactive empty", "", ci, 1},
		{"ci empty", interactive, "", 1},
		{"both empty", "", "", 1},
		{"interactive blank", "  \t", ci, 1},
		{"equal but for surrounding space", interactive, " " + interactive + "\n", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := map[string]string{"GATEWAY_TOKEN_INTERACTIVE": tc.interactive, "GATEWAY_TOKEN_CI": tc.ci}
			got, stdout, stderr := runCmd(func(k string) string { return env[k] }, "gateway-token-check")
			if got != tc.want {
				t.Fatalf("exit %d, want %d (stderr %q)", got, tc.want, stderr)
			}
			for _, v := range []string{interactive, ci} {
				if strings.Contains(stdout+stderr, v) {
					t.Errorf("output carries a token: %q", stdout+stderr)
				}
			}
			if tc.want == 1 && !strings.Contains(stderr, msg) {
				t.Errorf("stderr = %q, want %q", stderr, msg)
			}
			if tc.want == 0 && stdout+stderr != "" {
				t.Errorf("output %q on success, want nothing", stdout+stderr)
			}
		})
	}

	// It takes no arguments: a usage error, exit 2.
	env := func(k string) string {
		return map[string]string{"GATEWAY_TOKEN_INTERACTIVE": interactive, "GATEWAY_TOKEN_CI": ci}[k]
	}
	got, _, stderr := runCmd(env, "gateway-token-check", "extra")
	if got != 2 {
		t.Errorf("with an argument: exit %d, want 2", got)
	}
	if !strings.Contains(stderr, "gateway-token-check") {
		t.Errorf("usage error = %q, want it to name gateway-token-check", stderr)
	}
}
