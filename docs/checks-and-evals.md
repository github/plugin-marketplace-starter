# Checks and evals

Run these commands from the repository root with
[Node.js and npm](../README.md#requirements).

## Model-free checks

```sh
npm ci
npm run lint
```

The lockfile keeps exact versions and integrity hashes without registry-specific
tarball URLs. Preserve existing SHA-512 integrity values for unchanged package
versions: a registry mirror that omits `dist.integrity` can cause npm to replace
them with weaker SHA-1 values from `dist.shasum` during an upgrade. Removing
`resolved` URLs does not require changing integrity values. After changing
dependencies, preserve that format with npm's
[`omit-lockfile-registry-resolved`](https://docs.npmjs.com/cli/v11/using-npm/config/#omit-lockfile-registry-resolved)
option:

```sh
npm install --package-lock-only --ignore-scripts --omit-lockfile-registry-resolved
```

`npm ci` resolves tarball endpoints through the configured registry. A successful
install through a development mirror does not verify public-registry availability.

`npm run lint` checks local catalog consistency, then checks every skill under
`plugins/` and every eval under `evals/` with the pinned
[Vally](https://microsoft.github.io/vally/) CLI. A remote-only marketplace can
omit both directories; schema validation also skips when no local manifests
remain. Regression tests for the bundled maintenance plugins run only while
those local plugins remain. Missing files for a retained plugin still fail.
None of these checks calls a model. [Validate](../.github/workflows/validate.yml) runs on pull requests,
pushes to `main`, and manual dispatch. It also:

- Runs deterministic tests for the CI checks, native skill-invocation and
  local-session guidance graders, and optional local-install recipes.
- Validates each `plugins/*/plugin.json` against the
  [Agent Plugins schema](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json).
- Rejects catalog entries without a non-empty local source path or a remote
  source object.
- Checks that each local entry in `marketplace.json` matches its `plugin.json`.
- Checks that each remote entry pins an existing commit with a `plugin.json`
  whose name matches, and whose version matches when both specify one.
  When `source.ref` is supplied, it must resolve to that exact pinned commit;
  a missing, moved, or mismatched ref fails validation.
  Private remote repositories need a token that can read them.

Vally lint doesn't validate `marketplace.json` or `plugin.json`. Run the same
metadata checks as CI when you change manifests, the catalog, or remote pins:

```sh
node .github/scripts/check-local-catalog.mjs
bash .github/scripts/validate-schema.sh
node .github/scripts/check-remote-pins.mjs
```

The schema check downloads the Agent Plugins schema and runs
`ajv-cli@5.0.0` through `npx --yes`; review that network/tool execution before
running it. The pin check makes read-only GitHub API calls through your
authenticated `gh` CLI. Neither starts a model.

### Automatic pin updates

[Update eval pins](../.github/workflows/update-pins.yml) proposes newer
`github/evals` Plugin and `github/evals-action` releases in **one PR**. It checks
both pins, keeps each in its current release channel and changes only pins that
advance: `marketplace.json` for the Plugin and
[`.github/evals-action.pin`](../.github/evals-action.pin) for the Action.
Unknown release channels, unreadable upstream release data and non-forward
candidate commits block the entire plan; neither pin is published on its own
when the other is blocked. A candidate is forward when its commit is ahead of the
pinned commit. `github/evals` publishes each release as a single-parent commit
off its default branch, so successive Plugin release commits diverge. A diverged
Plugin release counts as forward only when the same Bot account published both
releases, each release commit has exactly one parent, the new parent is ahead of
the pinned parent, and the new parent is on the default branch. The Action must
always be ahead. Like the ahead check, this trusts that each release tag resolves
to the commit `github/evals` published.

By default the workflow uses only `GITHUB_TOKEN`; no App key is needed. This
keyless mode needs the maintainer steps below for every pin PR. The optional
zero-touch App mode, described after them, needs none.
When `PIN_AUTOMATION` is `true`, it checks every 30 minutes. Manual dispatch
defaults to a dry run. A non-dry run opens or updates one PR from
`automation/update-plugin-pin` and dispatches `Validate` on that branch. The
separate [Complete pin validation](../.github/workflows/complete-pin-validation.yml)
workflow runs trusted code from the default branch after a Validate run that a
maintainer dispatched completes; the updater's own dispatch doesn't start it
(see the maintainer steps below). It
allocates a runner and shares the updater's concurrency group only for successful
same-repository pin-branch dispatches while automation is enabled. Failed,
unrelated and, in keyless mode, PR-triggered completions cannot replace a
pending eligible completion in that group.
It confirms the exact successful workflow run and PR head, publishes the required
`lint` commit status from GitHub Actions for that SHA, and enables squash
auto-merge unless the Action update is a prerelease. A blocked plan disables auto-merge on an existing pin PR; an
empty plan disables auto-merge and closes the obsolete PR. Manual dry runs do
not reconcile existing PRs. GitHub still requires the checks and one human
CodeOwner approval before merging. Validate's required `lint` check waits for a
trusted, read-only pin-validation job that rechecks the bot identity, exact PR
head, allowed files, release tags, and forward releases. Both verification paths
also recompute the current combined plan from the PR base and require both
proposed pin files to match it. A late completion cannot re-enable a withdrawn
auto-merge request when either dependency is blocked or the proposal is obsolete.
Ordinary fork PRs skip the bot-only job, even when their branch has the automation
branch's name; their normal lint checks still run.

GitHub doesn't start new workflow runs for events caused by `GITHUB_TOKEN`,
except `workflow_dispatch` and `repository_dispatch`. So when the updater's own
Validate run finishes, Complete pin validation doesn't start. Until a maintainer
acts, each later updater run dispatches Validate again on the same head. To
finish a pin PR, a maintainer:

1. Approves the PR's `pull_request` Validate run if it is waiting for approval.
   GitHub can hold that run because a bot opened the PR.
2. Runs Validate on `automation/update-plugin-pin` from the Actions tab, or with
   `gh workflow run validate.yml --ref automation/update-plugin-pin`. When it
   passes, Complete pin validation publishes the exact-head `lint` status, and
   later updater runs stop dispatching Validate for that head.
3. Reviews and approves the PR as a CodeOwner. If the Action release is a
   prerelease, the maintainer merges it by hand. Otherwise the completion
   workflow's auto-merge request merges it once every rule passes.

Manually disabling auto-merge holds that bot PR. The updater and completion
gate read GitHub's latest native auto-merge event instead of treating the hold as
a failed completion: they do not replace, close, redispatch or automatically merge
the held PR. A completed validation may still publish its exact-head `lint`
status, so a maintainer can merge manually or resume by enabling auto-merge in
GitHub. Unreadable hold history prevents new auto-merge authorization. Malformed upstream
release responses block the plan and withdraw existing auto-merge, just like
HTTP and transport failures.

Release selection rejects leading-zero version components, matching pin
validation. The Action pin contains only `vX.Y.Z` and a full commit SHA. A published
`vX.Y.Z` release marked as a prerelease can pass validation, but requires a
manual merge after CodeOwner approval. The completion workflow withdraws its
own previous auto-merge request in that case. No pin update rewrites workflow
files or needs a workflow-writing token. The skill comparison checks out the
fixed `github/evals-action` repository at the pin from the PR **base** (or the
selected revision on manual dispatch); the report job never checks out PR
code. Until the pin file lands on the default branch, the comparison reads
the existing literal Action SHA from the base workflow.

An administrator must allow Actions to create pull requests and enable
auto-merge, require the `lint` status check specifically from the **GitHub
Actions** integration (App ID `15368`), require one CodeOwner approval in the
pull-request ruleset, require branches to be up to date before merging, dismiss
stale approvals on new commits, and only then set repository variable
`PIN_AUTOMATION` to `true`. The completion workflow needs `contents: write`
because `gh pr merge --auto` can merge immediately once every requirement is
satisfied; it uses no admin or bypass option. GitHub's protected-branch rules
enforce the check, freshness, and human approval before merging; the workflows
do not change or bypass those rules. Configure the rules before enabling the
variable; the keyless workflow does not inspect or change ruleset settings. The
`lint` status bridge has been verified live with a maintainer-dispatched
Validate run; the auto-merge path for a non-prerelease Action has not. The
automation does not review upstream releases for you; see
[remote pin rules](../plugins/marketplace-maintainer/skills/update-remote-pins/references/remote-pins.md).

**Zero-touch App mode.** To remove every maintainer step, an administrator:

1. Installs a GitHub App on the repository with read and write access to
   Actions, Contents and Pull requests.
2. Authenticates the App from the default-branch-only `pin-automation`
   environment—either by adding a GitHub Actions workload federation policy on
   a private App owned by the repository's organization (scoped to this
   repository, default branch, `schedule` / `workflow_dispatch` /
   `workflow_run`, and `environment: pin-automation`, with no stored secret) or
   by storing the App's private key as the `PIN_APP_PRIVATE_KEY` secret in
   `pin-automation` (required for public or externally owned Apps).
3. Lets the App bypass, in pull-request mode, only the ruleset that requires
   CodeOwner approval. The required `lint` check from GitHub Actions and the
   up-to-date rule stay in a separate ruleset that the App can't bypass.
4. Closes any open pin PR and deletes the `automation/update-plugin-pin` branch,
   since each mode refuses commits from the other mode's bot.
5. Sets repository variables `PIN_APP_CLIENT_ID` (the App's client ID) and
   `PIN_APP_SLUG` (its slug).

The updater then mints a short-lived App token and pushes the branch and opens
or updates the PR as `<slug>[bot]`. Unlike `GITHUB_TOKEN` events, App events
start workflows, so Validate runs on the PR's `pull_request` event, and its
`lint` job satisfies the required check. When that run succeeds, Complete pin
validation runs the same trusted checks as keyless mode, including the bot
author and committer, every Validate job and the recomputed combined plan. It
also compares the exact head with the default branch, requires it to be up to
date and to change only the pin files, then squash-merges that head with the
App token. It skips a stale head; the next updater run rebuilds it on the
current default branch. If Validate fails on an unchanged head and no
current-head Validate run from this repository is still running, the next updater
run reruns the PR's own Validate run. If the PR has no `pull_request` Validate
run, or GitHub's rerun limits (50 reruns or 30 days) block a rerun, it pushes a
fresh bot head, which starts a new run. The updater never dispatches Validate in App mode. App mode needs no human approval, separate `lint`
commit status or GitHub auto-merge, and merges Action prereleases too. To hold a pin PR, convert
it to a draft; the updater and the completion gate leave drafts alone. Only
jobs running default-branch code in `pin-automation` receive the App OIDC token
or optional App key; Validate never does. To
return to keyless mode, repeat step 4 and unset `PIN_APP_CLIENT_ID`. App mode
with GitHub Actions OIDC has been verified live on a scheduled Plugin release
(the private-key fallback has not been verified live).

Remote checks prefer a root manifest declaring a supported Agent Plugins schema
(1.0.0 or 1.1.0); unsupported Agent Plugins versions fail. Otherwise they use
Copilot CLI's legacy order: `.plugin/plugin.json`, `plugin.json`,
`.github/plugin/plugin.json`, then `.claude-plugin/plugin.json`.

The CI checks and their tests live in [.github/scripts/](../.github/scripts/).
Run the tests without calling a model:

```sh
node --test .github/scripts/*.test.mjs
```

The recipe tests can take several minutes. They use fake CLI functions and need both Bash and PowerShell
(`pwsh`), available on CI's Ubuntu runner. For an actual install-only check,
follow the skill's
[local-install guide](../plugins/plugin-authoring/skills/try-plugin-locally/references/local-install.md#test-installation-without-publishing),
which uses its bundled Node helper before invoking Copilot. Installing doesn't
call a model or prove how a plugin behaves in a model session.

## Paid evals

**These runs start real Copilot sessions and spend AI credits.**
Review the [execution and scoped authentication setup](#execution-and-authentication)
before running any example. The local backend is not a container sandbox.

Execution readiness means every selected case finishes task execution
and grading without execution or grading errors. A completed behavioral
**FAIL** is still a valid graded result, not an infrastructure error; preserve
it for follow-up rather than changing skills, graders, or thresholds to force
a pass. Commands using `--require-pass`, including the manual workflow,
also require passing behavioral verdicts and can therefore exit unsuccessfully
even when execution and grading completed correctly.

Skill evals use Vally's built-in `skill-invocation` grader: `required` for every
positive and boundary case, and `disallowed` for negative cases. Invocation
credit requires a matching `skill_activation` event. Successful file reads,
searches, path mentions, and completed answers do not count as invocation.
Custom program graders independently check the resulting files, output, and
side effects.

Repository evals use Vally's default local backend, with no project-level
backend override in [.vally.yaml](../.vally.yaml). The independent
`plugin-reviewer` eval stages its actual read-only custom agent and requires
delegation through the runtime's task tool. It is included in both normal
discovery and the full suite, not replaced by a companion skill.

The `try-plugin-locally` smoke case prepares a fresh-session `--plugin-dir`
command for the selected plugin in a developer's existing checkout. Vally
already stages the candidate skills. The case checks the selected absolute
local path, preserves the checkout, rejects installation and branch mutations,
and requires an honest unverified discovery/behavior report. It doesn't launch
another session or verify actual host discovery or plugin behavior. Its unrelated
pricing question remains a negative trigger case. Its two-case selection is
shown after the authentication setup below and still spends AI credits. Optional
install-check recipes remain covered by model-free tests. Running a real
installation check still requires the user's exact cleanup confirmation and
host permissions; a headless denial is a blocker, not permission to bypass them.

### Execution and authentication

The starter leaves the backend unset. Native Vally 0.21.0 selects `local` when
no CLI, eval or project backend is specified. This is an intentional compatible
default, not a Docker failure fallback. Explicit eval selections, suites and the
standard-model experiment inherit it.

This marketplace pins the GitHub Copilot Evals plugin in [marketplace.json](../marketplace.json)
(published on [github/evals releases](https://github.com/github/evals/releases)). Its packaged
full-engine project reader (`packages/plugin/com.github.copilot/extensions/copilot-evals/workbench.mjs`,
loaded by `packages/plugin/dist/mcp/server.mjs` at the `eval` entry's pinned `source.ref` /
`source.sha` in `marketplace.json`)
accepts `environments`, `params`, `metadata`, `paths` and `suites`, and rejects
the advanced project `defaults` key. The regression check covers this root-key
shape, not an installed-version or end-to-end execution test. Tools still
require a compatible runner, authentication and run approval; these
source/schema checks do not prove a live paid execution.

Docker, Compose, image preparation and container network settings are not
prerequisites. The evaluator, task setup, tools and graders run on the host.
Disposable workspaces and a narrowly scoped credential do not isolate host
files, other processes, network access or the credential from evaluated code.
Review all declared effects before starting a run.

After `npm ci`, the manual CI workflow selects the repository-pinned Copilot
launcher using `COPILOT_CLI_PATH`. Local runs use the configured native runner.
Use only the authentication you intend to expose. For local evals, use a dedicated
[fine-grained token with the Copilot Requests account permission](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli#authenticating-with-environment-variables):
choose your personal account as resource owner, **Public repositories** access,
and only **Copilot Requests** under account permissions. The synthetic fixtures
and pinned public `github/evals` skill source need no private-repository access
or repository-write permissions. Do not reuse a broad `gh` login token.

For custom evals needing private GitHub access, use **Only select repositories**
where the personal-account token supports the required calls, and review minimum
read permissions. If it cannot meet a required call, review that requirement
separately rather than automatically broadening permissions.
This local user-token recommendation is separate from the manual Actions
workflow's repository/job-scoped `GITHUB_TOKEN` organization billing.

Enter that dedicated token at the hidden local prompt to run this complete
two-case eval (positive and negative), without putting it in a command, file,
shell history or chat. The selected token is still readable by task processes
and can authorize Copilot usage; a narrower scope does not make it harmless.

Bash:

```sh
(
  unset COPILOT_GITHUB_TOKEN GH_TOKEN GITHUB_TOKEN
  read -r -s -p "Copilot Requests-only token: " COPILOT_GITHUB_TOKEN || exit
  printf '\n'
  test -n "$COPILOT_GITHUB_TOKEN" || exit 1
  export COPILOT_GITHUB_TOKEN
  npm run eval -- --eval-spec evals/pr-description/skills/pr-description/eval.yaml --max-retries 0
)
```

PowerShell:

```powershell
$names = 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'
$original = @{}
foreach ($name in $names) {
  $original[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
  foreach ($name in $names) {
    [Environment]::SetEnvironmentVariable($name, $null, 'Process')
  }
  $secret = Read-Host 'Copilot Requests-only token' -AsSecureString
  $token = [System.Net.NetworkCredential]::new('', $secret).Password
  if ([string]::IsNullOrWhiteSpace($token)) {
    throw 'No dedicated Copilot credential was supplied.'
  }
  $env:COPILOT_GITHUB_TOKEN = $token
  npm run eval -- --eval-spec evals/pr-description/skills/pr-description/eval.yaml --max-retries 0
  if ($LASTEXITCODE -ne 0) { throw "Eval exited with code $LASTEXITCODE; inspect its saved results." }
} finally {
  foreach ($name in $names) {
    [Environment]::SetEnvironmentVariable($name, $original[$name], 'Process')
  }
  $token = $null
  $secret = $null
}
```

Both examples clear all recognized tokens before selecting the dedicated token.
Bash confines changes to a subshell; PowerShell restores the original values
even if input or the eval fails. Do not enable shell tracing or print these
variables. Model-free recipe checks do not prove token access or actual model
authentication. The [historical Docker run summary](https://github.com/github/plugin-marketplace-starter/pull/17)
records a separately approved broad `gh` credential and retained local result
paths, not a published raw-results artifact. Its reported outcomes are not
independently inspectable raw evidence or validation of these narrower
credentials or this local-default compatibility update. Removing the default
does not modify those saved files.

This uses the eval's declared model and one trial per case.

To select the two `try-plugin-locally` cases instead, replace only the
`npm run eval` line **inside the same Bash subshell or PowerShell `try` block**
with this line; do not omit the surrounding authentication scope:

```sh
npm run eval -- --eval-spec evals/plugin-authoring/skills/try-plugin-locally/eval.yaml --model claude-haiku-5.5 --require-pass
```

With the same explicitly selected authentication, `npm run eval -- --suite
smoke` selects the smoke cases and `npm run eval -- --suite full --max-retries
0` selects every case. The full suite includes the independent reviewer's
positive delegations and negative no-delegation case. Review its complete
case/model plan and approve its additional AI-credit exposure before starting.

### Standard model roster

[The native experiment](../evals/standard-models.experiment.yaml) is the single
source for the standard model roster: `claude-sonnet-5.5` and `gpt-6.1-terra`.
When adopting the template, replace `matrix.model.values` with your own model
IDs and set `baseline.model` to one of them. Vally requires at least two variants;
for a single model, use `npm run eval -- --model <model-id>` instead.

After `npm ci`, preview the selected evals, variants and configuration hashes
without running setup or a model:

```sh
npm run eval:models -- --dry-run
```

`npm run eval:models` executes the planned variants and spends AI credits for
each case under each model. Use the same scoped authentication above; the
experiment inherits the supported local-backend configuration.
The two-model roster is not a guarantee of account access or a quality claim.
The baseline identifies the experiment's control, not a preferred winner; the
command does not invoke an extra comparison judge. Only the model varies,
preserving the evals, graders, fixtures and shared marketplace environment.
The existing single-model commands and Actions do not consume this experiment.

Native experiments have a separate output flag rather than reading
`paths.results`. The npm command explicitly writes timestamped per-variant
results under `evals/results/standard-models/`. If you customize the output
location, update the command's `--output-dir` too.

### Saved results

For these direct Vally runs, results follow `paths.results` in
[.vally.yaml](../.vally.yaml), currently `evals/results/`. The report command
uses the same configured directory unless you supply an explicit results path.

Summarize the newest saved run (verdicts, scores, model, skills invoked, turns,
input/output/total tokens, agent wall time, and total duration) or compare a
baseline run against a candidate run without calling a model:

```sh
npm run eval:report
npm run eval:compare -- --baseline evals/_shared/fixtures/pr-description/baseline-results.jsonl --candidate evals/_shared/fixtures/pr-description/candidate-results.jsonl
```

The shared `pr-description` baseline (`v0`, run `63a64377`) and candidate (`v1`,
run `ab6a6e4d`) fixtures contain recorded Vally 0.21.0 (`claude-haiku-5.5`) runs
showing a behavioral contract fix (`87.5%` → `100.0%`) alongside an output-token
reduction (`1,447` → `991` output tokens, `-31.5%`) and agent wall time
reduction (`17.5s` → `16.4s` total; `11.1s` → `7.1s`, `-36.2%` on the positive
case).

[Evals](../.github/workflows/evals.yml) runs the smoke suite only when you
explicitly start it with **Run workflow** in GitHub Actions
(`workflow_dispatch`). Review the selected branch and its eval code before
dispatching a run.

### Automatic PR skill comparison

[Skill eval comparison](../.github/workflows/skill-eval-comparison.yml) runs
automatically on same-repository pull requests
(`github.event.pull_request.head.repo.full_name == github.repository`, excluding
fork PRs) whenever a skill under `plugins/<plugin>/skills/<skill>/` with a
matching `evals/<plugin>/skills/<skill>/eval.yaml` changes. A newer eligible
push cancels the superseded selection and evaluation jobs for the same PR.
Canceled runs do not post partial reports; report jobs use their separate
non-canceling lock. Manual dispatches do not cancel in-progress runs.

1. **Discover changed skills (`select`):** diff `plugins/<plugin>/skills/<skill>/`
   between the PR base and head, and keep every skill whose
   `evals/<plugin>/skills/<skill>/eval.yaml` exists in both revisions.
2. **Run Baseline (`run-baseline`) and Candidate (`run`):** run
   `github/evals-action` (`command: run`) once with the target skill's files
   restored from the PR base commit (`report-id: evals-baseline`, with
   `continue-on-error: true` so a baseline behavioral failure still uploads its
   comparison artifact without failing the workflow when the candidate passes)
   and once with the PR head (`report-id: evals`), keeping the eval definition,
   graders, and neighboring marketplace skills at the PR revision.
3. **Post sticky PR comment (`report`):** run `github/evals-action` with
   `command: report`, `report-id: evals`, and
   `baseline-report-id: evals-baseline` in a separate `pull-requests: write`
   job to publish one sticky PR comment with a top-level **Ship / No-ship /
   Re-run** verdict summary table and a collapsible **Telemetry, token deltas &
   run evidence** `<details>` section (`Outcome`, `Passed/Failed`, `Score
   delta`, `Turns delta`, `Duration delta`, and `Token in/out + %` delta).

When a Baseline or Candidate run fails, a following step runs
[`eval-diagnostics.mjs`](../.github/scripts/eval-diagnostics.mjs) on the
action's `native-diagnostics-path`. It prints only eval and stimulus names,
grader types, verdicts, scores, and approved repository program-check names
to the job log and step summary. Check names and their fixed diagnostic-reason
combinations must exactly match the formatter's reviewed allowlist; unknown or
custom names become `[redacted]` while their ordinal and verdict remain visible.
This output filter is not an isolation boundary for trusted same-repository
workflow code. It doesn't print prompts,
model or tool output, grader evidence, or native logs, and `upload-transcripts`
stays off. The shared [`score()`](../evals/_shared/graders/common.mjs) helper
reports each check as a nested grader detail for this purpose; Vally scores
only the grader's top-level result, so the details don't change verdicts.

> **Action version note:** `baseline-report-id` (`evals-baseline`) and the
> top-level **Ship / No-ship** verdict table need a `github/evals-action` release
> that includes [github/evals-action#34](https://github.com/github/evals-action/pull/34)
> and [github/evals-action#35](https://github.com/github/evals-action/pull/35).
> [The Action pin](../.github/evals-action.pin) is authoritative. The example
> below uses direct Action references; the [pin updater](#automatic-pin-updates)
> does not rewrite it.

```yaml
name: Skill eval comparison
on:
  pull_request:
    paths:
      - plugins/*/skills/**

permissions:
  contents: read

jobs:
  select:
    if: github.event.pull_request.head.repo.full_name == github.repository
    concurrency:
      group: skill-eval-comparison-${{ github.event.pull_request.number || github.ref }}-select
      cancel-in-progress: ${{ github.event_name == 'pull_request' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      skill_dirs: ${{ steps.changed.outputs.skill_dirs }}
      eval_paths: ${{ steps.changed.outputs.eval_paths }}
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - id: changed
        env:
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
        run: |
          mapfile -t dirs < <(git diff --name-only "$BASE_SHA" HEAD -- 'plugins/*/skills/*' | awk -F/ 'NF>=4 {print $1"/"$2"/"$3"/"$4}' | sort -u)
          skill_dirs=()
          eval_paths=()
          for dir in "${dirs[@]}"; do
            eval_path="evals/${dir#plugins/}/eval.yaml"
            if git cat-file -e "$BASE_SHA:$dir/SKILL.md" 2>/dev/null && [ -f "$dir/SKILL.md" ] && [ -f "$eval_path" ]; then
              skill_dirs+=("$dir")
              eval_paths+=("$eval_path")
            fi
          done
          {
            echo "skill_dirs<<EOF"
            printf '%s\n' "${skill_dirs[@]}"
            echo "EOF"
            echo "eval_paths<<EOF"
            printf '%s\n' "${eval_paths[@]}"
            echo "EOF"
          } >> "$GITHUB_OUTPUT"

  run-baseline:
    needs: select
    if: needs.select.outputs.eval_paths != ''
    concurrency:
      group: skill-eval-comparison-${{ github.event.pull_request.number || github.ref }}-run-baseline
      cancel-in-progress: ${{ github.event_name == 'pull_request' }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      copilot-requests: write
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - name: Restore baseline skill sources
        env:
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
          SKILL_DIRS: ${{ needs.select.outputs.skill_dirs }}
        run: |
          while IFS= read -r dir; do
            if [ -n "$dir" ]; then
              rm -rf -- "$dir"
              git checkout "$BASE_SHA" -- "$dir"
            fi
          done <<< "$SKILL_DIRS"
      - uses: github/evals-action@cd81fcdd4c5c9155d7324ff2e4e77ad805bc8d46 # v0.2.1
        continue-on-error: true
        env:
          VALLY_TELEMETRY_OPTOUT: '1'
        with:
          command: run
          working-directory: .
          eval-paths: ${{ needs.select.outputs.eval_paths }}
          report-id: evals-baseline
          copilot-token: ${{ github.token }}
          max-retries: 0

  run:
    needs: select
    if: needs.select.outputs.eval_paths != ''
    concurrency:
      group: skill-eval-comparison-${{ github.event.pull_request.number || github.ref }}-run
      cancel-in-progress: ${{ github.event_name == 'pull_request' }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      copilot-requests: write
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          persist-credentials: false
      - uses: github/evals-action@cd81fcdd4c5c9155d7324ff2e4e77ad805bc8d46 # v0.2.1
        env:
          VALLY_TELEMETRY_OPTOUT: '1'
        with:
          command: run
          working-directory: .
          eval-paths: ${{ needs.select.outputs.eval_paths }}
          report-id: evals
          copilot-token: ${{ github.token }}
          max-retries: 0

  report:
    needs: [select, run-baseline, run]
    if: always() && needs.select.outputs.eval_paths != '' && needs.run-baseline.result != 'cancelled' && needs.run.result != 'cancelled' && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      actions: read
      contents: read
      pull-requests: write
    concurrency:
      group: evals-${{ github.workflow_ref }}
      cancel-in-progress: false
    steps:
      - uses: github/evals-action@cd81fcdd4c5c9155d7324ff2e4e77ad805bc8d46 # v0.2.1
        with:
          command: report
          report-id: evals
          baseline-report-id: evals-baseline
```

Teams that want a manual approval gate before paid PR comparisons run can
optionally add a protected `environment:` (such as `environment: evals` with
required reviewers) to `run-baseline` and `run`.
