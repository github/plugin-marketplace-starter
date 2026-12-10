# Demo: write an eval for a skill, watch it fail, then improve it

This demo uses GitHub Copilot Evals to:

1. Create an eval for a rough first-draft skill.
2. Run it, watch it fail, and find out why.
3. Improve the skill against the eval, one measured step at a time.
4. Compare models to see which one does the job well for the lowest cost.

## What's on this branch

- [`.agents/skills/meeting-action-items/SKILL.md`](.agents/skills/meeting-action-items/SKILL.md)
  is a first draft of a skill that lists a meeting's action items and their
  owners. Its flaw is step 3: every action item gets exactly one owner. An item
  nobody claimed gets a guessed owner, and an item two people share loses one of
  them.
- [`transcripts/planning-sync.txt`](transcripts/planning-sync.txt) is a
  synthetic meeting transcript. Nobody took the onboarding doc, and Marcus and
  Jen agreed to pair on the load test plan.
- There's no eval for the skill yet. You create it live.
- The `demo-finished` branch has a finished eval and the improved skill. Use it
  if a live step goes wrong (see [Fallbacks](#fallbacks)).
- The `demo-start` tag marks this starting point, so you can always
  [reset](#reset-between-rehearsals) back to it.

## Before the demo

You need:

- VS Code 1.138.0 or later (Insiders works).
- The [GitHub Copilot Evals](https://marketplace.visualstudio.com/items?itemName=GitHub.copilot-evals)
  VS Code extension. Switch it to the latest pre-release.
- A GitHub Copilot sign-in in VS Code.
- Node.js 22.15.0 or later, and Git.

Set up:

1. Open the folder that has this `demo` branch checked out, and trust it.
2. Run `npm ci`. This installs the eval runner, Vally 0.22.0.
3. Run **GitHub Copilot Evals: Set up test runner** from the Command Palette
   and select the project's Vally.
4. Select **GitHub Copilot Evals** in the Activity Bar. Check that
   `meeting-action-items` appears under **Assets**.
5. Rehearse the whole demo once, then [reset](#reset-between-rehearsals).

Every eval run and every Copilot Chat request uses AI credits. The demo runs the
eval four times: once failing, once after the fix, and once each for two more
models. Each run asks for approval first, and **View details** in that prompt
shows the cases, model, and historical cost.

## 1. Meet the skill

1. Open [`SKILL.md`](.agents/skills/meeting-action-items/SKILL.md) and point
   out step 3: "Give every action item exactly one owner."
2. In Copilot Chat, ask:

   ```text
   Use the meeting-action-items skill to list the action items in transcripts/planning-sync.txt and who owns each one.
   ```

3. The table looks reasonable at a glance: every row has an owner.

> **Say:** "Looks fine. But nobody actually took the onboarding doc, and Marcus
> and Jen are sharing the load test plan. I can't eyeball every transcript, so
> let's write an eval that checks this."

## 2. Create the eval

1. In the **GitHub Copilot Evals** view, under **Assets**, right-click
   `meeting-action-items` and choose **Create evals with Copilot**.
2. Send this request:

   ```text
   Create an eval for the meeting-action-items skill. Use transcripts/planning-sync.txt as the input file, and ask for the action items and their owners in chat. Pin the model to claude-sonnet-5.5.

   Check that:
   - the meeting-action-items skill is used
   - the onboarding doc item's owner is exactly "Unassigned", because nobody took it
   - the load test plan item lists both Marcus and Jen as owners
   - Priya owns sending the roadmap deck
   - Marcus owns resizing the staging database volume
   - Dev owns filing the flaky login test bug
   - no files change
   ```

3. Review the proposed case, input file, and checks. In Evals Canvas, use
   **Visual**, **Outline**, and **Source** to show how each sentence of the
   request became a check.
4. Save the eval. In **Source**, confirm `model: claude-sonnet-5.5` is set.

> **Say:** "We pin the model so that when we compare runs later, only one thing
> changes at a time."

## 3. Run it and watch it fail

1. Under **Evals > Project evals**, click **Run eval** (the Play button) on the
   new eval. You can also choose **Run eval** in Evals Canvas.
2. In the approval prompt, choose **View details** to show the cases, model,
   and cost history, then approve.
3. **Expected:** the eval fails. The "Unassigned" check for the onboarding doc
   fails, and the shared-owner check for the load test plan usually fails too.

## 4. Find out why it failed

1. Choose **Open result**, or open the run under **Results** in Evals Canvas.
2. Show which checks passed and which failed. The failed checks are named after
   the behavior they test, so the reason is readable at a glance.
3. Show the output table. The onboarding doc has a guessed owner, and the load
   test plan has only one owner.
4. Choose **Review conversation trace**. Show that the skill was loaded and
   that the model followed its step 3.

> **Say:** "The eval is right, and the model did what it was told. The skill
> told it to always pick exactly one owner, so the skill is what needs fixing."

## 5. Improve the skill and hillclimb

1. On the failing run's result in Evals Canvas, choose **Fix with Copilot**. Or
   ask in Copilot Chat:

   ```text
   Improve the meeting-action-items skill so it passes the meeting-action-items eval. Keep the eval unchanged.
   ```

2. Copilot reads the failing evidence and proposes one focused edit to
   `SKILL.md`. It should let an item have several owners and use `Unassigned`
   when nobody took it. Review the diff and accept it.
3. Run the eval again and approve. **Expected:** it passes.
4. Run **GitHub Copilot Evals: Compare**. On the **Saved runs** tab, choose the
   failing run as **Original** and the passing run as **Changed**, then choose
   **Side-by-side results**. Show the case that flipped from fail to pass, along
   with tokens, duration, and cost.
5. Optional: on the **Skill versions** tab, compare the committed skill
   (`HEAD`) with your edited copy. Each side is a separate run with its own
   approval.

> **Say:** "That's one hillclimb step: change one thing, rerun the same eval,
> and measure the result before keeping it. If a fix ever makes another case
> fail, the comparison shows that too."

## 6. Find the best model for this skill

GitHub Copilot Evals runs one model per run. To compare models, rerun the same
eval with a different model, then compare the saved runs.

1. Your passing run from step 5 already covers Claude Sonnet 5.5.
2. In the eval's `defaults`, change `model` to `claude-haiku-5.5`, save, and
   run it.
3. Change `model` to `gpt-6.1-terra`, save, and run it.
4. Run **GitHub Copilot Evals: Compare** and choose **Saved runs** and
   **Side-by-side results**. Compare Claude Sonnet 5.5 with Claude Haiku 5.5,
   then Claude Sonnet 5.5 with GPT-6.1 Terra.
5. If Compare shows a cost as "Unknown" or "Not comparable", open each run's
   result and read its cost there.
6. Fill in the table:

   | Model | Passed? | Tokens | Duration | Cost |
   | --- | --- | --- | --- | --- |
   | Claude Sonnet 5.5 | | | | |
   | Claude Haiku 5.5 | | | | |
   | GPT-6.1 Terra | | | | |

7. Set `model` back to `claude-sonnet-5.5`.

> **Say:** "Pick the cheapest model that passes. One run per model is a single
> sample. For a decision you'd ship, set `runs: 3` in `defaults` to repeat each
> case, which triples the cost."

## Fallbacks

Jump ahead with files from the `demo-finished` branch:

```sh
# Use the finished eval instead of creating one live
git checkout demo-finished -- evals/meeting-action-items

# Use the improved skill instead of fixing it live
git checkout demo-finished -- .agents/skills/meeting-action-items/SKILL.md
```

If you created an eval live, delete it before restoring the finished one, so the
project doesn't have two evals for the same skill.

## Reset between rehearsals

The `demo-start` tag marks the starting point of this demo. To get back to it
from anywhere in the demo, run these from the root of this folder:

```sh
# Go back to the starting point, dropping commits and file changes made during the demo
git switch demo
git reset --hard demo-start

# Preview, then delete, files created during the demo, such as the new eval
git clean -n -d
git clean -fd
```

This only affects this demo folder. `git clean` without `-x` leaves ignored
files alone, so `node_modules` and saved runs stay. To start with no run
history, also delete `.copilot/evals/results` and `evals/results`. If you chose
**Allow for session** in a run approval, run
**GitHub Copilot Evals: Reset Run Eval Approvals** so the next run asks again.

## Running evals from a terminal

If you run Vally directly, pass `--output-dir evals/results`. Without it,
`vally eval` writes results to `vally-results/` and ignores `paths.results` in
[`.vally.yaml`](.vally.yaml) ([microsoft/vally#1622](https://github.com/microsoft/vally/issues/1622)).

```sh
npx vally eval --eval-spec <path-to-eval> --workers 1 --max-retries 0 --output-dir evals/results
```
