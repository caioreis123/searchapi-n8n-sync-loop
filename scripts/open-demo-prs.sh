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
TARGET_OPEN_PRS="${TARGET_OPEN_PRS:-20}"

ENGINES=(
  airbnb
  tripadvisor
  github_search
  google_scholar
  google_books
  google_play_store
  google_events
  google_lens
  google_videos
  google_autocomplete
  bing_images
  bing_videos
  amazon_product
  amazon_offers
  amazon_bestsellers
  amazon_deals
  aliexpress_search
  walmart_product
  ebay_product
  yahoo
)

count_open_prs() {
  gh pr list --repo "$FORK_REPO" --state open --limit 100 --json number --jq 'length'
}

FAILED_ENGINES=()

for engine in "${ENGINES[@]}"; do
  open_pr_count="$(count_open_prs)"
  if [ "$open_pr_count" -ge "$TARGET_OPEN_PRS" ]; then
    echo "=== Reached target open PR count (${open_pr_count} >= ${TARGET_OPEN_PRS}); stopping. ==="
    break
  fi

  if gh pr list --repo "$FORK_REPO" --state open --limit 100 --json headRefName --jq '.[].headRefName' | grep -q "^loop/sync-${engine}-[0-9]"; then
    echo "=== Skipping ${engine} (open PR already exists) ==="
    continue
  fi

  echo "=== Syncing engine: ${engine} (open PRs: ${open_pr_count}/${TARGET_OPEN_PRS}) ==="
  git -C "$TARGET_REPO_PATH" checkout main
  git -C "$TARGET_REPO_PATH" pull --ff-only origin main
  git -C "$TARGET_REPO_PATH" reset --hard HEAD
  git -C "$TARGET_REPO_PATH" clean -fd

  OFFLINE_FLAG=()
  if [ -f "${REPO_ROOT}/.cache/openapi/${engine}.yaml" ]; then
    OFFLINE_FLAG+=(--offline)
  fi

  if ! LOOP_ENABLED=true FORK_REPO="$FORK_REPO" TARGET_REPO_PATH="$TARGET_REPO_PATH" \
    npm run run -- --engine "$engine" ${OFFLINE_FLAG[@]+"${OFFLINE_FLAG[@]}"}; then
    echo "Warning: sync failed for engine ${engine}; continuing." >&2
    FAILED_ENGINES+=("$engine")
  fi
done

git -C "$TARGET_REPO_PATH" checkout main
git -C "$TARGET_REPO_PATH" reset --hard HEAD
git -C "$TARGET_REPO_PATH" clean -fd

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
