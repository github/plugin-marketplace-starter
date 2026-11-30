import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { githubApi } from "./check-remote-pins.mjs";
import { ACTION_PIN, BRANCH, appMode, botLogin, hasMaintainerHold, parseActionPin, planUpdate, MANUAL_STATUS, verifyForwardRelease } from "./update-pins.mjs";

const canonical = "github/plugin-marketplace-starter";

function parseStableVersion(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) throw new Error("Pin tag must be a stable semantic version.");
  return match.slice(1).map((part) => BigInt(part));
}

function compareVersions(left, right) {
  const a = parseStableVersion(left), b = parseStableVersion(right);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function getJson(api, endpoint) {
  const result = api(endpoint);
  if (result.status !== 200) throw new Error(`${endpoint}: GitHub API returned HTTP ${result.status}.`);
  return JSON.parse(result.body);
}

function validPr(pr, repo, defaultBranch, author) {
  return pr.state === "open" && !pr.draft &&
    pr.user?.login === author && pr.user?.type === "Bot" &&
    pr.head?.repo?.full_name === repo &&
    pr.base?.repo?.full_name === repo && pr.base?.ref === defaultBranch;
}

function content(api, endpoint) {
  const response = api(endpoint);
  if (response.status !== 200) throw new Error(`${endpoint}: GitHub API returned HTTP ${response.status}.`);
  return response.body;
}

function verifyActionPin(api, repo, base, head) {
  const at = (ref) => parseActionPin(content(api, `repos/${repo}/contents/${ACTION_PIN}?ref=${ref}`));
  const old = at(base), next = at(head);
  if (compareVersions(next.tag.slice(1), old.tag.slice(1)) <= 0) throw new Error("Action tag must advance.");
  const release = (tag) => {
    const result = getJson(api, `repos/github/evals-action/releases/tags/${tag}`);
    if (result.tag_name !== tag || result.draft !== false || typeof result.prerelease !== "boolean") throw new Error("Unknown Action release channel.");
    return result;
  };
  const nextRelease = release(next.tag);
  const oldRelease = release(old.tag);
  if (oldRelease.prerelease !== nextRelease.prerelease) throw new Error("Action release changed channels.");
  if (getJson(api, `repos/github/evals-action/commits/${next.tag}`).sha !== next.sha) throw new Error("Action release tag does not resolve to the proposed pin.");
  verifyForwardRelease(api, "github/evals-action", { ...old, release: oldRelease }, { ...next, release: nextRelease });
  return !nextRelease.prerelease;
}

function marketplaceContent(api, endpoint) {
  const text = content(api, endpoint);
  const data = JSON.parse(text);
  if (`${JSON.stringify(data, null, 2)}\n` !== text) throw new Error("marketplace.json isn't in canonical 2-space JSON format.");
  return data;
}

function verifyPluginPin(api, repo, pr, head) {
  const baseEndpoint = `repos/${repo}/contents/marketplace.json?ref=${pr.base.sha}`;
  const headEndpoint = `repos/${repo}/contents/marketplace.json?ref=${head}`;
  const before = marketplaceContent(api, baseEndpoint);
  const after = marketplaceContent(api, headEndpoint);
  const findPin = (data) => {
    const matches = data.plugins?.filter((plugin) => plugin.name === "eval" && plugin.source?.repo === "github/evals");
    if (matches?.length !== 1) throw new Error("marketplace.json must contain exactly one github/evals eval plugin.");
    return matches[0];
  };
  const oldPin = findPin(before);
  const newPin = findPin(after);
  const parsePin = (entry) => {
    const match = /^copilot-evals-v(\d+\.\d+\.\d+)$/.exec(entry.source?.ref ?? "");
    if (!match || entry.version !== match[1] || !/^[0-9a-f]{40}$/.test(entry.source?.sha ?? "")) throw new Error("Plugin pin must contain a matching release tag, version, and full SHA.");
    return { tag: entry.source.ref, version: entry.version, sha: entry.source.sha };
  };
  const old = parsePin(oldPin), next = parsePin(newPin);
  if (compareVersions(next.version, old.version) <= 0 || old.tag === next.tag || old.sha === next.sha) throw new Error("Plugin pin did not advance.");
  const release = (tag) => {
    const result = getJson(api, `repos/github/evals/releases/tags/${encodeURIComponent(tag)}`);
    if (result.tag_name !== tag || result.draft !== false || typeof result.prerelease !== "boolean") {
      throw new Error(`Plugin pin release ${tag} is missing, unpublished, or has an unknown channel.`);
    }
    return result;
  };
  const oldRelease = release(old.tag);
  const nextRelease = release(next.tag);
  if (oldRelease.prerelease !== nextRelease.prerelease) throw new Error("Plugin pin release changed channels.");
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const expected = clone(before);
  const expectedPin = findPin(expected);
  expectedPin.source.ref = next.tag;
  expectedPin.source.sha = next.sha;
  expectedPin.version = next.version;
  if (JSON.stringify(expected) !== JSON.stringify(after)) throw new Error("Plugin PR changes more than the github/evals release pin.");
  if (getJson(api, `repos/github/evals/commits/${encodeURIComponent(next.tag)}`).sha !== next.sha) throw new Error("Plugin release tag does not resolve to the proposed pin.");
  verifyForwardRelease(api, "github/evals", { ...old, release: oldRelease }, { ...next, release: nextRelease });
}

function getPullRequest(api, repo, branch) {
  const owner = repo.split("/")[0];
  const matches = getJson(api, `repos/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`);
  if (!Array.isArray(matches)) throw new Error("Pull request list response is not an array.");
  if (matches.length > 1) throw new Error("More than one open PR uses the automation branch.");
  return matches.length ? getJson(api, `repos/${repo}/pulls/${matches[0].number}`) : undefined;
}

function verifyPinPr(api, repo, pr, headBranch, headSha, defaultBranch) {
  const bot = botLogin();
  if (!validPr(pr, repo, defaultBranch, bot)) throw new Error("Pin PR isn't open from the expected automation identity and base.");
  if (pr.head?.ref !== headBranch || pr.head?.sha !== headSha) throw new Error("Pin PR head doesn't match the inspected head.");
  const commit = getJson(api, `repos/${repo}/commits/${headSha}`);
  if (commit.author?.login !== bot || commit.committer?.login !== bot) {
    throw new Error("PR head commit was not authored and committed by the expected verified automation identity.");
  }
  const endpoint = `repos/${repo}/pulls/${pr.number}`;
  const files = getJson(api, `${endpoint}/files?per_page=100&page=1`);
  let autoMergeEligible = true;
  if (!Array.isArray(files) || files.length !== pr.changed_files || !files.length || files.length > 2 ||
    new Set(files.map((file) => file.filename)).size !== files.length) throw new Error("Incomplete or unexpected pin PR file list.");
  for (const file of files) {
    if (file.status !== "modified") throw new Error("Pin PRs may only modify existing pins.");
    if (file.filename === "marketplace.json") verifyPluginPin(api, repo, pr, headSha);
    else if (file.filename === ACTION_PIN) autoMergeEligible = verifyActionPin(api, repo, pr.base.sha, headSha);
    else throw new Error("Unexpected changed file in pin PR.");
  }
  const plan = planUpdate({
    text: content(api, `repos/${repo}/contents/marketplace.json?ref=${pr.base.sha}`),
    actionText: content(api, `repos/${repo}/contents/${ACTION_PIN}?ref=${pr.base.sha}`),
    api,
  });
  if (plan.blocked) throw new Error(`Combined pin plan is blocked: ${plan.blocked}`);
  if (plan.text !== content(api, `repos/${repo}/contents/marketplace.json?ref=${headSha}`) ||
      plan.actionText !== content(api, `repos/${repo}/contents/${ACTION_PIN}?ref=${headSha}`)) {
    throw new Error("Pin PR no longer matches the current combined pin plan.");
  }
  const current = getJson(api, endpoint);
  if (!validPr(current, repo, defaultBranch, bot) || current.head?.sha !== headSha || current.head?.ref !== headBranch || current.base.sha !== pr.base.sha) {
    throw new Error("PR head changed during inspection.");
  }
  return { pr: current, autoMergeEligible };
}

export function verifyCurrentPinPr({ api = githubApi, repo, event, prNumber, branch, headSha }) {
  if (repo !== canonical) throw new Error("Invalid repository.");
  let pr;
  if (!["pull_request", "workflow_dispatch"].includes(event) || branch !== BRANCH) return "Skipped a Validate run unrelated to pin automation.";
  if (event === "pull_request") {
    if (!/^\d+$/.test(String(prNumber ?? ""))) throw new Error("Invalid pull request number.");
    pr = getJson(api, `repos/${repo}/pulls/${prNumber}`);
    if (typeof pr.head?.repo?.full_name === "string" && pr.head.repo.full_name !== repo) {
      return "Skipped a fork PR unrelated to pin automation.";
    }
  } else {
    pr = getPullRequest(api, repo, branch);
  }
  if (!/^[0-9a-f]{40}$/.test(headSha ?? "")) throw new Error("Invalid pin PR head SHA.");
  if (!pr) throw new Error("No open pin PR exists for the validated head.");
  const defaultBranch = getJson(api, `repos/${repo}`).default_branch;
  verifyPinPr(api, repo, pr, branch, headSha, defaultBranch);
  return `Validated pin PR #${pr.number} at ${headSha}.`;
}

export function completePinValidation({ api = githubApi, repo, runId, execute = run, appToken = process.env.PIN_APP_TOKEN }) {
  if (repo !== canonical || !/^\d+$/.test(String(runId ?? ""))) throw new Error("Invalid repository or workflow run ID.");
  const bot = botLogin();
  const app = appMode();
  const workflow = getJson(api, `repos/${repo}/actions/workflows/validate.yml`);
  if (workflow.path !== ".github/workflows/validate.yml") throw new Error("Unexpected Validate workflow path.");
  const runData = getJson(api, `repos/${repo}/actions/runs/${runId}`);
  if (runData.workflow_id !== workflow.id || runData.path !== workflow.path) throw new Error("Validate run did not come from the expected workflow.");
  const trustedEvent = runData.event === "workflow_dispatch" || app && runData.event === "pull_request";
  if (!trustedEvent || runData.head_branch !== BRANCH) {
    return "Skipped a Validate run unrelated to pin automation.";
  }
  if (runData.repository?.full_name !== repo || runData.head_repository?.full_name !== repo || !/^[0-9a-f]{40}$/.test(runData.head_sha ?? "")) {
    return "Skipped a Validate run that is not for a commit in the canonical repository.";
  }
  if (runData.status !== "completed" || runData.conclusion !== "success") return "Skipped an unsuccessful Validate run.";
  const defaultBranch = getJson(api, `repos/${repo}`).default_branch;
  const pr = getPullRequest(api, repo, runData.head_branch);
  if (!pr || !validPr(pr, repo, defaultBranch, bot)) return "Skipped because no matching open automation PR exists.";
  if (pr.head?.ref !== runData.head_branch || pr.head?.sha !== runData.head_sha) return "Skipped a stale Validate run for an older PR head.";
  const jobs = getJson(api, `repos/${repo}/actions/runs/${runId}/jobs?per_page=100&page=1`).jobs;
  if (!Array.isArray(jobs) || !jobs.some((job) => job.name === "lint" && job.conclusion === "success") || jobs.some((job) => job.conclusion !== "success")) throw new Error("Validate did not finish with every job, including lint, successful.");
  const { pr: current, autoMergeEligible } = verifyPinPr(api, repo, pr, runData.head_branch, runData.head_sha, defaultBranch);
  const number = current.number;
  if (app) {
    // Without a human reviewer, bind the merged change to this exact head: up to date, and only pin files changed.
    const comparison = getJson(api, `repos/${repo}/compare/${encodeURIComponent(defaultBranch)}...${runData.head_sha}`);
    if (comparison.behind_by !== 0) {
      return `Skipped pin PR #${number} because its head is behind ${defaultBranch}; the updater refreshes it.`;
    }
    if (!Array.isArray(comparison.files) || !comparison.files.length ||
        comparison.files.some((file) => file.status !== "modified" || !["marketplace.json", ACTION_PIN].includes(file.filename))) {
      throw new Error(`Pin PR head changes files other than the pins compared with ${defaultBranch}.`);
    }
    if (!appToken) throw new Error("App mode requires PIN_APP_TOKEN to merge.");
    execute("gh", ["api", "--method", "PUT", `repos/${repo}/pulls/${number}/merge`, "-f", "merge_method=squash", "-f", `sha=${runData.head_sha}`], { env: { ...process.env, GH_TOKEN: appToken } });
    return `Merged verified pin PR #${number} at ${runData.head_sha}.`;
  }
  const held = autoMergeEligible && hasMaintainerHold(api, repo, number);
  if (!autoMergeEligible && current.auto_merge?.enabled_by?.login === bot) {
    execute("gh", ["pr", "merge", String(number), "-R", repo, "--disable-auto"]);
  }
  execute("gh", [
    "api", "--method", "POST", `repos/${repo}/statuses/${runData.head_sha}`,
    "-f", "state=success", "-f", "context=lint", "-f", `target_url=${runData.html_url}`,
    "-f", `description=${autoMergeEligible ? "Validate passed for the exact pin PR head." : MANUAL_STATUS}`,
  ]);
  if (!autoMergeEligible) return `Validated pin PR #${number} at ${runData.head_sha}; Action prerelease is not eligible for auto-merge.`;
  if (held) return `Validated pin PR #${number} at ${runData.head_sha}; auto-merge is held by a maintainer.`;
  execute("gh", ["pr", "merge", String(number), "-R", repo, "--auto", "--squash", "--match-head-commit", runData.head_sha]);
  return `Enabled auto-merge for verified pin PR #${number} at ${runData.head_sha}.`;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error || result.status !== 0) throw new Error(`${command} failed (exit ${result.status ?? result.error?.code}).`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  try {
    const result = process.argv[2] === "verify-current-pr"
      ? verifyCurrentPinPr({
        repo: process.env.GITHUB_REPOSITORY,
        event: process.env.PIN_VALIDATION_EVENT,
        prNumber: process.env.PIN_PR_NUMBER,
        branch: process.env.PIN_PR_BRANCH,
        headSha: process.env.PIN_PR_HEAD_SHA,
      })
      : completePinValidation({ repo: process.env.GITHUB_REPOSITORY, runId: process.env.WORKFLOW_RUN_ID });
    console.log(result);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
