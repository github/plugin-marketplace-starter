import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { githubApi } from "./check-remote-pins.mjs";

export const BRANCH = "automation/update-plugin-pin";
export const ACTION_PIN = ".github/evals-action.pin";
export const MANUAL_STATUS = "Validate passed; Action prerelease requires a manual merge.";
const pinFiles = ["marketplace.json", ACTION_PIN];
const ACTIONS_BOT = "github-actions[bot]";
const safeReleaseTag = (tag) => typeof tag === "string" && /^[A-Za-z0-9._-]+$/.test(tag);
class PinBlocked extends Error {}

function parseApiJson(body, endpoint) {
  try {
    return JSON.parse(body);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new PinBlocked(`${endpoint}: GitHub API returned invalid JSON.`);
  }
}

function getJson(api, endpoint, query) {
  const response = query === undefined ? api(endpoint) : api(endpoint, undefined, "POST", query);
  if (response.status !== 200) throw new PinBlocked(`${endpoint}: GitHub API returned HTTP ${response.status}.`);
  return parseApiJson(response.body, endpoint);
}

// App mode publishes and merges pin PRs as a GitHub App bot so no maintainer step is needed.
export function botLogin() {
  const login = process.env.PIN_BOT_LOGIN || ACTIONS_BOT;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\[bot\]$/.test(login)) throw new Error("PIN_BOT_LOGIN must be a GitHub App bot login.");
  return login;
}

export const appMode = () => botLogin() !== ACTIONS_BOT;

// GitHub records squash and rebase auto-merge enablement as distinct event types.
const AUTO_MERGE_ENABLED_EVENTS = new Set(["AutoMergeEnabledEvent", "AutoSquashEnabledEvent", "AutoRebaseEnabledEvent"]);

export function hasMaintainerHold(api, repo, number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid PR number for auto-merge history.");
  const [owner, name] = repo.split("/");
  const result = getJson(api, "graphql", `query {
    repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
      pullRequest(number: ${number}) {
        timelineItems(last: 1, itemTypes: [AUTO_MERGE_DISABLED_EVENT, AUTO_MERGE_ENABLED_EVENT, AUTO_SQUASH_ENABLED_EVENT, AUTO_REBASE_ENABLED_EVENT]) {
          nodes { __typename ... on AutoMergeDisabledEvent { disabler { login } } }
        }
      }
    }
  }`);
  const events = result?.data?.repository?.pullRequest?.timelineItems?.nodes;
  if (result?.errors || !Array.isArray(events) || events.length > 1) throw new Error("Could not verify auto-merge history.");
  if (!events.length || AUTO_MERGE_ENABLED_EVENTS.has(events[0]?.__typename)) return false;
  const event = events[0];
  if (event?.__typename !== "AutoMergeDisabledEvent" ||
      (event.disabler !== null && (typeof event.disabler?.login !== "string" || !event.disabler.login))) {
    throw new Error("Could not verify auto-merge history.");
  }
  return event.disabler !== null && event.disabler.login !== botLogin();
}

// App mode merges without GitHub auto-merge, so a maintainer holds a pin PR by converting it to a draft.
function isHeld(api, repo, pr) {
  return appMode() ? pr.draft === true : hasMaintainerHold(api, repo, pr.number);
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const semver = (tag, prefix) => {
  if (!safeReleaseTag(tag)) return null;
  const match = new RegExp(`^${escapeRegExp(prefix)}(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$`).exec(tag ?? "");
  return match && match.slice(1).map(Number);
};
const compareSemver = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export function newestRelease(releases, prefix, prerelease) {
  return releases
    .filter((release) => release.draft === false && release.prerelease === prerelease && semver(release.tag_name, prefix))
    .sort((a, b) => compareSemver(semver(b.tag_name, prefix), semver(a.tag_name, prefix)))[0];
}

export function parseActionPin(text) {
  const match = /^(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)) ([0-9a-f]{40})\n$/.exec(text);
  if (!match || match[0] !== text) throw new PinBlocked("Action pin must contain one release tag and full commit SHA.");
  return { tag: match[1], sha: match[2] };
}

