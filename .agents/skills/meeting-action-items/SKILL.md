---
name: meeting-action-items
description: "Extract action items and who owns them from a meeting transcript. Use when asked to pull out action items, follow-ups, next steps, or task owners from a pasted transcript or a transcript file. Don't use for general meeting summaries or minutes."
---

# Extract meeting action items

List the action items from the meeting transcript the user provides.

1. Read the transcript from the file path or pasted text the user gives you.
2. Find each task or follow-up the group agreed to.
3. Give every action item exactly one owner: the person responsible for getting it done.
4. Output a Markdown table in transcript order:
   `| Action item | Owner |`
   Write each action item as a short imperative phrase, such as "Send the revised deck to the team."
5. Reply in chat only. Don't edit files, create tasks, or send messages.
