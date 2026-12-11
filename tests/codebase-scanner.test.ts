import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { Pool } from "pg";
import type { AdminSession } from "../lib/admin/auth";
import { chunkCode, isEligibleCodeDirectory, isEligibleCodePath } from "../lib/codebase/files";
import { isWithin, validateVector } from "../lib/codebase/scanner";
import { getScanSettings, saveScanSettings, parseScanSettings, normalizeScoutUrl } from "../lib/codebase/settings";
import { parseAgentBatch } from "../lib/codebase/agent-protocol";

test("only supported paths outside hidden, generated and secret locations are indexed", () => {
  for (const path of ["src/orders.ts", "api/handler.py", "docs/guide.md"]) assert.equal(isEligibleCodePath(path), true, path);
  for (const path of [
    "../secret.ts", "src/.env", ".git/config.json", "node_modules/pkg/index.js",
    "src/credentials.json", "dist/app.js", "src/data.png", "src/app.min.js", "package-lock.json",
  ]) assert.equal(isEligibleCodePath(path), false, path);
});

test("browser directory traversal skips dependency and hidden trees without excluding dotted source folders", () => {
  for (const directory of ["src", "src/orders.api"]) assert.equal(isEligibleCodeDirectory(directory), true);
  for (const directory of ["node_modules", "src/dist", ".git", "src/.cache", "../src"]) {
    assert.equal(isEligibleCodeDirectory(directory), false, directory);
  }
});

test("chunks preserve line numbers and split long lines without losing content", () => {
  const longLine = "x".repeat(5000);
  const chunks = chunkCode("orders", "src/app.ts", `first\n${longLine}\nlast`);
  assert.deepEqual(chunks.map(({ startLine, endLine }) => [startLine, endLine]), [[1, 1], [2, 2], [2, 2], [2, 2], [3, 3]]);
  assert.equal(chunks.slice(1, 4).map((chunk) => chunk.content).join(""), longLine);
  assert.equal(chunks[0].content, "first");
  assert.equal(chunks[4].content, "last");
});

test("empty content produces no searchable chunks", () => {
  assert.deepEqual(chunkCode("app", "empty.ts", "\n  \n"), []);
});

test("invalid or zero embeddings are rejected instead of indexed", () => {
  assert.equal(validateVector([0.5, 1], 2), "[0.5,1]");
  assert.throws(() => validateVector([0, 0], 2), /invalid vector/);
  assert.throws(() => validateVector([1], 2), /invalid vector/);
  assert.throws(() => validateVector([1, Number.NaN], 2), /invalid vector/);
});

test("network share access cannot escape an allowed root or use a sibling prefix", () => {
  const root = path.resolve("allowed-share");
  assert.equal(isWithin(root, root), true);
  assert.equal(isWithin(root, path.join(root, "project")), true);
  assert.equal(isWithin(root, `${root}-other`), false);
  assert.equal(isWithin(root, path.resolve(root, "..")), false);
});

test("scanner settings distinguish methods and accept folders for either agent OS", () => {
  const settings = parseScanSettings({
    method: "agent", directFolders: [], agentFolders: ["C:\\Code\\orders", "/srv/code/billing"], scoutUrl: "https://scout.example.com/",
  });
  assert.equal(settings.method, "agent");
  assert.equal(settings.scoutUrl, "https://scout.example.com");
  assert.equal(settings.agentFolders.length, 2);
  assert.throws(() => parseScanSettings({ ...settings, method: "unknown" }), /valid scanning method/);
  assert.throws(() => parseScanSettings({ ...settings, agentFolders: ["relative-folder"] }), /absolute/);
});

test("scan settings derive company scope from the app and reject writes when it is unavailable", async (t) => {
  const previousPool = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => {
    globalThis.scoutPgPool = previousPool;
    await pool.end();
  });
  const session: AdminSession = {
    user: {
      id: "user", tenantId: "company", name: "Test", email: "", roleId: "admin",
      isAdminRole: true, isActive: true, mustChangePassword: false,
    },
    tenant: { tenantId: "company", slug: "company", name: "Company" },
    modules: [], availableCompanies: [], expiresAt: new Date(),
  };
  const settings = { method: "upload" as const, directFolders: [], agentFolders: [], scoutUrl: "" };
  let available = true;
  t.mock.method(pool, "query", async (sql: string, values: unknown[]) => {
    assert.match(sql, /company_target_applications app/);
    assert.match(sql, /app\.company_id = \$1/);
    assert.deepEqual(values.slice(0, 2), ["company", "app"]);
    if (sql.startsWith("SELECT")) {
      assert.match(sql, /app\.id = s\.target_app_id/);
      return { rows: available ? [settings] : [], rowCount: available ? 1 : 0 };
    }
    assert.match(sql, /INSERT INTO codebase_scan_settings \(target_app_id,/);
    assert.match(sql, /ON CONFLICT \(target_app_id\)/);
    return { rows: [], rowCount: available ? 1 : 0 };
  });
  assert.deepEqual(await getScanSettings("company", "app"), settings);
  await saveScanSettings(session, "app", settings);
  available = false;
  await assert.rejects(saveScanSettings(session, "app", settings), /target application is unavailable/);
});

test("agent destination rejects insecure remote URLs and credential-bearing URLs", () => {
  assert.equal(normalizeScoutUrl("http://localhost:3000"), "http://localhost:3000");
  for (const url of ["http://scout.example.com", "https://user:pass@scout.example.com", "https://scout.example.com/api", "https://scout.example.com?key=value"]) {
    assert.throws(() => normalizeScoutUrl(url), /HTTPS Scout origin/);
  }
});

test("agent chunks are bounded and restricted to configured sources", () => {
  const batch = { sequence: 0, filesCompleted: 1, chunks: chunkCode("orders", "src/orders.ts", "export const active = true;") };
  assert.deepEqual(parseAgentBatch(batch, ["orders"]), batch);
  assert.throws(() => parseAgentBatch(batch, ["other"]), /Invalid code chunk/);
  assert.throws(() => parseAgentBatch({ ...batch, chunks: [{ ...batch.chunks[0], filePath: "../outside.ts" }] }, ["orders"]), /Invalid code chunk/);
  assert.throws(() => parseAgentBatch({ ...batch, chunks: [{ ...batch.chunks[0], content: "x".repeat(2401) }] }, ["orders"]), /Invalid code chunk/);
  assert.throws(() => parseAgentBatch({ ...batch, sequence: -1 }, ["orders"]), /Invalid agent batch/);
});
