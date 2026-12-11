import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseAgentBatch } from "../lib/codebase/agent-protocol";

test("standalone agent sends only filtered chunks with retryable batches", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "scout-agent-test-"));
  const project = path.join(root, "orders");
  await mkdir(project);
  await writeFile(path.join(project, "app.ts"), `export const active = true;\n${"x".repeat(6000)}`);
  await writeFile(path.join(project, ".env"), "NOT_FOR_UPLOAD");
  await mkdir(path.join(project, "node_modules"));
  await writeFile(path.join(project, "node_modules", "dependency.ts"), "NOT_FOR_UPLOAD");
  const accepted: unknown[] = [];
  let attempts = 0;
  let finished = false;
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer test-only-token");
    const buffers: Buffer[] = [];
    for await (const buffer of request) buffers.push(Buffer.from(buffer));
    const body = JSON.parse(Buffer.concat(buffers).toString("utf8"));
    assert.equal(body.jobId, "test-job");
    response.setHeader("Content-Type", "application/json");
    if (body.action === "batch") {
      const batch = parseAgentBatch(body.batch, ["orders"]);
      if (attempts++ === 0) {
        accepted.push(batch);
        response.writeHead(503).end(JSON.stringify({ message: "Retry test" }));
        return;
      }
      assert.deepEqual(batch, accepted[0]);
    } else {
      assert.equal(body.action, "finish");
      assert.equal(body.sequence, 1);
      finished = true;
    }
    response.end(JSON.stringify({ success: true }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const configPath = path.join(root, "config.json");
    await writeFile(configPath, JSON.stringify({
      version: 1, scoutUrl: `http://127.0.0.1:${address.port}`, jobId: "test-job", token: "test-only-token", folders: [project],
    }));
    const executable = process.env.CODEBASE_AGENT_EXECUTABLE || process.execPath;
    const args = process.env.CODEBASE_AGENT_EXECUTABLE
      ? ["--config", configPath]
      : ["--import", "tsx", path.resolve("codebase-agent", "src", "main.ts"), "--config", configPath];
    const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    });
    assert.equal(result.code, 0, result.output);
    assert.equal(finished, true);
    assert.equal(attempts, 2);
    const batch = parseAgentBatch(accepted[0], ["orders"]);
    assert.equal(batch.filesCompleted, 1);
    assert.ok(batch.chunks.length > 1);
    assert.ok(batch.chunks.every((chunk) => chunk.filePath === "app.ts" && chunk.content.length <= 2400));
    assert.ok(!JSON.stringify(batch).includes("NOT_FOR_UPLOAD"));
    assert.ok(!result.output.includes("test-only-token"));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
