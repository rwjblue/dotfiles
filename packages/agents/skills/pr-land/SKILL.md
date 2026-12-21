---
name: pr-land
description: >-
  Merge or land GitHub PRs: one PR, a specified set, a stack, or a bottom-up prefix.
  Use for “merge this PR,” “merge it when green,” “land the first two PRs,” or an
  explicit request to link a native GitHub stack. Not for readiness checks, CI
  monitoring, or restacking alone.
---

# Land GitHub pull requests

GitHub native stacks merge **bottom-up in one operation**: calling the async
merge API on PR `#N` merges or queues every unmerged PR from the bottom of the
stack through `#N` together, then GitHub automatically rebases and retargets
open native layers above `#N` onto trunk. Never merge a stack PR-by-PR,
leaf-to-root, or mid-stack in isolation.

- **Single non-native PR:** verify and submit directly via `merge-async` (no linking).
- **Already-linked native stack:** verify every layer in the bottom-up prefix
  `1..N` against trunk rules, then submit one `merge-async` call targeting `#N`.
- **Unlinked conventional stack (2+ layers):** link the linear prefix into a
  native stack first, re-verify against trunk rules, then submit one
  `merge-async` call targeting the prefix's top PR.

## 1. Resolve scope and authority

Use the user's request or explicit skill invocation to resolve intent. A direct
landing request or bare invocation authorizes the routine steps for unambiguous
scope: link when needed, mark selected drafts ready, then verify and submit.
Don't ask for separate approval for those steps. Name the exact PRs, destination,
drafts to mark ready, merge method (if direct), and expected queue action before
the first write. Ask only when intent, scope, destination, method, or permission
can't be resolved, a write would expand the scope, or a host or repo requires
approval. Honor any narrower instruction.

Interpret natural language rather than matching keywords or requiring a command:

- “Merge this PR” or “merge it” means one identified PR. If landing it requires
  other unmerged dependencies (including lower layers of a native stack),
  clarify; don't silently include them.
- “Land the PRs from this stack” means the whole remaining stack. “Land the
  first two PRs” means the bottom two remaining layers; “land through #N” ends
  at that PR. If ordinals could include historical merged entries, clarify.
  Verify the requested prefix exists. Don't land a shorter prefix just because
  some of the requested PRs aren't ready.
- “Land both of those” or “go ahead and merge the PRs” needs a clear antecedent.
  If they are dependent, they must be an exact bottom-up prefix. If independent,
  use the single-PR path for each in the requested order. Don't link independent
  PRs or imply an atomic merge. Stop the sequence on failure or an unknown
  result. If asked to land them in order, verify each landed before submitting
  the next; enqueueing alone doesn't satisfy that condition.
