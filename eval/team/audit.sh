#!/bin/sh
# Run from the repository root after pnpm check, with localhost listeners allowed.
set -eu
git rev-parse --short HEAD
node --version
node eval/team/run.ts
node eval/team/scale.ts
scratch=$(mktemp -d "${TMPDIR:-/tmp}/memlet-audit.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
export npm_config_cache="$scratch/cache"
npm pack --silent --offline --ignore-scripts --pack-destination "$scratch"
printf '{"private":true,"type":"module"}\n' > "$scratch/package.json"
npm install --prefix "$scratch" --offline --ignore-scripts --no-fund --no-audit "$scratch"/memlet-*.tgz
cp eval/team/package-audit.ts "$scratch/"
(cd "$scratch" && node package-audit.ts)
node eval/team/workflow-example.ts
