import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { ACTION_PIN, BRANCH, MANUAL_STATUS, hasMaintainerHold, main, newestRelease, planPublish, planUpdate, publish } from "./update-pins.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sha = (digit) => digit.repeat(40);
const actionText = `v0.2.1 ${sha("a")}\n`;
const actionReleases = "repos/github/evals-action/releases?per_page=100&page=1";
const validationRunsEndpoint = `repos/o/r/actions/workflows/validate.yml/runs?branch=${encodeURIComponent(BRANCH)}&event=workflow_dispatch&per_page=100`;
const marketplace = `${JSON.stringify({
  name: "demo",
  plugins: [
    { name: "local", source: "./plugins/local" },
    { name: "eval", source: { source: "github", repo: "github/evals", path: "packages/plugin", ref: "copilot-evals-v0.24.60", sha: sha("1") }, version: "0.24.60" },
  ],
}, null, 2)}\n`;
const release = (tag_name, extra = {}) => ({ tag_name, draft: false, prerelease: true, ...extra });
const bot = "github-actions[bot]";
const appBot = "copilot-evals-management[bot]";
const appUser = { login: appBot, type: "Bot", id: 349124086 };
const format = (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => String(values[index]));
const mergeTimeline = (nodes = []) => ({ data: { repository: { pullRequest: { timelineItems: { nodes } } } } });

function useEnv(t, values) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const apply = (entries) => {
    for (const [key, value] of Object.entries(entries)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  };
  t.after(() => apply(saved));
  apply(values);
}

function fakeApi(routes) {
  routes = { [actionReleases]: [release("v0.2.1")], graphql: mergeTimeline(), ...routes };
  const calls = [];
  const api = (endpoint) => {
    calls.push(endpoint);
    if (!(endpoint in routes)) return { status: 404, body: "{}" };
    return { status: 200, body: JSON.stringify(routes[endpoint]) };
  };
  return Object.assign(api, { calls });
}

function upstream(status = "ahead") {
  return fakeApi({
    "repos/github/evals/releases?per_page=100&page=1": [release("copilot-evals-v0.24.68"), release("copilot-evals-v0.24.60")],
    "repos/github/evals/commits/copilot-evals-v0.24.68": { sha: sha("2") },
    [`repos/github/evals/compare/${sha("1")}...${sha("2")}`]: { status },
  });
}

test("planner updates only the plugin pin to a newer forward release", () => {
  const plan = planUpdate({ text: marketplace, actionText, api: upstream() });
  assert.equal(plan.actionText, actionText);
  const entry = JSON.parse(plan.text).plugins[1];
  assert.deepEqual([entry.source.ref, entry.source.sha, entry.version], ["copilot-evals-v0.24.68", sha("2"), "0.24.68"]);
  assert.deepEqual(JSON.parse(plan.text).plugins[0], JSON.parse(marketplace).plugins[0]);
  assert.match(plan.body, new RegExp(`compare/${sha("1")}\\.\\.${sha("2")}\\)`));
  assert.match(plan.title, /copilot-evals-v0\.24\.68/);
});

test("malformed selected release responses block the combined plan", () => {
  for (const endpoint of [
    "repos/github/evals/releases/tags/copilot-evals-v0.24.60",
    "repos/github/evals/commits/copilot-evals-v0.24.68",
    `repos/github/evals/compare/${sha("1")}...${sha("2")}`,
  ]) {
    const baseline = upstream();
    const api = (path) => {
      if (path === endpoint) return { status: 200, body: "null" };
      if (endpoint.includes("/releases/tags/") && path === "repos/github/evals/releases?per_page=100&page=1") {
        return { status: 200, body: "[]" };
      }
      return baseline(path);
    };
    const plan = planUpdate({ text: marketplace, actionText, api });
    assert.match(plan.blocked, /unknown|full commit SHA/);
    assert.equal(plan.text, undefined);
    assert.equal(plan.actionText, undefined);
  }
});

test("planner keeps prerelease pins in their current channel when a stable release is newer", () => {
  const prereleaseTag = "copilot-evals-v0.24.68";
  const stableTag = "copilot-evals-v1.0.0";
  const api = fakeApi({
    "repos/github/evals/releases?per_page=100&page=1": [
      release(prereleaseTag),
      release(stableTag, { prerelease: false }),
      release("copilot-evals-v0.24.60"),
    ],
    [`repos/github/evals/commits/${prereleaseTag}`]: { sha: sha("2") },
    [`repos/github/evals/commits/${stableTag}`]: { sha: sha("3") },
    [`repos/github/evals/compare/${sha("1")}...${sha("2")}`]: { status: "ahead" },
    [`repos/github/evals/compare/${sha("1")}...${sha("3")}`]: { status: "ahead" },
  });
  const plan = planUpdate({ text: marketplace, actionText, api });
  assert.equal(JSON.parse(plan.text).plugins[1].source.ref, prereleaseTag);
});

test("release selection respects channel, numeric ordering, and drafts", () => {
  assert.equal(newestRelease([release("v0.24.9"), release("v0.24.10"), release("v1.0.0", { draft: true })], "v", true).tag_name, "v0.24.10");
  assert.equal(newestRelease([release("v1.0.0"), release("v0.9.0", { prerelease: false })], "v", false).tag_name, "v0.9.0");
});

test("release selection rejects leading-zero versions for either dependency", () => {
  for (const prefix of ["v", "copilot-evals-v"]) {
    for (const invalid of ["01.0.0", "0.03.0", "0.2.02"]) {
      assert.equal(newestRelease([
        release(`${prefix}0.2.1`), release(`${prefix}${invalid}`),
      ], prefix, true).tag_name, `${prefix}0.2.1`);
    }
  }
});

test("planner rejects a leading-zero current Plugin version before reading releases", () => {
  const data = JSON.parse(marketplace);
  data.plugins[1].version = "00.24.60";
  data.plugins[1].source.ref = "copilot-evals-v00.24.60";
  const api = fakeApi({});
  const plan = planUpdate({ text: `${JSON.stringify(data, null, 2)}\n`, actionText, api });
  assert.match(plan.blocked, /matching semver ref/);
  assert.deepEqual(api.calls, []);
});

test("planner blocks unknown channels, failed requests and non-forward commits", () => {
  assert.match(planUpdate({ text: marketplace, actionText, api: fakeApi({ "repos/github/evals/releases?per_page=100&page=1": [] }) }).blocked, /channel is unknown/);
  assert.match(planUpdate({ text: marketplace, actionText, api: () => ({ status: 403, body: "{}" }) }).blocked, /HTTP 403/);
  assert.match(planUpdate({ text: marketplace, actionText, api: () => { throw new Error("network unavailable"); } }).blocked, /network unavailable/);
  for (const status of ["behind", "diverged"]) {
    assert.match(planUpdate({ text: marketplace, actionText, api: upstream(status) }).blocked, new RegExp(status));
  }
  assert.match(planUpdate({ text: marketplace, actionText, api: upstream("identical") }).blocked, /identical/);
});

const pluginReleases = "repos/github/evals/releases?per_page=100&page=1";
const evalsBot = { login: "copilot-evals-management[bot]", type: "Bot" };

