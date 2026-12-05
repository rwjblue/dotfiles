# Pi Durable UI (prototype)

A reusable Node.js terminal UI for attaching to a Durable conversation. Bring
your own adapter for history, progress, and explicit user actions. The library
requires no Pi Projects install, registry, Rex session, or particular host
transport. It uses Pi 1.8.0's public editor, message and tool components. The
library does not construct an `AgentSession` or run a model turn itself.

## Run the self-test

Requires Node.js 22.19 or later. From the repository root:

```sh
mise run pi:durable-ui            # Use your normal Pi connection
mise run pi:durable-ui --offline  # Use scripted faux models, with no network
```

The task installs the package's dependencies on first use. To launch directly
without Mise, install them with `npm install --ignore-scripts --no-package-lock`
in `packages/pi/durable-ui`, then run `node /path/to/packages/pi/durable-ui/self-test.mjs`
from the directory you want to work in. Both launchers accept `--help` and
`--model <provider/model[:thinking]>`.

**Connected mode** reads Pi's normal profile (or `PI_CODING_AGENT_DIR`). It
uses Pi's provider and auth runtime, including `models.json`, saved logins,
and environment credentials. It starts with the first available match in
`enabledModels` or the saved default, including its thinking level. If neither
is set, it uses an available model. It also loads Pi's context files and some
settings, including the named theme and built-in tool selection. It does not
load Pi extensions, MCP servers, skills, or prompt templates; a provider
registered only by an extension is not available here. Log in or change the
saved default in stock Pi.

Ask a question, ask it to read a file, or ask it to call `preview_card` once
with a title. **Connected mode consumes real tokens and sends prompts and tool
results to your provider.** The native Durable `read`, `write`, `edit`, and
`bash` tools run in the launch directory with your local permissions and no
approval prompt. Use a scratch checkout to try writes or shell commands.
Only `preview_card` runs through the fixture approval.

**Offline mode** reads no Pi profile or credentials and calls no external
provider. Type anything to get a streaming Markdown echo that reports the
model and thinking level used, or `preview` for a scripted `preview_card`
call. In either mode, press **y** to approve the exact preview or **n** to
deny, and **Ctrl+O** to expand tool output.

In both modes, type `/help` for the available commands and keys. Tab completes
slash commands. Use `/model [provider/id]` or **Ctrl+L** to pick a model, and
`/thinking [level]` or **Shift+Tab** to change its thinking level. **Ctrl+P**
and **Alt+P** cycle the same-provider models in `enabledModels` (the offline
fixture has its own scope). A cross-provider switch requires a review because
a later request can send this conversation's context to that provider. These
commands don't change Pi's defaults. `/session` shows recorded token usage,
not context occupancy. `/copy` copies the latest complete assistant answer
that this pane received, excluding thinking and tool results.

**Enter** steers at the next Durable input boundary; **Alt+Enter** sends a
follow-up, which waits for a final boundary if a run is active. If both are
admitted at the same boundary, Durable uses submission order. `/compact
[instructions]` asks the current model to summarize older context. It can
consume tokens and requires an idle scratch conversation. Escape dismisses
completion, a picker, or a review; it doesn't interrupt host work.

Both modes use a real Durable Harness and temporary SQLite, separate from
Pi's session history. They are not background hosts: **Ctrl+D** on an empty
editor exits and removes the scratch database. It does not undo tool actions.
Use [`self-test.mjs`](self-test.mjs) to try a Durable tool or plugin in an
isolated registry. Run `npm test` in this package for the offline command,
settings, review, admission, and compaction tests.

## Install or embed the package

This is an unpublished npm library, not a Pi extension loaded with `pi install`.
Run `npm pack ./packages/pi/durable-ui` from the repository root, then install
the resulting `rwjblue-pi-durable-ui-0.0.0.tgz` in a different project with
`npm install /path/to/tarball`. Run `npx --no-install pi-durable-ui-self-test`
there for connected mode, or add `--offline` for the scripted fixture. To embed
just the UI, install with `--omit=optional` and run your adapter in a terminal:

```js
import { runDurableChat } from "@rwjblue/pi-durable-ui";

runDurableChat({
  title: "Attached worker",
  cwd: workerCwd,
  access: "read-only tools",
  model: { provider: "fixture", id: "test", thinkingLevel: "off" },
  read: after => host.readChat(workerId, after),
  submit: value => host.submitChatInput(workerId, value),
  close: () => host.detachClient(workerId),
});
```

