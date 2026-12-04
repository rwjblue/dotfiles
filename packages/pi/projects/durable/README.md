# Local Durable workers

The worker host owns execution and each worker’s SQLite history. The standalone
terminal client uses `pi-tui` over a private Unix socket. The native Pi extension
still owns coordinators, manual chats, the board, and Rex layout. There is no
native worker fallback, transcript import, ambient extension or MCP loading,
remote worker transport, or automatic supervisor.

## Install and start

On a local macOS or Linux host, install with Node.js 22.19+ (Node 24.22.2 tested)
and npm. From `packages/pi/projects` (or the installed package directory):

```sh
(cd durable && npm ci --ignore-scripts)
export PI_PROJECTS_DIR="$HOME/.local/state/pi-projects-durable"
mkdir -p -m 700 "$PI_PROJECTS_DIR"
node durable/host.mjs "$PI_PROJECTS_DIR/durable-board.sqlite"
```

Start Pi/Rex and the dashboard with the same `PI_PROJECTS_DIR`. Keep the host
running independently of individual panes. Only one host can own a registry
at a time; after a crash, the next host takes the SQLite lock before replacing
the private socket. If the full socket path is too long, choose a shorter
private local directory. Windows supports the native board and chats, not this
Unix-socket worker host.

Start the host with the Pi model configuration that contains the worker's
selected model and credentials (`PI_CODING_AGENT_DIR`, if used). The host uses
Pi's public model runtime without catalog network refresh or extension providers.
The model must already be configured locally. Starting the host does not start
any model turns. Restart the host separately to read changed model settings.

## Choose access at dispatch

| `project_delegate` access | Behavior |
| --- | --- |
| `read-only` (default) | Read and report without writable tools. |
| `write` | Ask a person about each exact writable tool call. Existing grants stay in this mode. |
| `reviewed` | A separate, tool-free coordinator model request reviews each exact writable call against the approved brief and `reviewInstructions`. Escalations wait for a person. |
| `full` | The exact dispatch confirmation grants the listed tools for this assignment without another prompt on each call. |

`reviewed` and `full` are explicit choices, including for batches. The whole
brief, review instructions, and tools are shown before consent. The native
coordinator's active `read`, `write`, `edit` and `bash` tools bound the worker's
built-in tool list at dispatch. This is not inheritance of native extension
hooks, shell restrictions, or a sandbox. If you rely on such restrictions,
use read-only or manual review, not an unsandboxed grant. Later permission
changes do not rewrite existing grants; stop the assigned run if needed.

Only a parked permission request starts a background review, not a normal
report or a worker's question for a person. With the host running, review can
proceed without the coordinator tab. It sends the approved brief, review
instructions, checkout, and exact tool arguments to the assigned model; it
never sends the coordinator transcript or grants it tools. The decision and
reason appear in `/projects` details without adding a chat turn. Failed or
interrupted reviews are not retried automatically. A person can review or deny
the current exact request from the worker's **Actions** menu in `/projects`.
When upgrading, start a matching host and coordinator before using a new mode.

## Commands and recovery

- **Enter** in `/projects` opens the saved worker’s terminal in Rex. You can
  also run `node durable/client.mjs "$PI_PROJECTS_DIR/durable-board.sqlite" WORKER_ID`
  in a local terminal. Inspection and reconnect only read state and history.
- Enter sends a turn. `/steer TEXT` targets the current run at its next tool
  boundary; if that run ends first the receipt says **expired; not sent**.
  `/follow-up TEXT` explicitly starts a new turn after the active one, or now
  if idle. Steers never turn into follow-ups on their own.
- `/answer TEXT`, `/allow` and `/deny` preview the exact pending decision.
  The coordinator can also ask for exact approval and relay an answer or tool
  decision without opening a pane. Use PgDn to review long previews; the client
  enables confirmation only after the complete preview has been displayed in
  the current layout. A competing or expired decision is rejected.
- `/stop` targets the current run; `/detach`, Ctrl+D and closing or parking the
  Rex pane do not stop it. PgUp/PgDn scroll the transcript or approval details.
- For a lost reply, check the original command ID with `/receipt ID` (client) or
  `/project receipt ID` (coordinator). `/deliver ID` or `/project deliver ID`
  explicitly re-delivers only the original saved intent, subject to its deadline,
  revision and authority; an existing receipt never restarts execution.
- On restart, interrupted workers are opened paused. `/recover` explicitly
  resumes the original run; an unanswered parked question can be answered
  directly. If a write, edit or shell call may already have happened, inspect
  the checkout/external state before `/discard`. Recovery will not repeat such
  an effect automatically. Stop and discard cannot undo completed effects or
  guarantee that an external subprocess stopped.

The worker's checkout is **not a sandbox**. Read-only exposes only `read` and
`project_report`. Writable tools run with the host account's access, not
filesystem or network isolation. In `reviewed` mode a model is a reviewer,
not a security boundary. Keep the registry private: its history, tool output,
review decisions and saved intents can contain sensitive data.

## Test

```sh
(cd durable && npm test)
node test/worker-lifecycle-smoke.mjs /absolute/path/to/pi/dist/cli.js /absolute/path/to/rex
```

The unit/integration tests use scratch data and a faux provider. The Rex smoke
uses a real disposable server, Unix endpoint, PTYs and a scripted loopback model;
it does not need live credentials. The host crash test kills the actual writer
while parked, after accepting an answer before acknowledgment, and after an
approved scratch effect before its result, then checks restart and deduplication.
