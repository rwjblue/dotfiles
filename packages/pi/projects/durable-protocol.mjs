import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";

export const POLICY = "projects-local-v1";
export const VERSION = 1;
export const REVIEW_VERSION = 1;
export const effectTools = Object.freeze(["bash", "edit", "write"]);
export function validateAuthorization(authorization) {
  if (!authorization || !["reviewed", "full"].includes(authorization.mode) ||
    !Array.isArray(authorization.tools) || !authorization.tools.length ||
    new Set(authorization.tools).size !== authorization.tools.length ||
    !authorization.tools.every(name => effectTools.includes(name))) throw new Error("Invalid worker authorization.");
  if (authorization.mode === "reviewed") text(authorization.instructions, 1500);
  else if (authorization.instructions !== undefined) throw new Error("Full access does not use review instructions.");
  return authorization;
}
export const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export const canonical = value => JSON.stringify(value, (_key, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
export const exactArguments = value => JSON.stringify(value, null, 2).replace(/[\p{Cf}\u007f-\u009f]/gu, char =>
  [...char.matchAll(/[^]/g)].map(([unit]) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
export const digest = value => createHash("sha256").update(canonical(value)).digest("hex");
export function workspace(cwd) {
  const st = statSync(cwd, { bigint: true });
  if (!st.isDirectory() || realpathSync(cwd) !== cwd) throw new Error("Use a canonical existing worker checkout.");
  return { dev: String(st.dev), ino: String(st.ino) };
}
export function text(value, limit) {
  if (typeof value !== "string" || !value.isWellFormed() || !value.trim() || value.length > limit || /[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\t]/g, ""))) {
    throw new Error(`Use 1–${limit} characters of plain text.`);
  }
  return value;
}
export const socketPath = file => join(dirname(file), "worker-host.sock");
export function expect(view) {
  return { rev: view.rev, run: view.run, ...(view.question ? {
    question: view.question.id, questionRevision: view.question.revision, decisionHash: view.decisionHash,
  } : {}) };
}

// One request/reply per socket. A failure to receive the reply is not a
// failed admission. Callers retain the command ID and query its receipt.
export function workerRequest(file, message, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath(file));
    const chunks = [];
    let length = 0;
    sock.on("connect", () => sock.write(JSON.stringify({ v: VERSION, ...message }) + "\n"));
    sock.on("error", reject);
    sock.on("close", () => reject(new Error("Worker host disconnected; delivery is unconfirmed.")));
    sock.setTimeout(timeout, () => sock.destroy(new Error("Worker host timed out; delivery is unconfirmed.")));
    sock.on("data", chunk => {
      length += chunk.length;
      if (length > 16 * 1024 * 1024) return sock.destroy(new Error("Worker reply exceeded the bound."));
      chunks.push(chunk);
      if (chunk.at(-1) !== 10) return;
      try {
        const response = JSON.parse(Buffer.concat(chunks));
        if (response.ok) resolve(response.value);
        else reject(new Error(response.error));
      } catch (err) { reject(err); }
      sock.destroy();
    });
  });
}