- Bare `/pr-land` (or the host's equivalent skill invocation) uses the current
  stack if the session or checkout uniquely identifies it as the work at hand,
  otherwise the current standalone PR. Ask if only a dependent layer is
  identified and the intended scope is unclear.
- “Merge it when green” gates merge or enqueue on current CI. Check any stated
  condition before linking and again after; don't link if it's known false.
  Keep user-named conditions distinct from GitHub's required checks. If a check
  can only be evaluated once linked, state that before linking; stop if the
  user's condition forbids the write or it's unclear whether linking is allowed.
  Mark selected drafts ready as landing preparation; honor any separate
  condition the user puts on marking ready. For a request to open and then
  merge, follow the creation approval gate first; the landing workflow handles
  draft readiness.

“Wait for CI,” “is it ready to merge?”, preparation, review, restacking, quoted
examples, and “go ahead” without a merge instruction aren't landing authority.
An explicit inspection request is read-only. An explicit link-only request uses
the same membership safeguards and stops after linking. Normal landing doesn't
require either as a separate step. Inspection and link-only requests leave draft
state unchanged. Don't create or close PRs, convert PRs back to draft,
separately request reviews, approve, edit PR bases or bodies, unstack, rebase,
push, install tools, or delete branches. Never bypass protections or schedule
persistent auto-merge as a workaround.

## 2. Verify live identity, membership, and topology

Read repo instructions. Use explicit PR URLs or resolve PR numbers, branch refs,
and remote ownership from the actual checkout. In jj use bookmarks and target
and push remotes; in Git use the actual branch/worktree. Don't guess `main` or
`master`, use the fork as the target by default, or assume a checkout is needed
when explicit PR URLs suffice. Scope every `gh api` call with `--hostname` and
`repos/OWNER/REPO/...`; use `--repo HOST/OWNER/REPO` for `gh pr` commands.

For each candidate PR:

1. Read `GET /repos/{owner}/{repo}/pulls/{number}` for repo IDs, head/base refs
   and SHAs, open/draft/merged state, and queue/auto-merge state.
2. Check native stack membership directly via
   `GET /repos/{owner}/{repo}/stacks?pull_request={number}`:

   ```bash
   gh api --hostname "$host" -H "X-GitHub-Api-Version: 2026-03-10" \
     "repos/$repo/stacks?pull_request=$number"
   ```

   Always use the `/stacks?pull_request=` query as the primary membership check;
   do **not** infer standalone status from a missing `.stack` field on
   `GET /pulls/{number}` (GitHub.com can omit `.stack` on the single-PR
   endpoint even for native stack members). When membership is found, read
   `GET /repos/{owner}/{repo}/stacks/{stack_number}` for its trunk and ordered
   `pull_requests`, and corroborate it against live PRs and refs. Treat `404`
   from `/stacks` as stacks unavailable on that repo or host, and still check
   for a conventional chain; treat any other failed or ambiguous lookup as a
   blocker rather than proof that a PR is standalone. A Markdown `## Stack`
   list is a discovery hint, not membership or authority.

Prove dependency order using live base-to-head refs and Git ancestry, not names
or PR number order. A conventional fork chain can have every PR targeting trunk
while upper heads still include unlanded patches; don't treat those as
independent. Confirm a historical merged dependency landed into the intended
trunk, including its actual landing commit for a squash/rebase merge. That's
not enough for a conventional follow-up: compare its intended per-layer patch
against the live PR diff and commit range. If trunk contains a squash/rebase of
`A` but `B` still carries `A`'s old commits outside trunk, block `B` until
separately restacked, even if `B` already targets trunk and looks green. Don't
rely on tree equivalence alone; a merge commit can introduce the old history.

Stop on unexpected topology, closed unmerged gaps, competing membership, or
unverified heads. If an already-queued PR matches the exact requested operation,
report its state rather than submitting again; don't alter or replace an
unexpected queue/auto-merge request.

## 3. Choose the landing path (and link if needed)

- **One non-native PR:** No linking. Use its verified base, including for an
  ordinary upstream PR from a fork. The bottom conventional layer can also land
  alone when it already targets the stack's trunk and has no outstanding
  dependency. Never use normal PR merge on an upper conventional layer to
  simulate landing on trunk: it would merge into the predecessor branch.
- **Already-linked native stack:** Do not change membership to merge an
  already-linked prefix. Keep all existing members even if only a subset will
  land. When the authorized prefix also needs additional PRs, append only the
  selected new suffix starting at the verified open native top. A completed
  stack can't be extended. Do not append an unrequested layer, splice, reorder,
  or dissolve a native stack.
- **Unlinked conventional stack (2+ layers):** By default, link only the
  published, open, same-repo linear prefix being landed. Check that the first
  base is the stack trunk and each next base is its predecessor's live head.
  In `A → B → C`, a plain request for the first two links `A` and `B` only and
  leaves `C` untouched (GitHub won't auto-restack `C`; report after landing
  that `C` needs a separate conventional restack). Only link unmerged layers
  above the target (for example linking `A..C` while landing through `#B`) when
  the user explicitly asks to link the whole stack. If the selected chain
  cannot link, leave it unchanged and report the blocker.

### Link by membership only

Before linking, freeze the ordered PR numbers, repo, trunk, base/head refs and
SHAs, and state. For every new member, verify `head.repo.id` and `base.repo.id`
both equal the target repository ID (sharing an upstream PR container from a
fork isn't sufficient). Require open PRs matching the exact linear chain (2–100
PRs for a new stack), no competing membership, and no queue or auto-merge. An
open draft can be linked without changing its draft state. Re-read membership
and refs immediately before the write and stop on drift.

Use the [Stacks REST API][stacks-api] with the
[ordered `pull_requests` payload][stacks-client]. Send all selected numbers (at
least two) to `POST /repos/{owner}/{repo}/stacks` for a new stack, or only the
selected **new** numbers to `POST /repos/{owner}/{repo}/stacks/{number}/add` to
extend:

```bash
jq -n --argjson numbers "$link_numbers" '{pull_requests: $numbers}' |
  gh api --hostname "$host" -H "X-GitHub-Api-Version: 2026-03-10" \
    --method POST "repos/$repo/$link_path" --input -
```

Don't use `gh stack link` here: it can edit mismatched bases instead of
restricting the write to membership. Re-read the stack and PRs after the call;
verify exact membership/order and unchanged heads, bases, and draft state. On
an uncertain response, retry only if readback proves the link didn't happen and
the original inputs still hold. If linking is unsupported or the result differs
from the expected plan, stop; don't unstack, retarget, or fall back to a series
of regular merges.

## 4. Mark drafts ready and audit against trunk rules

Once scope is verified and any needed link is confirmed, mark only selected
drafts ready for review. Skip this step for inspection and link-only requests.
For a prefix, work bottom-up; leave drafts above the target alone. Re-read the
PR's identity, head/base, membership, and state before each change. Skip PRs
already ready; for each verified draft use:

```bash
gh pr ready "$number" --repo "$host/$repo"
```

Re-read each PR to confirm it is open, no longer a draft, and still matches the
verified head, base, and membership. After a failed or uncertain write, check
live state before any retry. Stop if the result or scope is uncertain; report
any PRs already marked ready without reverting them. Don't submit any merge
until all selected PRs are ready.

Verify **every** selected PR after any membership or readiness change:

- Destination and head match; the PR is mergeable and not a draft.
- Required approvals and checks pass with no unresolved policy block.
- For a native stack, **linear history** holds across every layer and **every
  selected layer satisfies the stack trunk's rules**—not just its immediate
  base or the top PR's badge.

Read live mergeability and effective rules for the verified trunk/base, and
bind checks to the current head and applicable merge candidate. Re-read those
inputs if they change during the audit. Missing, stale, pending, failed, or
unknown required evidence is not green. Linking can change which checks or
reviews are required even when head SHAs stay the same, and marking a draft
ready can start checks or surface review requirements; re-check live state
instead of assuming a green draft is mergeable. If readiness hasn't settled
after a bounded check, report what's blocking and which PRs were linked or
marked ready. Don't claim a wait or future merge you haven't arranged.

## 5. Submit via `merge-async`

Check the repo's allowed merge methods (honoring an explicit request or repo
default) and whether the verified base branch requires a merge queue **before**
submitting. Immediately before the write, re-read the repo, base, exact ordered
unmerged prefix (or single PR), head/base SHAs, and readiness. If relevant
inputs drifted, stop and reconcile instead of submitting against a stale
snapshot. The target `sha` guard is **not** a full-prefix lease; if repo policy
requires a stronger fence, stop.

