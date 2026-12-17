import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "skills", "retitle", "scripts", "retitle.sh");

interface RecordedRequest {
  path: string | undefined;
  headers: IncomingMessage["headers"];
  body: {
    conversationId?: string;
    annotations?: { title?: string };
  } | null;
}

interface FakeServer {
  address: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function startFakeServer(options?: {
  status?: number;
  responseBody?: Record<string, unknown>;
}): Promise<FakeServer> {
  const status = options?.status ?? 200;
  const requests: RecordedRequest[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = rawBody ? (JSON.parse(rawBody) as RecordedRequest["body"]) : null;
      requests.push({ path: req.url, headers: req.headers, body: parsed });

      const payload =
        options?.responseBody ?? {
          id: parsed?.conversationId,
          annotations: parsed?.annotations,
        };
      const encoded = Buffer.from(JSON.stringify(payload), "utf8");
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": String(encoded.length),
      });
      res.end(encoded);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    address: `127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function makeFakeRex(
  binDir: string,
  logPath: string,
  options?: { inspectExit?: number; renameExit?: number },
): Promise<void> {
  const inspectExit = options?.inspectExit ?? 0;
  const renameExit = options?.renameExit ?? 0;
  const rexPath = join(binDir, "rex");
  await writeFile(
    rexPath,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${logPath}"
if [[ "$*" == *" block inspect "* ]]; then
  if [[ "${inspectExit}" -ne 0 ]]; then
    exit ${inspectExit}
  fi
  printf '%s\\n' '{"session_id":"session:other","block":{"block_id":"block:agy","window_id":"window:tab"}}'
  exit 0
fi
if [[ "$*" == *" window rename "* ]]; then
  exit ${renameExit}
fi
exit 1
`,
    "utf8",
  );
  await chmod(rexPath, 0o755);
}

function runScript(args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(scriptPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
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
  });
}

function baseEnv(serverAddress: string, extraPath?: string): NodeJS.ProcessEnv {
  return {
    PATH: extraPath ? `${extraPath}:${process.env.PATH ?? ""}` : (process.env.PATH ?? ""),
    ANTIGRAVITY_LS_ADDRESS: serverAddress,
    ANTIGRAVITY_CSRF_TOKEN: "csrf-secret",
    ANTIGRAVITY_CONVERSATION_ID: "conv-123",
  };
}

test("updates conversation and sanitizes control characters and whitespace", async (t) => {
  const server = await startFakeServer();
  t.after(() => server.close());

  const result = await runScript(["  Release\tchecklist\nfor   v2  "], baseEnv(server.address));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "title=Release checklist for v2\nrex_tab=skipped\n");
  assert.equal(server.requests.length, 1);

  const req = server.requests[0];
  assert.equal(req.path, "/product.v1.ConversationService/UpdateConversation");
  assert.equal(req.headers["connect-protocol-version"], "1");
  assert.equal(req.headers["x-antigravity-csrf-token"], "csrf-secret");
  assert.deepEqual(req.body, {
    conversationId: "conv-123",
    annotations: { title: "Release checklist for v2" },
  });
});

test("syncs Rex window title when REX_BLOCK is set", async (t) => {
  const server = await startFakeServer();
  const dir = await mkdtemp(join(tmpdir(), "agy-retitle-"));
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const logPath = join(dir, "rex.log");
  await makeFakeRex(dir, logPath);
  const env = { ...baseEnv(server.address, dir), REX_BLOCK: "block:agy" };

  const result = await runScript(["Retitle Agy Skill"], env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "title=Retitle Agy Skill\nrex_tab=updated\n");

  const calls = (await readFile(logPath, "utf8")).trim().split("\n");
  assert.deepEqual(calls, [
    "--autostart=false block inspect --session block:agy --json -- block:agy",
    "--autostart=false window rename --session session:other -- window:tab Retitle Agy Skill",
  ]);
});

test("Rex failure does not fail after conversation title is saved", async (t) => {
  const server = await startFakeServer();
  const dir = await mkdtemp(join(tmpdir(), "agy-retitle-"));
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const logPath = join(dir, "rex.log");
  await makeFakeRex(dir, logPath, { inspectExit: 1 });
  const env = { ...baseEnv(server.address, dir), REX_BLOCK: "block:agy" };

  const result = await runScript(["Agy Only Title"], env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "title=Agy Only Title\nrex_tab=unavailable\n");
});

test("rejects blank titles without calling the server", async (t) => {
  const server = await startFakeServer();
  t.after(() => server.close());

  const result = await runScript([" \n\t "], baseEnv(server.address));
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /cannot be blank/);
  assert.deepEqual(server.requests, []);
});

test("surfaces HTTP errors from ConversationService", async (t) => {
  const server = await startFakeServer({
    status: 403,
    responseBody: { code: "permission_denied" },
  });
  t.after(() => server.close());

  const result = await runScript(["Blocked Title"], baseEnv(server.address));
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /HTTP 403/);
});
