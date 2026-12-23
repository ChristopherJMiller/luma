#!/usr/bin/env bash
# check-release-images.sh CHART_TGZ VERSION CORE_DIGEST CONDUCTOR_DIGEST SMOKESCREEN_DIGEST
#
# CI's release job (Task 29): the packaged chart runs exactly the images
# publish pushed for this tag, by tag and digest, everywhere it names one.
# It renders the chart twice, with the required values only and with every
# optional part that carries an image (the evals CronJobs, the gate Job,
# the usage reconcile CronJob), and fails unless:
#   - every luma image the renders name is one of the three pins, and
#   - each pin appears.
set -euo pipefail

if [[ $# -ne 5 ]]; then
  echo "usage: $0 CHART_TGZ VERSION CORE_DIGEST CONDUCTOR_DIGEST SMOKESCREEN_DIGEST" >&2
  exit 2
fi
chart=$1 version=$2
root=$(cd "$(dirname "$0")/.." && pwd)
registry=ghcr.io/christopherjmiller
declare -A want=(
  [core]="${registry}/luma-core:${version}@$3"
  [conductor]="${registry}/luma-conductor:${version}@$4"
  [smokescreen]="${registry}/luma-smokescreen:${version}@$5"
)

minimal=("$root/charts/luma/ci/minimal-values.yaml")
full=("${minimal[@]}" --set evals.enabled=true
  --set-string 'evals.nightlySchedule=0 3 * * *' --set-string 'evals.weeklySchedule=0 4 * * 1'
  --set evals.gateJob.render=true
  --set usageReconcile.enabled=true --set-string 'usageReconcile.schedule=15 8 * * *'
  --set usageReconcile.keys.luma-all=luma-gateway)

rendered=$(helm template luma "$chart" -f "${minimal[@]}")
rendered+=$'\n'$(helm template luma "$chart" -f "${full[@]}" \
  --show-only templates/evals.yaml --show-only templates/evals-gate-job.yaml --show-only templates/usage-reconcile.yaml)

# Image references, unquoted or quoted, of Luma's own images.
images=$(grep -oE "image: \"?${registry}/luma-[a-z]+[^\" ]*" <<<"$rendered" | sed -E 's/^image: "?//' | sort | uniq -c)
fail=0
while read -r n ref; do
  case "$ref" in
    "${want[core]}" | "${want[conductor]}" | "${want[smokescreen]}") echo "ok: $ref ($n)" ;;
    *) echo "::error::the packaged chart runs ${ref}, which is not a published pin" >&2; fail=1 ;;
  esac
done <<<"$images"
for k in core conductor smokescreen; do
  if ! grep -qF "${want[$k]}" <<<"$images"; then
    echo "::error::the packaged chart never runs ${want[$k]}" >&2
    fail=1
  fi
done
exit "$fail"
