import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { runInNewContext } from "node:vm";
import { completePinValidation, verifyCurrentPinPr } from "./pin-validation.mjs";
import { ACTION_PIN, BRANCH, MANUAL_STATUS } from "./update-pins.mjs";

const repo = "github/plugin-marketplace-starter";
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const oldPinSha = "c".repeat(40);
const newPinSha = "d".repeat(40);
const branch = BRANCH;
const workflowPath = ".github/workflows/validate.yml";
const actionReleaseEndpoint = "repos/github/evals-action/releases/tags/v0.2.1";
const currentReleaseEndpoint = "repos/github/evals/releases/tags/copilot-evals-v0.24.60";
const nextReleaseEndpoint = "repos/github/evals/releases/tags/copilot-evals-v0.24.68";
const marketplaceFile = (value) => `${JSON.stringify(value, null, 2)}\n`;
const actionFile = { filename: ACTION_PIN, status: "modified" };
const marketplaceFileChange = { filename: "marketplace.json", status: "modified" };
const beforeMarketplace = {
  plugins: [{
    name: "eval",
    source: { source: "github", repo: "github/evals", path: "packages/plugin", ref: "copilot-evals-v0.24.60", sha: oldPinSha },
    version: "0.24.60",
  }],
};
const afterMarketplace = structuredClone(beforeMarketplace);
afterMarketplace.plugins[0].source.ref = "copilot-evals-v0.24.68";
afterMarketplace.plugins[0].source.sha = newPinSha;
afterMarketplace.plugins[0].version = "0.24.68";

