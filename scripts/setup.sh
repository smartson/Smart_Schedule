#!/usr/bin/env bash
# Local setup for macOS and Linux: checks Node 22, installs packages, seeds demo data, runs tests.
set -euo pipefail
cd "$(dirname "$0")/.."

need_major=22
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install Node ${need_major} LTS from https://nodejs.org (or run: nvm install ${need_major})." >&2
  exit 1
fi
major=$(node -p 'process.versions.node.split(".")[0]')
minor=$(node -p 'process.versions.node.split(".")[1]')
if [ "$major" -lt "$need_major" ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 13 ]; }; then
  echo "Node $(node -v) found; this app needs Node 22.13 or later (it uses the built-in SQLite driver)." >&2
  echo "With nvm: nvm install ${need_major} && nvm use ${need_major}" >&2
  exit 1
fi

echo "› Installing packages"
npm ci --no-audit --no-fund || npm install --no-audit --no-fund

echo "› Seeding the synthetic demo database (about 20 seconds)"
npm run --silent reset
npm run --silent seed

echo "› Running the tests"
npm test --silent

echo
echo "Done. Start the app with:  npm run dev"
echo "Then open http://localhost:5173 and pick a demo user."
