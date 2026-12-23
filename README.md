# DriftWatch

A crash-safe, scheduled **Omega** agent team that monitors a target repository overnight, delegates each dependency upgrade and breaking-change fix to headless **Tirion** (`tirion --prompt`), gates every PR on tests plus the **SonarQube** quality gate, logs every step to `runs/`, and leaves an honest **Morning Report** waiting for you.

Built on `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory` (`^1.5.0`; never `@omega/*`), following:
- `examples/cookbook/39-crash-safe-workflow` — atomic checkpointing on every superstep and `SIGKILL` resume without redoing finished steps.
- `examples/cookbook/41-nightly-scheduled-agent` — epoch-based `schedule.json` tracking (`lastRunAt` advances only after success) plus optional `omega durable-task due-run` bridge.
- `examples/cookbook/52-supervise-cli-subagents` — `SubagentSupervisor`, `FileSubagentSessionStore`, and `LocalSandbox({ inheritEnv: false })` supervising headless Tirion without leaking parent secrets.

## Agent Team

1. **Scanner Agent** (`src/agents/scanner.ts`) — Runs `npm outdated --json --long` and `npm audit --json`, filters by `UPDATE_POLICY`, skips packages in `@future-agi/omega-memory` cooldown or already handled, and caps each run at `MAX_UPDATES_PER_RUN`.
2. **Updater Worker** (`src/agents/updater.ts`) — Creates an isolated git worktree per package (`state/worktrees/`) and hands the update + breaking-change fix prompt to headless `tirion --prompt -` with a deterministic `--session-id` (`--resume-existing`) inside a `LocalSandbox` with `inheritEnv: false`.
3. **Verification & PR Gate** (`src/agents/gate.ts`) — Runs `TARGET_TEST_CMD` and checks the SonarQube quality gate API (`/api/qualitygates/project_status`). **Fail-closed by default**: stages a draft PR (`runs/prs/*.json` + local branch) or opens a GitHub PR (`gh pr create`) only when tests pass and SonarQube returns `OK` (unless `ALLOW_SONAR_SKIP=true` is set for offline local demos).
   - **Self-healing retry loop**: When tests fail or SonarQube returns `FAIL` (never on `SKIPPED` or `ERROR`), DriftWatch resumes the **same Tirion session in the same worktree** up to `MAX_GATE_HEAL_ATTEMPTS` (default `1`, range `0..2`), persisting incremented `healAttempts` atomically before each retry.
   - **SonarQube open-issue auto-fixer**: Polls `/api/issues/search` for open `BLOCKER`/`CRITICAL`/`MAJOR` issues (`ENABLE_SONAR_ISSUE_FIXER=true`, capped at `MAX_SONAR_ISSUES_PER_RUN=2`) and runs them through the same isolated worktree + headless Tirion + verification gate + crash-safe ledger pipeline.
4. **Morning Report** (`src/agents/reporter.ts`) — Uses an `@future-agi/omega-sdk` agent (deterministic keyless reporter by default, live LLM when `OMEGA_LIVE_MODEL` / `OMEGA_MODEL` is set) to write `runs/<runId>/morning-report.md` and `morning-report.json` with counts (including `selfHealed`, `sonarIssuesFound`, and `sonarIssuesFixed`), package outcomes, SonarQube issue fixes, crashes/resumes, honest failures, and PRs ready for approval. Optional Slack/Discord webhook delivery via `MORNING_REPORT_WEBHOOK_URL`.

## Requirements

