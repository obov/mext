---
name: todo-setup
description: First-run setup for the Todo plugin. Checks the connection and shows the user how to open their list. Use right after the plugin is installed.
metadata:
  example: "11-todo-app"
---

# Todo setup

1. Call `todos.list` to confirm the Todo server is reachable. If it fails, tell the user the server address in the plugin settings is not reachable and stop.
2. Show the list and tell the user they can open it from the sidebar, add items with "Add", and check items off in the view.
3. Mention that a `.txt` or `.md` file opened with this app imports one todo per line (ChatGPT Desktop).