const fullSha = (value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const relation = (api, repo, base, head) => {
  const status = getJson(api, `repos/${repo}/compare/${base}...${head}`)?.status;
  return ["ahead", "behind", "diverged", "identical"].includes(status) ? status : "unknown";
};

// github/evals publishes each release as a single-parent commit off its default branch, so
// successive release commits diverge. Accept that shape only with release-bot and lineage proof.
export function verifyForwardRelease(api, repo, from, to) {
  const status = relation(api, repo, from.sha, to.sha);
  if (status === "ahead") return;
  const message = `${repo}: ${to.tag} is ${status} relative to the pinned commit`;
  if (status !== "diverged" || repo !== "github/evals") throw new PinBlocked(`${message}.`);
  const blocked = (reason) => new PinBlocked(`${message} and ${reason}.`);
  const author = from.release?.author;
  if (author?.type !== "Bot" || typeof author.login !== "string" || !author.login ||
      to.release?.author?.type !== "Bot" || to.release.author.login !== author.login) {
    throw blocked("its release author does not match the pinned release bot");
  }
  const parent = (sha) => {
    const commit = getJson(api, `repos/${repo}/commits/${sha}`);
    if (commit?.sha !== sha || !Array.isArray(commit.parents) || commit.parents.length !== 1 || !fullSha(commit.parents[0]?.sha)) {
      throw blocked("a release commit does not have exactly one parent");
    }
    return commit.parents[0].sha;
  };
  const fromSource = parent(from.sha), toSource = parent(to.sha);
  if (relation(api, repo, fromSource, toSource) !== "ahead") throw blocked("its source commit does not advance the pinned release source");
  const branch = getJson(api, `repos/${repo}`)?.default_branch;
  if (!safeReleaseTag(branch) || !["ahead", "identical"].includes(relation(api, repo, toSource, branch))) {
    throw blocked("its source commit is not on the default branch");
  }
}

function releaseUpdate(api, repo, tag, sha, prefix) {
  const read = (endpoint) => {
    try {
      return api(endpoint);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new PinBlocked(`${endpoint}: ${error.message}`);
    }
  };
  const releases = [];
  for (let page = 1; ; page++) {
    const batch = getJson(read, `repos/${repo}/releases?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new PinBlocked(`${repo}: releases response is not an array.`);
    if (batch.some((release) => !release || typeof release.tag_name !== "string" ||
        typeof release.draft !== "boolean" || typeof release.prerelease !== "boolean")) {
      throw new PinBlocked(`${repo}: releases response contains invalid metadata.`);
    }
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  let current = releases.find((release) => release.tag_name === tag);
  if (!current) {
    const endpoint = `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
    const response = read(endpoint);
    if (response.status === 404) throw new PinBlocked(`${repo}: no release for ${tag}, so its channel is unknown.`);
    if (response.status !== 200) throw new PinBlocked(`${endpoint}: GitHub API returned HTTP ${response.status}.`);
    current = parseApiJson(response.body, endpoint);
  }
  if (current?.tag_name !== tag || current.draft !== false || typeof current.prerelease !== "boolean") throw new PinBlocked(`${repo}: release channel for ${tag} is unknown.`);
  const next = newestRelease(releases, prefix, current.prerelease);
  if (!next || compareSemver(semver(next.tag_name, prefix), semver(tag, prefix)) <= 0) return;
  const nextSha = getJson(read, `repos/${repo}/commits/${encodeURIComponent(next.tag_name)}`)?.sha;
  if (!fullSha(nextSha)) throw new PinBlocked(`${repo}: ${next.tag_name} did not resolve to a full commit SHA.`);
  verifyForwardRelease(read, repo, { tag, sha, release: current }, { tag: next.tag_name, sha: nextSha, release: next });
  return { repo, from: { tag, sha }, to: { tag: next.tag_name, sha: nextSha } };
}

export function planUpdate({ text, actionText, api = githubApi }) {
  const data = JSON.parse(text);
  if (`${JSON.stringify(data, null, 2)}\n` !== text) throw new Error("marketplace.json isn't in canonical 2-space JSON format.");
  const entry = data.plugins?.find((plugin) => plugin.name === "eval" && plugin.source?.repo === "github/evals");
  const match = /^copilot-evals-v(\d+\.\d+\.\d+)$/.exec(entry?.source.ref ?? "");
  if (!match || !semver(entry.source.ref, "copilot-evals-v") || entry.version !== match[1] || !/^[0-9a-f]{40}$/.test(entry.source.sha ?? "")) return { blocked: "The github/evals plugin pin must have a matching semver ref, version and full SHA." };
  try {
    const pin = parseActionPin(actionText);
    const plugin = releaseUpdate(api, "github/evals", entry.source.ref, entry.source.sha, "copilot-evals-v");
    const action = releaseUpdate(api, "github/evals-action", pin.tag, pin.sha, "v");
    if (plugin) {
      entry.source.ref = plugin.to.tag;
      entry.source.sha = plugin.to.sha;
      entry.version = plugin.to.tag.slice("copilot-evals-v".length);
    }
    const changes = [plugin, action].filter(Boolean);
    return {
      text: `${JSON.stringify(data, null, 2)}\n`,
      actionText: action ? `${action.to.tag} ${action.to.sha}\n` : actionText,
      changes,
      title: changes.length ? `chore(deps): update ${changes.map((c) => `${c.repo} to ${c.to.tag}`).join(" and ")}` : "",
      body: changes.map((c) => `- ${c.repo}: ${c.from.tag} to ${c.to.tag} ([changes](https://github.com/${c.repo}/compare/${c.from.sha}..${c.to.sha})).\n`).join("") +
        (appMode() ? "\nMerges automatically after every Validate check passes on this exact head. Convert it to a draft to hold it.\n" : "\nCodeOwner approval and required checks are mandatory.\n"),
    };
  } catch (error) {
    if (!(error instanceof PinBlocked)) throw error;
    return { blocked: error.message };
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options });
  if (result.error || result.status !== 0) throw new Error(`${command} ${args[0]} failed (exit ${result.status ?? result.error?.code}).`);
  return result.stdout.trim();
}

export function planPublish({ main, localTree, remote }) {
  if (!remote) return "push";
  const bot = botLogin();
  if (remote.authors.some((author) => author !== bot)) throw new Error(`${BRANCH} contains commits not authored and committed by ${bot}.`);
  return remote.tree === localTree && remote.aheadBy === 1 && remote.behindBy === 0 && remote.parents.length === 1 && remote.parents[0] === main ? "skip" : "push";
}

function openPr(api, repo) {
  const [owner] = repo.split("/");
  const prs = getJson(api, `repos/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(BRANCH)}`);
  if (prs.length > 1) throw new Error(`More than one open PR uses ${BRANCH}.`);
  const pr = prs[0];
  const bot = botLogin();
  if (pr && (pr.user?.login !== bot || pr.user?.type !== "Bot" || pr.head?.repo?.full_name !== repo || pr.base?.ref !== pr.base?.repo?.default_branch)) {
    throw new Error(`Open PR #${pr.number} is not the expected ${bot} PR against the default branch.`);
  }
  return pr;
}

function reconcileOpenPr(api, repo, execute, { blocked, dryRun }) {
  if (dryRun) return;
  const pr = openPr(api, repo);
  if (!pr) return;
  const endpoint = `repos/${repo}/pulls/${pr.number}`;
  const current = getJson(api, endpoint);
  if (current.state !== "open" || current.head?.sha !== pr.head?.sha) throw new Error(`Open PR #${pr.number} changed during pin-plan reconciliation.`);
  if (current.auto_merge) execute("gh", ["pr", "merge", String(pr.number), "-R", repo, "--disable-auto"]);
  if (blocked) return `Pin PR #${pr.number} will not auto-merge because the release plan is blocked.`;
  if (isHeld(api, repo, current)) return `Pin PR #${pr.number} is held by a maintainer; leaving it open.`;
  const beforeClose = getJson(api, endpoint);
  if (beforeClose.state !== "open" || beforeClose.head?.sha !== pr.head?.sha) throw new Error(`Open PR #${pr.number} changed before stale pin-plan cleanup.`);
  if (appMode() && beforeClose.draft === true) return `Pin PR #${pr.number} is held by a maintainer; leaving it open.`;
  execute("gh", ["pr", "close", String(pr.number), "-R", repo, "--comment", "Closing obsolete pin PR because the current release plan has no update."]);
  return `Closed obsolete pin PR #${pr.number}.`;
}

function remoteBranch(api, repo, main) {
  const response = api(`repos/${repo}/branches/${encodeURIComponent(BRANCH)}`);
  if (response.status === 404) return undefined;
  if (response.status !== 200) throw new Error(`${BRANCH}: GitHub API returned HTTP ${response.status}.`);
  const { commit } = JSON.parse(response.body);
  const comparison = getJson(api, `repos/${repo}/compare/${main}...${commit.sha}`);
  if (comparison.commits.length !== comparison.ahead_by) throw new Error(`${BRANCH} has too many commits to verify.`);
  return { sha: commit.sha, tree: commit.commit.tree.sha, parents: commit.parents.map((parent) => parent.sha), aheadBy: comparison.ahead_by, behindBy: comparison.behind_by, authors: comparison.commits.flatMap((entry) => [entry.author?.login, entry.committer?.login]) };
}

function validationRuns(api, repo, head, events) {
  const eventFilter = events.length === 1 ? `&event=${events[0]}` : "";
  const result = getJson(api, `repos/${repo}/actions/workflows/validate.yml/runs?branch=${encodeURIComponent(BRANCH)}${eventFilter}&per_page=100`);
  if (!Array.isArray(result.workflow_runs)) throw new Error("Validate workflow-runs response is not an array.");
  return result.workflow_runs.filter((run) =>
    events.includes(run.event) &&
    run.head_repository?.full_name === repo &&
    run.head_branch === BRANCH &&
    run.head_sha === head,
  );
}

function newestRun(matching) {
  if (matching.length < 2) return matching[0];
  const timestamps = matching.map((run) => Date.parse(run.created_at ?? ""));
  if (timestamps.some((timestamp) => !Number.isFinite(timestamp))) throw new Error("Matching Validate runs are missing valid creation timestamps.");
  return matching
    .map((run, index) => ({ run, timestamp: timestamps[index] }))
    .sort((a, b) => b.timestamp - a.timestamp || Number(b.run.run_number ?? b.run.id) - Number(a.run.run_number ?? a.run.id))[0].run;
}

// GitHub reruns a workflow run at most 50 times and only within 30 days of its creation (a day of margin is kept).
// Past either limit, an unchanged App head is republished so its pull_request event starts a new run.
function appValidationRetry(api, repo, head, now) {
  // A rerun keeps its creation time, so any current-head run may be the active one.
  const runs = validationRuns(api, repo, head, ["pull_request", "workflow_dispatch"]);
  if (runs.some((entry) => entry.status !== "completed")) return { active: true };
  const run = newestRun(runs.filter((entry) => entry.event === "pull_request"));
  if (!run) return {};
  const rerunnable = Number.isSafeInteger(run.run_attempt) && run.run_attempt < 50 && now - Date.parse(run.created_at ?? "") < 29 * 86_400_000;
  return rerunnable ? { run } : { fresh: true };
}

function completionHasTakenEffect(api, repo, pr, head, validation) {
  const current = getJson(api, `repos/${repo}/pulls/${pr.number}`);
  if (current.state !== "open" || current.head?.sha !== head) throw new Error(`Open PR #${pr.number} changed during completion verification.`);
  if (typeof validation.html_url !== "string" || !validation.html_url || validation.conclusion !== "success") return false;
  const statuses = getJson(api, `repos/${repo}/commits/${head}/statuses?per_page=100`);
  if (!Array.isArray(statuses)) throw new Error("Commit statuses response is not an array.");
  const bot = botLogin();
  return statuses.some((status) =>
    status.context === "lint" &&
    status.state === "success" &&
    status.target_url === validation.html_url &&
    status.creator?.login === bot &&
    (status.description === MANUAL_STATUS ? current.auto_merge?.enabled_by?.login !== bot : Boolean(current.auto_merge)),
  );
}

function commitEmail(api, bot) {
  if (!appMode()) return "41898282+github-actions[bot]@users.noreply.github.com";
  const user = getJson(api, `users/${encodeURIComponent(bot)}`);
  if (user.login !== bot || user.type !== "Bot" || !Number.isSafeInteger(user.id) || user.id <= 0) throw new Error(`${bot} is not a GitHub App bot account.`);
  return `${user.id}+${bot}@users.noreply.github.com`;
}

export function publish(api, repo, { title, bodyFile, execute = run, wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), now = Date.now }) {
  if (!title || !bodyFile || !process.env.GH_TOKEN) throw new Error("Publication requires a title, body file, and GH_TOKEN.");
  const bot = botLogin();
  const pr = openPr(api, repo);
  const heldMessage = `Pin PR #${pr?.number} is held by a maintainer; no update or validation was dispatched.`;
  if (pr && isHeld(api, repo, pr)) return heldMessage;
  const base = pr?.base.ref ?? getJson(api, `repos/${repo}`).default_branch;
  const main = execute("git", ["rev-parse", "HEAD"]);
  const remote = remoteBranch(api, repo, main);
  if (pr && (!remote || pr.head?.sha !== remote.sha)) throw new Error(`Open PR #${pr.number} does not match the current ${BRANCH} head.`);
  if (!execute("git", ["status", "--porcelain", "--", ...pinFiles])) throw new Error("No pin change to publish.");
  if (remote) planPublish({ main, localTree: "", remote });
  execute("git", ["add", "--", ...pinFiles]);
  execute("git", ["-c", `user.name=${bot}`, "-c", `user.email=${commitEmail(api, bot)}`, "commit", "--quiet", "--only", "-m", title, "--", ...pinFiles]);
  const localHead = execute("git", ["rev-parse", "HEAD"]);
  let decision = planPublish({ main, localTree: execute("git", ["rev-parse", "HEAD^{tree}"]), remote });
  const currentPr = pr && (decision === "push" || appMode()) ? getJson(api, `repos/${repo}/pulls/${pr.number}`) : undefined;
  if (currentPr && (currentPr.state !== "open" || currentPr.head?.sha !== remote.sha)) throw new Error(`Open PR #${pr.number} changed during publication.`);
  if (appMode() && currentPr?.draft === true) return heldMessage;
  const retry = appMode() && pr && decision === "skip" ? appValidationRetry(api, repo, remote.sha, now()) : undefined;
  if (retry?.fresh) decision = "push";
  if (decision === "push" && currentPr?.auto_merge) execute("gh", ["pr", "merge", String(pr.number), "-R", repo, "--disable-auto"]);
  if (decision === "push") {
    const auth = Buffer.from(`x-access-token:${process.env.GH_TOKEN}`).toString("base64");
    console.log(`::add-mask::${auth}`);
    execute("git", ["push", "--quiet", `--force-with-lease=refs/heads/${BRANCH}:${remote?.sha ?? ""}`, "origin", `HEAD:refs/heads/${BRANCH}`], {
      env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}` },
    });
  }
  if (pr) execute("gh", ["api", "--method", "PATCH", `repos/${repo}/pulls/${pr.number}`, "-f", `title=${title}`, "-F", `body=@${bodyFile}`]);
  else execute("gh", ["pr", "create", "-R", repo, "--base", base, "--head", BRANCH, "--title", title, "--body-file", bodyFile]);
  const publishedHead = decision === "push" ? localHead : remote.sha;
  let current = openPr(api, repo);
  for (let attempt = 1; decision === "push" && current?.head?.sha !== publishedHead && attempt <= 5; attempt++) {
    wait(attempt * 1000);
    current = openPr(api, repo);
  }
  if (!current || current.head?.sha !== publishedHead) throw new Error(`No open PR found at the published ${BRANCH} head.`);
  if (appMode()) {
    // App pushes and PR creation start Validate through pull_request events. To retry an unchanged head, rerun the
    // PR's own run so the retry lands in the PR's check suite; dispatch only when no pull_request run exists. Past
    // GitHub's rerun limits, the fresh head pushed above starts a new pull_request run instead.
    const awaiting = `Pin PR #${current.number} is awaiting Validate; it merges automatically after every check passes.`;
    if (!retry || retry.fresh) return awaiting;
    if (retry.active) return `Pin PR #${current.number} already has a current-head Validate run.`;
    if (retry.run) execute("gh", ["run", "rerun", String(retry.run.id), "-R", repo]);
    else execute("gh", ["workflow", "run", "validate.yml", "-R", repo, "--ref", BRANCH]);
    return awaiting;
  }
  const existingValidation = decision === "skip" && pr ? newestRun(validationRuns(api, repo, publishedHead, ["workflow_dispatch"])) : undefined;
  const validationActive = existingValidation && ["queued", "in_progress", "waiting"].includes(existingValidation.status);
  const completionApplied = existingValidation?.status === "completed" && completionHasTakenEffect(api, repo, current, publishedHead, existingValidation);
  if (!validationActive && !completionApplied) execute("gh", ["workflow", "run", "validate.yml", "-R", repo, "--ref", BRANCH]);
  if (validationActive || completionApplied) return `Pin PR #${current.number} already has a current-head Validate run.`;
  return `Pin PR #${current.number} is awaiting Validate and CodeOwner approval.`;
}

function output(values) {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value ?? ""}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
}

