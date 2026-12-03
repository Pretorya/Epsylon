#!/usr/bin/env bash
# Applies milestone + area:* labels to MVP issues #4–#18 (labels must exist).
set -euo pipefail
REPO="${REPO:-Pretorya/Epsylon}"
MILESTONE="${MILESTONE:-MVP implementation}"

assign() {
  local num=$1 area=$2
  local extra=${3:-}
  local labels="area:${area}"
  [[ -n "$extra" ]] && labels="${labels},${extra}"
  gh issue edit "$num" --repo "$REPO" \
    --milestone "$MILESTONE" \
    --add-label "$labels" || echo "warning: failed #$num (missing milestone/label?)" >&2
}

assign 4 foundation "good first issue"
assign 5 init "good first issue"
assign 6 foundation ""
assign 7 init ""
assign 8 init ""
assign 9 init ""
assign 10 init ""
assign 11 plan ""
assign 12 plan ""
assign 13 check ""
assign 14 check ""
assign 15 check ""
assign 16 check ""
assign 17 deploy "type:spike"
assign 18 deploy ""

echo "Labeled issues 4–18. Close #3 manually if still open."