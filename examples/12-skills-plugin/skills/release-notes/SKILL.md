---
name: release-notes
description: Write user-facing release notes from a list of merged pull requests or commits. Use when the user asks for release notes, a changelog entry or a "what's new" summary.
---

# Release notes

1. Collect the changes the user gives you (pull request titles, commit subjects or a pasted list).
2. Drop internal-only changes (tests, CI, refactors) unless they change behavior.
3. Group the rest under **Added**, **Changed**, **Fixed** and **Removed**, in that order. Skip empty groups.
4. Write one line per change in the user's words: what they can do now, not how it was built.
5. Follow the format and tone in [the style guide](references/style.md).

If you can run code and the input is Conventional Commit subjects, `scripts/group_changes.py` (stdin → grouped list)
does steps 2 and 3. Without it, group by hand.

End with a one-line summary of the release.
