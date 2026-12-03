#!/usr/bin/env bash
# Creates milestone "MVP implementation" and area:* labels on Pretorya/Epsylon.
#
# Requires a PAT or gh session as a user with admin/write on the repo (e.g. repo owner).
# GitHub App / Cursor integration tokens return 403 here — they can open issues only.
#
# On your machine:
#   gh auth login
#   gh auth status   # must show your user (Pretorya), not "cursor"
#   bash .github/scripts/create-mvp-github-metadata.sh
set -euo pipefail
REPO="${REPO:-Pretorya/Epsylon}"

fail() {
  echo "error: $*" >&2
  exit 1
}

if ! gh auth status -h github.com >/dev/null 2>&1; then
  fail "Not logged in. Run: gh auth login"
fi

ACTIVE_USER=$(gh api user -q .login 2>/dev/null || true)
if [[ "$ACTIVE_USER" == "cursor[bot]" ]] || [[ "$ACTIVE_USER" == "cursor" ]]; then
  echo "warning: gh is using the Cursor/GitHub App account ($ACTIVE_USER)." >&2
  echo "         Labels and milestones need the repo owner. Run \`gh auth login\` as Pretorya." >&2
fi

create_milestone() {
  if gh api "repos/${REPO}/milestones" --jq '.[].title' 2>/dev/null | grep -qx 'MVP implementation'; then
    echo "milestone: MVP implementation (already exists)"
    return 0
  fi
  if gh api "repos/${REPO}/milestones" -X POST \
    -f title='MVP implementation' \
    -f description='init → plan → check → deploy per docs/adr/README.md' \
    -f state='open'; then
    echo "milestone: MVP implementation (created)"
    return 0
  fi
  return 1
}

create_label() {
  local name=$1 color=$2 desc=$3
  if gh label list --repo "$REPO" --limit 200 | awk -F'\t' '{print $1}' | grep -qx "$name"; then
    echo "label: $name (already exists)"
    return 0
  fi
  if ! gh label create "$name" --repo "$REPO" --color "$color" --description "$desc"; then
  fail "Could not create label $name (403 = wrong gh account; see mvp-github-issues.md)"
  fi
  echo "label: $name (created)"
}

manual_fallback() {
  echo >&2
  echo "=== Manual fallback (GitHub UI) ===" >&2
  echo "1. https://github.com/Pretorya/Epsylon/milestones → New: \"MVP implementation\"" >&2
  echo "2. https://github.com/Pretorya/Epsylon/labels → New label for each:" >&2
  echo "   area:foundation #1d76db | area:init #0e8a16 | area:plan #fbca04" >&2
  echo "   area:check #d93f0b | area:deploy #5319e7 | type:spike #c5def5" >&2
  echo "3. Run: bash .github/scripts/assign-mvp-issue-labels.sh" >&2
}

if ! create_milestone; then
  manual_fallback
  fail "Could not create milestone — use owner token or manual UI"
fi

create_label 'area:foundation' '1d76db' 'Layout, JSON envelope, schema'
create_label 'area:init' '0e8a16' 'Detectors + init'
create_label 'area:plan' 'fbca04' 'Generators + plan'
create_label 'area:check' 'd93f0b' 'Rules + check'
create_label 'area:deploy' '5319e7' 'Coolify + deploy'
create_label 'type:spike' 'c5def5' 'API research before deploy'

echo "Done. Run: bash .github/scripts/assign-mvp-issue-labels.sh"