// github/evals publishes each release as a single-parent commit off main, so successive release commits diverge.
function siblingRelease(routes = {}) {
  return fakeApi({
    [pluginReleases]: [release("copilot-evals-v0.24.68", { author: evalsBot }), release("copilot-evals-v0.24.60", { author: evalsBot })],
    "repos/github/evals/commits/copilot-evals-v0.24.68": { sha: sha("2") },
    [`repos/github/evals/compare/${sha("1")}...${sha("2")}`]: { status: "diverged" },
    [`repos/github/evals/commits/${sha("1")}`]: { sha: sha("1"), parents: [{ sha: sha("5") }] },
    [`repos/github/evals/commits/${sha("2")}`]: { sha: sha("2"), parents: [{ sha: sha("6") }] },
    [`repos/github/evals/compare/${sha("5")}...${sha("6")}`]: { status: "ahead" },
    "repos/github/evals": { default_branch: "main" },
    [`repos/github/evals/compare/${sha("6")}...main`]: { status: "ahead" },
    ...routes,
  });
}

test("planner accepts a diverged github/evals release proven by its release bot and source lineage", () => {
  for (const onMain of ["ahead", "identical"]) {
    const api = siblingRelease({ [`repos/github/evals/compare/${sha("6")}...main`]: { status: onMain } });
    const plan = planUpdate({ text: marketplace, actionText, api });
    assert.equal(plan.blocked, undefined);
    const entry = JSON.parse(plan.text).plugins[1];
    assert.deepEqual([entry.source.ref, entry.source.sha, entry.version], ["copilot-evals-v0.24.68", sha("2"), "0.24.68"]);
    assert.ok(api.calls.includes(`repos/github/evals/compare/${sha("5")}...${sha("6")}`));
    assert.ok(api.calls.includes(`repos/github/evals/compare/${sha("6")}...main`));
  }
});

test("planner blocks a diverged release without complete release proof", () => {
  const releases = (current, next) => ({ [pluginReleases]: [release("copilot-evals-v0.24.68", next), release("copilot-evals-v0.24.60", current)] });
  const commit = (digit, value) => ({ [`repos/github/evals/commits/${sha(digit)}`]: value });
  const cases = [
    [releases({ author: evalsBot }, {}), /release author/],
    [releases({}, { author: evalsBot }), /release author/],
    [releases({ author: evalsBot }, { author: { login: "other[bot]", type: "Bot" } }), /release author/],
    [releases({ author: { ...evalsBot, type: "User" } }, { author: { ...evalsBot, type: "User" } }), /release author/],
    [releases({ author: { login: "", type: "Bot" } }, { author: { login: "", type: "Bot" } }), /release author/],
    [commit("2", { sha: sha("2"), parents: [{ sha: sha("6") }, { sha: sha("7") }] }), /exactly one parent/],
    [commit("1", { sha: sha("1"), parents: [] }), /exactly one parent/],
    [commit("2", { sha: sha("2"), parents: [{ sha: "6" }] }), /exactly one parent/],
    [commit("2", { sha: sha("3"), parents: [{ sha: sha("6") }] }), /exactly one parent/],
    ...["behind", "diverged", "identical"].map((status) => [{ [`repos/github/evals/compare/${sha("5")}...${sha("6")}`]: { status } }, /advance/]),
    ...["behind", "diverged"].map((status) => [{ [`repos/github/evals/compare/${sha("6")}...main`]: { status } }, /default branch/]),
    [{ "repos/github/evals": { default_branch: "main?ref=x" } }, /default branch/],
    [{ "repos/github/evals": {} }, /default branch/],
  ];
  for (const [routes, reason] of cases) {
    const plan = planUpdate({ text: marketplace, actionText, api: siblingRelease(routes) });
    assert.match(plan.blocked, /github\/evals: copilot-evals-v0\.24\.68 is diverged relative to the pinned commit/);
    assert.match(plan.blocked, reason);
    assert.equal(plan.text, undefined);
  }
});

test("Action pins keep strict ancestry even when a diverged release has release proof", () => {
  const actionBot = { login: "github-actions[bot]", type: "Bot" };
  const api = fakeApi({
    [pluginReleases]: [release("copilot-evals-v0.24.60")],
    [actionReleases]: [release("v0.2.1", { author: actionBot }), release("v0.2.2", { author: actionBot })],
    "repos/github/evals-action/commits/v0.2.2": { sha: sha("b") },
    [`repos/github/evals-action/compare/${sha("a")}...${sha("b")}`]: { status: "diverged" },
    [`repos/github/evals-action/commits/${sha("a")}`]: { sha: sha("a"), parents: [{ sha: sha("c") }] },
    [`repos/github/evals-action/commits/${sha("b")}`]: { sha: sha("b"), parents: [{ sha: sha("d") }] },
    [`repos/github/evals-action/compare/${sha("c")}...${sha("d")}`]: { status: "ahead" },
    "repos/github/evals-action": { default_branch: "main" },
    [`repos/github/evals-action/compare/${sha("d")}...main`]: { status: "ahead" },
  });
  const plan = planUpdate({ text: marketplace, actionText, api });
  assert.equal(plan.blocked, "github/evals-action: v0.2.2 is diverged relative to the pinned commit.");
  assert.equal(api.calls.some((path) => path.startsWith(`repos/github/evals-action/commits/${sha("a")}`)), false);
});

test("planner reads every release page and does not downgrade", () => {
  const filler = Array.from({ length: 100 }, (_, index) => release(`other-v0.0.${index}`));
  const api = fakeApi({
    "repos/github/evals/releases?per_page=100&page=1": filler,
    "repos/github/evals/releases?per_page=100&page=2": [release("copilot-evals-v0.24.60"), release("copilot-evals-v0.24.59")],
  });
  assert.equal(planUpdate({ text: marketplace, actionText, api }).text, marketplace);
  assert.equal(api.calls.filter((path) => path.startsWith("repos/github/evals/")).length, 2);
});

test("planner resolves the current tag separately when it is absent from the release listing", () => {
  const api = fakeApi({
    "repos/github/evals/releases?per_page=100&page=1": [release("copilot-evals-v0.24.68")],
    "repos/github/evals/releases/tags/copilot-evals-v0.24.60": release("copilot-evals-v0.24.60"),
    "repos/github/evals/commits/copilot-evals-v0.24.68": { sha: sha("2") },
    [`repos/github/evals/compare/${sha("1")}...${sha("2")}`]: { status: "ahead" },
  });
  assert.equal(JSON.parse(planUpdate({ text: marketplace, actionText, api }).text).plugins[1].source.ref, "copilot-evals-v0.24.68");
  assert.ok(api.calls.includes("repos/github/evals/releases/tags/copilot-evals-v0.24.60"));
});

test("one plan carries both forward releases, or only the Action if the Plugin is current", () => {
  for (const pluginCurrent of [false, true]) {
    const plugin = pluginCurrent ? fakeApi({ "repos/github/evals/releases?per_page=100&page=1": [release("copilot-evals-v0.24.60")] }) : upstream();
    const action = fakeApi({
      [actionReleases]: [release("v0.2.1"), release("v0.2.2"), release("v2.0.0", { draft: true })],
      "repos/github/evals-action/commits/v0.2.2": { sha: sha("b") },
      [`repos/github/evals-action/compare/${sha("a")}...${sha("b")}`]: { status: "ahead" },
    });
    const plan = planUpdate({ text: marketplace, actionText, api: (path) => (path.startsWith("repos/github/evals/") ? plugin : action)(path) });
    assert.equal(plan.changes.length, pluginCurrent ? 1 : 2);
    assert.equal(plan.text === marketplace, pluginCurrent);
    assert.equal(plan.actionText, `v0.2.2 ${sha("b")}\n`);
    for (const change of plan.changes) assert.ok(plan.body.includes(`${change.repo}/compare/${change.from.sha}..${change.to.sha})`));
  }
});

