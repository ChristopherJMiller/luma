#!/usr/bin/env bash
# check-versions: the toolchain minors and the agent pins must agree.
# Run inside the flake's shell (`nix develop -c make check-versions`); the
# shell's `go` and `node` ARE the flake's versions. Fails unless:
#   1. every go.mod's `go` directive (the root's, and hack/smokescreen's) has
#      the flake's Go minor;
#   2. the Dockerfile's `golang:` and `node:` base images have the flake's
#      Go and Node minors, its Go patch is no older than the flake's
#      (GO-2026-6809, S25), every FROM that is not an earlier stage is pinned
#      by digest, and its PNPM_VERSION is the packageManager pnpm (skipped
#      while there is no Dockerfile);
#   3. the Agent SDK is 0.3.N and the Claude Code CLI 2.1.N, with the same N
#      (skipped while there is no conductor/package.json);
#   4. pnpm-lock.yaml resolves exactly those pins: every
#      @anthropic-ai/claude-code* package (the CLI and its platform binaries)
#      at the direct CLI pin, and every @anthropic-ai/claude-agent-sdk*
#      package (the SDK and its optional platform packages, each of which
#      bundles a CLI binary) at the SDK pin, so no second CLI version can
#      ride in (S19);
#   5. Go's agents.SubagentTool equals SUBAGENT_TOOL in
#      conductor/src/spike-results.ts (S19);
#   6. web/package.json pins @assistant-ui/react exactly at 0.15.29, and
#      pnpm-lock.yaml resolves no other version of it (S19): the shadcn
#      registry asks for newer ones, and its components were adapted to
#      this one (skipped while there is no web/package.json);
#   7. the chart's gateway.image is the Makefile's AGENTGATEWAY_IMAGE, the
#      image Spike G tests: the same repository, tag and digest (S19).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

problems=0
report() {
	echo "check-versions: $*" >&2
	problems=$((problems + 1))
}

# minor <version>: "1.26.8" -> "1.26"
minor() { sed -E 's/^v?([0-9]+\.[0-9]+).*/\1/' <<<"$1"; }

flake_go=$(minor "$(go env GOVERSION | sed 's/^go//')")
flake_node=$(minor "$(node --version)")

# 1. go.mod, tracked, anywhere in the tree
mapfile -t gomods < <(git ls-files -- go.mod ':(glob)**/go.mod')
for gomod in "${gomods[@]}"; do
	[[ -f $gomod ]] || continue
	mod_go=$(awk '$1 == "go" { print $2; exit }' "$gomod")
	if [[ -z $mod_go ]]; then
		report "$gomod has no go directive"
	elif [[ $(minor "$mod_go") != "$flake_go" ]]; then
		report "$gomod says go $mod_go but the flake's Go is $flake_go"
	fi
done

# 1b. pnpm: the flake's pnpm must be the package.json packageManager version
# (.npmrc turns pnpm's self-download off, so a mismatch would go unnoticed).
pm=$(jq -r '.packageManager // empty' package.json)
if [[ $pm != "pnpm@$(pnpm --version)" ]]; then
	report "package.json packageManager is '$pm' but the flake's pnpm is $(pnpm --version)"
fi

