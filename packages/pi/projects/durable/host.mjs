#!/usr/bin/env node
import { createServer } from "node:net";
import { chmodSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openRegistry } from "../registry.mjs";
import { REVIEW_VERSION, socketPath, uuid, VERSION } from "../durable-protocol.mjs";
import { openWorker } from "./worker.mjs";
import { reviewPermission } from "./review.mjs";

export async function startHost(file, { models, admissionBoundary, effectBoundary, now = Date.now, onError = console.error }) {
  if (!isAbsolute(file) || !process.getuid) throw new Error("Worker host requires a local Unix account and absolute registry path.");
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) throw new Error("Worker registry directory must be an owned private directory (0700).");
  const socket = socketPath(file);
  if (Buffer.byteLength(socket) >= 100) throw new Error("Worker socket path is too long; choose a shorter private registry directory.");
  const lockPath = join(dir, "worker-host.lock.sqlite");
  const lock = new DatabaseSync(lockPath);
  let store, server, timer, pumping, listening = false, stopping = false;
  const sessions = new Map();
  const peers = new Set();
  const inFlight = new Set();
  const reviewAbort = new AbortController();
  let reviewing = false;
  async function close() {
    stopping = true;
    reviewAbort.abort();
    clearInterval(timer);
    for (const sock of peers) sock.destroy();
    if (listening) await new Promise(resolve => server.close(resolve));
    await pumping?.catch(() => {});
    await Promise.allSettled([...inFlight]);
    await Promise.allSettled([...sessions.values()].map(async p => (await p).close()));
    store?.close();
    lock.close();
  }
  async function get(worker, create = false) {
    if (!uuid(worker)) throw new Error("Invalid worker ID.");
    const binding = store.durable.binding(worker);
    if (!binding) throw new Error("Unknown Durable worker.");
    let handle = sessions.get(worker);
    if (!handle) {
      const db = join(dir, `${worker}.sqlite`);
      if (!create) {
        try { if (!lstatSync(db).isFile()) throw new Error("Invalid worker database."); }
        catch (err) { if (err.code === "ENOENT") return null; throw err; }
      }
      handle = openWorker(db, binding.scope, { models, effectBoundary, now,
        checkApproved: id => store.durable.admit(id, { accepted: true }),
        checkFull: tool => store.durable.authorizeFull(worker, tool), onReport: report => onError(`Durable ${report.kind}`) });
      sessions.set(worker, handle);
    }
    return handle;
  }
  async function apply(id) {
    if (!uuid(id)) throw new Error("Invalid command ID.");
    const saved = store.durable.intent(id);
    if (!saved) throw new Error("No approved intent for that ID.");
    const { worker, kind } = saved.command;
    let w = await get(worker);
    const seen = await w?.receipt(id);
    if (seen) {
      store.durable.record(id, seen);
      return seen; // Never resumes merely because a reply was lost.
    }
    const { command } = store.durable.admit(id);
    w ??= await get(worker, kind === "dispatch");
    if (!w) throw new Error("Dispatch must be admitted before interacting with a worker.");
    const receipt = await w.submit(command, () => store.durable.admit(id));
    await admissionBoundary?.(command, receipt);
    store.durable.record(id, receipt);
    store.durable.project(worker, await w.inspect(), process.pid);
    return receipt;
  }
  function startReview(worker, view, w) {
    if (reviewing || stopping) return;
    const review = store.durable.beginReview(worker, view);
    if (!review) return;
    const question = review.expected.question;
    reviewing = true;
    const signal = AbortSignal.any([reviewAbort.signal, AbortSignal.timeout(30_000)]);
    const work = (async () => {
      let command;
      try {
        const verdict = await Promise.race([reviewPermission(models, review, signal), new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
        const current = await w.inspect();
        signal.throwIfAborted();
        command = store.durable.saveReview(review, verdict, current);
        if (!command) return;
        const receipt = await apply(command.id);
        store.durable.settleReview(question, receipt.state === "applied" ? verdict.decision === "allow" ? "allowed" : "denied" : "unconfirmed");
      } catch {
        // Never re-run the reviewer or re-send a command on a timeout/crash.
        // A human can review the existing question or look up the saved receipt.
        store.durable.settleReview(question, command ? "unconfirmed" : "escalated",
          command ? `Decision delivery not confirmed. Check receipt ${command.id}.`
            : "Coordinator review unavailable or request changed. Review the current request manually.");
      }
    })();
    inFlight.add(work);
    void work.catch(() => onError("Could not record coordinator review outcome.")).finally(() => {
      inFlight.delete(work);
      reviewing = false;
    });
  }
  async function request(data) {
    if (stopping || data?.v !== VERSION) throw new Error("Unsupported worker protocol or host closing.");
    if (data.op === "ping") return { ready: true, permissionReview: REVIEW_VERSION };
    if (data.op === "apply") return apply(data.id);
    const w = await get(data.worker);
    if (data.op === "receipt" && uuid(data.id)) {
      const receipt = await w?.receipt(data.id);
      if (receipt) store.durable.record(data.id, receipt);
      return receipt ?? null;
    }
    if (!w) throw new Error("No admitted dispatch for this worker. Inspection never starts work.");
    if (data.op === "inspect") return w.inspect();
    if (data.op === "history" && Number.isSafeInteger(data.after) && data.after >= 0) return w.history(data.after);
    throw new Error("Unsupported worker request.");
  }
  try {
    // OS releases this transaction on SIGKILL. Never unlink a socket or open
    // a worker store before owning it, including after an ambiguous launch.
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
    chmodSync(lockPath, 0o600);
    store = openRegistry({ file, now });
    store.durable.interruptReviews();
    try {
      if (!lstatSync(socket).isSocket()) throw new Error("Refusing to replace a non-socket at the worker endpoint.");
      unlinkSync(socket);
    } catch (err) { if (err.code !== "ENOENT") throw err; }
    server = createServer(sock => {
      peers.add(sock);
      sock.on("error", () => {});
      sock.on("close", () => peers.delete(sock));
      sock.setTimeout(15_000, () => sock.destroy());
      const parts = [];
      let length = 0;
      function read(chunk) {
        length += chunk.length;
        if (length > 8192) { sock.destroy(); return; }
        parts.push(chunk);
        if (!chunk.includes(10)) return;
        sock.off("data", read);
        const work = Promise.resolve().then(() => request(JSON.parse(Buffer.concat(parts))));
        inFlight.add(work);
        void work.then(value => sock.end(JSON.stringify({ ok: true, value }) + "\n"),
          err => sock.end(JSON.stringify({ ok: false, error: err.message }) + "\n"))
          .finally(() => inFlight.delete(work));
      }
      sock.on("data", read);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, () => { listening = true; resolve(); });
    });
    chmodSync(socket, 0o600);
    // Only project already-persisted state on startup. An empty reservation
    // never creates a worker, and recovered Harnesses open paused.
    const pump = async () => {
      for (const { scope } of store.durable.list()) {
        try {
          const w = await get(scope.id);
          if (!w) { store.durable.expireDispatch(scope.id); continue; }
          await w.tick();
          const view = await w.inspect();
          if (view.rev === 0) store.durable.expireDispatch(scope.id);
          else {
            startReview(scope.id, view, w);
            store.durable.project(scope.id, view, process.pid);
          }
        } catch (err) { onError(`Could not project worker ${scope.id}: ${err.message}`); }
      }
    };
    timer = setInterval(() => {
      if (!pumping && !stopping) pumping = pump().catch(err => onError(err.message)).finally(() => { pumping = undefined; });
    }, 150);
    return { close };
  } catch (err) {
    await close();
    throw err;
  }
}

if (process.argv[1] && process.argv[1] !== "-" && realpathSync(process.argv[1], { throwIfNoEntry: false }) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const [file] = process.argv.slice(2);
  if (!file || process.argv.length !== 3) throw new Error("Usage: node durable/host.mjs /absolute/private/durable-board.sqlite");
  const models = await ModelRuntime.create({ allowModelNetwork: false });
  const host = await startHost(file, { models });
  console.log("Projects Durable host ready (no work resumed).");
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await host.close();
    await models.settleCredentialWrites();
  };
  for (const event of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(event, close);
}