test("blocked update reports its reason without modifying either pin", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pin-test-"));
  const previous = process.cwd();
  const saved = { repo: process.env.GITHUB_REPOSITORY, output: process.env.GITHUB_OUTPUT, summary: process.env.GITHUB_STEP_SUMMARY };
  t.after(() => {
    process.chdir(previous);
    for (const [key, value] of Object.entries({ GITHUB_REPOSITORY: saved.repo, GITHUB_OUTPUT: saved.output, GITHUB_STEP_SUMMARY: saved.summary })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  process.chdir(directory);
  process.env.GITHUB_REPOSITORY = "o/r";
  process.env.GITHUB_OUTPUT = join(directory, "output");
  process.env.GITHUB_STEP_SUMMARY = join(directory, "summary");
  writeFileSync("marketplace.json", marketplace);
  mkdirSync(".github");
  writeFileSync(ACTION_PIN, actionText);
  const noPrEndpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  const plugin = upstream();
  const failedAction = (endpoint) => endpoint === actionReleases ? { status: 503, body: "{}" } : plugin(endpoint);
  for (const [sourceApi, reason] of [[fakeApi({ "repos/github/evals/releases?per_page=100&page=1": [] }), /channel is unknown/], [() => ({ status: 403, body: "{}" }), /HTTP 403/], [upstream("diverged"), /diverged/], [failedAction, /HTTP 503/]]) {
    const api = (endpoint) => endpoint === noPrEndpoint ? { status: 200, body: "[]" } : sourceApi(endpoint);
    assert.throws(() => main(["update"], api), reason);
    assert.match(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), /blocked=true/);
    assert.match(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), reason);
    assert.equal(readFileSync("marketplace.json", "utf8"), marketplace);
    assert.equal(readFileSync(ACTION_PIN, "utf8"), actionText);
  }
});

test("publication preserves bot ownership and avoids replacing identical branch", () => {
  const mainSha = sha("3");
  const remote = { sha: sha("4"), tree: sha("5"), parents: [mainSha], aheadBy: 1, behindBy: 0, authors: [bot] };
  assert.equal(planPublish({ main: mainSha, localTree: sha("5"), remote }), "skip");
  for (const change of [
    { tree: sha("6") },
    { aheadBy: 2 },
    { behindBy: 1 },
    { parents: [] },
    { parents: [sha("7")] },
  ]) assert.equal(planPublish({ main: mainSha, localTree: sha("5"), remote: { ...remote, ...change } }), "push");
  assert.throws(() => planPublish({ main: mainSha, localTree: sha("5"), remote: { ...remote, authors: ["human"] } }), /not authored/);
});

test("publication dispatches Validate and leaves auto-merge to the trusted completion gate", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const endpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  const mainSha = sha("3"), remoteSha = sha("4"), localHead = sha("6"), localTree = sha("7");
  const pr = { number: 7, user: { login: bot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  let pushed = false;
  let staleReads = 0;
  const api = (path) => {
    if (path === "graphql") return { status: 200, body: JSON.stringify(mergeTimeline()) };
    if (path === endpoint) {
      const currentHead = pushed && staleReads-- <= 0 ? localHead : remoteSha;
      return { status: 200, body: JSON.stringify([{ ...pr, head: { ...pr.head, sha: currentHead } }]) };
    }
    if (path === "repos/o/r/pulls/7") return { status: 200, body: JSON.stringify({ state: "open", head: { sha: remoteSha }, auto_merge: null }) };
    if (path === `repos/o/r/branches/${encodeURIComponent(BRANCH)}`) return { status: 200, body: JSON.stringify({ commit: { sha: remoteSha, commit: { tree: { sha: sha("5") } }, parents: [{ sha: mainSha }] } }) };
    if (path === `repos/o/r/compare/${mainSha}...${remoteSha}`) return { status: 200, body: JSON.stringify({ ahead_by: 1, behind_by: 0, commits: [{ author: { login: bot }, committer: { login: bot } }] }) };
    return { status: 404, body: "{}" };
  };
  const calls = [];
  let headReads = 0;
  const execute = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "rev-parse") return args[1] === "HEAD" ? (++headReads === 1 ? mainSha : localHead) : localTree;
    if (args[0] === "status") return " M marketplace.json";
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ autoMergeRequest: null });
    if (args[0] === "push") pushed = true;
    return "";
  };
  assert.match(publish(api, "o/r", { title: "update", bodyFile: "body", execute }), /awaiting Validate/);
  const dispatch = calls.findIndex((call) => call[1] === "workflow");
  const merge = calls.findIndex((call) => call[1] === "pr" && call[2] === "merge");
  assert.ok(dispatch >= 0);
  assert.equal(merge, -1);
  assert.deepEqual(calls[dispatch].slice(-2), ["--ref", BRANCH]);
  assert.ok(calls.some((call) => call[1] === "api" && call[4] === "repos/o/r/pulls/7"));
  assert.deepEqual(calls.find((call) => call[1] === "add"), ["git", "add", "--", "marketplace.json", ACTION_PIN]);
  assert.deepEqual(calls.find((call) => call.includes("commit")).slice(-3), ["--", "marketplace.json", ACTION_PIN]);
  pushed = false;
  headReads = 0;
  assert.throws(() => publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
    if (args[0] === "workflow") throw new Error("dispatch failed");
    if (args[0] === "pr" && args[1] === "merge") assert.fail("must not enable auto-merge in the publisher");
    return execute(command, args);
  } }), /dispatch failed/);
  pushed = false;
  headReads = 0;
  staleReads = 2;
  calls.length = 0;
  const waits = [];
  assert.match(publish(api, "o/r", { title: "update", bodyFile: "body", execute, wait: (ms) => waits.push(ms) }), /awaiting Validate/);
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(calls.filter((call) => call[1] === "workflow").length, 1);
  pushed = false;
  headReads = 0;
  staleReads = 100;
  calls.length = 0;
  waits.length = 0;
  assert.throws(() => publish(api, "o/r", { title: "update", bodyFile: "body", execute, wait: (ms) => waits.push(ms) }), /No open PR found at the published/);
  assert.deepEqual(waits, [1000, 2000, 3000, 4000, 5000]);
  assert.equal(calls.some((call) => call[1] === "workflow"), false);
});

test("publisher dispatches validation without enabling auto-merge when the push is skipped", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const mainSha = sha("3"), remoteSha = sha("4"), tree = sha("5");
  const pr = { number: 7, user: { login: bot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  const api = fakeApi({
    [`repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`]: [pr],
    [`repos/o/r/branches/${encodeURIComponent(BRANCH)}`]: { commit: { sha: remoteSha, commit: { tree: { sha: tree } }, parents: [{ sha: mainSha }] } },
    [`repos/o/r/compare/${mainSha}...${remoteSha}`]: { ahead_by: 1, behind_by: 0, commits: [{ author: { login: bot }, committer: { login: bot } }] },
    [validationRunsEndpoint]: { workflow_runs: [] },
  });
  const calls = [];
  publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "rev-parse") return args[1] === "HEAD" ? mainSha : tree;
    if (args[0] === "status") return " M marketplace.json";
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ autoMergeRequest: null });
    return "";
  } });
  assert.equal(calls.some((call) => call[1] === "push"), false);
  assert.ok(calls.some((call) => call[1] === "workflow" && call[2] === "run"));
  assert.equal(calls.some((call) => call[1] === "pr" && call[2] === "merge"), false);
});

