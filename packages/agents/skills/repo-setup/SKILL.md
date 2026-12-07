---
name: repo-setup
description: Set up or standardize a repo's developer tooling, CI, changelog, and release workflow. Use when creating a repo, writing or reviewing Unreleased notes, or adding release preparation and tag-based publishing.
---

# Repo setup and changelogs

Use these defaults for repos I own. Follow established upstream conventions in
repos I don't own. Read the owning repo's `AGENTS.md`, existing docs, and
workflows first. Find out what ships together and what's already been released.
Change only the parts the task calls for; writing a changelog entry doesn't
require changing the release workflow.

## Make the repo easy to use and verify

- Put installation, requirements, and a working example in `README.md`.
  Put local development and test commands in `CONTRIBUTING.md` when they
  need more room. Keep `AGENTS.md` short: repo-specific constraints, commands,
  and links to the docs that own the details.
- Pin the tools used by the project and commit dependency lockfiles. Use mise
  for project tooling; prefer file-based tasks when a command needs a wrapper.
  Have CI call the same checks people can run locally. Test supported platforms
  and minimum runtimes where they matter.
- For software people install, document the exact release commands and
  publishing order in `RELEASE.md`. Test a clean install of the packaged
  artifact, not just the source checkout. Use disposable profiles and state;
  local checks shouldn't need live credentials.

## Write the changelog for people upgrading

- Keep one canonical `CHANGELOG.md` per set of packages that ship together.
  Link it from the README. Put `## [Unreleased]` first, then dated releases
  newest first. Follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/):
  use Added, Changed, Deprecated, Removed, Fixed, and Security as needed, and
  omit empty categories. Use ISO dates and stable SemVer versions by default.
- Record noteworthy user-visible changes in the PR that makes them. Say what
  users can do now, what works differently, or what no longer goes wrong. If
  someone needs to change a command or migrate data, say who and what to do in
  that same bullet. Skip internal changes with no visible effect.
- Use flat bullets and end each with full Markdown links to the relevant PRs,
  so the references work outside GitHub. Add the real link once the PR has a
  number and before it merges; never guess the number. Link Unreleased from the
  latest tag to `HEAD`, and each dated release from the previous tag to its own
  tag. Link the initial release to its tag. Seed history from releases that
  really shipped rather than reconstructing it from commit subjects.
- Check the wording against what the next release actually does, not just an
  earlier PR's description. When a later change replaces or limits something
  already in Unreleased, update that entry and cite both PRs as needed.

## Prepare, validate, and publish separately

1. **Check on PRs.** Validate headings, PR links, and compare references in CI.
   Test that validation rejects missing PR or release links and that extracting
   notes selects only the requested release. CI checks structure; review checks
   accuracy.
2. **Prepare in a PR.** Provide a local command to promote Unreleased to a dated
   version, update compare links, and bump all packages that ship together,
   including their lockfiles and exact internal dependency pins. It should not
   create a tag or publish. Exercise it in a disposable checkout and keep the
   existing release history intact.
3. **Publish from an approved tag.** Protect the default branch and use
   protected, immutable `vX.Y.Z` tags by default. Verify that the tag points to
   a commit on the default branch and matches the manifests and changelog.
   Test and stage artifacts without publishing credentials; have the publisher
   use those exact artifacts. Use the dated changelog entry for hosted release
   notes rather than commit subjects. Include the changelog in installable
   packages when it helps readers.

Approval to merge is not approval to push a release tag or publish. If a
publish partially succeeds, verify what's already public before retrying on
the same tag. Don't move the tag or replace a published version.
