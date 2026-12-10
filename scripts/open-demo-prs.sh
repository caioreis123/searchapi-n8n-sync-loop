#!/usr/bin/env bash
set -euo pipefail

if [ -z "${OPENROUTER_API_KEY:-}" ]; then
  echo "Error: OPENROUTER_API_KEY environment variable is required and must be non-empty." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

FORK_REPO="${FORK_REPO:-caioreis123/n8n-nodes-searchapi}"
TARGET_REPO_PATH="${TARGET_REPO_PATH:-/Users/caio.reis/caito/n8n-nodes-searchapi}"

ENGINES=(
  google_ai_mode
  google_finance
  google_trends
  google_patents
  amazon_search
  walmart_search
  ebay_search
  airbnb
  tripadvisor
  apple_app_store
)

FAILED_ENGINES=()

for engine in "${ENGINES[@]}"; do
  echo "=== Syncing engine: ${engine} ==="
  git -C "$TARGET_REPO_PATH" checkout main
  git -C "$TARGET_REPO_PATH" pull --ff-only origin main

  OFFLINE_FLAG=()
  if [ -f "${REPO_ROOT}/.cache/openapi/${engine}.yaml" ]; then
    OFFLINE_FLAG+=(--offline)
  fi

  if ! LOOP_ENABLED=true FORK_REPO="$FORK_REPO" TARGET_REPO_PATH="$TARGET_REPO_PATH" \
    npm run run -- --engine "$engine" "${OFFLINE_FLAG[@]}"; then
    echo "Warning: sync failed for engine ${engine}; continuing." >&2
    FAILED_ENGINES+=("$engine")
  fi
done

git -C "$TARGET_REPO_PATH" checkout main

echo "=== Cost History ==="
if [ -f "${REPO_ROOT}/metrics/COST-HISTORY.md" ]; then
  cat "${REPO_ROOT}/metrics/COST-HISTORY.md"
else
  echo "No metrics/COST-HISTORY.md found."
fi

echo "=== Open PRs on ${FORK_REPO} ==="
gh pr list --repo "$FORK_REPO" --state open

if [ ${#FAILED_ENGINES[@]} -gt 0 ]; then
  echo "Failed engines (${#FAILED_ENGINES[@]}): ${FAILED_ENGINES[*]}" >&2
  exit 1
fi
