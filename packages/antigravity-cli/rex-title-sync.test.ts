import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "hooks", "rex-title-sync.sh");

interface ConversationRow {
  id: string;
  status: string;
  title: string;
}

interface HookPayload {
  hookEventName: string;
  conversationId: string;
  rootConversationId?: string;
  artifactDirectoryPath?: string;
  invocationNum?: number;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function makeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

async function makeFakeAgy(binDir: string, rows: ConversationRow[]): Promise<void> {
  const lines = [
    `Saved conversations: ${rows.length} (total 10.0 MB)`,
    "",
    "ID                                    SIZE      MODIFIED          STATUS  TITLE",
    ...rows.map(
      ({ id, status, title }) =>
        `${id.padEnd(36)}  512.0 KB  2026-12-17 09:30  ${status.padEnd(6)}  ${title}`,
    ),
  ];
  await makeExecutable(
    join(binDir, "agy"),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == "conversations list --limit 0" ]]; then
  cat <<'TABLE'
${lines.join("\n")}
TABLE
  exit 0
fi
exit 1
`,
  );
}

async function makeFakeRex(
  binDir: string,
  logPath: string,
  options?: { inspectExit?: number; blockId?: string },
): Promise<void> {
  const inspectExit = options?.inspectExit ?? 0;
  const blockId = options?.blockId ?? "block:agy";
  await makeExecutable(
    join(binDir, "rex"),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logPath}"
if [[ "$*" == *" block inspect "* ]]; then
  if [[ "${inspectExit}" -ne 0 ]]; then
    exit ${inspectExit}
  fi
  printf '%s\\n' '{"session_id":"session:main","block":{"block_id":"${blockId}","window_id":"window:tab1"}}'
  exit 0
fi
if [[ "$*" == *" window rename "* ]]; then
  exit 0
fi
exit 1
`,
  );
}

function runHook(payload: HookPayload, env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(scriptPath, [], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function makeEnv(binDir: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    REX_BLOCK: "block:agy",
    REX_TITLE_SYNC_NO_BACKGROUND: "1",
    ...extra,
  };
}

test("syncs title and deduplicates until title or Rex block changes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-rex-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binDir = join(dir, "bin");
  const artifactDir = join(dir, "brain", "conv-1");
  await mkdir(binDir, { recursive: true });
  await mkdir(artifactDir, { recursive: true });

  const logPath = join(dir, "rex.log");
  const cid = "75e251de-0c3a-4ce1-87c3-b1daf067b397";

  await makeFakeAgy(binDir, [{ id: cid, status: "active", title: "FT-891 Patch Review" }]);
  await makeFakeRex(binDir, logPath, { blockId: "block:agy" });
  const env = makeEnv(binDir);

  const payload: HookPayload = {
    hookEventName: "Stop",
    conversationId: cid,
    rootConversationId: cid,
    artifactDirectoryPath: artifactDir,
  };

  const first = await runHook(payload, env);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stdout.trim(), "{}");

  // Identical title on the same Rex block should not call rex again.
  const second = await runHook(payload, env);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.stdout.trim(), "{}");
  assert.deepEqual((await readFile(logPath, "utf8")).trim().split("\n"), [
    "--autostart=false block inspect --session block:agy --json -- block:agy",
    "--autostart=false window rename --session session:main -- window:tab1 FT-891 Patch Review",
  ]);

  // Updating the conversation title (e.g., via /rename) triggers a re-sync.
  await makeFakeAgy(binDir, [{ id: cid, status: "active", title: "Renamed Topic" }]);
  const third = await runHook({ ...payload, hookEventName: "PreInvocation", invocationNum: 0 }, env);
  assert.equal(third.code, 0, third.stderr);
  assert.equal(third.stdout.trim(), "{}");
  let lines = (await readFile(logPath, "utf8")).trim().split("\n");
  assert.equal(lines.length, 4);
  assert.equal(
    lines.at(-1),
    "--autostart=false window rename --session session:main -- window:tab1 Renamed Topic",
  );

  // Resuming in a different Rex pane (new REX_BLOCK) syncs that pane too.
  await makeFakeRex(binDir, logPath, { blockId: "block:other" });
  const fourth = await runHook(
    { ...payload, hookEventName: "SessionStart" },
    makeEnv(binDir, { REX_BLOCK: "block:other" }),
  );
  assert.equal(fourth.code, 0, fourth.stderr);
  assert.equal(fourth.stdout.trim(), "{}");
  lines = (await readFile(logPath, "utf8")).trim().split("\n");
  assert.equal(lines.length, 6);
  assert.equal(
    lines.at(-2),
    "--autostart=false block inspect --session block:other --json -- block:other",
  );
});

test("skips untitled, subagent, nested, non-Rex, and follow-up invocations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-rex-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  const logPath = join(dir, "rex.log");
  const cid = "75e251de-0c3a-4ce1-87c3-b1daf067b397";

  await makeFakeAgy(binDir, [{ id: cid, status: "active", title: "(untitled)" }]);
  await makeFakeRex(binDir, logPath);
  const env = makeEnv(binDir);

  let res = await runHook({ hookEventName: "Stop", conversationId: cid, rootConversationId: cid }, env);
  assert.equal(res.code, 0);
  assert.equal(res.stdout.trim(), "{}");

  await makeFakeAgy(binDir, [{ id: cid, status: "active", title: "Real Title" }]);

  // Subagent
  res = await runHook({ hookEventName: "Stop", conversationId: cid, rootConversationId: "root-other" }, env);
  assert.equal(res.stdout.trim(), "{}");

  // PreInvocation after invocationNum 0
  res = await runHook(
    { hookEventName: "PreInvocation", conversationId: cid, rootConversationId: cid, invocationNum: 2 },
    env,
  );
  assert.equal(res.stdout.trim(), "{}");

  // Nested agent shell
  res = await runHook(
    { hookEventName: "Stop", conversationId: cid, rootConversationId: cid },
    makeEnv(binDir, { ANTIGRAVITY_AGENT: "1" }),
  );
  assert.equal(res.stdout.trim(), "{}");

  // Outside Rex
  const noRexEnv = makeEnv(binDir);
  delete noRexEnv.REX_BLOCK;
  res = await runHook({ hookEventName: "Stop", conversationId: cid, rootConversationId: cid }, noRexEnv);
  assert.equal(res.stdout.trim(), "{}");

  await assert.rejects(() => access(logPath));
});

test("handles omitted rootConversationId and Rex failures gracefully", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-rex-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  const logPath = join(dir, "rex.log");
  const cid = "75e251de-0c3a-4ce1-87c3-b1daf067b397";

  await makeFakeAgy(binDir, [{ id: cid, status: "active", title: "Resumed Chat" }]);
  await makeFakeRex(binDir, logPath, { inspectExit: 1 });

  const res = await runHook(
    { hookEventName: "SessionStart", conversationId: cid, artifactDirectoryPath: join(dir, "brain") },
    makeEnv(binDir),
  );
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout.trim(), "{}");
  assert.deepEqual((await readFile(logPath, "utf8")).trim().split("\n"), [
    "--autostart=false block inspect --session block:agy --json -- block:agy",
  ]);
});