test("App mode publishes as the App bot, holds drafts, and leaves new heads to the pull_request event", (t) => {
  useEnv(t, { GH_TOKEN: "synthetic-token", PIN_BOT_LOGIN: appBot });
  assert.match(planUpdate({ text: marketplace, actionText, api: upstream() }).body, /Merges automatically .* Convert it to a draft to hold it\./);
  const endpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  const pr = { number: 7, draft: false, user: { login: appBot, type: "Bot" }, head: { sha: sha("3"), repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  let created = false;
  let account = appUser;
  const api = (path) => path === endpoint ? { status: 200, body: JSON.stringify(created ? [pr] : []) }
    : path === "repos/o/r" ? { status: 200, body: JSON.stringify({ default_branch: "main" }) }
      : path === `users/${encodeURIComponent(appBot)}` ? { status: 200, body: JSON.stringify(account) }
        : { status: 404, body: "{}" };
  const calls = [];
  const execute = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "rev-parse") return sha("3");
    if (args[0] === "status") return " M marketplace.json";
    if (args[0] === "pr" && args[1] === "create") created = true;
    return "";
  };
  assert.match(publish(api, "o/r", { title: "update", bodyFile: "body", execute }), /awaiting Validate; it merges automatically/);
  assert.deepEqual(calls.find((call) => call.includes("commit")).slice(1, 5), ["-c", `user.name=${appBot}`, "-c", `user.email=349124086+${appBot}@users.noreply.github.com`]);
  assert.equal(calls.filter((call) => call[1] === "pr" && call[2] === "create").length, 1);
  assert.equal(calls.some((call) => call[1] === "workflow" || (call[1] === "pr" && call[2] === "merge")), false);

  created = false;
  calls.length = 0;
  account = { ...appUser, type: "User" };
  assert.throws(() => publish(api, "o/r", { title: "update", bodyFile: "body", execute }), /not a GitHub App bot account/);
  assert.equal(calls.some((call) => call[1] === "push"), false);

  created = true;
  pr.draft = true;
  calls.length = 0;
  assert.match(publish(api, "o/r", { title: "update", bodyFile: "body", execute }), /held by a maintainer/);
  assert.deepEqual(calls, []);

  for (const login of ["[bot]", "github-actions", "evil[bot]\n"]) {
    process.env.PIN_BOT_LOGIN = login;
    assert.throws(() => publish(api, "o/r", { title: "update", bodyFile: "body", execute }), /must be a GitHub App bot login/);
  }
});

test("App mode retries an unchanged head by rerunning the PR's Validate run, otherwise pushes a fresh head and never dispatches", (t) => {
  useEnv(t, { GH_TOKEN: "synthetic-token", PIN_BOT_LOGIN: appBot });
  const mainSha = sha("3"), remoteSha = sha("4"), tree = sha("5"), freshSha = sha("6");
  const pr = { number: 7, draft: false, user: { login: appBot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  const run = (id, status, extra = {}) => ({ id, event: "pull_request", head_repository: { full_name: "o/r" }, head_branch: BRANCH, head_sha: remoteSha, status, run_attempt: 1, created_at: `2026-01-0${id}T00:00:00Z`, ...extra });
  const fork = { head_repository: { full_name: "contributor/r" } };
  const runsEndpoint = `repos/o/r/actions/workflows/validate.yml/runs?branch=${encodeURIComponent(BRANCH)}`;
  const prsEndpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  for (const [runs, action] of [
    [[], "fresh"],
    [[run(1, "completed", { conclusion: "failure" })], ["run", "rerun", "1"]],
    [[run(1, "completed", { conclusion: "failure" }), run(2, "completed", { conclusion: "failure", event: "workflow_dispatch" })], ["run", "rerun", "1"]],
    [[run(2, "completed", { conclusion: "failure", event: "workflow_dispatch" })], "fresh"],
    [[run(1, "in_progress")], null],
    [[run(1, "pending")], null],
    [[run(1, "requested")], null],
    [[run(1, "queued", { event: "workflow_dispatch" })], null],
    [[run(1, "in_progress"), run(2, "completed", { conclusion: "success", event: "workflow_dispatch" })], null],
    [[run(1, "in_progress"), run(2, "completed", { conclusion: "failure" })], null],
    [[run(1, "in_progress", { head_sha: sha("9") })], "fresh"],
    [[run(1, "in_progress", fork)], "fresh"],
    [[run(1, "completed", { conclusion: "failure" }), run(2, "completed", { conclusion: "failure", ...fork })], ["run", "rerun", "1"]],
    [[run(1, "completed", { conclusion: "failure", run_attempt: 50 })], "fresh"],
    [[run(1, "completed", { conclusion: "failure", created_at: "2025-12-01T00:00:00Z" })], "fresh"],
  ]) {
    let committed = false, pushed = false;
    const routes = fakeApi({
      "repos/o/r/pulls/7": { state: "open", draft: false, head: { sha: remoteSha } },
      [`repos/o/r/branches/${encodeURIComponent(BRANCH)}`]: { commit: { sha: remoteSha, commit: { tree: { sha: tree } }, parents: [{ sha: mainSha }] } },
      [`repos/o/r/compare/${mainSha}...${remoteSha}`]: { ahead_by: 1, behind_by: 0, commits: [{ author: { login: appBot }, committer: { login: appBot } }] },
      [`${runsEndpoint}&per_page=100`]: { workflow_runs: runs },
      [`users/${encodeURIComponent(appBot)}`]: appUser,
    });
    const api = Object.assign((endpoint) => endpoint === prsEndpoint
      ? { status: 200, body: JSON.stringify([{ ...pr, head: { ...pr.head, sha: pushed ? freshSha : remoteSha } }]) }
      : routes(endpoint), { calls: routes.calls });
    const calls = [];
    const result = publish(api, "o/r", { title: "update", bodyFile: "body", now: () => Date.parse("2026-01-10T00:00:00Z"), execute: (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "rev-parse") return args[1] === "HEAD" ? (committed ? freshSha : mainSha) : tree;
      if (args[0] === "status") return " M marketplace.json";
      if (args.includes("commit")) committed = true;
      if (args[0] === "push") pushed = true;
      return "";
    } });
    assert.match(result, action ? /awaiting Validate/ : /already has a current-head Validate run/);
    assert.equal(calls.find((call) => call[1] === "push")?.[3], action === "fresh" ? `--force-with-lease=refs/heads/${BRANCH}:${remoteSha}` : undefined);
    const expected = Array.isArray(action) ? action : undefined;
    const retries = calls.filter((call) => (call[1] === "workflow" && call[2] === "run") || (call[1] === "run" && call[2] === "rerun"));
    assert.deepEqual(retries.map((call) => call.slice(1, (expected?.length ?? 0) + 1)), expected ? [expected] : []);
    assert.equal(calls.some((call) => call[1] === "pr" && call[2] === "merge"), false);
    assert.equal(api.calls.includes("graphql"), false);
  }
});

test("App mode leaves a PR alone when a maintainer drafts it during publication", (t) => {
  useEnv(t, { GH_TOKEN: "synthetic-token", PIN_BOT_LOGIN: appBot });
  const mainSha = sha("3"), remoteSha = sha("4"), tree = sha("5");
  const pr = { number: 7, draft: false, user: { login: appBot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  for (const localTree of [tree, sha("6")]) {
    const api = fakeApi({
      [`repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`]: [pr],
      "repos/o/r/pulls/7": { state: "open", draft: true, head: { sha: remoteSha } },
      [`repos/o/r/branches/${encodeURIComponent(BRANCH)}`]: { commit: { sha: remoteSha, commit: { tree: { sha: tree } }, parents: [{ sha: mainSha }] } },
      [`repos/o/r/compare/${mainSha}...${remoteSha}`]: { ahead_by: 1, behind_by: 0, commits: [{ author: { login: appBot }, committer: { login: appBot } }] },
      [`users/${encodeURIComponent(appBot)}`]: appUser,
    });
    const calls = [];
    const result = publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "rev-parse") return args[1] === "HEAD" ? mainSha : localTree;
      if (args[0] === "status") return " M marketplace.json";
      return "";
    } });
    assert.match(result, /held by a maintainer/);
    assert.equal(calls.some((call) => call[1] === "push" || call[1] === "api" || call[1] === "workflow" || call[1] === "run" || call[1] === "pr"), false);
  }
});

