#!/usr/bin/env bash
# Runs every unit check (scripts/e2e/u<N>-*.ts) in unit order; exits non-zero if any fails.
set -uo pipefail
cd "$(dirname "$0")/../.."
status=0
for check in $(ls scripts/e2e/u[0-9]*.ts | sort -V); do
  echo "== $check"
  node_modules/.bin/tsx "$check" || status=1
done
exit $status