Prefer the [async merge API][merge-async] for native stacks and standalone PRs
on supported hosts (`PUT /repos/{owner}/{repo}/pulls/{target}/merge-async` with
`X-GitHub-Api-Version: 2026-03-10`). For a native stack, `{target}` is the
**last PR in the authorized prefix**, not the stack number:

```bash
# Direct merge (no merge queue on trunk): set merge_method and merge_action=default
jq -n --arg sha "$target_sha" --arg method "$merge_method" \
  '{sha: $sha, merge_method: $method, merge_action: "default"}' |
  gh api --hostname "$host" -H "X-GitHub-Api-Version: 2026-03-10" \
    --method PUT "repos/$repo/pulls/$target_pr/merge-async" --input -

# Merge queue on trunk: omit merge_method and set merge_action=merge_queue
jq -n --arg sha "$target_sha" \
  '{sha: $sha, merge_action: "merge_queue"}' |
  gh api --hostname "$host" -H "X-GitHub-Api-Version: 2026-03-10" \
    --method PUT "repos/$repo/pulls/$target_pr/merge-async" --input -
```

- Never request `bypass_rules` or use `direct_merge` to bypass a queue or as a
  fallback when merge-queue detection fails.
- Don't use `gh stack merge` here: it omits the `sha` head guard, discards
  `400`/`409` JSON error and UUID bodies, resolves a bare number as a stack
  number before a PR number, and can fall back to `direct_merge` when queue
  detection fails.