test("publisher disables auto-merge before pushing a replacement PR head", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const mainSha = sha("3"), remoteSha = sha("4"), remoteTree = sha("5"), localHead = sha("6"), localTree = sha("7");
  const endpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  const pr = { number: 7, user: { login: bot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  let pushed = false;
  const api = (path) => path === "graphql"
    ? { status: 200, body: JSON.stringify(mergeTimeline()) }
    : path === endpoint
    ? { status: 200, body: JSON.stringify([{ ...pr, head: { ...pr.head, sha: pushed ? localHead : remoteSha } }]) }
    : path === "repos/o/r/pulls/7"
      ? { status: 200, body: JSON.stringify({ state: "open", head: { sha: remoteSha }, auto_merge: { enabled_at: "now" } }) }
    : path === `repos/o/r/branches/${encodeURIComponent(BRANCH)}`
      ? { status: 200, body: JSON.stringify({ commit: { sha: remoteSha, commit: { tree: { sha: remoteTree } }, parents: [{ sha: mainSha }] } }) }
      : path === `repos/o/r/compare/${mainSha}...${remoteSha}`
        ? { status: 200, body: JSON.stringify({ ahead_by: 1, behind_by: 0, commits: [{ author: { login: bot }, committer: { login: bot } }] }) }
        : { status: 404, body: "{}" };
  const calls = [];
  let headReads = 0;
  publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "rev-parse") return args[1] === "HEAD" ? (++headReads === 1 ? mainSha : localHead) : localTree;
    if (args[0] === "status") return " M marketplace.json";
    if (args[0] === "push") pushed = true;
    return "";
  } });
  const disable = calls.findIndex((call) => call[1] === "pr" && call[2] === "merge" && call.at(-1) === "--disable-auto");
  const push = calls.findIndex((call) => call[1] === "push");
  const dispatch = calls.findIndex((call) => call[1] === "workflow");
  assert.ok(disable >= 0);
  assert.ok(disable < push);
  assert.ok(push < dispatch);
  assert.equal(calls.some((call) => call[1] === "pr" && call[2] === "merge" && call.includes("--auto")), false);
});

test("publisher reuses a completed exact-head Validate run for auto-merge and manual prerelease merges", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const mainSha = sha("3"), remoteSha = sha("4"), tree = sha("5");
  const pr = { number: 7, state: "open", user: { login: bot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  const validationUrl = "https://github.com/o/r/actions/runs/99";
  for (const manual of [true, false]) {
    const api = fakeApi({
      [`repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`]: [pr],
      "repos/o/r/pulls/7": { ...pr, auto_merge: manual ? null : { enabled_at: "now" } },
      [`repos/o/r/branches/${encodeURIComponent(BRANCH)}`]: { commit: { sha: remoteSha, commit: { tree: { sha: tree } }, parents: [{ sha: mainSha }] } },
      [`repos/o/r/compare/${mainSha}...${remoteSha}`]: { ahead_by: 1, behind_by: 0, commits: [{ author: { login: bot }, committer: { login: bot } }] },
      [validationRunsEndpoint]: { workflow_runs: [{ event: "workflow_dispatch", head_repository: { full_name: "o/r" }, head_branch: BRANCH, head_sha: remoteSha, status: "completed", conclusion: "success", html_url: validationUrl }] },
      [`repos/o/r/commits/${remoteSha}/statuses?per_page=100`]: [{ context: "lint", state: "success", target_url: validationUrl, creator: { login: bot }, description: manual ? MANUAL_STATUS : "Validate passed." }],
    });
    const calls = [];
    publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "rev-parse") return args[1] === "HEAD" ? mainSha : tree;
      if (args[0] === "status") return " M marketplace.json";
      return "";
    } });
    assert.equal(calls.some((call) => call[1] === "workflow" && call[2] === "run"), false);
  }
});

test("publisher preserves a native maintainer hold before committing or dispatching", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const pr = { number: 7, user: { login: bot, type: "Bot" }, head: { sha: sha("4"), repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  const api = fakeApi({
    [`repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`]: [pr],
    graphql: mergeTimeline([{ __typename: "AutoMergeDisabledEvent", disabler: { login: "maintainer" } }]),
  });
  assert.match(publish(api, "o/r", {
    title: "update", bodyFile: "body", execute: () => assert.fail("a held PR must not be changed"),
  }), /held by a maintainer/);
});

test("native squash, rebase or merge auto-merge resumption after a maintainer cancellation releases the hold", () => {
  const disabled = { __typename: "AutoMergeDisabledEvent", disabler: { login: "maintainer" } };
  const typeName = (item) => item.toLowerCase().replace(/(^|_)([a-z])/g, (_, __, c) => c.toUpperCase());
  for (const enabledType of ["AutoMergeEnabledEvent", "AutoSquashEnabledEvent", "AutoRebaseEnabledEvent"]) {
    const enabled = { __typename: enabledType };
    for (const [timeline, held] of [[[disabled, enabled], false], [[enabled, disabled], true]]) {
      const api = (endpoint, _input, _method, query) => {
        assert.equal(endpoint, "graphql");
        const types = new Set(/itemTypes: \[([^\]]*)\]/.exec(query)[1].split(",").map((item) => typeName(item.trim())));
        const nodes = timeline.filter((event) => types.has(event.__typename)).slice(-1);
        return { status: 200, body: JSON.stringify(mergeTimeline(nodes)) };
      };
      assert.equal(hasMaintainerHold(api, "o/r", 7), held, `${enabledType} ${held ? "before" : "after"} cancellation`);
    }
  }
});

test("publisher retries Validate when completion did not bridge status and enable auto-merge", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const mainSha = sha("3"), remoteSha = sha("4"), tree = sha("5");
  const pr = { number: 7, state: "open", user: { login: bot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  const validationUrl = "https://github.com/o/r/actions/runs/99";
  const successfulRun = { event: "workflow_dispatch", head_repository: { full_name: "o/r" }, head_branch: BRANCH, head_sha: remoteSha, status: "completed", conclusion: "success", html_url: validationUrl };
  const validStatus = { context: "lint", state: "success", target_url: validationUrl, creator: { login: bot } };
  const cases = [
    { autoMerge: null, statuses: [] },
    { autoMerge: { enabled_at: "now" }, statuses: [] },
    { autoMerge: null, statuses: [validStatus] },
    { autoMerge: { enabled_at: "now" }, statuses: [{ ...validStatus, target_url: "https://github.com/o/r/actions/runs/other" }] },
    { autoMerge: { enabled_at: "now" }, statuses: [{ ...validStatus, creator: { login: "human" } }] },
    { autoMerge: { enabled_at: "now" }, statuses: [{ context: "lint", state: "success", creator: { login: bot } }], run: { ...successfulRun, html_url: undefined } },
  ];
  for (const { autoMerge, statuses, run = successfulRun } of cases) {
    const api = fakeApi({
      [`repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`]: [pr],
      "repos/o/r/pulls/7": { ...pr, auto_merge: autoMerge },
      [`repos/o/r/branches/${encodeURIComponent(BRANCH)}`]: { commit: { sha: remoteSha, commit: { tree: { sha: tree } }, parents: [{ sha: mainSha }] } },
      [`repos/o/r/compare/${mainSha}...${remoteSha}`]: { ahead_by: 1, behind_by: 0, commits: [{ author: { login: bot }, committer: { login: bot } }] },
      [validationRunsEndpoint]: { workflow_runs: [run] },
      [`repos/o/r/commits/${remoteSha}/statuses?per_page=100`]: statuses,
    });
    const calls = [];
    publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "rev-parse") return args[1] === "HEAD" ? mainSha : tree;
      if (args[0] === "status") return " M marketplace.json";
      return "";
    } });
    assert.ok(calls.some((call) => call[1] === "workflow" && call[2] === "run"), "expected a retry when completion effects are missing");
  }
});

