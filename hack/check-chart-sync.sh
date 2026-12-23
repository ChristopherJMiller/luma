#!/usr/bin/env bash
# check-chart-sync: the chart's copies of agents/ and of the canonical gateway
# config equal the originals, byte for byte (Tasks 26a, 26b). Helm reads files
# only from inside the chart, so the chart carries copies:
#   agents/<id>/AGENT.md            -> charts/luma/files/agents/<id>.agent.md
#   agents/models.yaml              -> charts/luma/files/models.yaml
#   agents/<id>/evals/*.yaml        -> charts/luma/files/evals/*.yaml (flat)
#   test/gateway/agentgateway.yaml  -> charts/luma/files/agentgateway.yaml (S8)
# Fails on a copy that differs, a missing copy, or a copy with no original.
# Fix with: hack/check-chart-sync.sh --write
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

files=charts/luma/files
write=false
[[ ${1:-} == --write ]] && write=true

problems=0
report() {
	echo "check-chart-sync: $*" >&2
	problems=$((problems + 1))
}

declare -A want=() # copy -> original
for md in agents/*/AGENT.md; do
	id=$(basename "$(dirname "$md")")
	want[$files/agents/$id.agent.md]=$md
done
want[$files/models.yaml]=agents/models.yaml
want[$files/agentgateway.yaml]=test/gateway/agentgateway.yaml
for ev in agents/*/evals/*.yaml; do
	[[ -f $ev ]] || continue
	copy=$files/evals/$(basename "$ev")
	if [[ -n ${want[$copy]:-} ]]; then
		report "two evals are named $(basename "$ev"): ${want[$copy]} and $ev"
	fi
	want[$copy]=$ev
done

for copy in "${!want[@]}"; do
	orig=${want[$copy]}
	if $write; then
		mkdir -p "$(dirname "$copy")"
		cp "$orig" "$copy"
	elif [[ ! -f $copy ]]; then
		report "$copy is missing (a copy of $orig)"
	elif ! cmp -s "$orig" "$copy"; then
		report "$copy differs from $orig"
	fi
done

shopt -s nullglob
for copy in "$files"/agents/* "$files"/evals/*; do
	if [[ -z ${want[$copy]:-} ]]; then
		if $write; then
			rm -f "$copy"
		else
			report "$copy has no original under agents/"
		fi
	fi
done

if ((problems > 0)); then
	echo "check-chart-sync: $problems problem(s); hack/check-chart-sync.sh --write copies the originals into the chart" >&2
	exit 1
fi
$write && echo "check-chart-sync: wrote ${#want[@]} files" || echo "check-chart-sync: ok (${#want[@]} files)"