function fixture({ kind = "action", change = {}, failStatus = false, author = "github-actions[bot]" } = {}) {
  const files = kind === "both" ? [actionFile, marketplaceFileChange] : [kind === "plugin" ? marketplaceFileChange : actionFile];
  const prBranch = branch;
  const pr = {
    state: "open",
    draft: false,
    number: 42,
    changed_files: files.length,
    user: { login: author, type: "Bot" },
    head: { ref: prBranch, sha: headSha, repo: { full_name: repo } },
    base: { ref: "main", sha: baseSha, repo: { full_name: repo, default_branch: "main" } },
  };
  const activePr = change.pr ?? pr;
  const listedPr = { ...activePr };
  delete listedPr.changed_files;
  const commit = { author: { login: author }, committer: { login: author } };
  const workflowRun = {
    workflow_id: 77,
    path: workflowPath,
    status: "completed",
    conclusion: "success",
    event: "workflow_dispatch",
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    head_branch: prBranch,
    head_sha: headSha,
    html_url: "https://github.com/github/plugin-marketplace-starter/actions/runs/99",
  };
  const routes = {
    graphql: { data: { repository: { pullRequest: { timelineItems: { nodes: [] } } } } },
    [`repos/${repo}/actions/workflows/validate.yml`]: { id: 77, path: workflowPath },
    [`repos/${repo}/actions/runs/99`]: workflowRun,
    [`repos/${repo}/actions/runs/99/jobs?per_page=100&page=1`]: { jobs: [{ name: "lint", conclusion: "success" }] },
    [`repos/${repo}`]: { default_branch: "main" },
    [`repos/${repo}/pulls?state=open&head=github:${encodeURIComponent(prBranch)}`]: change.noPr ? [] : change.multiplePrs ? [listedPr, { ...listedPr, number: 43 }] : [listedPr],
    [`repos/${repo}/pulls/42`]: activePr,
    [`repos/${repo}/commits/${headSha}`]: commit,
    [`repos/${repo}/pulls/42/files?per_page=100&page=1`]: files,
    [`repos/${repo}/contents/${ACTION_PIN}?ref=${baseSha}`]: `v0.2.0 ${oldPinSha}\n`,
    [`repos/${repo}/contents/${ACTION_PIN}?ref=${headSha}`]: change.actionText ?? (kind === "plugin" ? `v0.2.0 ${oldPinSha}\n` : `v0.2.1 ${newPinSha}\n`),
    "repos/github/evals-action/releases/tags/v0.2.0": { tag_name: "v0.2.0", draft: false, prerelease: change.oldPrerelease ?? false },
    "repos/github/evals-action/commits/v0.2.1": { sha: newPinSha },
    [actionReleaseEndpoint]: { tag_name: "v0.2.1", draft: false, prerelease: false },
    [`repos/github/evals-action/compare/${oldPinSha}...${newPinSha}`]: { status: "ahead" },
    [`repos/github/evals/commits/copilot-evals-v0.24.68`]: { sha: newPinSha },
    [currentReleaseEndpoint]: { tag_name: "copilot-evals-v0.24.60", draft: false, prerelease: true },
    [nextReleaseEndpoint]: { tag_name: "copilot-evals-v0.24.68", draft: false, prerelease: true },
    [`repos/github/evals/compare/${oldPinSha}...${newPinSha}`]: { status: "ahead" },
    [`repos/${repo}/contents/marketplace.json?ref=${baseSha}`]: marketplaceFile(beforeMarketplace),
    [`repos/${repo}/contents/marketplace.json?ref=${headSha}`]: marketplaceFile(kind === "action" ? beforeMarketplace : afterMarketplace),
    [`repos/${repo}/compare/main...${headSha}`]: { behind_by: change.behindBy ?? 0, files: change.compareFiles ?? files },
  };
  routes["repos/github/evals-action/releases?per_page=100&page=1"] = [
    routes["repos/github/evals-action/releases/tags/v0.2.0"],
    ...(kind === "plugin" ? [] : [change.actionRelease ?? routes[actionReleaseEndpoint]]),
  ];
  routes["repos/github/evals/releases?per_page=100&page=1"] = [
    change.currentRelease ?? routes[currentReleaseEndpoint],
    ...(kind === "action" ? [] : [change.nextRelease ?? routes[nextReleaseEndpoint]]),
  ];
  const calls = [];
  const options = [];
  const apiCalls = [];
  const api = (path) => {
    apiCalls.push(path);
    let data = routes[path];
    if (path === `repos/${repo}/pulls/42` && change.staleHead) {
      data = { ...pr, head: { ...pr.head, sha: oldPinSha } };
    }
    if (path === `repos/${repo}/pulls/42` && change.autoMerge !== undefined) {
      data = { ...data, auto_merge: change.autoMerge };
    }
    if (path === `repos/${repo}/actions/runs/99` && change.run) data = { ...workflowRun, ...change.run };
    if (path === `repos/${repo}/actions/runs/99/jobs?per_page=100&page=1` && change.jobs) data = change.jobs;
    if (path === `repos/${repo}/commits/${headSha}` && change.commit) data = change.commit;
    if (path === `repos/${repo}/pulls/42/files?per_page=100&page=1` && change.files) data = change.files;
    if (path === actionReleaseEndpoint && change.actionRelease) data = change.actionRelease;
    if (path === currentReleaseEndpoint && change.currentRelease) data = change.currentRelease;
    if (path === nextReleaseEndpoint && change.nextRelease) data = change.nextRelease;
    if (path === change.releaseFailure?.endpoint) return { status: change.releaseFailure.status, body: "{}" };
    if (path === "repos/github/evals-action/compare/" + oldPinSha + "..." + newPinSha && change.comparison) data = change.comparison;
    if (path === "repos/github/evals-action/commits/v0.2.1" && change.resolved) data = { sha: change.resolved };
    if (path === `repos/${repo}/contents/marketplace.json?ref=${headSha}` && change.marketplace) data = marketplaceFile(change.marketplace);
    if (path === `repos/${repo}/contents/marketplace.json?ref=${headSha}` && change.marketplaceText) data = change.marketplaceText;
    if (path === `repos/${repo}/contents/marketplace.json?ref=${headSha}` && change.marketplaceFailure) {
      return { status: change.marketplaceFailure, body: "unavailable" };
    }
    if (data === undefined) return { status: 404, body: "{}" };
    return { status: 200, body: typeof data === "string" ? data : JSON.stringify(data) };
  };
  const execute = (command, args, option) => {
    calls.push([command, ...args]);
    options.push(option);
    if (failStatus && args[0] === "api" && args[1] === "--method") throw new Error("status write denied");
    return "";
  };
  return { api, calls, options, execute, routes, apiCalls };
}

test("bridges one lint status and enables exact-head auto-merge after verifying the Action alone or both pins", () => {
  for (const kind of ["action", "both"]) {
    const f = fixture({ kind });
    completePinValidation({ repo, runId: 99, ...f });
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls[0].includes(`repos/${repo}/statuses/${headSha}`));
    assert.deepEqual(f.calls[1], ["gh", "pr", "merge", "42", "-R", repo, "--auto", "--squash", "--match-head-commit", headSha]);
  }
});

test("completion retains manual auto-merge holds and recognizes later native resumption", () => {
  for (const [event, held] of [
    [{ __typename: "AutoMergeDisabledEvent", disabler: { login: "maintainer" } }, true],
    [{ __typename: "AutoMergeDisabledEvent", disabler: { login: "github-actions[bot]" } }, false],
    [{ __typename: "AutoMergeDisabledEvent", disabler: null }, false],
    [{ __typename: "AutoMergeEnabledEvent" }, false],
  ]) {
    const f = fixture({ change: { autoMerge: null } });
    f.routes.graphql.data.repository.pullRequest.timelineItems.nodes = [event];
    const result = completePinValidation({ repo, runId: 99, ...f });
    assert.equal(f.calls.length, held ? 1 : 2);
    assert.ok(f.calls[0].includes(`repos/${repo}/statuses/${headSha}`), "held PRs retain valid lint evidence for manual merging");
    if (held) assert.match(result, /held by a maintainer/);
    else assert.ok(f.calls[1].includes("--auto"));
  }
});