# 2. Dockerfile(s), tracked, anywhere in the tree
mapfile -t dockerfiles < <(git ls-files -- ':(glob)**/Dockerfile*')
for df in "${dockerfiles[@]}"; do
	[[ -f $df ]] || continue
	while read -r image; do
		tag=${image#*:}
		case $image in
		golang:*) want=$flake_go name=Go ;;
		node:*) want=$flake_node name=Node ;;
		esac
		if [[ $(minor "$tag") != "$want" ]]; then
			report "$df uses $image but the flake's $name is $want"
		fi
		# A minor compare cannot see a Go patch below the flake's.
		if [[ $image == golang:* ]]; then
			flake_go_full=$(go env GOVERSION | sed 's/^go//')
			if [[ $(printf '%s\n%s\n' "$flake_go_full" "${tag%%-*}" | sort -V | head -n 1) != "$flake_go_full" ]]; then
				report "$df uses $image, older than the flake's Go $flake_go_full"
			fi
		fi
	done < <(grep -Eio '(^|[[:space:]])(golang|node):[0-9][^[:space:]@]*' "$df" | tr -d ' \t' | sort -u)

	# Every base image by digest (hard rule 4); a stage name needs none.
	stages=" "
	while read -r -a words; do
		((${#words[@]} >= 2)) && [[ ${words[0],,} == from ]] || continue
		from_image=""
		for ((i = 1; i < ${#words[@]}; i++)); do
			[[ ${words[i]} == --* ]] && continue
			from_image=${words[i]}
			break
		done
		if [[ ${words[-2],,} == as ]]; then
			stage=${words[-1]}
		else
			stage=""
		fi
		if [[ $stages != *" $from_image "* && $from_image != *@sha256:* ]]; then
			report "$df: FROM $from_image is not pinned by digest"
		fi
		[[ -n $stage ]] && stages+="$stage "
	done <"$df"

	# The Dockerfile fetches pnpm itself; it must be the workspace's.
	if grep -q 'PNPM_VERSION' "$df"; then
		df_pnpm=$(sed -nE 's/^ARG PNPM_VERSION=([^[:space:]]+).*/\1/p' "$df")
		if [[ "pnpm@$df_pnpm" != "$pm" ]]; then
			report "$df fetches pnpm '$df_pnpm' but package.json packageManager is '$pm'"
		fi
	fi
done

# 3. SDK and CLI pins
pkg=conductor/package.json
if [[ -f $pkg ]]; then
	sdk=$(jq -r '[.dependencies, .devDependencies] | map(select(. != null) | .["@anthropic-ai/claude-agent-sdk"]) | map(select(. != null)) | first // empty' "$pkg")
	cli=$(jq -r '[.dependencies, .devDependencies] | map(select(. != null) | .["@anthropic-ai/claude-code"]) | map(select(. != null)) | first // empty' "$pkg")
	if [[ ! $sdk =~ ^0\.3\.([0-9]+)$ ]]; then
		report "$pkg: @anthropic-ai/claude-agent-sdk must be pinned exactly as 0.3.N (got '${sdk}')"
	else
		sdk_n=${BASH_REMATCH[1]}
		if [[ ! $cli =~ ^2\.1\.([0-9]+)$ ]]; then
			report "$pkg: @anthropic-ai/claude-code must be pinned exactly as 2.1.N (got '${cli}')"
		elif [[ ${BASH_REMATCH[1]} != "$sdk_n" ]]; then
			report "$pkg: SDK 0.3.$sdk_n and CLI $cli must share the same N"
		fi
	fi

	# 4. The lockfile. `packages` keys are "<name>@<version>"; importer
	# versions may carry a "(peer…)" suffix, which is not part of the version.
	lock=pnpm-lock.yaml
	locked=$(yq '.importers.conductor.dependencies["@anthropic-ai/claude-code"].version // ""' "$lock")
	if [[ $locked != "$cli" ]]; then
		report "$lock: conductor resolves @anthropic-ai/claude-code '$locked', but $pkg pins '$cli'"
	fi
	locked=$(yq '.importers.conductor.dependencies["@anthropic-ai/claude-agent-sdk"].version // ""' "$lock")
	if [[ ${locked%%(*} != "$sdk" ]]; then
		report "$lock: conductor resolves @anthropic-ai/claude-agent-sdk '${locked%%(*}', but $pkg pins '$sdk'"
	fi
	found_cli=0
	while read -r key; do
		name=${key%@*} version=${key##*@}
		case $name in
		@anthropic-ai/claude-code | @anthropic-ai/claude-code-*) want=$cli found_cli=$((found_cli + 1)) ;;
		@anthropic-ai/claude-agent-sdk | @anthropic-ai/claude-agent-sdk-*) want=$sdk ;;
		*) continue ;;
		esac
		if [[ $version != "$want" ]]; then
			report "$lock: $name resolves to $version, not the pinned $want"
		fi
	done < <(yq '.packages | keys | .[]' "$lock")
	if ((found_cli == 0)); then
		report "$lock: no @anthropic-ai/claude-code package is locked"
	fi
fi

# 5. The subagent tool name: Go's agents.SubagentTool and the conductor's
# SUBAGENT_TOOL spike constant must be the same string (S19).
go_tool_file=core/internal/agents/compile.go
ts_tool_file=conductor/src/spike-results.ts
if [[ -f $go_tool_file && -f $ts_tool_file ]]; then
	go_tool=$(sed -nE 's/^const SubagentTool = "([^"]*)".*/\1/p' "$go_tool_file")
	ts_tool=$(sed -nE "s/^export const SUBAGENT_TOOL[^=]*= '([^']*)'.*/\1/p" "$ts_tool_file")
	if [[ -z $go_tool || -z $ts_tool ]]; then
		report "cannot read SubagentTool ('$go_tool') or SUBAGENT_TOOL ('$ts_tool')"
	elif [[ $go_tool != "$ts_tool" ]]; then
		report "$go_tool_file SubagentTool '$go_tool' differs from $ts_tool_file SUBAGENT_TOOL '$ts_tool'"
	fi
fi

# 6. assistant-ui: one version, the plan's (S19).
web_pkg=web/package.json
want_aui=0.15.29
if [[ -f $web_pkg ]]; then
	pinned=$(jq -r '.dependencies["@assistant-ui/react"] // empty' "$web_pkg")
	if [[ $pinned != "$want_aui" ]]; then
		report "$web_pkg: @assistant-ui/react must be pinned exactly as $want_aui (got '$pinned')"
	fi
	found_aui=0
	while read -r key; do
		[[ ${key%@*} == @assistant-ui/react ]] || continue
		found_aui=$((found_aui + 1))
		if [[ ${key##*@} != "$want_aui" ]]; then
			report "pnpm-lock.yaml: @assistant-ui/react resolves to ${key##*@}, not $want_aui"
		fi
	done < <(yq '.packages | keys | .[]' pnpm-lock.yaml)
	if ((found_aui == 0)); then
		report "pnpm-lock.yaml: no @assistant-ui/react package is locked"
	fi
fi

# 7. The chart's agentgateway image is the one Spike G tests.
make_gw=$(sed -n 's/^AGENTGATEWAY_IMAGE ?= *//p' Makefile)
if [[ ! $make_gw =~ ^([^:@]+):([^@]+)@(sha256:[0-9a-f]{64})$ ]]; then
	report "Makefile: AGENTGATEWAY_IMAGE '$make_gw' is not repository:tag@sha256:<digest>"
else
	chart_gw=$(yq '.gateway.image.repository + ":" + .gateway.image.tag + "@" + .gateway.image.digest' charts/luma/values.yaml)
	if [[ $chart_gw != "$make_gw" ]]; then
		report "charts/luma/values.yaml: gateway.image is $chart_gw, the Makefile's AGENTGATEWAY_IMAGE (Spike G's) is $make_gw"
	fi
fi

if ((problems > 0)); then
	echo "check-versions: $problems problem(s)" >&2
	exit 1
fi
echo "check-versions: ok (go $flake_go, node $flake_node)"
