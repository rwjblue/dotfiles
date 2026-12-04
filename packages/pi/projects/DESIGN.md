# Pi Projects design

## Durable worker boundary

Native Pi still owns coordinator and manual transcripts. Delegation uses one
local host, with a SQLite writer lock per board and one Durable conversation
store per named worker. Rex only places and focuses terminal clients. It has
no dispatch or resume role in worker execution.

The coordinator and terminal save scoped intent in the board before sending a
command ID over the private socket. The host checks scope, deadline and task
revision, then checks the expected worker revision and run in the Durable
transaction that records the receipt. Answers and tool decisions also bind the
parked question ID and the exact decision data. A replay of the same ID reads
its receipt rather than resuming work. The board is a projection; it is not
proof that a command or tool ran.

Durable's built-in steer inbox can move an unanswered steer across a final
answer into a new run. Projects instead adds a steer only at the targeted
run's post-tool boundary and expires it if the run ends first. Explicit
follow-ups can start a successor. Admission, Stop and successor launch use the
same host lane, so Stop cannot abort a successor. Opening a recovered store
never arms its scheduler.

Before running an approved write, edit or shell call, the tool commits an
effect marker. If the host dies without a committed tool result, the marker
blocks resuming that effect. This is not an exactly-once guarantee for the
external system; the operator reconciles it before discarding the run.
Worker handbacks are saved in Durable before projecting to the board and next
coordinator turn. No handback starts that turn.

See [the worker guide](durable/README.md) for setup and recovery.
