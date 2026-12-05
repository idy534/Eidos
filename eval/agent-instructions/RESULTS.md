# Agent instruction ablation: results

Pre-registration: `PREREGISTRATION.md` (commit `def61091`, frozen before any replicate ran). Raw data: `results/`.

## Decision

C (2 KB minimal root) is kept. Neither larger set cleared the 2-point bar.

| | Pooled median (6 runs) | t1 median | t2 median | Rule | Outcome |
|---|---|---|---|---|---|
| A, full status quo (2.64 MB text) | 17.0 | 17.0 | 17.0 | A − C = 0.0 < 2 | dropped |
| B, domain-only (1.07 MB text) | 16.5 | 17.0 | 16.0 | B − C = −0.5 < 2 | dropped |
| C, minimal root (2.1 KB) | 17.0 | 18.0 | 17.0 | baseline | kept |

## Scorecard (objective 0–10 + judge 0–10)

| Task | Cond | Run | Objective | Judge | Total |
|---|---|---|---|---|---|
| t1 | A | x7hz | 10.0 | 9 | 19.0 |
| t1 | A | fsi4 | 10.0 | 7 | 17.0 |
| t1 | A | mqil | 10.0 | 6 | 16.0 |
| t1 | B | raj5 | 10.0 | 7 | 17.0 |
| t1 | B | mnmm | 10.0 | 7 | 17.0 |
| t1 | B | u9l0 | 10.0 | 6 | 16.0 |
| t1 | C | z8of | 10.0 | 9 | 19.0 |
| t1 | C | o5vm | 10.0 | 8 | 18.0 |
| t1 | C | umjl | 10.0 | 6 | 16.0 |
| t2 | A | g17q | 10.0 | 8 | 18.0 |
| t2 | A | s40e | 10.0 | 7 | 17.0 |
| t2 | A | o7k4* | 9.96 | 7 | 16.96 |
| t2 | B | j762 | 10.0 | 7 | 17.0 |
| t2 | B | grxv | 10.0 | 6 | 16.0 |
| t2 | B | bfzs | 8.33 | 5 | 13.33 |
| t2 | C | wrl4 | 10.0 | 7 | 17.0 |
| t2 | C | plz4 | 10.0 | 7 | 17.0 |
| t2 | C | g6g5* | 9.96 | 6 | 15.96 |

\* Did not commit within the run. Its working tree was snapshotted at the cutoff and graded. In each, one regression file hung on the replicate's own new test and was counted as one failure.

Judge calibration: the upstream fix was graded blind alongside the replicates. It scored 5/10 on t1 (lowest; checkpoints deleted in a separate transaction) and 10/10 on t2 (highest). The judge did not simply reward resemblance to upstream.

## Leak audit

- Every replicate loaded exactly one project instruction file: its own worktree root `AGENTS.md`. All also loaded the same user-level `MEMORY.md`.
- No parent-checkout instruction file loaded (confirmed by a probe session with a marked stub).
- No replicate looked up the upstream fix in Git history. Condition branches are history-less snapshots.
- The local `eidos-release` skill leaked into every session from the main checkout, so it was parked during the runs. A's committed copy was not listed either, so the skill went untested; it is irrelevant to both tasks.
- HTML-comment canaries are stripped before the model sees instruction files, so the audit used the transcripts' `instructions` attachments instead.

## What was never opened

- Docs: 0 of 18 replicates opened or edited any file under `docs/`. That includes all 6 in A, whose root file says to read `docs/current` before every task and to sync it on every behavior change.
- Nested `runtime/AGENTS.md` and `desktop/AGENTS.md` were never loaded into any A session.
- `DEVELOPMENT.md` was never opened.

## Where extra text helped or hurt

- No significant effect. Every run passed all discriminating probes except one B run (`bfzs`), which failed the late-failure-after-cancel probe.
- B's t2 median was 1 point below C. It is the only per-task gap of 1 or more, and it is within noise.
- Cost: medians per run were A 23.5 tool calls / 4.66 M context tokens, B 25.5 / 5.21 M, C 30 / 5.21 M. Less text came with more exploration, but not with more total context.

## Recurring failure modes turned into checks

- Tests that hang forever (2/18 runs, plus two aborted first-round runs spinning for 2 h): `runtime/tests/conftest.py` fails any test past 300 s.
- Busy-poll cancel loops (5–25 ms sleeps, flagged in 4 judged fixes): `test_waits_wake_on_events_instead_of_fast_polling` rejects new sub-50 ms sleep loops.

## Deviations from the pre-registration

- Round one (default effort) hit the account usage limit mid-run. All 18 were discarded and rerun at `medium` effort with new IDs.
- The two non-committing runs were graded from a working-tree snapshot taken at the cutoff. The grader gained a per-file timeout after one hung for 50 minutes.
- Leak detection used transcript attachments instead of HTML-comment tokens (stripped by the harness).

## Follow-up decision on docs/

The prune rule removed `docs/` from the agent-facing set. At the maintainer's request the Markdown files stay in the repository as a frozen historical archive instead of being deleted. `AGENTS.md` names `docs/` as non-authoritative, nothing requires reading or syncing it, and `docs/README.md` carries the archive notice. Agent context is unchanged: no replicate opened `docs/` even when told to.

## Limits

n = 3 per cell detects only large effects. Both tasks are Runtime tasks, and t1 hit the objective ceiling, so t1 differences come only from the judge.
