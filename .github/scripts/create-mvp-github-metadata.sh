#!/usr/bin/env bash
# Run locally with a token that has admin/issue permissions on the repo.
set -euo pipefail
REPO="${REPO:-Pretorya/Epsylon}"

gh api "repos/${REPO}/milestones" -X POST \
  -f title='MVP implementation' \
  -f description='init → plan → check → deploy per docs/adr/README.md' \
  -f state='open' || true

create_label() {
  gh label create "$1" --repo "$REPO" --color "$2" --description "$3" 2>/dev/null || true
}

create_label 'area:foundation' '1d76db' 'Layout, JSON envelope, schema'
create_label 'area:init' '0e8a16' 'Detectors + init'
create_label 'area:plan' 'fbca04' 'Generators + plan'
create_label 'area:check' 'd93f0b' 'Rules + check'
create_label 'area:deploy' '5319e7' 'Coolify + deploy'
create_label 'type:spike' 'c5def5' 'API research before deploy'

echo "Done. Assign milestone and area:* labels to MVP issues if not set during creation."