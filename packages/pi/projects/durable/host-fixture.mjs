// Test-only subprocess. No provider, credential, or registry from the user's home.
import { appendFileSync } from "node:fs";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage as say, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { startHost } from "./host.mjs";

const [file, phase, audit] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const call = (name, args) => say(fauxToolCall(name, args), { stopReason: "toolUse" });
faux.setResponses(phase === "park" ? [call("project_report", { state: "needs-you", note: "Which word?" })]
  : phase === "accept" ? [() => new Promise(() => {})]
  : phase === "effect" ? [ctx => {
    appendFileSync(audit, JSON.stringify(ctx.messages) + "\n");
    return call("bash", { command: "printf 'once\\n' >> effect.txt" });
  }]
  : [() => { appendFileSync(audit, "UNEXPECTED MODEL CALL\n"); return say("Unexpected"); }]);
const wait = point => { process.send(point); return new Promise(() => {}); };
const host = await startHost(file, { models,
  admissionBoundary: command => phase === "accept" && command.kind === "answer" ? wait("accepted") : undefined,
  effectBoundary: () => wait("effect"),
});
process.on("message", async msg => {
  if (msg !== "close") return;
  await host.close();
  process.disconnect();
});
process.send("ready");
