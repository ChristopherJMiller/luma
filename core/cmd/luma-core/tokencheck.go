package main

import (
	"crypto/subtle"
	"fmt"
	"io"
	"strings"
)

// tokenCheckMessage is the token guard's one line on failure. It names the
// variables, never their values.
const tokenCheckMessage = "GATEWAY_TOKEN_INTERACTIVE and GATEWAY_TOKEN_CI must both be set and differ"

// runGatewayTokenCheck is `luma-core gateway-token-check`: the gateway
// Deployment's initContainer token-guard (Task 26b). The gateway serves both
// routes, each with its own bearer; equal bearers would let either route's
// token open the other's workspace, and the chart cannot compare Secret
// values at render time, so the pod refuses to start instead. Values are
// compared after trimming surrounding space, so two that differ only there
// also fail. Nothing it prints carries a value. It takes no arguments.
func runGatewayTokenCheck(args []string, env func(string) string, stderr io.Writer) int {
	if len(args) > 0 {
		fmt.Fprintf(stderr, "%sluma-core: gateway-token-check takes no arguments\n", usage)
		return 2
	}
	interactive := strings.TrimSpace(env("GATEWAY_TOKEN_INTERACTIVE"))
	ci := strings.TrimSpace(env("GATEWAY_TOKEN_CI"))
	if interactive == "" || ci == "" || subtle.ConstantTimeCompare([]byte(interactive), []byte(ci)) == 1 {
		fmt.Fprintln(stderr, tokenCheckMessage)
		return 1
	}
	return 0
}
