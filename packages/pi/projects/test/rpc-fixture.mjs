import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// Pi treats EOF as shutdown, even if an async slash command is still
// switching sessions. Keep stdin open through the last command response.
export async function withRpc(cli, args, { cwd, env }, exercise) {
  const child = spawn(process.execPath, [cli, "--mode", "rpc", "--offline", "--no-mcp", "--no-approve", "--no-skills", ...args],
    { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const events = [];
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", () => {}); // If Pi exits, EOF below diagnoses the missing response.
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status) => resolve(status));
  });
  let count = 0;
  async function send(command) {
    const id = String(++count);
    child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
    for (;;) {
      const { value, done } = await lines.next();
      assert.ok(!done, `Pi exited before responding to ${JSON.stringify(command)}: ${stderr}`);
      if (!value.startsWith("{")) continue;
      const event = JSON.parse(value);
      events.push(event);
      if (event.type !== "response" || event.id !== id) continue;
      assert.equal(event.success, true, JSON.stringify(event));
      return event.data;
    }
  }
  const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    const result = await exercise({ send, events });
    child.stdin.end();
    assert.equal(await exited, 0, stderr);
    return result;
  } finally {
    child.stdin.end();
    await exited.catch(() => {});
    clearTimeout(timeout);
  }
}
