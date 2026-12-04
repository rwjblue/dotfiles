import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { obj, str } from "@earendil-works/pi-schema";
import {
  configure, createRegistry, defineDoc, defineExtension, defineSignal, defineTask, defineTool,
  GenerationTask, Harness, hook, hookTask, LiveDoc,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { canonical, digest, workspace, POLICY, text, validateAuthorization } from "../durable-protocol.mjs";

const State = defineDoc({
  kind: "projects.worker", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ rev: 0, scope: null, run: null, question: null, effect: null, stop: null, commands: {}, handbacks: {} }),
  checkpointWhen: () => false,
});
const Decision = defineSignal({ name: "projects.decision", version: 1, schema: obj({ command: str() }) });
const result = (message) => ({ output: [{ type: "text", text: message }] });
const bump = (s) => { s.rev += 1; };
const terminal = { status: "terminal", outcome: { status: "completed", result: null } };
const abort = { status: "terminal", outcome: { status: "aborted" } };
const isRun = (live, s) => s.run && live.run?.inputs[0] === s.run.submission;
async function finishEffect(s, tx) {
  if (!s.effect) return;
  const record = await tx.task(s.effect.task);
  if (record?.state.status === "terminal" && record.state.outcome.status === "completed") {
    s.effect = null;
    bump(s);
  }
}
const requireWorkspace = (scope) => {
  if (canonical(workspace(scope.cwd)) !== canonical(scope.workspace)) throw new Error("The approved checkout has changed.");
};

// Do not put steering into Durable's inbox: its final boundary can promote a
// native steer to another run. Only the current generation's post-tool task
// can place it. A plain final answer never executes this task.
const SteerBoundary = defineTask({
  name: "projects.steer-boundary", version: 1, initial: () => ({ phase: "apply" }),
  phases: {
    apply: (task, api, ctx) => api.commit(async (tx) => {
      const s = await tx.doc(State, task.conversationId);
      const live = await tx.doc(LiveDoc, task.conversationId);
      if (!isRun(live, s) || s.stop || live.run.taskId !== task.input.generation) return terminal;
      for (const c of Object.values(s.commands)) {
        if (c.kind !== "steer" || c.state !== "queued" || c.run !== s.run.id) continue;
        await tx.appendEntry(task.conversationId, { kind: "projects.steer", model: [{ role: "user", content: c.text, timestamp: api.now() }] });
        c.state = "applied";
        delete c.text;
        bump(s);
      }
      return terminal;
    }, ctx),
  },
  abort: (_task, api, ctx) => api.commit(() => abort, ctx),
});