test("publisher selects the newest matching Validate run before inspecting its status", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const mainSha = sha("3"), remoteSha = sha("4"), tree = sha("5");
  const pr = { number: 7, state: "open", user: { login: bot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  const validationUrl = "https://github.com/o/r/actions/runs/99";
  const api = fakeApi({
    [`repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`]: [pr],
    "repos/o/r/pulls/7": { ...pr, auto_merge: { enabled_at: "now" } },
    [`repos/o/r/branches/${encodeURIComponent(BRANCH)}`]: { commit: { sha: remoteSha, commit: { tree: { sha: tree } }, parents: [{ sha: mainSha }] } },
    [`repos/o/r/compare/${mainSha}...${remoteSha}`]: { ahead_by: 1, behind_by: 0, commits: [{ author: { login: bot }, committer: { login: bot } }] },
    [validationRunsEndpoint]: { workflow_runs: [
      { event: "workflow_dispatch", head_repository: { full_name: "o/r" }, head_branch: BRANCH, head_sha: remoteSha, status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/100", created_at: "2026-02-02T00:00:00Z" },
      { event: "workflow_dispatch", head_repository: { full_name: "o/r" }, head_branch: BRANCH, head_sha: remoteSha, status: "completed", conclusion: "success", html_url: validationUrl, created_at: "2026-02-01T00:00:00Z" },
    ] },
    [`repos/o/r/commits/${remoteSha}/statuses?per_page=100`]: [{ context: "lint", state: "success", target_url: validationUrl, creator: { login: bot } }],
  });
  const calls = [];
  publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "rev-parse") return args[1] === "HEAD" ? mainSha : tree;
    if (args[0] === "status") return " M marketplace.json";
    return "";
  } });
  assert.ok(calls.some((call) => call[1] === "workflow" && call[2] === "run"), "a newer failed run must not be masked by an older successful run");
});

test("publisher refuses completed validation reuse if the PR head changed during verification", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const mainSha = sha("3"), remoteSha = sha("4"), tree = sha("5");
  const pr = { number: 7, state: "open", user: { login: bot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  const api = fakeApi({
    [`repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`]: [pr],
    "repos/o/r/pulls/7": { ...pr, head: { ...pr.head, sha: sha("a") }, auto_merge: { enabled_at: "now" } },
    [`repos/o/r/branches/${encodeURIComponent(BRANCH)}`]: { commit: { sha: remoteSha, commit: { tree: { sha: tree } }, parents: [{ sha: mainSha }] } },
    [`repos/o/r/compare/${mainSha}...${remoteSha}`]: { ahead_by: 1, behind_by: 0, commits: [{ author: { login: bot }, committer: { login: bot } }] },
    [validationRunsEndpoint]: { workflow_runs: [{ event: "workflow_dispatch", head_repository: { full_name: "o/r" }, head_branch: BRANCH, head_sha: remoteSha, status: "completed", conclusion: "success", html_url: "https://github.com/o/r/actions/runs/99" }] },
  });
  const calls = [];
  assert.throws(() => publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "rev-parse") return args[1] === "HEAD" ? mainSha : tree;
    if (args[0] === "status") return " M marketplace.json";
    return "";
  } }), /changed during completion verification/);
  assert.equal(calls.some((call) => call[1] === "workflow" && call[2] === "run"), false);
});

test("publisher avoids duplicate Validate dispatch while the current-head run is active", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const mainSha = sha("3"), remoteSha = sha("4"), tree = sha("5");
  const pr = { number: 7, user: { login: bot, type: "Bot" }, head: { sha: remoteSha, repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  for (const status of ["queued", "in_progress", "waiting"]) {
    const api = fakeApi({
      [`repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`]: [pr],
      [`repos/o/r/branches/${encodeURIComponent(BRANCH)}`]: { commit: { sha: remoteSha, commit: { tree: { sha: tree } }, parents: [{ sha: mainSha }] } },
      [`repos/o/r/compare/${mainSha}...${remoteSha}`]: { ahead_by: 1, behind_by: 0, commits: [{ author: { login: bot }, committer: { login: bot } }] },
      [validationRunsEndpoint]: { workflow_runs: [{ event: "workflow_dispatch", head_repository: { full_name: "o/r" }, head_branch: BRANCH, head_sha: remoteSha, status }] },
    });
    const calls = [];
    publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "rev-parse") return args[1] === "HEAD" ? mainSha : tree;
      if (args[0] === "status") return " M marketplace.json";
      return "";
    } });
    assert.equal(calls.some((call) => call[1] === "workflow" && call[2] === "run"), false, `unexpected dispatch for ${status} run`);
  }
});

test("publication refuses non-bot PRs", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const endpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  assert.throws(() => publish(fakeApi({ [endpoint]: [{ number: 7, user: { login: "human", type: "User" } }] }), "o/r", { title: "update", bodyFile: "body", execute: () => assert.fail("no writes") }), /not the expected/);
});

test("publication refuses duplicate automation PRs", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const endpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  const pr = { number: 7, user: { login: bot, type: "Bot" } };
  assert.throws(() => publish(fakeApi({ [endpoint]: [pr, { ...pr, number: 8 }] }), "o/r", {
    title: "update",
    bodyFile: "body",
    execute: () => assert.fail("must not execute with duplicate PRs"),
  }), /More than one open PR/);
});

