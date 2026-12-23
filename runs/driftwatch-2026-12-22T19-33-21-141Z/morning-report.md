# DriftWatch — Morning Report

- **Run ID:** `driftwatch-2026-12-22T19-33-21-141Z`
- **Epoch:** `driftwatch-2026-12-22T19-33-21-141Z`
- **Status:** **FAILED**
- **Target:** `/home/tejas/Documents/Third Year/Third Year/HelixNotes/Projects/Winter Hacks/Night Shift/driftwatch-demo-target`
- **Started:** 2026-12-22T19:33:24.162Z
- **Generated:** 2026-12-22T19:38:13.473Z
- **Duration:** 289.3s
- **Reporter Model:** `deterministic-morning-reporter`
- **Crashes / Resumes:** 0

## Summary

Checked 7 outdated and 5 vulnerable package(s). Queued 1, verified 0, fixed 0/0 SonarQube issue(s), opened 0 PR(s), staged 0 draft PR(s), and recorded 4 failure(s)/block(s). Honest issues needing review: 5.

| Metric | Count |
| --- | ---: |
| Outdated detected | 7 |
| Vulnerable detected | 5 |
| Queued for update | 1 |
| Updated & verified | 0 |
| PRs opened | 0 |
| PR drafts staged | 0 |
| Failed / blocked | 4 |
| Self-healed at gate | 0 |
| SonarQube issues found | 0 |
| SonarQube issues fixed | 0 |
| Skipped (policy) | 0 |
| Skipped (memory cooldown/dedupe) | 3 |

## Package Outcomes

| Package | Target | Status | Tests | SonarQube | PR / Ref |
| --- | --- | --- | --- | --- | --- |
| `minimist` | 1.2.8 | update_failed | — | — | — |
| `lodash` | 4.18.1 | update_failed | — | — | — |
| `nanoid` | 3.3.20 | update_failed | — | — | — |
| `qs` | 6.17.2 | update_failed | — | — | — |

## SonarQube Issues

No open SonarQube issues were fixed or attempted in this run.

## Crashes & Recovery

No process crashes or restarts occurred during this run.

## What Went Wrong / Needs Attention

- minimist@1.2.8: Command failed: /usr/bin/git worktree add /home/tejas/Documents/Third Year/Third Year/HelixNotes/Projects/Winter Hacks/Night Shift/DriftWatch/state/worktrees/driftwatch-2026-12-22t19-33-21-141z-minimist-1-2-8 driftwatch/minimist-1-2-8
Preparing worktree (checking out 'driftwatch/minimist-1-2-8')
fatal: 'driftwatch/minimist-1-2-8' is already used by worktree at '/home/tejas/Documents/Third Year/Third Year/HelixNotes/Projects/Winter Hacks/Night Shift/DriftWatch/state/worktrees/driftwatch-2026-12-22t19-22-22-430z-minimist-1-2-8'

- lodash@4.18.1: Tirion exited with status failed
- nanoid@3.3.20: Tirion exited with status failed
- qs@6.17.2: spawn /usr/bin/git ENOENT
- Capped updates to 1 of 4 eligible package(s).

## PRs Ready for Approval

No PRs are ready for approval from this run.

## Memory Highlights (Cross-Night)

- qs@6.17.2 => update_failed: spawn /usr/bin/git ENOENT
