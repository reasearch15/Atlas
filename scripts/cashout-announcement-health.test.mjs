import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const script = fileURLToPath(new URL("./cashout-announcement-health.mjs", import.meta.url));

test("watchdog reports unhealthy workers and unresolved deliveries without changing state", async t => {
  let atlas = { workerReady: true, failed: 0, unknown: 0, stuck: 0 };
  let picasso = { enabled: true, healthy: true, failed: 0, retrying: 0, stuck: 0 };
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/internal/v1/")) return res.end(JSON.stringify(atlas));
    if (!picasso) { res.statusCode = 503; return res.end("{}"); }
    return res.end(JSON.stringify(picasso));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = String(server.address().port);
  const execute = () => run(process.execPath, [script], { env: {
    ...process.env, BACKEND_PORT: port, PICASSO_RELAY_HEALTH_PORT: port, PICASSO_ATLAS_TOKEN: "local-test-token"
  } });
  assert.match((await execute()).stdout, /cashout_announcement_health_ok/);
  atlas = { workerReady: false, failed: 1, unknown: 2, stuck: 3 };
  picasso = null;
  await assert.rejects(execute(), error => {
    assert.equal(error.code, 1);
    assert.deepEqual(JSON.parse(error.stderr).failures.sort(), [
      "delivery_reconciliation_required:2", "delivery_worker_unhealthy", "failed_deliveries:1",
      "picasso_relay_health_unreachable", "stuck_deliveries:3"
    ]);
    assert.doesNotMatch(error.stderr, /local-test-token/);
    return true;
  });
  assert.ok(requests.every(([method]) => method === "GET"));
  assert.ok(requests.filter(([, path]) => path.includes("/internal/v1/")).every(([, , auth]) => auth === "Bearer local-test-token"));
});
