#!/usr/bin/env bash
# One-shot creation of the 15 MVP issues — already run on 2026-12-03.
# See docs/implementation/mvp-github-issues.md for issue numbers.
# Re-run only on a fresh repo (will duplicate titles).
set -euo pipefail
echo "Issues are tracked in docs/implementation/mvp-github-issues.md"
echo "To (re)create, use the bash blocks from the agent run or extend this script with gh issue create."
exit 1