export function main(argv, api = githubApi, execute = run) {
  const [command, ...rest] = argv;
  const args = {};
  for (let index = 0; index < rest.length; index += 2) args[rest[index].replace(/^--/, "")] = rest[index + 1];
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY must name this repository.");
  if (command === "update") {
    const text = readFileSync("marketplace.json", "utf8");
    const actionText = readFileSync(ACTION_PIN, "utf8");
    const plan = planUpdate({ text, actionText, api });
    const dryRun = process.env.PIN_AUTOMATION_DRY_RUN === "true";
    if (plan.blocked) {
      output({ blocked: true, reason: plan.blocked.replace(/[\r\n]+/g, " ") });
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Pin update blocked\n\n${plan.blocked}\n`);
      const reconciliation = reconcileOpenPr(api, repo, execute, { blocked: true, dryRun });
      if (reconciliation) console.log(reconciliation);
      throw new Error(`Pin update blocked: ${plan.blocked}`);
    }
    if (plan.text !== text) writeFileSync("marketplace.json", plan.text);
    if (plan.actionText !== actionText) writeFileSync(ACTION_PIN, plan.actionText);
    const reconciliation = plan.changes.length ? undefined : reconcileOpenPr(api, repo, execute, { blocked: false, dryRun });
    if (args["body-file"]) writeFileSync(args["body-file"], plan.body);
    output({ blocked: false, changed: plan.changes.length > 0, title: plan.title });
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, plan.changes.length ? `### Pin update\n\n${plan.body}` : `### Pin update\n\nPin is current.${reconciliation ? ` ${reconciliation}` : ""}\n`);
  } else if (command === "publish") {
    console.log(publish(api, repo, { title: args.title, bodyFile: args["body-file"] }));
  } else {
    throw new Error("Usage: update-pins.mjs update [--body-file F] | publish --title T --body-file F");
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
