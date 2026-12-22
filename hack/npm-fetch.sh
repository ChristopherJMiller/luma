#!/usr/bin/env bash
# npm-fetch.sh NAME@VERSION sha512-<base64> DEST
#
# Fetches one npm package's tarball, refuses it unless its sha512 is the one
# given (an SRI string, as pnpm-lock.yaml records it), and unpacks it into
# DEST: the tarball's package/ becomes DEST. Nothing is installed and no
# script runs. The Dockerfile uses it for the two npm packages it fetches
# outside `pnpm install --frozen-lockfile`: pnpm itself, and the CLI's
# platform package for the target architecture.
set -euo pipefail

if [[ $# -ne 3 || $2 != sha512-* ]]; then
	echo "usage: npm-fetch.sh NAME@VERSION sha512-<base64> DEST" >&2
	exit 2
fi
spec=$1 want=$2 dest=$3
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

(cd "$work" && npm pack --json --ignore-scripts "$spec" >pack.json)
tgz=$work/$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[0].filename' "$work/pack.json")
got=sha512-$(node -p 'require("node:crypto").createHash("sha512").update(require("node:fs").readFileSync(process.argv[1])).digest("base64")' "$tgz")
if [[ $got != "$want" ]]; then
	echo "npm-fetch: $spec is $got, want $want" >&2
	exit 1
fi
mkdir -p "$dest"
tar -xzf "$tgz" -C "$dest" --strip-components=1 --no-same-owner