test("plan reconciles existing plugin PRs unless workflow_dispatch is a dry run", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pin-test-"));
  const previous = process.cwd();
  const env = ["GITHUB_REPOSITORY", "GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY", "PIN_AUTOMATION_DRY_RUN", "PIN_BOT_LOGIN"];
  const saved = Object.fromEntries(env.map((key) => [key, process.env[key]]));
  t.after(() => {
    process.chdir(previous);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  process.chdir(directory);
  process.env.GITHUB_REPOSITORY = "o/r";
  process.env.GITHUB_OUTPUT = join(directory, "output");
  process.env.GITHUB_STEP_SUMMARY = join(directory, "summary");
  const prListEndpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  const pr = {
    number: 7,
    state: "open",
    user: { login: bot, type: "Bot" },
    head: { ref: BRANCH, sha: sha("2"), repo: { full_name: "o/r" } },
    base: { ref: "main", repo: { full_name: "o/r", default_branch: "main" } },
  };
  const currentPr = { ...pr, auto_merge: { enabled_at: "now" } };
  mkdirSync(".github");
  writeFileSync(ACTION_PIN, actionText);
  const releasesEndpoint = "repos/github/evals/releases?per_page=100&page=1";
  const runScenario = ({ blocked = false, dryRun = false, headChange, releaseResponse, held = false, draftBeforeClose = false } = {}) => {
    writeFileSync("marketplace.json", marketplace);
    writeFileSync(process.env.GITHUB_OUTPUT, "");
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, "");
    process.env.PIN_AUTOMATION_DRY_RUN = String(dryRun);
    const calls = [];
    const requests = [];
    let prReads = 0;
    const api = (endpoint) => {
      requests.push(endpoint);
      if (endpoint === "graphql") return { status: 200, body: JSON.stringify(mergeTimeline(held
        ? [{ __typename: "AutoMergeDisabledEvent", disabler: { login: "maintainer" } }] : [])) };
      if (endpoint === actionReleases) return { status: 200, body: JSON.stringify([release("v0.2.1")]) };
      if (endpoint === releasesEndpoint) {
        return releaseResponse ?? (blocked ? { status: 503, body: "{}" } : { status: 200, body: JSON.stringify([release("copilot-evals-v0.24.60")]) });
      }
      if (endpoint === prListEndpoint) return { status: 200, body: JSON.stringify([pr]) };
      if (endpoint === "repos/o/r/pulls/7") {
        prReads += 1;
        const changed = headChange === "before-disable" || (headChange === "before-close" && prReads > 1);
        const value = changed ? { ...currentPr, head: { ...currentPr.head, sha: sha("a") } }
          : held ? { ...currentPr, auto_merge: null }
            : draftBeforeClose && prReads > 1 ? { ...currentPr, draft: true } : currentPr;
        return { status: 200, body: JSON.stringify(value) };
      }
      return { status: 404, body: "{}" };
    };
    const execute = (command, args) => { calls.push([command, ...args]); return ""; };
    if (headChange === "before-disable") assert.throws(() => main(["update"], api, execute), /changed during pin-plan reconciliation/);
    else if (headChange === "before-close") assert.throws(() => main(["update"], api, execute), /changed before stale pin-plan cleanup/);
    else if (blocked) assert.throws(() => main(["update"], api, execute), /Pin update blocked/);
    else main(["update"], api, execute);
    return { calls, requests, output: readFileSync(process.env.GITHUB_OUTPUT, "utf8") };
  };

  const unchanged = runScenario();
  assert.ok(unchanged.requests.includes(prListEndpoint));
  assert.ok(unchanged.calls.some((call) => call[1] === "pr" && call[2] === "merge" && call.at(-1) === "--disable-auto"));
  assert.ok(unchanged.calls.some((call) => call[1] === "pr" && call[2] === "close"));

  const blocked = runScenario({ blocked: true });
  assert.match(blocked.output, /blocked=true/);
  assert.ok(blocked.requests.includes(prListEndpoint));
  assert.ok(blocked.calls.some((call) => call[1] === "pr" && call[2] === "merge" && call.at(-1) === "--disable-auto"));
  assert.equal(blocked.calls.some((call) => call[1] === "pr" && call[2] === "close"), false);

  for (const body of ["not json", "[null]", "{}"]) {
    const unreadable = runScenario({ blocked: true, releaseResponse: { status: 200, body } });
    assert.match(unreadable.output, /blocked=true/);
    assert.ok(unreadable.calls.some((call) => call.at(-1) === "--disable-auto"));
    assert.equal(unreadable.calls.some((call) => call[2] === "close"), false);
    assert.equal(readFileSync("marketplace.json", "utf8"), marketplace);
    assert.equal(readFileSync(ACTION_PIN, "utf8"), actionText);
  }

  const held = runScenario({ held: true });
  assert.deepEqual(held.calls, [], "an empty plan must preserve a maintainer-held PR");

  const changedBeforeDisable = runScenario({ headChange: "before-disable" });
  assert.deepEqual(changedBeforeDisable.calls, []);
  const changedBeforeClose = runScenario({ headChange: "before-close" });
  assert.ok(changedBeforeClose.calls.some((call) => call[1] === "pr" && call[2] === "merge" && call.at(-1) === "--disable-auto"));
  assert.equal(changedBeforeClose.calls.some((call) => call[1] === "pr" && call[2] === "close"), false);

  const dryRun = runScenario({ dryRun: true });
  assert.match(dryRun.output, /changed=false/);
  assert.equal(dryRun.requests.includes(prListEndpoint), false);
  assert.deepEqual(dryRun.calls, []);

  process.env.PIN_BOT_LOGIN = appBot;
  pr.user = { login: appBot, type: "Bot" };
  const appStale = runScenario();
  assert.ok(appStale.calls.some((call) => call[1] === "pr" && call[2] === "close"));
  const draftedBeforeClose = runScenario({ draftBeforeClose: true });
  assert.equal(draftedBeforeClose.calls.some((call) => call[1] === "pr" && call[2] === "close"), false, "a draft made before cleanup must stay open");
});

test("publisher rejects missing credentials and does not continue after an upstream API denial", (t) => {
  const savedToken = process.env.GH_TOKEN;
  delete process.env.GH_TOKEN;
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  assert.throws(() => publish(fakeApi({}), "o/r", { title: "update", bodyFile: "body", execute: () => assert.fail("must not execute") }), /GH_TOKEN/);
  process.env.GH_TOKEN = "synthetic-token";
  const endpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  const api = (path) => path === endpoint
    ? { status: 200, body: JSON.stringify([]) }
    : path === "repos/o/r" ? { status: 200, body: JSON.stringify({ default_branch: "main" }) }
      : path === `repos/o/r/branches/${encodeURIComponent(BRANCH)}` ? { status: 403, body: "{}" }
        : { status: 404, body: "{}" };
  assert.throws(() => publish(api, "o/r", {
    title: "update",
    bodyFile: "body",
    execute: (command, args) => args[0] === "rev-parse" ? sha("3") : assert.fail("must stop before writes"),
  }), /HTTP 403/);
});

test("CLI rejects missing repository configuration and unsupported commands", () => {
  const savedRepo = process.env.GITHUB_REPOSITORY;
  try {
    delete process.env.GITHUB_REPOSITORY;
    assert.throws(() => main(["unknown"]), /GITHUB_REPOSITORY/);
    process.env.GITHUB_REPOSITORY = "o/r";
    assert.throws(() => main(["unknown"]), /Usage:/);
  } finally {
    if (savedRepo === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = savedRepo;
  }
  const result = spawnSync(process.execPath, [resolve(root, ".github/scripts/update-pins.mjs"), "unknown"], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_REPOSITORY: "o/r" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error::Usage:/);
});

test("publication creates one PR and fails closed if creation fails", (t) => {
  const savedToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (savedToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedToken; });
  const endpoint = `repos/o/r/pulls?state=open&head=o:${encodeURIComponent(BRANCH)}`;
  const pr = { number: 7, user: { login: bot, type: "Bot" }, head: { sha: sha("3"), repo: { full_name: "o/r" } }, base: { ref: "main", repo: { default_branch: "main" } } };
  let created = false;
  const api = (path) => path === endpoint
    ? { status: 200, body: JSON.stringify(created ? [pr] : []) }
    : path === "repos/o/r" ? { status: 200, body: JSON.stringify({ default_branch: "main" }) }
      : { status: 404, body: "{}" };
  const calls = [];
  const execute = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "rev-parse") return sha("3");
    if (args[0] === "status") return " M marketplace.json";
    if (args[0] === "pr" && args[1] === "create") created = true;
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ autoMergeRequest: null });
    return "";
  };
  publish(api, "o/r", { title: "update", bodyFile: "body", execute });
  assert.equal(calls.filter((call) => call[1] === "pr" && call[2] === "create").length, 1);
  assert.ok(calls.findIndex((call) => call[1] === "workflow") > calls.findIndex((call) => call[1] === "pr" && call[2] === "create"));
  created = false;
  assert.throws(() => publish(api, "o/r", { title: "update", bodyFile: "body", execute: (command, args) => {
    if (args[0] === "pr" && args[1] === "create") throw new Error("creation failed");
    if (args[0] === "workflow" || (args[0] === "pr" && args[1] === "merge")) assert.fail("must not dispatch or merge after failed creation");
    return execute(command, args);
  } }), /creation failed/);
});

