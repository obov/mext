---
name: todo-triage
description: Review the todo list, finish or remove stale items and add follow-ups. Use when the user asks to tidy up or plan their todos.
metadata:
  example: "11-todo-app"
---

# Todo triage

1. Call `todos.list` to see the current list.
2. For each finished item, call `todos.toggle`. Remove items the user no longer needs with `todos.remove`.
3. Add follow-ups with `todos.add` (one short line each).
4. Offer `todos.clear-done` at the end; it asks for confirmation before deleting.