- Node.js `>= 22.18.0`
- `git`
- [Tirion](https://www.tirioncode.com/docs/) CLI (`tirion`) authenticated with a model provider
- Optional: `gh` CLI (when `PR_MODE=github`) and a SonarQube Cloud token (`SONAR_TOKEN`, `SONAR_PROJECT_KEY`)
- Optional: global `@future-agi/omega` CLI (for `npm run schedule:tick`)

## Setup

```bash
npm install
cp .env.example .env
```

Edit `.env` for your target repository:

```dotenv
TARGET_REPO_PATH=/path/to/your/target-git-repo
PR_MODE=stage
UPDATE_POLICY=security-and-minor
SONAR_HOST_URL=https://sonarcloud.io   # or https://sonarqube.us for US region
SONAR_PROJECT_KEY=your-target-project-key
SONAR_TOKEN=your-sonarqube-token
ALLOW_SONAR_SKIP=false
MAX_GATE_HEAL_ATTEMPTS=1
ENABLE_SONAR_ISSUE_FIXER=true
MAX_SONAR_ISSUES_PER_RUN=1
MAX_UPDATES_PER_RUN=1
```

> Never commit `.env` or paste tokens into `runs/` logs. Parent secrets (`SONAR_TOKEN`, `GITHUB_TOKEN`, LLM API keys) are redacted from logs and withheld from Tirion's `LocalSandbox` (`inheritEnv: false`).

## Usage

```bash
# Single overnight cycle against TARGET_REPO_PATH
npm start -- --once

# Point at a specific target git repo (dry run skips invoking Tirion and creating PRs)
npm start -- --once --target /path/to/repo --dry-run

# Resume an interrupted run recorded in state/active-run.json
npm start -- --resume

# Run continuously on the schedule configured in schedule.json / RUN_INTERVAL_MS (e.g., 6+ hours)
npm run watch

# Run the pull-the-plug SIGKILL crash-recovery demonstration
npm run demo:crash

# Inspect and sweep stale subagent sessions (cookbook 52)
npm run recover

# Bridge to `omega durable-task due-run` (cookbook 41)
npm run schedule:tick
```

### 6-Hour Unattended Shift Setup

1. **Target a dedicated repository:** Set `TARGET_REPO_PATH` in `.env` to a real git repository you own (not `fixtures/sample-target`), and set `SONAR_PROJECT_KEY` in `.env` to that *target* repository's SonarQube Cloud project key (not DriftWatch's own `tejasec_NSP`) so `fetchOpenSonarIssues()` and quality gate checks operate on `TARGET_REPO_PATH`.
2. **Pace the shift across hourly cycles:** Keep `MAX_UPDATES_PER_RUN=1`, `MAX_SONAR_ISSUES_PER_RUN=1`, and `RUN_INTERVAL_MS=3600000` (1 hour) so work spreads cleanly over 6+ cycles.
3. **Reset `schedule.json` before starting:** Set `lastRunAt` in `schedule.json` to roughly **1 hour before the current UTC time** (ISO-8601) with `"intervalMs": 3600000` so Cycle 1 fires immediately when you start `npm run watch` instead of replaying old catch-up epochs.
   ```bash
   node -e "const fs=require('node:fs'); const d=JSON.parse(fs.readFileSync('schedule.json','utf8')); d.intervalMs=3600000; d.lastRunAt=new Date(Date.now()-3600000).toISOString(); fs.writeFileSync('schedule.json', JSON.stringify(d,null,2)+'\n');"
   npm run watch
   ```

## Crash Recovery & Logs

- **Checkpoints**: Saved atomically (`*.tmp` + `renameSync`) after every workflow superstep to `state/checkpoints/<runId>.json` and logged to `runs/<runId>/checkpoints.jsonl`.
- **Per-package ledger**: Saved atomically to `state/runs/<runId>.json` before and after each package update and gate check so finished packages are never repeated after a restart.
- **Active run pointer**: `state/active-run.json` lets a restarted `npm start` automatically resume an interrupted run from its last saved checkpoint.
- **Run logs**: Every step writes timestamped entries to `runs/<runId>/events.jsonl` and `runs/<runId>/timeline.log`.
- **Long-horizon memory**: `@future-agi/omega-memory` (`FileMemoryStore` at `state/memory.json`) tracks failed-package cooldowns, already-opened/staged PRs, and crash-recovery history across nights.

> Note: Like Omega Cookbook 39, `AgentWorkflowRunner` prints `[OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT]` when no tool journal is configured. This project relies on its atomic per-package ledger and deterministic Tirion `--session-id` (`--resume-existing`) so a `SIGKILL` mid-loop cleanly resumes at the interrupted package without skipping it or repeating finished packages.

## Checks & SonarQube

```bash
npm run lint
npm run build
npm test
npm run test:coverage
```

`npm run test:coverage` outputs `coverage/lcov.info`, referenced by `sonar-project.properties` and `.github/workflows/sonar.yml`. Add `SONAR_TOKEN` as a repository secret and `SONAR_PROJECT_KEY`, `SONAR_ORGANIZATION`, and `SONAR_HOST_URL` (default `https://sonarcloud.io` in `sonar.yml`) as repository variables to keep the SonarQube Cloud quality gate green on `main`.

## Sample Fixture

`fixtures/sample-target/` contains a minimal Node.js package (without a nested `.git` directory) for documentation and test setup. Point `TARGET_REPO_PATH` at any real git repository with a `package.json` for live overnight runs.

## AI Tools Used

- **Tirion** (Sonar) — Used both during development/quality verification and at runtime in headless mode (`tirion --prompt -`) as the Updater Worker inside isolated git worktrees.
- **Antigravity (Gemini)** — Used alongside Tirion for architecture planning, TypeScript implementation, SonarQube issue remediation, unit/crash-recovery tests, documentation, and pre-submission audits.

## Honest Limits

- Automated tests use a deterministic fake-Tirion CLI harness and mocked SonarQube HTTP responses so CI stays fast and free. Run `npm start -- --once --target <repo>` manually to verify live Tirion auth and network access.
- `PR_MODE=stage` commits changes only inside isolated `state/worktrees/` branches and writes a draft JSON file under `runs/prs/`; it never pushes to a remote unless `PR_MODE=github` is explicitly enabled.
- When `SONAR_TOKEN` or `SONAR_PROJECT_KEY` is unset, SonarQube returns `SKIPPED` and the gate blocks PR creation unless `ALLOW_SONAR_SKIP=true`.

## License

Apache-2.0 — see [LICENSE](LICENSE).
