---
name: jj-commit
description: >-
  Create a jujutsu commit for the current working copy. Use when committing
  with jj (not git). Loads the commit-message skill for style, subject/body,
  confirm vs auto, and citations.
argument-hint: "[optional: brief description of changes]"
---

# JJ Commit

Create a commit for current changes with jj. The message comes from the
`commit-message` skill.

Use `jj root` to identify the selected project's checkout before making changes.

**User hint:** $ARGUMENTS

## Load `commit-message`

Do not write the message yourself. Load the `commit-message` skill and follow
it in full for mode (`--auto` / `--confirm` / `AGENTS.md`), style matching,
subject/body rules, citations, and user confirmation.

Read the sibling [commit-message skill](../commit-message/SKILL.md).
If the sibling path is unavailable, invoke `commit-message` by name.

Pass `$ARGUMENTS` through. `commit-message-default` and the older
`jj-commit-default` are both valid, in any file `commit-message`'s
repo-settings lookup reads.

## Process

### 1. Review current changes

Run `jj diff --stat` to see which files are affected and the scale of changes.

Then decide how much more context you need:

- **In-session changes** — If the current conversation already contains context
  about why these files were modified (you made the changes, or they were
  discussed), the stat is sufficient. You already know the motivation; use the
  session context. Do not re-read the full diff.

- **Out-of-session changes** — If the working copy contains changes you have no
  context for (fresh session, manual edits, external tool), run `jj diff` to
  understand what changed. Use a hook bypass if needed to see the full diff.

If the user asked to commit only specific files or paths, scope both the stat
and any full diff to those paths (`jj diff --stat <paths>`, `jj diff <paths>`)
and treat the request as a scoped commit. Do not include unrelated
working-copy changes.

If there are no changes (empty diff), inform the user there's nothing to commit.

### 2. Draft and confirm the message

Load `commit-message` (see above) with the diff context and `$ARGUMENTS`.
Normally, finish the message handoff, including any required confirmation,
before proceeding to step 3.

If `jj-pr` is preparing a combined review for a new PR, prepare the scoped
diff context without committing. Draft via the combined-review handoff in
`commit-message`, unless `jj-pr` is drafting the final squash message from
the entire PR range instead. Resume at step 3 only when `jj-pr` returns the
reviewed message for the same scope. Don't redraft it or prompt again.

### 3. Create the commit

Follow the [commit-shape skill](../commit-shape/SKILL.md) for when
to amend an open PR's commit. If `@-` is an open PR's commit and the current
change belongs in that commit, squash it into the parent under the applicable
commit-shape policy. Keep the same path scope for a scoped change.

For a separate draft PR, create a new commit; don't amend the existing PR.
When landing working-copy changes for `jj-pr` Create mode, leave any
PR-level squash or bookmark changes to that caller.

For a new commit:

Run `jj commit -m "<approved message>"`.

For a scoped commit, include the requested paths:

```bash
jj commit <paths> -m "<approved message>"
```

Use `jj commit` (not `jj describe`) so that `@` advances to a new empty
revision, ready for more work. Never `git commit` in a colocated jj repo.

Confirm success to the user.