test("workflow is canonical-only, dry-run by default, and uses the App only when configured", () => {
  const workflow = parse(readFileSync(resolve(root, ".github/workflows/update-pins.yml"), "utf8"));
  assert.deepEqual(Object.keys(workflow.jobs), ["update"]);
  assert.deepEqual(workflow.permissions, { contents: "write", "pull-requests": "write", actions: "write", "id-token": "write" });
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.equal(workflow.on.workflow_run, undefined);
  const condition = workflow.jobs.update.if;
  const allowed = (repo, event, enabled) => Boolean(runInNewContext(condition, { github: { repository: repo, event_name: event }, vars: { PIN_AUTOMATION: enabled } }));
  assert.equal(allowed("github/plugin-marketplace-starter", "schedule", "true"), true);
  assert.equal(allowed("github/plugin-marketplace-starter", "schedule", "false"), false);
  assert.equal(allowed("github/plugin-marketplace-starter", "workflow_dispatch", "false"), true);
  assert.equal(allowed("other/template", "workflow_dispatch", "true"), false);
  const { steps } = workflow.jobs.update;
  const planStep = steps.find((step) => step.id === "plan");
  assert.equal(planStep.env.PIN_AUTOMATION_DRY_RUN, "${{ github.event_name == 'workflow_dispatch' && inputs.dry_run }}");
  // The App OIDC policy and optional App key are scoped to the default-branch-restricted environment, without creating deployments.
  assert.deepEqual(workflow.jobs.update.environment, { name: "pin-automation", deployment: false });
  const text = JSON.stringify(workflow);
  assert.deepEqual([...text.matchAll(/secrets\.\w+/g)].map(([match]) => match), ["secrets.PIN_APP_PRIVATE_KEY"]);
  assert.doesNotMatch(text, /enqueue/);
  assert.match(text, /inputs\.dry_run/);
  const appIndex = steps.findIndex((step) => step.id === "app");
  const publishStep = steps.at(-1);
  assert.ok(steps.indexOf(planStep) < appIndex && appIndex < steps.length - 1);
  assert.match(steps[appIndex].uses, /^actions\/create-github-app-token@[0-9a-f]{40}$/);
  assert.deepEqual(steps[appIndex].with, {
    "client-id": "${{ vars.PIN_APP_CLIENT_ID }}",
    "private-key": "${{ secrets.PIN_APP_PRIVATE_KEY }}",
    "permission-actions": "write",
    "permission-contents": "write",
    "permission-pull-requests": "write",
  });
  assert.match(publishStep.run, /update-pins\.mjs publish/);
  const evaluate = (expression, clientId, extra = {}) => runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
    format,
    github: { event_name: "schedule", token: "actions-token" },
    inputs: { dry_run: false },
    steps: { plan: { outputs: { changed: "true" } }, app: { outputs: { token: "app-token" } } },
    vars: { PIN_APP_CLIENT_ID: clientId, PIN_APP_SLUG: "copilot-evals-management" },
    ...extra,
  });
  assert.equal(Boolean(evaluate(steps[appIndex].if, "client")), true);
  assert.equal(Boolean(evaluate(steps[appIndex].if, "")), false);
  assert.equal(Boolean(evaluate(steps[appIndex].if, "client", { github: { event_name: "workflow_dispatch" }, inputs: { dry_run: true } })), false);
  assert.equal(Boolean(evaluate(steps[appIndex].if, "client", { steps: { plan: { outputs: { changed: "false" } } } })), false);
  assert.equal(evaluate(publishStep.env.GH_TOKEN, "client"), "app-token");
  assert.equal(evaluate(publishStep.env.GH_TOKEN, ""), "actions-token");
  for (const step of [planStep, publishStep]) {
    assert.equal(evaluate(step.env.PIN_BOT_LOGIN, "client"), appBot);
    assert.equal(evaluate(step.env.PIN_BOT_LOGIN, ""), bot);
  }
});

test("all comparison jobs execute the same base-pinned Action; the reporting job never checks out PR code", () => {
  const { jobs } = parse(readFileSync(resolve(root, ".github/workflows/skill-eval-comparison.yml"), "utf8"));
  const pin = jobs.select.steps.find((step) => step.id === "pin");
  assert.equal(pin.env.REVISION, "${{ github.event.pull_request.base.sha || github.sha }}");
  assert.ok(pin.run.includes(`$REVISION:${ACTION_PIN}`));
  for (const job of ["run-baseline", "run", "report"]) {
    const [actionCheckout, ...rest] = jobs[job].steps;
    assert.match(actionCheckout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
    assert.deepEqual(actionCheckout.with, { repository: "github/evals-action", ref: "${{ needs.select.outputs.action_sha }}", "persist-credentials": false });
    const use = rest.find((step) => step.uses === "./");
    if (job === "report") {
      assert.deepEqual(rest, [use]);
      assert.equal(use.with.command, "report");
    } else {
      assert.equal(rest[0].with.path, "project");
      assert.equal(use.with["working-directory"], rest[0].with.path);
      assert.equal(use.with.command, "run");
    }
  }
});

test("comparison selects only the immutable base pin, including during migration", (t) => {
  const { jobs } = parse(readFileSync(resolve(root, ".github/workflows/skill-eval-comparison.yml"), "utf8"));
  const script = jobs.select.steps.find((step) => step.id === "pin").run;
  const directory = mkdtempSync(join(tmpdir(), "base-action-pin-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet");
  mkdirSync(join(directory, ".github/workflows"), { recursive: true });
  const workflow = join(directory, ".github/workflows/skill-eval-comparison.yml");
  const output = join(directory, "output");
  const select = (expected) => {
    git("add", "--", ".github");
    const revision = git("write-tree");
    // The working copy is the PR head, not the source of the trusted pin.
    writeFileSync(join(directory, ACTION_PIN), `v9.9.9 ${sha("f")}\n`);
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      cwd: directory, encoding: "utf8", env: { ...process.env, REVISION: revision, GITHUB_OUTPUT: "output" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected ? 0 : 1, result.stderr);
    assert.equal(readFileSync(output, "utf8").trim(), expected ? `sha=${expected}` : "");
  };
  writeFileSync(workflow, `      - uses: github/evals-action@${sha("a")}\n`);
  select(sha("a"));
  rmSync(join(directory, ACTION_PIN));
  writeFileSync(workflow, `- uses: github/evals-action@${sha("a")}\n- uses: github/evals-action@main\n`);
  select(null);
  writeFileSync(join(directory, ACTION_PIN), `v0.2.1 ${sha("b")}\n`);
  select(sha("b"));
  writeFileSync(join(directory, ACTION_PIN), "v0.2.1 main\n");
  select(null);
});

test("comparison cancels superseded PR runs without cancelling manual runs or the serialized report", () => {
  const workflow = parse(readFileSync(resolve(root, ".github/workflows/skill-eval-comparison.yml"), "utf8"));
  assert.equal(workflow.concurrency, undefined);
  for (const job of ["select", "run-baseline", "run"]) {
    const concurrency = workflow.jobs[job].concurrency;
    const expression = concurrency["cancel-in-progress"].replace(/^\$\{\{\s*|\s*\}\}$/g, "");
    assert.equal(Boolean(runInNewContext(expression, { github: { event_name: "pull_request" } })), true);
    assert.equal(Boolean(runInNewContext(expression, { github: { event_name: "workflow_dispatch" } })), false);
  }
  assert.match(workflow.jobs.report.if, /needs\.run-baseline\.result != 'cancelled'/);
  assert.match(workflow.jobs.report.if, /needs\.run\.result != 'cancelled'/);
  assert.equal(workflow.jobs.report.concurrency["cancel-in-progress"], false);
});