test("unreadable native hold history prevents completion effects", () => {
  for (const response of [
    { errors: [{ message: "unavailable" }] },
    { data: { repository: null } },
    { data: { repository: { pullRequest: { timelineItems: { nodes: [{}] } } } } },
  ]) {
    const f = fixture();
    f.routes.graphql = response;
    assert.throws(() => completePinValidation({ repo, runId: 99, ...f }), /auto-merge history/);
    assert.deepEqual(f.calls, []);
  }
});

test("late completion cannot re-enable a combined plan blocked by the unchanged dependency", () => {
  for (const kind of ["action", "plugin"]) {
    const f = fixture({ kind, change: { autoMerge: null } });
    const upstream = kind === "action" ? "github/evals" : "github/evals-action";
    const tags = kind === "action" ? [currentReleaseEndpoint, nextReleaseEndpoint] : [
      "repos/github/evals-action/releases/tags/v0.2.0", actionReleaseEndpoint,
    ];
    f.routes[`repos/${upstream}/releases?per_page=100&page=1`] = tags.map((tag) => f.routes[tag]);
    f.routes[`repos/${upstream}/compare/${oldPinSha}...${newPinSha}`] = { status: "diverged" };

    assert.throws(() => completePinValidation({ repo, runId: 99, ...f }), /combined pin plan is blocked/i);
    assert.throws(() => verifyCurrentPinPr({
      repo, event: "workflow_dispatch", branch, headSha, ...f,
    }), /combined pin plan is blocked/i);
    assert.deepEqual(f.calls, [], "blocked plans must not publish lint or re-enable auto-merge");
  }
});

test("completion rejects omitted and superseded members of the current combined plan", () => {
  const omitted = fixture({ kind: "action" });
  omitted.routes["repos/github/evals/releases?per_page=100&page=1"].push(omitted.routes[nextReleaseEndpoint]);
  const superseded = fixture({ kind: "both" });
  const newerSha = "e".repeat(40);
  superseded.routes["repos/github/evals-action/releases?per_page=100&page=1"].push({
    tag_name: "v0.2.2", draft: false, prerelease: false,
  });
  superseded.routes["repos/github/evals-action/commits/v0.2.2"] = { sha: newerSha };
  superseded.routes[`repos/github/evals-action/compare/${oldPinSha}...${newerSha}`] = { status: "ahead" };
  for (const f of [omitted, superseded]) {
    assert.throws(() => completePinValidation({ repo, runId: 99, ...f }), /current combined pin plan/i);
    assert.deepEqual(f.calls, []);
  }
});

