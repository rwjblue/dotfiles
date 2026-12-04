import { once } from "node:events";
import { chmodSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry, defineDoc, defineEntry, defineExtension, defineSignal, defineTask, Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

const [file, command, response] = process.argv.slice(2);
if (!file || !["start", "status", "answer", "resume"].includes(command) || (command === "answer" && !response?.trim())) {
  console.error("Usage: node probe.mjs <private-db.sqlite> start | status | answer <reply> | resume");
  process.exit(2);
}
process.umask(0o077);
const question = "Should the sample artifact be text or JSON?";
const Project = defineDoc({
  kind: "projects.probe", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ state: "quiet", task: null, child: null, question: null, reply: null }),
  checkpointWhen: () => false,
});
const Note = defineEntry("projects.probe.note");
const Reply = defineSignal({ name: "projects.probe.reply", version: 1, schema: obj({ text: str() }) });
const Decision = defineTask({
  name: "projects.probe.decision", version: 1,
  initial: () => ({ phase: "ask" }),
  phases: {
    ask: (task, runtime, ctx) => runtime.commit(async (tx) => {
      const project = await tx.doc(Project, task.conversationId);
      await tx.appendEntry(Note, project.child, { data: { kind: "question", question } });
      project.state = "needs-you";
      project.question = question;
      return { status: "sleeping", signals: [Reply.key("format")], checkpoint: { phase: "answered" } };
    }, ctx),
    answered: async (task, runtime, ctx) => {
      const signal = await runtime.readSignal(Reply, "format", ctx);
      if (signal?.kind !== "value") throw new Error("Expected a committed human answer.");
      const reply = signal.value.text;
      await runtime.commit(async (tx) => {
        const project = await tx.doc(Project, task.conversationId);
        project.state = "working";
        project.reply = reply;
        await tx.appendEntry(Note, project.child, { data: { kind: "answer", reply } });
        return { status: "pending", checkpoint: { phase: "finish", reply } };
      }, ctx);
    },
    finish: async (task, runtime, ctx) => {
      // Test-only pause between the accepted answer and the result commit.
      if (process.argv.includes("--hold-finish")) await delay(120_000);
      const { reply } = task.state.checkpoint;
      await runtime.commit(async (tx) => {
        const project = await tx.doc(Project, task.conversationId);
        const result = { kind: "result", reply, child: project.child };
        project.state = "ready";
        await tx.appendEntry(Note, task.conversationId, { data: result });
        return { status: "terminal", outcome: { status: "completed", result } };
      }, ctx);
    },
  },
  abort: (_task, runtime, ctx) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

const registry = createRegistry();
registry.install(defineExtension({ name: "projects-probe", tasks: [Decision] }));
const harness = await Harness.open(await openNodeSqliteStorage(file), {
  models: createModels(), registry, readOnly: command === "status",
  onReport: (report) => console.error(report),
}, context);
if (command !== "status") chmodSync(file, 0o600);
try {
  const root = await harness.root(context);
  if (command === "start") {
    await root.commit(async (tx) => {
      const project = await tx.doc(Project, root.id);
      if (project.task) return;
      const task = await tx.createTask(Decision, {}, { ownership: { kind: "conversation" }, background: true });
      const child = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
      project.task = task;
      project.child = child.id;
      project.state = "queued";
    }, context);
    harness.resume();
    console.log("Host running. Read status from another terminal; Ctrl+C detaches the host.");
    const stay = setInterval(() => {}, 60_000);
    try { await once(process, "SIGINT"); } finally { clearInterval(stay); }
  }
  let state = await harness.snapshot(Project, root.id, context);
  if (command === "answer" || command === "resume") {
    if (!state.task) throw new Error("Start the project before resuming.");
    if (command === "answer") await harness.signal(state.task, Reply, "format", { text: response.trim() }, context);
    harness.resume();
    if (command === "answer" || state.state === "working") {
      await harness.waitForTask(state.task, context);
      state = await harness.snapshot(Project, root.id, context);
    }
  }

  const graph = await harness.watchTaskGraph(context);
  const entries = await root.entries({}, 25, undefined, context);
  console.log(JSON.stringify({ ...state, root: root.id, taskState: graph.value.tasks[state.task]?.state.status ?? null,
    results: entries.items.filter((e) => e.kind === Note.kind && e.data.kind === "result").map((e) => e.data) }));
  await graph.stop();
} finally {
  await harness.close(context);
}