`host` above is your adapter, not an API supplied by Pi or this package.
`read` can project local state or call your own RPC service, and `submit`
forwards explicit user input to the host. The UI uses one foreground terminal per process. The optional second
argument is `{ theme: "dark" | "light" }` (default `dark`). `title` and `cwd` set
the pane title and workdir display. The optional `access` label and
`model: { provider, id, thinkingLevel? }` are display-only metadata.

- `read(after)` is polled and starts with cursor `0`. Return
  `{ cursor, messages, partial, tools, label, program, notice?, approval?, controls? }`.
  `messages` contains only newly finalized Pi messages, in order. `partial` is
  the current assistant message or `null`. `tools` is an array of live slots
  `{ callId, status, output? }` keyed to finalized assistant tool calls.
  `label` and optional `notice` are status lines; `program` is pi-tui's
  `ProgramStatus` (for example `{ state: "blocked", kind: "permission" }`).
  Reads must never start, resume, stop, or acknowledge work.
- `submit(value)` handles explicit editor submission and returns a status
  string or a review `{ title, lines, submit }`. `approval` uses the same
  review shape plus a stable `id` and a `key` that changes whenever the reviewed
  intent or its authority changes. Set `deny: true` to enable both y and n;
  the review's `submit(allow)` runs only after the whole preview was displayed
  in the current layout. Dismissing an approval hides only that ID and key.
  A replacement opens at the first page and must be reviewed from scratch.
  For single-action reviews, use `confirm` to label y.
  The adapter supplies exact, losslessly escaped display lines and binds its
  callback to that exact intent, not the latest decision. The host still must
  check identity, revision, deadline, and receipt on admission.
- `close()` releases only client-side resources. `runDurableChat` also returns
  the detach function. Detach is not stop; no execution is tied to the TUI.

### Optional conversation controls

Omit `controls` to keep the original input and `/detach` behavior. Supply it,
even as `{}`, to enable local help, copy, quit, completion, and rejection of
unsupported single-line slash commands. Each read can also advertise:

| Field | Meaning |
| --- | --- |
| `model` | Committed `{ provider, id, thinkingLevel? }`; replaces the launch-time footer model. |
| `models` | Selectable `{ provider, id, label? }` entries. Requires `model`. |
| `cycleModels` | Explicit ordered `{ provider, id }` scope. The pane cycles only entries from the current provider. |
| `thinkingLevels` | Ordered levels supported by `model`, including `off` when applicable. |
| `session` | `{ id, state?, queued?, tokens? }`; `tokens` is recorded cumulative usage, if available. |
| `followUp` | `true` to expose Alt+Enter. Ordinary Enter still calls the top-level `submit(value)`. |
| `compact` | `true` to expose `/compact [instructions]`. Use `label`/`program` for progress. |

When advertising write capabilities, return a `controls.submit(action)` bound
to the conversation and relevant revisions from that read. Actions are
`{ type: "model", provider, id }`, `{ type: "thinking", thinkingLevel }`,
`{ type: "followUp", content }`, or `{ type: "compact", instructions }`.
Return a status string or the same exact-review shape as ordinary `submit`;
throw on rejection. Offer a review for changes that could send context to a
new provider. The host must recheck authority, target availability, expected
settings and required idle state, including at confirmation. Never change
profile defaults or silently fall back to another model or admission mode.
The client refreshes after success or failure and never guesses the new model.
Live approvals take priority over client pickers. See
[`self-test-controls.mjs`](self-test-controls.mjs) for an in-process example.

## Scope and findings

Pi 1.8.0 exports `InteractiveMode`, but its constructor takes the concrete
native `AgentSessionRuntime`; the SDK runtime factory must return a native
`AgentSession` and cwd-bound services. `InteractiveMode` binds to those services
and session replacement; there is no public Durable transport injection.
`pi-durable` exposes `Harness` and conversation state, not an
`AgentSessionRuntime` adapter. Pi RPC starts a native session in another
process; it isn't a plug-in transport for stock interactive mode.

This UI feels close for Markdown, composing, and toggling tool details. It
uses Pi's native `read` renderer for path colors and syntax highlights, generic
cards for other tools, and a small footer for the workdir and model. It polls
snapshots and uses a keyboard-scrolled transcript. It doesn't inherit Pi's
context gauge, custom keybindings, history navigation, mouse/search, images,
or extension UI. The connected fixture borrows Pi's launch settings, not its
settings screens or interactive extension hooks. The pane cannot withdraw
queued messages or interrupt a run. If full stock Pi behavior is required,
use native workers rather than assuming Durable can reproduce it.