test("Validate verifies current action and plugin heads before the required lint job can pass", () => {
  const action = fixture();
  assert.match(verifyCurrentPinPr({
    repo,
    event: "pull_request",
    prNumber: 42,
    branch,
    headSha,
    ...action,
  }), /Validated pin PR #42/);
  assert.deepEqual(action.calls, []);

  const plugin = fixture({ kind: "plugin" });
  assert.match(verifyCurrentPinPr({
    repo,
    event: "workflow_dispatch",
    branch: "automation/update-plugin-pin",
    headSha,
    ...plugin,
  }), /Validated pin PR #42/);
  assert.deepEqual(plugin.calls, []);

  const unavailable = fixture({ kind: "plugin", change: { marketplaceFailure: 503 } });
  assert.throws(() => verifyCurrentPinPr({
    repo,
    event: "workflow_dispatch",
    branch: "automation/update-plugin-pin",
    headSha,
    ...unavailable,
  }), /HTTP 503/);
  assert.deepEqual(unavailable.calls, []);
});

test("allows published action prereleases through required validation without enabling auto-merge", () => {
  const prerelease = {
    oldPrerelease: true,
    actionRelease: { tag_name: "v0.2.1", draft: false, prerelease: true },
  };
  const f = fixture({ kind: "both", change: prerelease });
  assert.match(verifyCurrentPinPr({
    repo,
    event: "pull_request",
    prNumber: 42,
    branch,
    headSha,
    ...f,
  }), /Validated pin PR #42/);
  assert.match(completePinValidation({ repo, runId: 99, ...f }), /not eligible for auto-merge/);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].includes(`description=${MANUAL_STATUS}`));

  const previouslyEnabled = fixture({ change: {
    ...prerelease,
    autoMerge: { enabled_by: { login: "github-actions[bot]" } },
  } });
  assert.match(completePinValidation({ repo, runId: 99, ...previouslyEnabled }), /not eligible for auto-merge/);
  assert.deepEqual(previouslyEnabled.calls, [["gh", "pr", "merge", "42", "-R", repo, "--disable-auto"], ...f.calls]);
});

test("Validate verifies the combined pin branch under either PR or dispatch events", () => {
  const workflow = parse(readFileSync(new URL("../workflows/validate.yml", import.meta.url), "utf8"));
  for (const event of ["pull_request", "workflow_dispatch"]) {
    for (const kind of ["action", "plugin", "both"]) {
      const prBranch = branch;
      const github = {
        repository: repo, event_name: event, head_ref: event === "pull_request" ? prBranch : "",
        ref_name: event === "pull_request" ? "42/merge" : prBranch,
        event: event === "pull_request" ? { pull_request: { head: { repo: { full_name: repo } } } } : {},
      };
      const allowed = (values) => Boolean(runInNewContext(workflow.jobs["validate-pin"].if, {
        github: values, startsWith: (text, prefix) => text.startsWith(prefix),
      }));
      assert.equal(allowed(github), true, `${event} on ${kind}`);
      assert.equal(allowed({ ...github, repository: "other/template" }), false);
      assert.equal(allowed({ ...github, event_name: "push" }), false);
      assert.equal(allowed({ ...github, head_ref: "feature", ref_name: "feature" }), false);
      assert.match(verifyCurrentPinPr({
        repo, event, branch: prBranch, headSha, prNumber: event === "pull_request" ? 42 : undefined,
        ...fixture({ kind }),
      }), /Validated pin PR #42/);
      assert.throws(() => verifyCurrentPinPr({
        repo, event, branch: prBranch, headSha, prNumber: event === "pull_request" ? 42 : undefined,
        ...fixture({ kind, change: { staleHead: true } }),
      }), /head doesn't match/);
      // Cross-event runs (for example a UI branch update or a manual dispatch) must not pass lint on an unverified head.
      assert.throws(() => verifyCurrentPinPr({
        repo, event, branch: prBranch, headSha, prNumber: event === "pull_request" ? 42 : undefined,
        ...fixture({ kind, change: { commit: { author: { login: "human" }, committer: { login: "web-flow" }, commit: { verification: { verified: true } } } } }),
      }), /expected verified automation identity/);
    }
  }
});

test("ordinary forks named like the pin branch bypass only the bot-specific validation", () => {
  const pr = JSON.parse(fixture().api(`repos/${repo}/pulls/42`).body);
  pr.head.repo = { full_name: "contributor/marketplace", fork: true };
  pr.user = { login: "contributor", type: "User" };
  const f = fixture({ change: { pr } });
  assert.match(verifyCurrentPinPr({
    repo, event: "pull_request", prNumber: 42, branch, headSha, ...f,
  }), /Skipped.*fork/);
  assert.deepEqual(f.apiCalls, [`repos/${repo}/pulls/42`]);
  assert.deepEqual(f.calls, []);

  const workflow = parse(readFileSync(new URL("../workflows/validate.yml", import.meta.url), "utf8"));
  const github = {
    repository: repo, event_name: "pull_request", head_ref: branch, ref_name: "42/merge",
    event: { pull_request: pr },
  };
  assert.equal(Boolean(runInNewContext(workflow.jobs["validate-pin"].if, { github })), false);
  assert.equal(workflow.jobs.lint.if, "${{ !cancelled() }}");
});

test("read-only pin validation rejects stale, malformed, or untrusted PR inputs", () => {
  const stale = fixture({ change: { staleHead: true } });
  assert.throws(() => verifyCurrentPinPr({
    repo,
    event: "pull_request",
    prNumber: 42,
    branch,
    headSha,
    ...stale,
  }), /head doesn't match/);
  assert.deepEqual(stale.calls, []);

  const untrusted = fixture({ change: { pr: {
    ...JSON.parse(fixture().api(`repos/${repo}/pulls/42`).body),
    user: { login: "someone", type: "User" },
  } } });
  assert.throws(() => verifyCurrentPinPr({
    repo,
    event: "pull_request",
    prNumber: 42,
    branch,
    headSha,
    ...untrusted,
  }), /expected automation identity/);
  assert.deepEqual(untrusted.calls, []);

  assert.match(verifyCurrentPinPr({
    repo,
    event: "pull_request",
    prNumber: 42,
    branch: "dependabot/github_actions/evals-action-a1b2c3d4e",
    headSha,
    ...fixture(),
  }), /Skipped/);
  assert.match(verifyCurrentPinPr({
    repo,
    event: "pull_request",
    prNumber: 42,
    branch: "dependabot/github_actions/setup-node-1a2b3c4d5e",
    headSha,
    ...fixture(),
  }), /Skipped/);
});

test("revalidates both plugin releases and their channel before enabling auto-merge", () => {
  const invalidCases = [
    { currentRelease: { tag_name: "copilot-evals-v0.24.60", draft: true, prerelease: true } },
    { nextRelease: { tag_name: "copilot-evals-v0.24.68", draft: true, prerelease: true } },
    { currentRelease: { tag_name: "copilot-evals-v0.24.60", draft: false, prerelease: false } },
    { nextRelease: { tag_name: "copilot-evals-v0.24.68", draft: false, prerelease: false } },
    { currentRelease: { tag_name: "copilot-evals-v0.24.59", draft: false, prerelease: true } },
    { releaseFailure: { endpoint: currentReleaseEndpoint, status: 404 } },
    { releaseFailure: { endpoint: nextReleaseEndpoint, status: 503 } },
  ];
  for (const change of invalidCases) {
    const f = fixture({ kind: "plugin", change });
    assert.throws(() => completePinValidation({ repo, runId: 99, ...f }));
    assert.deepEqual(f.calls, []);
  }
});

test("publishes GitHub Actions lint status for plugin dispatch before enabling exact-head auto-merge", () => {
  const f = fixture({ kind: "plugin" });
  completePinValidation({ repo, runId: 99, ...f });
  const runUrl = JSON.parse(f.api(`repos/${repo}/actions/runs/99`).body).html_url;
  assert.deepEqual(f.calls, [
    ["gh", "api", "--method", "POST", `repos/${repo}/statuses/${headSha}`, "-f", "state=success", "-f", "context=lint", "-f", `target_url=${runUrl}`, "-f", "description=Validate passed for the exact pin PR head."],
    ["gh", "pr", "merge", "42", "-R", repo, "--auto", "--squash", "--match-head-commit", headSha],
  ]);
});

test("requires exact workflow provenance, successful jobs, the automation author, and current PR head", () => {
  const invalidCases = [
    { repo: "other/repository" },
    { run: { workflow_id: 78 } },
    { run: { path: "untrusted.yml" } },
    { commit: { author: { login: "human" }, committer: { login: "human" } } },
    { jobs: { jobs: [{ name: "lint", conclusion: "failure" }] } },
  ];
  for (const change of invalidCases) {
    const f = fixture({ change });
    assert.throws(() => completePinValidation({ repo: change.repo ?? repo, runId: 99, ...f }));
    assert.deepEqual(f.calls, []);
  }
  assert.throws(() => completePinValidation({ repo, runId: "not-a-number", ...fixture() }), /workflow run ID/);
  const invalidPath = fixture();
  assert.throws(() => completePinValidation({ repo, runId: 99, ...invalidPath, api: (path) =>
    path === `repos/${repo}/actions/workflows/validate.yml`
      ? { status: 200, body: JSON.stringify({ id: 77, path: "untrusted.yml" }) }
      : invalidPath.api(path) }), /Unexpected Validate workflow path/);
});

test("ignores unrelated, stale, and absent PR runs without mutation", () => {
  const samplePr = JSON.parse(fixture().api(`repos/${repo}/pulls/42`).body);
  const cases = [
    { run: { event: "push" } },
    { run: { event: "pull_request" } },
    { run: { status: "in_progress" } },
    { run: { conclusion: "failure" } },
    { run: { head_sha: "malformed" } },
    { run: { head_branch: "dependabot/github_actions/github/evals-action-v0.2.1" } },
    { run: { head_branch: "dependabot/github_actions/evals-action-a1b2c3d4e" } },
    { run: { head_branch: "dependabot/github_actions/evals-action-a1b2c3d4e5-extra" } },
    { noPr: true },
    { pr: { ...samplePr, user: { login: "someone", type: "User" } } },
    { pr: { ...samplePr, head: { ref: branch, sha: oldPinSha, repo: { full_name: repo } } } },
  ];
  for (const change of cases) {
    const f = fixture({ change });
    const result = completePinValidation({ repo, runId: 99, ...f });
    assert.match(result, /Skipped/);
    assert.deepEqual(f.calls, []);
  }
  const multiple = fixture({ change: { multiplePrs: true } });
  assert.throws(() => completePinValidation({ repo, runId: 99, ...multiple }), /More than one open PR/);
  assert.deepEqual(multiple.calls, []);
});

test("refuses a commit from a different automation identity", () => {
  const f = fixture({ change: { commit: {
    author: { login: "dependabot[bot]" },
    committer: { login: "web-flow" },
    commit: { verification: { verified: false, reason: "unsigned" } },
  } } });
  assert.throws(() => completePinValidation({ repo, runId: 99, ...f }), /verified/);
  assert.deepEqual(f.calls, []);
});

test("rejects incomplete combined PRs, unexpected files, invalid tags, and non-forward pins", () => {
  const invalid = [
    { files: [marketplaceFileChange] },
    { files: [actionFile, actionFile] },
    { files: [actionFile, { ...marketplaceFileChange, status: "renamed" }] },
    { files: [marketplaceFileChange, { ...actionFile, filename: ".github/workflows/validate.yml" }] },
    { actionText: `v0.2.1 ${newPinSha}\nextra\n` },
    { actionText: `v0.2.1-rc.1 ${newPinSha}\n` },
    { actionText: `v0.2.0 ${newPinSha}\n` },
    { oldPrerelease: true },
    { resolved: oldPinSha },
    { comparison: { status: "behind" } },
    { comparison: { status: "diverged" } },
    { marketplaceFailure: 503 },
  ];
  for (const change of invalid) {
    const f = fixture({ kind: "both", change });
    assert.throws(() => completePinValidation({ repo, runId: 99, ...f }));
    assert.deepEqual(f.calls, []);
  }
});

test("trusted pin check accepts a diverged github/evals release only with release proof", () => {
  const author = { login: "copilot-evals-management[bot]", type: "Bot" };
  const oldParent = "1".repeat(40);
  const newParent = "2".repeat(40);
  const sibling = (nextAuthor) => {
    const f = fixture({ kind: "both", change: {
      currentRelease: { tag_name: "copilot-evals-v0.24.60", draft: false, prerelease: true, author },
      nextRelease: { tag_name: "copilot-evals-v0.24.68", draft: false, prerelease: true, author: nextAuthor },
    } });
    Object.assign(f.routes, {
      [`repos/github/evals/compare/${oldPinSha}...${newPinSha}`]: { status: "diverged" },
      [`repos/github/evals/commits/${oldPinSha}`]: { sha: oldPinSha, parents: [{ sha: oldParent }] },
      [`repos/github/evals/commits/${newPinSha}`]: { sha: newPinSha, parents: [{ sha: newParent }] },
      [`repos/github/evals/compare/${oldParent}...${newParent}`]: { status: "ahead" },
      "repos/github/evals": { default_branch: "main" },
      [`repos/github/evals/compare/${newParent}...main`]: { status: "ahead" },
    });
    return f;
  };
  const accepted = sibling(author);
  completePinValidation({ repo, runId: 99, ...accepted });
  assert.deepEqual(accepted.calls[1], ["gh", "pr", "merge", "42", "-R", repo, "--auto", "--squash", "--match-head-commit", headSha]);
  const rejected = sibling({ login: "other[bot]", type: "Bot" });
  // The trusted pin check rejects before the combined planner runs.
  assert.throws(() => completePinValidation({ repo, runId: 99, ...rejected }),
    /^Error: github\/evals: copilot-evals-v0\.24\.68 is diverged relative to the pinned commit and .*release author/);
  assert.deepEqual(rejected.calls, []);
});

test("rejects draft, unknown-channel, or mismatched action releases", () => {
  const invalidCases = [
    { actionRelease: { tag_name: "v0.2.1", draft: true, prerelease: false } },
    { actionRelease: { tag_name: "v0.2.1", draft: false } },
    { actionRelease: { tag_name: "v0.2.1", draft: false, prerelease: "true" } },
    { actionRelease: { tag_name: "v0.2.0", draft: false, prerelease: false } },
    { releaseFailure: { endpoint: actionReleaseEndpoint, status: 404 } },
  ];
  for (const change of invalidCases) {
    const f = fixture({ change });
    assert.throws(() => completePinValidation({ repo, runId: 99, ...f }), /release|HTTP 404/i);
    assert.deepEqual(f.calls, []);
  }
});

test("rejects plugin PRs that alter anything beyond the verified forward pin", () => {
  const badMarketplace = structuredClone(afterMarketplace);
  badMarketplace.plugins[0].description = "unexpected";
  const badPin = structuredClone(afterMarketplace);
  badPin.plugins[0].source.ref = "unknown";
  const lowerVersionPin = structuredClone(afterMarketplace);
  lowerVersionPin.plugins[0].source.ref = "copilot-evals-v0.24.59";
  lowerVersionPin.plugins[0].version = "0.24.59";
  const sameCommit = structuredClone(afterMarketplace);
  sameCommit.plugins[0].source.sha = oldPinSha;
  for (const [marketplace, match] of [
    [badMarketplace, /more than the github\/evals release pin/],
    [badPin, /matching release tag/],
    [lowerVersionPin, /did not advance/],
    [sameCommit, /did not advance/],
  ]) {
    const f = fixture({ kind: "plugin", change: { marketplace } });
    assert.throws(() => completePinValidation({ repo, runId: 99, ...f }), match);
    assert.deepEqual(f.calls, []);
  }
});

test("rejects noncanonical marketplace JSON with duplicate properties", () => {
  const canonical = `${JSON.stringify(afterMarketplace, null, 2)}\n`;
  const duplicate = canonical.replace(
    '      "version": "0.24.68"\n',
    '      "version": "0.24.68",\n      "version": "0.24.68"\n',
  );
  assert.notEqual(duplicate, canonical);
  assert.deepEqual(JSON.parse(duplicate), afterMarketplace);
  const f = fixture({ kind: "plugin", change: { marketplaceText: duplicate } });
  assert.throws(() => completePinValidation({ repo, runId: 99, ...f }), /canonical/i);
  assert.deepEqual(f.calls, []);
});

test("stops if status publication fails and does not enqueue a merge", () => {
  const f = fixture({ kind: "plugin", failStatus: true });
  assert.throws(() => completePinValidation({ repo, runId: 99, ...f }), /status write denied/);
  assert.equal(f.calls.some((call) => call[1] === "pr" && call[2] === "merge"), false);
});

const appBot = "copilot-evals-management[bot]";
function useAppMode(t) {
  const saved = process.env.PIN_BOT_LOGIN;
  t.after(() => {
    if (saved === undefined) delete process.env.PIN_BOT_LOGIN;
    else process.env.PIN_BOT_LOGIN = saved;
  });
  process.env.PIN_BOT_LOGIN = appBot;
}

test("App mode merges a verified current-head Validate run with the App token, including prereleases", (t) => {
  useAppMode(t);
  const prerelease = { oldPrerelease: true, actionRelease: { tag_name: "v0.2.1", draft: false, prerelease: true } };
  for (const [kind, change] of [["action", {}], ["plugin", {}], ["both", {}], ["both", prerelease]]) {
    for (const event of ["pull_request", "workflow_dispatch"]) {
      const f = fixture({ kind, author: appBot, change: { ...change, run: { event } } });
      assert.equal(completePinValidation({ repo, runId: 99, ...f, appToken: "app-token" }), `Merged verified pin PR #42 at ${headSha}.`);
      assert.deepEqual(f.calls, [["gh", "api", "--method", "PUT", `repos/${repo}/pulls/42/merge`, "-f", "merge_method=squash", "-f", `sha=${headSha}`]]);
      assert.equal(f.options[0].env.GH_TOKEN, "app-token");
      assert.equal(f.apiCalls.includes("graphql"), false, "App mode holds with drafts, not auto-merge history");
    }
  }
});

test("App mode skips or refuses PRs it cannot merge safely", (t) => {
  useAppMode(t);
  const run = { event: "pull_request" };
  const samplePr = JSON.parse(fixture({ author: appBot }).api(`repos/${repo}/pulls/42`).body);
  const attempt = (options, appToken = "app-token") => {
    const f = fixture({ kind: "both", ...options });
    return { f, outcome: () => completePinValidation({ repo, runId: 99, ...f, appToken }) };
  };
  for (const [options, message] of [
    [{ change: { run } }, /no matching open automation PR/],
    [{ author: appBot, change: { run, pr: { ...samplePr, draft: true } } }, /no matching open automation PR/],
    [{ author: appBot, change: { run, behindBy: 1 } }, /behind main; the updater refreshes it/],
  ]) {
    const { f, outcome } = attempt(options);
    assert.match(outcome(), message);
    assert.deepEqual(f.calls, []);
  }
  for (const [options, message, appToken] of [
    [{ author: appBot, change: { run, jobs: { jobs: [{ name: "lint", conclusion: "success" }, { name: "evals", conclusion: "skipped" }] } } }, /every job/],
    [{ author: appBot, change: { run, commit: { author: { login: appBot }, committer: { login: "web-flow" } } } }, /verified automation identity/],
    [{ author: appBot, change: { run, compareFiles: [actionFile, marketplaceFileChange, { filename: ".github/workflows/validate.yml", status: "modified" }] } }, /files other than the pins/],
    [{ author: appBot, change: { run, compareFiles: [] } }, /files other than the pins/],
    [{ author: appBot, change: { run } }, /requires PIN_APP_TOKEN/, ""],
  ]) {
    const { f, outcome } = attempt(options, appToken);
    assert.throws(outcome, message);
    assert.deepEqual(f.calls, []);
  }
});

test("workflow runs trusted default-branch code with scoped permissions", () => {
  const workflow = parse(readFileSync(new URL("../workflows/complete-pin-validation.yml", import.meta.url), "utf8"));
  const publisher = parse(readFileSync(new URL("../workflows/update-pins.yml", import.meta.url), "utf8"));
  const validate = parse(readFileSync(new URL("../workflows/validate.yml", import.meta.url), "utf8"));
  assert.deepEqual(workflow.on.workflow_run, { workflows: ["Validate"], types: ["completed"] });
  assert.deepEqual(workflow.permissions, { actions: "read", contents: "write", "pull-requests": "write", statuses: "write", "id-token": "write" });
  assert.deepEqual(validate.permissions, { contents: "read" });
  assert.match(workflow.concurrency.group, /github\.event\.workflow_run\.head_branch == 'automation\/update-plugin-pin'/);
  assert.match(workflow.concurrency.group, /format\('complete-pin-validation-\{0\}', github\.event\.workflow_run\.id\)/);
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.deepEqual(publisher.concurrency, { group: "update-plugin-pin", "cancel-in-progress": false });
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.match(workflow.jobs.validate.if, /github\.repository == 'github\/plugin-marketplace-starter'/);
  assert.match(workflow.jobs.validate.if, /vars\.PIN_AUTOMATION == 'true'/);
  const checkout = workflow.jobs.validate.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, "${{ github.event.repository.default_branch }}");
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(workflow.jobs.validate.steps.at(-1).run, "node .github/scripts/pin-validation.mjs");
  assert.deepEqual(workflow.jobs.validate.environment, { name: "pin-automation", deployment: false });
  const appStep = workflow.jobs.validate.steps.find((step) => step.id === "app");
  assert.equal(workflow.jobs.validate.steps.indexOf(appStep), workflow.jobs.validate.steps.length - 2);
  assert.match(appStep.uses, /^actions\/create-github-app-token@[0-9a-f]{40}$/);
  assert.equal(appStep.if, "vars.PIN_APP_CLIENT_ID != ''");
  assert.deepEqual(appStep.with, {
    "client-id": "${{ vars.PIN_APP_CLIENT_ID }}",
    "private-key": "${{ secrets.PIN_APP_PRIVATE_KEY }}",
    "permission-contents": "write",
    "permission-pull-requests": "write",
  });
  const completeEnv = workflow.jobs.validate.steps.at(-1).env;
  assert.equal(completeEnv.GH_TOKEN, "${{ github.token }}");
  assert.equal(completeEnv.PIN_APP_TOKEN, "${{ steps.app.outputs.token }}");
  for (const env of [completeEnv, validate.jobs["validate-pin"].steps.at(-1).env]) {
    const login = (clientId) => runInNewContext(env.PIN_BOT_LOGIN.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
      vars: { PIN_APP_CLIENT_ID: clientId, PIN_APP_SLUG: "copilot-evals-management" },
      format: (template, value) => template.replace("{0}", value),
    });
    assert.equal(login("client"), "copilot-evals-management[bot]");
    assert.equal(login(""), "github-actions[bot]");
  }
  const pinJob = validate.jobs["validate-pin"];
  assert.match(pinJob.if, /github\.repository == 'github\/plugin-marketplace-starter'/);
  assert.deepEqual(pinJob.permissions, { contents: "read", "pull-requests": "read" });
  const pinCheckout = pinJob.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(pinCheckout.with.ref, "${{ github.event.repository.default_branch }}");
  assert.equal(pinCheckout.with["persist-credentials"], false);
  assert.equal(pinJob.steps.at(-1).run, "node .github/scripts/pin-validation.mjs verify-current-pr");
  assert.equal(validate.jobs.lint.needs, "validate-pin");
  assert.equal(validate.jobs.lint.if, "${{ !cancelled() }}");
  assert.match(validate.jobs.lint.steps[0].if, /needs\.validate-pin\.result/);
});

test("only eligible successful pin runs enter shared completion concurrency or allocate a runner", () => {
  const workflow = parse(readFileSync(new URL("../workflows/complete-pin-validation.yml", import.meta.url), "utf8"));
  const run = {
    id: 99, event: "workflow_dispatch", head_branch: branch, conclusion: "success",
    head_repository: { full_name: repo },
  };
  const cases = [
    { allowed: true },
    { allowed: true, clientId: "client" },
    { change: { event: "pull_request" } },
    { change: { event: "pull_request" }, clientId: "client", allowed: true },
    { change: { event: "push" }, clientId: "client" },
    { change: { event: "pull_request", conclusion: "failure" }, clientId: "client" },
    { change: { conclusion: "failure" } },
    { change: { conclusion: "cancelled" } },
    { change: { head_branch: "feature" } },
    { change: { head_repository: { full_name: "contributor/marketplace" } } },
    { enabled: "false" },
    { repository: "other/marketplace" },
  ];
  for (const { change, enabled = "true", repository = repo, allowed = false, clientId = "" } of cases) {
    const context = {
      github: { repository, event: { workflow_run: { ...run, ...change } } },
      vars: { PIN_AUTOMATION: enabled, PIN_APP_CLIENT_ID: clientId },
      format: (template, value) => template.replace("{0}", value),
    };
    const expression = workflow.concurrency.group.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
    assert.equal(runInNewContext(expression, context), allowed ? "update-plugin-pin" : "complete-pin-validation-99");
    assert.equal(Boolean(runInNewContext(workflow.jobs.validate.if, context)), allowed);
  }
});
