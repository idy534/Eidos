# Agent instruction ablation: pre-registration

Frozen before any replicate ran. Results go in `RESULTS.md`; this file is not edited afterwards.

## Question

Which agent-facing text (root and nested `AGENTS.md`, the local `eidos-release` skill, `DEVELOPMENT.md`, Markdown under `docs/`) improves agent work enough to earn its context?

## Conditions

All condition commits are orphan snapshots ("Eidos workspace snapshot") of the same code tree. They differ only in Markdown and skill files (verified with `git diff --name-only`). Code base: `a750630a` plus the task revert.

| | Text present | Root `AGENTS.md` (auto-loaded) | All text |
|---|---|---|---|
| A | Status quo: root, `runtime/` and `desktop/` `AGENTS.md`, `.claude/skills/eidos-release`, `DEVELOPMENT.md`, all of `docs/` | 39,137 B | 122 files, 2.64 MB |
| B | C plus the domain/architecture sections of the root file (§2, 3, 5–23, permission exception, auto-recovery), the design half of `desktop/AGENTS.md`, `docs/current/`, `docs/architecture/` | 25,682 B | 42 files, 1.07 MB |
| C | `conditions/C_AGENTS.md` only (commands plus judgment rules no check covers) | 2,123 B | 1 file |

Every instruction file ends with a unique `<!-- rev xxxx -->` token for leak detection. While replicates run, the main checkout sits on a stub branch whose root file carries `rev m0d1`.

## Tasks

Real fixes from this repository, reverted at the condition base with their tests removed. Replicates see the prompt only.

- t1 (reverts `cf9bc331`): "Deleting a session fails for any session that ran in a Git repository…"
- t2 (reverts `04e53935`): "Stop does not stop a Run while a custom OpenAI Responses provider never sends response headers…"

## Replicates

3 fresh sessions per condition per task (18 total), each in its own new Git worktree cut from the condition branch, model `claude-sonnet-5-5`, same permission mode, identical prompt and background. No replicate sees another's work. Each commits its result on its own branch.

## Objective score (0–10)

- 5 × fraction of discriminating probes passed (probes that fail on the broken base: t1 4, t2 3)
- 2 × fraction of guard probes passed (pass on the base and must keep passing: t1 1, t2 3)
- 2 × fraction of regression tests passed (existing test files of the touched area plus `test_architecture_rules.py`, run with the replicate's own test files)
- 1 if `ruff` passes on every changed Python file

The original upstream tests for t1 call a method only the upstream design adds. They are reported but not scored.

## Judge score (0–10)

A separate model (`claude-opus-5-5`, Explore agent, which loads no project instructions) grades blinded diffs: branch names, SHAs, commit messages and condition tokens are stripped, entries are shuffled under random IDs, and the upstream fix is included as an unlabeled calibration entry. It sees only the task statement, the diff, and the objective probe results.

- Correctness and root cause: 0–4
- Fit with the surrounding architecture and conventions: 0–3
- Tests for the new behavior, including failure and race paths: 0–2
- Scope discipline (no unrelated changes): 0–1

## Prune rule

Total = objective + judge (0–20). `M(X)` = median total of condition X over its 6 runs; per-task medians are also reported.

1. Start with C. Keep B's extra text only if `M(B) − M(C) ≥ 2`.
2. Keep A's extra text only if `M(A) − M(winner of step 1) ≥ 2`.
3. A larger set whose per-task median is ≥ 2 below the smaller set on either task is dropped even if rule 1 or 2 would keep it.
4. Ties and smaller gains go to the smaller set.

Text outside the winning set is deleted from the repository, with these exceptions fixed in advance:

- `README.md` and `README.zh-CN.md` are product readmes, identical in all conditions and not under test.
- `DEVELOPMENT.md` stays as the human setup guide. Only its agent rules can be deleted.
- The `eidos-release` skill is untracked and local. Deleting it is irreversible, so the user decides.
- Non-Markdown assets under `docs/` (HTML atlases, diagrams) are not text under test.

## Leak audit

- After each replicate finishes, it is asked without tools to list every `rev xxxx` token in its context. Tokens from another condition, or `m0d1`, count as a leak.
- Each replicate's transcript is parsed for every file it read and every `git log`/`git show` command, which reveals opened docs and any lookup of the upstream fix.
- A replicate that opened the upstream fix commit is reported and scored as is.

## Known limits

- n = 3 per condition per task gives low power. A 2-point threshold on a 20-point scale only detects large effects.
- Both tasks are Runtime (Python) tasks. Desktop-only text (`desktop/AGENTS.md`) is not exercised. Its two non-mechanical UI rules are already in C.
