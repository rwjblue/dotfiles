import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { libraryUrl, serveDashboard } from "./dashboard-server.mjs";
import { openRegistry, projectSlug } from "./registry.mjs";

export const libraryApp = "pi-project-library";
export const libraryId = (file, project) => createHash("sha256")
  .update(JSON.stringify([file, project ?? null])).digest("hex").slice(0, 32);

// OSC 7501 program status identifies our live pane without storing a URL,
// bearer, PID file, or new registry row. It survives Pi quitting and reloading.
function report(id, state) {
  try { writeSync(1, `\x1b]7501;app=${libraryApp}:id=${id}:state=${state}\x1b\\`); }
  catch { /* The terminal may already be closing. */ }
}

export async function runLibraryPane(leaf, file, project) {
  if (!isAbsolute(leaf ?? "") || !isAbsolute(file ?? "")) throw new Error("The Library helper requires absolute paths.");
  if (project !== undefined) projectSlug(project);
  const id = libraryId(file, project);
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
  let stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  let closing = false;
  const onSignal = () => { closing = true; stop("closed"); };
  for (const signal of signals) process.on(signal, onSignal);
  let store, server, child, exited, startup;
  let ready = false;
  try {
    report(id, "working");
    store = openRegistry({ file });
    if (project && !store.project(project)) throw new Error("Project no longer exists.");
    server = await serveDashboard(store, { project, onBoard() {
      if (ready) return;
      ready = true;
      clearTimeout(startup);
      report(id, "idle");
    } });
    if (closing) return;
    const env = { ...process.env };
    // Leaf 0.20.3 otherwise tries its macOS window overlay if Kitty graphics
    // are unavailable. Keep that path disabled and never enable its debug log.
    delete env.REX_BLOCK;
    delete env.LEAF_BROWSER_LOG;
    child = spawn(leaf, ["browser", libraryUrl(server.url, project)], { env, stdio: ["inherit", "inherit", "ignore"] });
    exited = new Promise(resolve => {
      child.once("error", () => resolve(false));
      child.once("exit", (code, signal) => resolve(code === 0 || Boolean(signal)));
    });
    startup = setTimeout(() => stop("timeout"), 5000);
    const result = await Promise.race([stopped, exited]);
    if (result === "timeout" || result === false || (result === true && !ready)) {
      throw new Error("Leaf did not load the Library.");
    }
  } finally {
    clearTimeout(startup);
    if (child) child.kill("SIGTERM");
    const force = child && setTimeout(() => child.kill("SIGKILL"), 750);
    try { await Promise.all([server?.close(), exited]); }
    finally {
      clearTimeout(force);
      store?.close();
      for (const signal of signals) process.off(signal, onSignal);
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const start = async () => {
    if (!process.env.REX_BLOCK || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error("A Rex terminal is required.");
    await runLibraryPane(...process.argv.slice(2));
  };
  start().catch(() => {
    // Never log a child error, command line, or dashboard URL.
    console.error("Pi Projects Library: Leaf could not load the dashboard. Check `leaf browser --check` and try /project library again.");
    process.exitCode = 1;
  });
}