export async function openWorker(file, scope, { models, effectBoundary = async () => {}, checkApproved = () => {}, checkFull, now = Date.now, onReport }) {
  const authorization = scope.authorization && validateAuthorization(scope.authorization);
  if (authorization && scope.mode !== "normal") throw new Error("Invalid worker authorization mode.");
  const full = authorization?.mode === "full";
  let armed = false;
  let serial = Promise.resolve();
  const exclusive = (fn) => {
    const p = serial.then(fn);
    serial = p.catch(() => {});
    return p;
  };
  const registry = createRegistry();
  async function decide(kind, name, input, api, ctx) {
    requireWorkspace(scope);
    const args = JSON.parse(canonical(input));
    if (kind === "question") text(args.note, 1500);
    if (Buffer.byteLength(JSON.stringify(args)) > 65536) throw new Error("Arguments are too large for exact approval.");
    const argsHash = digest(args);
    const q = await api.commit(async tx => {
      const s = await tx.doc(State, api.conversationId);
      await finishEffect(s, tx);
      if (!s.run || s.stop || s.effect) throw new Error("Worker has no authorized running scope or an effect is uncertain.");
      if (s.question?.task !== api.taskId) {
        bump(s);
        s.question = { id: randomUUID(), revision: s.rev, task: api.taskId, run: s.run.id,
          kind, name, args, argsHash, scopeHash: digest(scope), policy: POLICY,
          deadline: now() + (kind === "permission" ? 15 * 60_000 : 7 * 24 * 60 * 60_000), decision: null };
      }
      return JSON.parse(JSON.stringify(s.question));
    }, ctx);
    const signal = await api.readSignal(Decision, q.id, ctx);
    if (q.policy !== POLICY || q.argsHash !== argsHash || q.scopeHash !== digest(scope) || (kind === "permission" && q.deadline <= now()) || signal?.kind === "expired") {
      throw new Error("Decision expired or scope changed.");
    }
    if (!signal) return { park: { kind: "sleep", signals: [Decision.key(q.id)], until: q.deadline } };
    if (signal.value.command !== q.decision?.command || (kind === "permission" && !q.decision.allow)) throw new Error("Not approved.");
    return { decision: q.decision };
  }
  const report = defineTool({
    name: "project_report", description: "Park for a specific human decision, or save a short handback with evidence and unresolved work. Never starts the coordinator.",
    callers: ["model"], replay: "safe", parameters: obj({ state: str(), note: str() }),
    async execute({ state, note }, api, ctx) {
      const body = text(note, 1500);
      if (state === "needs-you") {
        const { park, decision } = await decide("question", "project_report", { state, note }, api, ctx);
        if (park) return park;
        return result(`Human answer in the original worker scope:\n${decision.answer}`);
      }
      if (!["ready", "done", "clear"].includes(state)) throw new Error("Use needs-you, ready, done, or clear.");
      await api.commit(async (tx) => {
        const s = await tx.doc(State, api.conversationId);
        if (!Object.hasOwn(s.handbacks, api.taskId)) {
          s.handbacks[api.taskId] = { id: randomUUID(), state, note: body, run: s.run.id };
          bump(s);
        }
      }, ctx);
      return result("Handback saved. It does not start the coordinator.");
    },
  });
  const writeTools = [createWriteTool(), createEditTool(), createBashTool()]
    .filter(tool => !authorization || authorization.tools.includes(tool.name)).map(tool => defineTool({
    // Even with full assignment authority, commit an effect marker before
    // each invocation; a restart must not repeat uncertain effects.
    ...tool, callers: ["model"], replay: "safe",
    async execute(args, api, ctx) {
      requireWorkspace(scope);
      if (!full) {
        const { park } = await decide("permission", tool.name, args, api, ctx);
        if (park) return park;
      }
      await api.commit(async tx => {
        const s = await tx.doc(State, api.conversationId);
        if (full) await finishEffect(s, tx);
        if (!s.run || s.stop || s.effect) throw new Error("Worker has no authorized running scope or an effect is uncertain.");
        const q = s.question;
        if (full) {
          if (!checkFull) throw new Error("The host has not authorized full-access effects.");
          checkFull(tool.name);
        } else {
          if (q?.task !== api.taskId || q.run !== s.run.id || q.name !== tool.name || q.scopeHash !== digest(scope) ||
              q.policy !== POLICY || q.argsHash !== digest(args) || q.deadline <= now() || q.decision?.allow !== true) {
            throw new Error("Exact authorization is missing, expired, or out of scope.");
          }
          checkApproved(q.decision.command);
        }
        s.effect = { task: api.taskId, question: full ? randomUUID() : q.id, name: tool.name, run: s.run.id };
        bump(s);
      }, ctx);
      ctx.abortSignal?.throwIfAborted();
      requireWorkspace(scope);
      const out = await tool.execute(args, api, ctx);
      // Tests can kill the process at the real effect/result boundary. No
      // retry or success acknowledgment is made here, even on shell errors.
      await effectBoundary(tool.name);
      return out;
    },
  }));
  const installed = [defineTool({ ...createReadTool(), callers: ["model"] }), report,
    ...(scope.mode === "normal" ? writeTools : [])];
  registry.install(defineExtension({ name: "projects-worker", tools: installed, tasks: [SteerBoundary], hooks: [
    hook(GenerationTask, { afterTools: (_a, _r, api) => ({ tasks: [hookTask(SteerBoundary, { generation: api.taskId })] }) }),
  ] }));
  const env = new NodeExecutionEnv({ cwd: scope.cwd });
  const harness = await Harness.open(await openNodeSqliteStorage(file), {
    models, registry, now, onReport, env: () => { requireWorkspace(scope); return env; },
    settings: { compaction: { enabled: false }, retry: { enabled: false }, stream: { maxRetries: 0 }, toolExecution: "sequential" },
  }, context);
  try {
    const root = await harness.root(context, { init: async (tx, id) => { (await tx.doc(State, id)).scope = scope; } });
    if (canonical((await harness.snapshot(State, root.id, context))?.scope) !== canonical(scope)) throw new Error("Worker store binding does not match the registry.");
    const read = () => harness.snapshot(State, root.id, context);
    const live = () => harness.snapshot(LiveDoc, root.id, context);
    const getTask = id => harness.getTask(id, context);
    const lookup = async id => (await read()).commands[id] ?? null;
    const refresh = () => root.commit(async tx => {
      const s = await tx.doc(State, root.id);
      const current = await tx.doc(LiveDoc, root.id);
      await finishEffect(s, tx);
      if (s.run && !isRun(current, s)) {
        for (const c of Object.values(s.commands)) {
          if (c.run !== s.run.id || c.state !== "queued" || c.kind !== "steer") continue;
          c.state = "expired";
          delete c.text;
          bump(s);
        }
      }
    }, context);
    const start = async (tx, s, id, body) => {
      const submission = await root.admit(tx, { type: "input", content: body, requestId: id, whenBusy: "reject" });
      s.run = { id, submission };
    };
    function expireQueued(s) {
      for (const c of Object.values(s.commands)) {
        if (c.state === "queued") { c.state = "expired"; delete c.text; }
      }
    }
    const stopRun = async id => {
      await root.abort(context); // No other logical run can enter under the host lane.
      await root.commit(async tx => {
        const s = await tx.doc(State, root.id);
        if (s.stop !== id) throw new Error("Stop intent changed.");
        s.commands[id].state = "applied";
        s.stop = null;
        expireQueued(s);
        bump(s);
      }, context);
      armed = false;
    };
    async function admit(command, checkScope = () => {}) {
      const { id, kind, expected, data } = command;
      const hash = digest(command);
      const old = await lookup(id);
      if (old) {
        if (hash !== old.hash) throw new Error("Command ID is already bound to different intent.");
        return old;
      }
      if (kind !== "stop" && kind !== "recover") requireWorkspace(scope);
      const before = await read();
      if (kind === "dispatch") {
        if (before.rev !== 0 || before.run || !models.getModel(data.model.provider, data.model.modelId) ||
          (models.hasConfiguredAuth && !models.hasConfiguredAuth(data.model.provider))) throw new Error("Worker model/access configuration unavailable; nothing started.");
        // Configuration does not schedule and dispatch is the only command
        // that creates this binding. Repeating after a crash is inert.
        await root.commit(tx => configure(tx, root.id, { cwd: scope.cwd, model: data.model, thinkingLevel: data.thinkingLevel,
          instructions: "Work only on the delegated brief in the approved workspace and access. Ask via project_report(needs-you); report concrete checks, results and unresolved work via project_report(ready/done). Never delegate." }), context);
      }
      const receipt = await root.commit(async tx => {
        const s = await tx.doc(State, root.id);
        const current = await tx.doc(LiveDoc, root.id);
        const active = isRun(current, s) ? s.run.id : null;
        if (expected.rev !== s.rev || expected.run !== active) throw new Error("Worker or run changed. Refresh and approve again.");
        if (s.stop && kind !== "recover") throw new Error("Stop was admitted before disconnect. Explicit recovery is required.");
        if (s.effect && (!armed || !active) && !["stop", "recover"].includes(kind)) throw new Error("An external effect may already have happened. Recover explicitly.");
        if (active && !armed && !["answer", "decide", "stop", "recover"].includes(kind)) throw new Error("Run is paused after a host restart. Recover explicitly.");
        checkScope();
        const r = { id, worker: scope.id, kind, hash, state: "applied", run: active };
        if (["dispatch", "send"].includes(kind) || (kind === "follow-up" && !active)) {
          if (active) throw new Error("Use explicit steer or follow-up while working.");
          if (Object.values(s.commands).some(c => c.state === "queued")) throw new Error("A pending follow-up must settle or be explicitly recovered first.");
          await start(tx, s, id, text(data.text, 6000));
          r.run = id;
        } else if (["steer", "follow-up"].includes(kind)) {
          if (!active) throw new Error("Original run ended. Nothing sent; use Send explicitly.");
          r.state = "queued";
          r.text = text(data.text, 6000);
        } else if (["answer", "decide"].includes(kind)) {
          const q = s.question;
          if (!active || !q || q.run !== active || q.id !== expected.question || q.revision !== expected.questionRevision ||
            q.decision || q.deadline <= now() || q.policy !== POLICY || q.scopeHash !== digest(scope) || expected.decisionHash !== digest(q)) {
            throw new Error("Decision changed or expired; nothing sent.");
          }
          const t = await tx.task(q.task);
          if (t?.state.status !== "sleeping") throw new Error("The tool is not parked at that decision.");
          if (kind === "answer" && q.kind === "question") q.decision = { command: id, answer: text(data.answer, 2000) };
          else if (kind === "decide" && q.kind === "permission" && typeof data.allow === "boolean") q.decision = { command: id, allow: data.allow };
          else throw new Error("Wrong decision kind.");
          if (await tx.signal(q.task, Decision, q.id, { command: id }) !== "delivered") throw new Error("Decision was not admitted.");
        } else if (kind === "stop") {
          if (!active) throw new Error("The original run ended; nothing stopped.");
          s.stop = id;
          r.state = "accepted";
        } else if (kind === "recover") {
          if (s.effect && data.effect !== s.effect.question) throw new Error("Acknowledge the exact uncertain effect after inspecting it.");
          if ((s.effect || s.stop) && data.action !== "discard") throw new Error("Uncertain effects or a pending Stop cannot be resumed.");
          if (data.action === "discard") {
            if (s.stop) s.commands[s.stop].state = "applied";
            s.stop = id;
            r.state = "accepted";
          } else if (data.action !== "resume" || armed || (!active && !Object.values(s.commands).some(c => c.state === "queued"))) {
            throw new Error("No paused work to recover.");
          } else requireWorkspace(scope);
        } else throw new Error("Unsupported worker command.");
        s.commands[id] = r;
        bump(s);
        return JSON.parse(JSON.stringify(r));
      }, context);
      if (receipt.state === "accepted" && ["stop", "recover"].includes(kind)) {
        await stopRun(id);
        if (kind === "recover") await root.commit(async tx => { const s = await tx.doc(State, root.id); s.effect = null; bump(s); }, context);
        return lookup(id);
      }
      if (receipt.state !== "queued") {
        armed = true;
        harness.resume();
      }
      return receipt;
    }
    return {
      submit: (command, checkScope) => exclusive(() => admit(command, checkScope)),
      receipt: lookup,
      async inspect() {
        const s = await read();
        const current = await live();
        const active = isRun(current, s) ? s.run.id : null;
        const question = s.question?.run === active && !s.question.decision && s.question.deadline > now() &&
          (await getTask(s.question.task))?.state.status === "sleeping" ? s.question : null;
        const effect = s.effect && (!active || !armed || s.stop) ? s.effect : null;
        const followUps = Object.values(s.commands).filter(r => r.kind === "follow-up" && r.state === "queued").length;
        return { rev: s.rev, run: active, question, decisionHash: question && digest(question), effect, followUps,
          paused: Boolean(!armed && (active || followUps)), stopping: Boolean(s.stop), handbacks: Object.values(s.handbacks),
          receipts: Object.entries(s.commands).filter(([, r]) => r.kind === "steer" || r.kind === "follow-up").slice(-30)
            .map(([id, r]) => ({ id, kind: r.kind, state: r.state })),
          partial: current.generation?.message ?? null, tools: current.tools ?? [], failure: current.runFailure?.reason ?? null };
      },
      history: async (after = 0) => (await root.entries({ order: "ascending", minEntryId: after + 1 }, 30, undefined, context)).items,
      tick: () => exclusive(async () => {
        await refresh();
        if (!armed) return;
        await root.commit(async tx => {
          const s = await tx.doc(State, root.id);
          const current = await tx.doc(LiveDoc, root.id);
          if (current.run || s.stop || s.effect || current.runFailure) return;
          const next = Object.entries(s.commands).find(([, r]) => r.state === "queued" && r.kind === "follow-up");
          if (!next) return;
          const [id, r] = next;
          try { requireWorkspace(scope); checkApproved(id); }
          catch {
            r.state = "expired";
            delete r.text;
            bump(s);
            return;
          }
          await start(tx, s, id, r.text);
          r.state = "applied";
          delete r.text;
          bump(s);
        }, context);
      }),
      close: () => exclusive(() => harness.close(context)),
    };
  } catch (err) {
    await harness.close(context);
    throw err;
  }
}
