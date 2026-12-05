import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { AgentDoc, configure, defineDoc, InboxDoc, LiveDoc, UsageDoc } from "@earendil-works/pi-durable";

// This revision belongs to the disposable host. It is committed alongside settings changes
// so a delayed approval can't be used twice or after switching away and back to the same model.
const ControlsDoc = defineDoc({ kind: "self-test.controls", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ revision: 0 }), checkpointWhen: () => true,
});
const ref = ({ provider, id }) => ({ provider, id });
const name = ({ provider, id }) => `${provider}/${id}`;
export function exactJson(value) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
    char === "\n" ? char : char.split("").map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
}
function idle(live, inbox) {
  return !live?.run && !live?.compactions?.length && !inbox?.items.length;
}

// A single-operator, in-process adapter. The UI serializes explicit submissions to this fixture.
export function fixtureControls({ harness, root, context, models, available, cycleModels, defaultThinking, now = Date.now }) {
  async function checkIdle(tx) {
    const live = await tx.doc(LiveDoc, root.id);
    const inbox = await tx.doc(InboxDoc, root.id);
    if (!idle(live, inbox)) throw new Error("Wait until the conversation and its queue are idle.");
  }
  function allowed(target) {
    const match = available().find(option => option.provider === target.provider && option.id === target.id);
    const model = match && models.getModel(target.provider, target.id);
    if (!model) throw new Error("That model is not available. Choose again.");
    return model;
  }
  function apply(expected, change, approval) {
    return root.commit(async tx => {
      await checkIdle(tx);
      const state = await tx.doc(AgentDoc, root.id);
      const settings = await tx.doc(ControlsDoc, root.id);
      if (settings.revision !== expected.revision || state.model?.provider !== expected.model.provider ||
          state.model?.modelId !== expected.model.id || state.thinkingLevel !== expected.model.thinkingLevel) {
        throw new Error("Conversation settings changed. Choose again.");
      }
      const requested = change.model ?? expected.model;
      if (!await models.checkAuth(requested.provider)) throw new Error("That provider is not available. Choose again.");
      const target = allowed(requested);
      if (approval && (((await tx.latestEntryId(root.id)) ?? 0) !== approval.after || now() >= approval.until)) {
        throw new Error("The review expired or the conversation changed. Choose again.");
      }
      if (!getSupportedThinkingLevels(target).includes(change.thinkingLevel)) throw new Error("That thinking level is not available.");
      if (change.thinkingLevel === expected.model.thinkingLevel && name(target) === name(expected.model)) {
        return change.model ? `Model: ${name(target)}` : `Thinking level: ${change.thinkingLevel}`;
      }
      if (change.model) {
        await configure(tx, root.id, { model: { provider: target.provider, modelId: target.id }, thinkingLevel: change.thinkingLevel });
      } else {
        await configure(tx, root.id, { thinkingLevel: change.thinkingLevel });
      }
      settings.revision++;
      return change.model ? `Model: ${name(target)}` : `Thinking level: ${change.thinkingLevel}`;
    }, context);
  }
  async function input(content, whenBusy) {
    const submission = await root.submit({ type: "input", content, whenBusy }, context);
    const record = await submission.status(context);
    if (record.status === "unanswered") return `Input not answered: ${record.reason}.`;
    if (record.status === "queued") return whenBusy === "followUp" ? "Follow-up queued." : "Steering input queued.";
    return "Input accepted.";
  }
  async function compact(instructions) {
    // The fixture is the only submitter. If there's no run, queue, or compaction at this
    // check, nothing can enqueue work between it and the explicit compact() admission.
    await root.commit(checkIdle, context);
    const id = await root.compact(instructions || undefined, context);
    const { state: { outcome } } = await harness.waitForTask(id, context);
    if (outcome.status !== "completed") return `Compaction ${outcome.status}: ${outcome.error?.message ?? outcome.reason ?? "no summary saved"}.`;
    if (!outcome.result.submissionId) return "Nothing to compact yet.";
    const summary = await harness.submission(outcome.result.submissionId, context);
    const receipt = await summary?.status(context);
    return receipt?.status === "done" ? "Context compacted." : "Compaction did not save a summary.";
  }
  return {
    input,
    async read(after, live) {
      const [agent, settings, inbox, usage] = await Promise.all([
        harness.snapshot(AgentDoc, root.id, context), harness.snapshot(ControlsDoc, root.id, context),
        harness.snapshot(InboxDoc, root.id, context), harness.snapshot(UsageDoc, root.id, context),
      ]);
      const model = { provider: agent.model.provider, id: agent.model.modelId, thinkingLevel: agent.thinkingLevel };
      const expected = { model, revision: settings?.revision ?? 0 };
      const current = models.getModel(model.provider, model.id);
      const catalog = available();
      return {
        model, models: catalog.map(option => ({ ...ref(option), label: option.name })),
        cycleModels: cycleModels.filter(option => catalog.some(candidate => name(option) === name(candidate))).map(ref),
        thinkingLevels: current ? getSupportedThinkingLevels(current) : [],
        session: {
          id: root.id, state: live?.tools?.some(slot => slot.status === "sleeping") ? "Waiting" :
            live?.compactions?.length ? "Compacting" : live?.run ? "Working" : "Idle",
          queued: (inbox?.items ?? []).filter(item => item.mode !== "write").length,
          tokens: Object.values(usage?.models ?? {}).reduce((total, value) => total + value.totalTokens, 0),
        },
        followUp: true, compact: true,
        async submit(action) {
          switch (action.type) {
            case "followUp": return input(action.content, "followUp");
            case "compact": return compact(action.instructions);
            case "thinking": return apply(expected, { thinkingLevel: action.thinkingLevel });
            case "model": {
              const target = allowed(action);
              const level = name(target) === name(model) ? model.thinkingLevel : defaultThinking(target, model.thinkingLevel);
              const change = { model: ref(target), thinkingLevel: clampThinkingLevel(target, level) };
              if (target.provider === model.provider) return apply(expected, change);
              if (!idle(live, inbox)) throw new Error("Wait until the conversation and its queue are idle.");
              const review = { until: now() + 5 * 60_000, after };
              return { title: "Switch provider", confirm: "switch", lines: [
                exactJson({ conversation: root.id, from: model, to: { ...change.model, thinkingLevel: change.thinkingLevel } }),
                "The next turn can send this conversation’s context to the new provider.",
                `Expires ${new Date(review.until).toISOString()}`,
              ], submit: allow => allow ? apply(expected, change, review) : "Provider unchanged." };
            }
            default: throw new Error("Unsupported fixture action.");
          }
        },
      };
    },
  };
}
