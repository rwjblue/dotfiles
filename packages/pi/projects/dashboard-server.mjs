import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { projectSnapshot } from "./work.mjs";

const host = "127.0.0.1";
// Rex forwards TCP, so a browser on the client may use a different loopback port.
function loopbackOrigin(authority) {
  const match = /^(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(authority ?? "");
  return match && Number(match[2]) <= 65535 ? `http://${authority}` : undefined;
}

export function libraryUrl(address, project, rex = false) {
  const url = new URL(address);
  if (rex) url.hostname = "localhost";
  url.searchParams.set("view", "library");
  if (project) url.searchParams.set("project", project);
  return url.href;
}
const assets = new Map([
  ["/", ["./dashboard/index.html", "text/html; charset=utf-8"]],
  ["/board.css", ["./dashboard/board.css", "text/css; charset=utf-8"]],
  ["/app.mjs", ["./dashboard/app.mjs", "text/javascript; charset=utf-8"]],
  ["/board-view.mjs", ["./board-view.mjs", "text/javascript; charset=utf-8"]],
]);
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

async function readSeen(req) {
  if (req.headers["content-type"] !== "application/json") return;
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1024) return;
  }
  try {
    const row = JSON.parse(body);
    if (typeof row?.id === "string" && Number.isSafeInteger(row.updated) &&
      (row.reportId === null || typeof row.reportId === "string")) return row;
  } catch { /* malformed request */ }
}

/** Serve only the local board and its acknowledgment action. No chat or shell access. */
export async function serveDashboard(store, { project, onBoard } = {}) {
  const key = randomBytes(24).toString("base64url");
  let origin;
  const server = createServer({ requestTimeout: 5000, keepAliveTimeout: 2000 }, async (req, res) => {
    const send = (status, body = "", type = "text/plain; charset=utf-8") => {
      res.writeHead(status, { ...headers, "Content-Type": type }).end(body);
    };
    try {
      const clientOrigin = loopbackOrigin(req.headers.host);
      if (!clientOrigin || (req.headers.origin && req.headers.origin !== clientOrigin)) return send(403);
      const asset = req.url?.startsWith("/?") ? "/" : req.url;
      if (req.method === "GET" && assets.has(asset)) {
        const [file, type] = assets.get(asset);
        return send(200, readFileSync(new URL(file, import.meta.url)), type);
      }
      if (req.url !== "/api/board" && req.url !== "/api/seen") return send(404);
      if (req.headers.authorization !== `Bearer ${key}`) return send(401);
      if (req.method === "GET" && req.url === "/api/board") {
        const snapshot = projectSnapshot(store, undefined, "all");
        const rows = snapshot.rows.map(({ id, title, project, parent, cwd, state, note, attached, mode, updated, reportId, reportState, reportNote, task, unreadHandoffs }) =>
          ({ id, title, project, parent, cwd, state, note, attached, mode, updated, reportId, reportState, reportNote, task, unreadHandoffs }));
        send(200, JSON.stringify({ ...snapshot, project, rows }), "application/json");
        onBoard?.();
        return;
      }
      if (req.method === "POST" && req.url === "/api/seen") {
        if (req.headers.origin !== clientOrigin) return send(403);
        const row = await readSeen(req);
        if (!row) return send(400);
        return send(store.seen(row.id, row.updated, row.reportId) ? 204 : 409);
      }
      send(405);
    } catch {
      if (!res.headersSent && !res.destroyed) send(503, "Board temporarily unavailable.");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => { server.off("error", reject); resolve(); });
  });
  origin = `http://${host}:${server.address().port}`;
  return {
    url: `${origin}/#${key}`,
    close: () => new Promise((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
      server.closeAllConnections();
    }),
  };
}
