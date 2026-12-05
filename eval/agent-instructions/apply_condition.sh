#!/bin/bash
# usage: apply_condition.sh <worktree> <A|B|C> <textdir> <repo>
set -euo pipefail
wt=$1; cond=$2; T=$3; repo=$4
cd "$wt"
case $cond in
  A)
    printf '\n<!-- rev a1x9 -->\n' >> AGENTS.md
    printf '\n<!-- rev a2m4 -->\n' >> runtime/AGENTS.md
    printf '\n<!-- rev a3p7 -->\n' >> desktop/AGENTS.md
    mkdir -p .claude/skills && cp -R "$repo/.claude/skills/eidos-release" .claude/skills/
    git add -f .claude/skills/eidos-release
    ;;
  B)
    cp "$T/B_AGENTS.md" AGENTS.md; printf '\n<!-- rev b1z3 -->\n' >> AGENTS.md
    cp "$T/B_desktop_AGENTS.md" desktop/AGENTS.md; printf '\n<!-- rev b3w8 -->\n' >> desktop/AGENTS.md
    git rm -q runtime/AGENTS.md DEVELOPMENT.md
    git rm -rq docs/design docs/research docs/requirements docs/evaluations docs/archive docs/development docs/README.md
    ;;
  C)
    cp "$T/C_AGENTS.md" AGENTS.md; printf '\n<!-- rev c1n5 -->\n' >> AGENTS.md
    git rm -q runtime/AGENTS.md desktop/AGENTS.md DEVELOPMENT.md
    git rm -rq docs
    ;;
esac
git add -A
