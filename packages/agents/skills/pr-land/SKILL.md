---
name: pr-land
description: >-
  Merge or land GitHub PRs: one PR, a specified set, a stack, or a bottom-up prefix.
  Use for “merge this PR,” “merge it when green,” “land the first two PRs,” or an
  explicit request to link a native GitHub stack. Not for readiness checks, CI
  monitoring, or restacking alone.
---

# Land GitHub pull requests

## Resolve what the user wants to land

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
  other unmerged dependencies, clarify; don't silently include them.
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
- Bare `/pr-land` (or the host's equivalent skill invocation) uses the current stack if the session or checkout uniquely
  identifies it as the work at hand, otherwise the current standalone PR. Ask
  if only a dependent layer is identified and the intended scope is unclear.
- “Merge it when green” gates merge or enqueue on current CI. Check any stated
  condition before linking and again after; don't link if it's known false.
  Keep user-named conditions distinct from GitHub's required checks. If a check
  can only be evaluated once linked, state that before linking; stop if the
  user's condition forbids the write or it's unclear whether linking is allowed.
  Mark selected drafts ready as landing preparation; honor any separate condition
  the user puts on marking ready. For a request to open and then merge, follow the
  creation approval gate first; the landing workflow handles draft readiness.

“Wait for CI,” “is it ready to merge?”, preparation, review, restacking, quoted
examples, and “go ahead” without a merge instruction aren't landing authority.
An explicit inspection request is read-only. An explicit link-only request uses
the same membership safeguards and stops after linking. Normal landing doesn't
require either as a separate step. Inspection and link-only requests leave draft
state unchanged. Don't create or close PRs, convert PRs back to draft, separately
request reviews, approve, edit PR bases or bodies, unstack, rebase, push, install
tools, or delete branches. Never bypass protections or schedule persistent
auto-merge as a workaround.

## Verify live identity and topology

Read repo instructions. Use explicit PR URLs or resolve PR numbers, branch refs,
and remote ownership from the actual checkout. In jj use bookmarks and target
and push remotes; in Git use the actual branch/worktree. Don't guess `main` or
`master`, use the fork as the target by default, or assume a checkout is needed
when explicit PR URLs suffice. Scope every `gh api` call with `--hostname` and
`repos/OWNER/REPO/...`; use `--repo HOST/OWNER/REPO` for `gh pr` commands.

Read each PR via `GET /repos/{owner}/{repo}/pulls/{number}`. Verify its repo IDs,
head/base refs and SHAs, open/draft/merged state, queue and auto-merge state,
and native membership. A PR's `.stack.number` identifies a native stack. Read
`GET /repos/{owner}/{repo}/stacks/{number}` for its trunk and ordered
`pull_requests`; read the current PRs and refs to corroborate it. If needed,
`GET /repos/{owner}/{repo}/stacks?pull_request={number}` checks membership. A
failed or ambiguous lookup isn't evidence that a PR is standalone. On a host
known not to support stacks, still verify whether the work is a conventional
chain. A Markdown Stack list is a discovery hint, not membership or authority.

Prove dependency order using live base-to-head refs and Git ancestry, not names
or PR number order. A conventional fork chain can have every PR targeting trunk
while upper heads still include unlanded patches; don't treat those as independent.
Confirm a historical merged dependency landed into the intended trunk, including
its actual landing commit for a squash/rebase merge. That's not enough for a
conventional follow-up: compare its intended per-layer patch against the live PR
diff and commit range. If trunk contains a squash/rebase of `A` but `B` still
carries `A`'s old commits outside trunk, block `B` until separately restacked,
even if `B` already targets trunk and looks green. Don't rely on tree equivalence
alone; a merge commit can introduce the old history. Stop on unexpected topology,
closed unmerged gaps, competing membership, or unverified heads. If an already
queued PR matches the exact requested operation, report its state rather than
submitting again; don't alter or replace an unexpected queue/auto-merge request.

## Choose the landing path

- **One non-native PR:** No linking. Use its verified base, including for an
  ordinary upstream PR from a fork. The bottom conventional layer can also
  land alone when it already targets the stack's trunk and has no outstanding
  dependency. Never use normal PR merge on an upper conventional layer to
  simulate landing on trunk: it would merge into the predecessor branch.
- **Conventional stack:** For a request covering two or more layers, link only
  the published, open, same-repo linear prefix being landed. Check the first
  base is the stack trunk, and each next base is its predecessor's live head.
  In `A → B → C`, a request for the first two links `A` and `B` only; do not
  modify `C`. GitHub won't automatically restack `C` as a native member; after
  landing, report if the unlinked suffix needs a separate conventional restack.
  If the selected chain cannot link, leave it unchanged and report the blocker.
- **Native stack:** Do not change membership to merge an already-linked prefix.
  Keep all existing members even if only a subset will land. When the authorized
  prefix also needs additional PRs, append only the selected new suffix starting
  at the verified open native top. A completed stack can't be extended. Do not
  append an unrequested layer, splice, reorder, or dissolve a native stack.

### Link by membership only

Before linking, freeze the ordered PR numbers, repo, trunk, base/head refs and
SHAs, and state. For every new member, verify `head.repo.id` and `base.repo.id`
both equal the target repository ID. Sharing the same upstream PR container
isn't sufficient. Require an open PR matching the exact chain, no competing
membership, and no queue or auto-merge. An open draft can be linked without
changing its draft state. Re-read membership and refs immediately before the
write and stop on drift.

Use the [Stacks REST API][stacks-api] with the
[ordered `pull_requests` payload][stacks-client]. For a new native stack, send
all selected numbers (at least two) to `POST /repos/{owner}/{repo}/stacks`. To
extend, send only the selected **new** numbers to
`POST /repos/{owner}/{repo}/stacks/{number}/add`. For example, with verified
`host`, `repo`, `link_path` (`stacks` or `stacks/NUMBER/add`), and an ordered
JSON array `link_numbers`:

```bash
jq -n --argjson numbers "$link_numbers" '{pull_requests: $numbers}' |
  gh api --hostname "$host" --method POST "repos/$repo/$link_path" --input -
```

Don't use `gh stack link` here: it can correct mismatched bases instead of
restricting the write to membership. Re-read the stack and PRs after the call;
verify exact membership/order, unchanged heads, bases, and draft state. On an
uncertain response, retry only if readback proves the link didn't happen and the
original inputs still hold. If linking is unsupported or the result differs
from the expected plan, stop; don't unstack,
retarget, or fall back to a series of regular merges.

## Mark drafts ready, then verify and submit

Once the landing scope is verified and any needed link is confirmed, mark only
selected drafts ready for review. Skip this step for inspection and link-only
requests. For a prefix, work bottom-up; leave drafts above the target alone.
Re-read the PR's identity, head/base, membership and state before each change.
Skip PRs already ready; for each verified draft use:

```bash
gh pr ready "$number" --repo "$host/$repo"
```

Re-read each PR to confirm it's open and no longer a draft and that the verified
head, base and membership still match. After a failed or uncertain write, check
live state before any retry. Stop if the result or scope is uncertain; report
any PRs already marked ready without reverting them. Don't submit any merge for
the requested set until all selected PRs are ready.

Verify each selected PR after any readiness or membership changes: its
destination and head match, it is mergeable and not a draft, and required
approvals and checks pass with no unresolved policy block. For a native stack,
require linear history and evaluate **every selected layer against the stack
trunk's rules**, not just its immediate
base or the top PR's badge. Read live mergeability and effective rules for the
verified base, and bind checks to the current head and applicable merge candidate.
Re-read those inputs if they change during the audit. Missing, stale, pending,
failed, or unknown required evidence is not green. Linking can change which
checks or reviews are required even if head SHAs stay the same. Marking a draft
ready can also start checks or surface review requirements. Check live state
again; don't assume a green draft is now mergeable. If readiness hasn't settled
after a bounded check, report what's blocking and which PRs were linked or
marked ready.
Don't claim a wait or future merge you haven't arranged.

Use the repo's allowed method, honoring an explicit request or an established
repo default. If the base uses a merge queue, follow its policy rather than
choosing a direct merge method. Immediately before the write, re-read the repo,
base, exact ordered unmerged prefix (or single PR), head/base SHAs, and readiness.
If relevant inputs have drifted, stop and reconcile them instead of submitting
against the stale snapshot. The target head guard is **not** a full-prefix
lease. If repo policy needs a stronger fence, stop.

- Prefer the [async merge API][merge-async] for native stacks and standalone
  PRs on supported hosts: `PUT /repos/{owner}/{repo}/pulls/{target}/merge-async`
  with the verified target `sha`. Use the `2026-03-10` API version. Set
  `merge_method` for direct merges and omit it for queue submissions. Use
  `merge_action: default` to honor the configured queue, or `merge_queue`
  when queue entry is required. Never request `bypass_rules` or use
  `direct_merge` to bypass a queue. The target for a native stack is the last
  PR in the authorized prefix, not the stack number.
- Where async merge is confirmed unavailable, only a verified non-native single
  PR eligible for direct merge can fall back to normal head-guarded merge
  (`PUT .../pulls/{number}/merge` with `sha` and `merge_method`). Do not use
  synchronous merge on native stacks or fall back after an uncertain write.

## Read back and report the outcome

A `202` response is pending, not merged. Poll the [result endpoint][merge-async]
with the returned UUID, within a bounded wait. On `409` inspect the existing
request's UUID and options; observe it only if it matches the authorized action.
On a timeout, error, or unexpected result, check operation status, queue state,
PRs, and destination. Submit again only if readback proves there is no pending or
accepted operation, nothing landed, and the same scope and inputs still hold.
Never assume failure means all PRs stayed open or retry with a broader prefix,
another transport, or different method.

Report each PR's verified result: pending, enqueued, merged, failed, or unknown.
A queue acknowledgement isn't a merge; queue groups can land separately or be
ejected. Verify every selected PR's actual landing into the destination before
reporting all landed; a submitted operation or closed PR alone isn't proof.
If only part landed, report what actually landed and what's still open. Do not
dequeue or clean up branches. For open native survivors GitHub normally handles
the rebase and retarget; don't run a manual rebase as a follow-up. Use
[pr-stack-maintain](../pr-stack-maintain/SKILL.md) to reconcile verified remote
rewrites when maintenance is requested, or report conventional survivors that
still need restacking.

[stacks-api]: https://docs.github.com/en/pull-requests/reference/stacked-pull-requests-apis-and-webhooks
[stacks-client]: https://github.com/github/gh-stack/blob/v0.3.0/internal/github/github.go#L559-L621
[merge-async]: https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10#merge-a-pull-request-asynchronously