- Only when async merge is confirmed unavailable (`404`) may a verified
  non-native single PR eligible for direct merge fall back to normal
  head-guarded merge (`PUT /repos/{owner}/{repo}/pulls/{number}/merge` with
  `sha` and `merge_method`). Never use synchronous merge on native stacks or
  fall back after an uncertain write.

## 6. Poll, verify actual landing, and report

A `202` response is pending, not merged. Poll the
[result endpoint][merge-async] with the returned UUID within a bounded wait:

```bash
gh api --hostname "$host" -H "X-GitHub-Api-Version: 2026-03-10" \
  "repos/$repo/pulls/$target_pr/merge-async/$uuid"
```

- On `409`, inspect the existing request's UUID and options; observe it only if
  it matches the authorized action.
- `enqueued` is terminal for the async merge UUID and does not transition to
  `merged` when the queue later lands the PR; check live PR and trunk state to
  verify eventual landing.
- On `failed`, a timeout, an error, or an unexpected result, inspect operation
  status, queue state, PR states, **and the destination trunk ref/commits**.
  An async stack merge that returns `failed` can still have landed its commit
  on trunk while leaving some or all PRs `open`. Submit again only if readback
  proves there is no pending or accepted operation, nothing landed on trunk,
  and the same scope and inputs still hold. Never assume failure means nothing
  landed, and never retry with a broader prefix, another transport, or a
  different method.

Report each PR's verified result: `pending`, `enqueued`, `merged`, `failed`, or
`unknown`. Verify every selected PR's actual landing on the destination branch
before reporting all landed; a queue acknowledgement or closed PR alone isn't
proof. Keep two GitHub native-stack behaviors in mind during readback:

- Under `merge_method: "squash"`, GitHub creates one squashed commit per PR;
  under `merge_method: "merge"`, GitHub can create a single merge commit on
  trunk (with the top PR's title/body) shared as `merge_commit_sha` across all
  landed layers. Verify against the actual trunk commits rather than expecting
  distinct merge SHAs under `merge`.
- Upper layers (`position >= 2`) of a cleanly merged native stack can report
  GraphQL `reviewDecision: REVIEW_REQUIRED` after merging despite valid
  approvals; don't treat that as a failed or unapproved landing.

If only part landed (or queue groups landed separately / were ejected), report
what actually landed and what stayed open. Do not dequeue or clean up branches.
For open native survivors above a partial merge, GitHub normally rebases and
retargets them onto trunk—don't run a manual rebase as a follow-up—but read
back the lowest surviving open PR's base ref, base SHA, and mergeability once
settled and report explicitly if GitHub left it targeting the merged branch or
conflicting. Use [pr-stack-maintain](../pr-stack-maintain/SKILL.md) to
reconcile verified remote rewrites when maintenance is requested, or report
conventional survivors that still need restacking.

[stacks-api]: https://docs.github.com/en/pull-requests/reference/stacked-pull-requests-apis-and-webhooks
[stacks-client]: https://github.com/github/gh-stack/blob/v0.3.0/internal/github/github.go#L559-L621
[merge-async]: https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10#merge-a-pull-request-asynchronously
