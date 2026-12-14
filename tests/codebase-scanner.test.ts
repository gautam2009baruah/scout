import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { Pool } from "pg";
import type { AdminSession } from "../lib/admin/auth";
import { chunkCode, isEligibleCodeDirectory, isEligibleCodePath } from "../lib/codebase/files";
import { isWithin, processScanJob, validateVector } from "../lib/codebase/scanner";
import { getScanSettings, saveScanSettings, parseScanSettings, normalizeScoutUrl } from "../lib/codebase/settings";
import { parseAgentBatch } from "../lib/codebase/agent-protocol";
import { deleteCodebase } from "../lib/codebase/jobs";
import { readCodeFolder } from "../lib/codebase/source-reader";
import { readBrowserFolder, type BrowserDirectoryHandle } from "../lib/codebase/browser-files";
import { retrieveCodebaseChunks } from "../lib/codebase/retrieval";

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

test("browser folder preparation collects supported files from eligible directories", async () => {
  const source: BrowserDirectoryHandle = {
    kind: "directory", name: "src",
    async *values() {
      yield { kind: "file", name: "app.ts", getFile: async () => new File(["code"], "app.ts") };
      yield { kind: "file", name: "image.png", getFile: async () => { throw new Error("Unsupported file read"); } };
    },
  };
  const dependencies: BrowserDirectoryHandle = {
    kind: "directory", name: "node_modules",
    async *values() { throw new Error("Excluded directory read"); },
  };
  const root: BrowserDirectoryHandle = {
    kind: "directory", name: "project",
    async *values() { yield source; yield dependencies; },
  };
  const files = [];
  for await (const file of readBrowserFolder(root)) files.push(file.filePath);
  assert.deepEqual(files, ["src/app.ts"]);
});

test("browser folder preparation identifies missing files without skipping them", async () => {
  const missing = new DOMException("File not found", "NotFoundError");
  const source: BrowserDirectoryHandle = {
    kind: "directory", name: "src",
    async *values() {
      yield { kind: "file", name: "missing.ts", getFile: async () => { throw missing; } };
    },
  };
  const root: BrowserDirectoryHandle = {
    kind: "directory", name: "project",
    async *values() { yield source; },
  };
  await assert.rejects(async () => { for await (const file of readBrowserFolder(root)) void file; }, /Cannot read file "project\/src\/missing\.ts"/);
});

test("browser folder preparation identifies missing directories and preserves other errors", async () => {
  const missing: BrowserDirectoryHandle = {
    kind: "directory", name: "src",
    async *values() { throw new DOMException("Folder not found", "NotFoundError"); },
  };
  const root: BrowserDirectoryHandle = {
    kind: "directory", name: "project",
    async *values() { yield missing; },
  };
  await assert.rejects(async () => { for await (const file of readBrowserFolder(root)) void file; }, /Cannot read folder "project\/src\/"/);
  const denied = new DOMException("Permission denied", "NotAllowedError");
  const inaccessible: BrowserDirectoryHandle = {
    kind: "directory", name: "project",
    async *values() { yield { kind: "file", name: "app.ts", getFile: async () => { throw denied; } }; },
  };
  await assert.rejects(async () => { for await (const file of readBrowserFolder(inaccessible)) void file; }, (error) => error === denied);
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

test("folder scanner accepts a 5 MB source file and rejects one byte more", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "scout-codebase-size-"));
  try {
    const accepted = path.join(root, "accepted");
    const rejected = path.join(root, "rejected");
    await mkdir(accepted);
    await mkdir(rejected);
    await writeFile(path.join(accepted, "large.ts"), Buffer.alloc(5 * 1024 * 1024, 97));
    await writeFile(path.join(rejected, "large.ts"), Buffer.alloc(5 * 1024 * 1024 + 1, 97));
    const files = [];
    for await (const file of readCodeFolder(accepted)) files.push(file);
    assert.equal(files.length, 1);
    assert.equal(files[0].data.byteLength, 5 * 1024 * 1024);
    await assert.rejects(async () => { for await (const file of readCodeFolder(rejected)) void file; }, /5 MB limit/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid or zero embeddings are rejected instead of indexed", () => {
  assert.equal(validateVector([0.5, 1], 2), "[0.5,1]");
  assert.throws(() => validateVector([0, 0], 2), /invalid vector/);
  assert.throws(() => validateVector([1], 2), /invalid vector/);
  assert.throws(() => validateVector([1, Number.NaN], 2), /invalid vector/);
});

test("codebase question retrieval is scoped to the selected source and application", async (t) => {
  const previousPool = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previousPool; await pool.end(); });
  const chunks = [
    { source_name: "Orders", file_path: "orders.ts", start_line: 1, end_line: 2, content: "orders" },
    { source_name: "Billing", file_path: "billing.ts", start_line: 1, end_line: 2, content: "billing" },
  ];
  t.mock.method(pool, "query", async (sql: string, values: unknown[] = []) => {
    assert.match(sql, /app\.company_id = \$1 AND c\.target_app_id = \$2/);
    assert.match(sql, /c\.source_id = \$8/);
    assert.deepEqual(values.slice(2, 7), ["local_bge", "model", 2, "question", "[0.5,0.5]"]);
    return { rows: values[0] === "company" && values[1] === "app" ? chunks.filter((_, i) => values[7] === `source-${i}`) : [] };
  });
  const provider = { provider: "local_bge", model: "model", dimensions: 2 };
  assert.deepEqual(await retrieveCodebaseChunks("company", "app", "source-1", "question", "[0.5,0.5]", provider), [chunks[1]]);
  assert.deepEqual(await retrieveCodebaseChunks("company", "other-app", "source-1", "question", "[0.5,0.5]", provider), []);
  assert.deepEqual(await retrieveCodebaseChunks("other-company", "app", "source-1", "question", "[0.5,0.5]", provider), []);
});

test("rescanning replaces only the named codebase and rejects mixed embedding configurations", async (t) => {
  const previousPool = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previousPool; await pool.end(); });
  let mismatchedModel = false;
  const operations: Array<{ sql: string; values: unknown[] }> = [];
  t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ embeddings: [[0.5, 0.5]] }), { status: 200, headers: { "Content-Type": "application/json" } })
  );
  t.mock.method(pool, "query", async (sql: string, values: unknown[] = []) => {
    if (sql.includes("FROM ai_embedding_provider_configs")) return { rows: [{ provider: "local_bge", model: "model", dimension: 2, endpoint: "http://localhost/test" }] };
    if (sql.includes("FROM ai_llm_provider_configs")) return { rows: [] };
    if (sql.includes("FROM codebase_scan_files")) return {
      rows: values[1] === "0" ? [{ id: "1", source_name: "Orders", file_path: "app.ts", content: Buffer.from("export const active = true;") }] : [],
    };
    if (sql.includes("UPDATE codebase_scan_jobs SET processed_files")) return { rowCount: 1, rows: [] };
    throw new Error(`Unexpected pool query: ${sql}`);
  });
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      operations.push({ sql, values });
      if (sql.includes("SELECT revision, embedding_provider")) return {
        rows: [{ revision: "revision", embedding_provider: "local_bge", embedding_model: mismatchedModel ? "other-model" : "model", embedding_dimension: 2 }], rowCount: 1,
      };
      if (sql.includes("SELECT id FROM codebase_sources")) return { rows: [{ id: "other-source" }], rowCount: 1 };
      if (sql.includes("INSERT INTO codebase_sources")) return { rows: [{ id: "orders-source" }], rowCount: 1 };
      if (sql.includes("RETURNING id") || sql.includes("SELECT id FROM codebase_scan_jobs")) return { rows: [{ id: "job" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release: () => {},
  };
  t.mock.method(pool, "connect", async () => client);
  const job = {
    id: "job", company_id: "company", target_app_id: "app", requested_by: "user", initial_revision: "revision",
    local_sources: ["Orders"], shared_folders: [], lease_token: "lease", method: "upload", uploaded_files: 1,
    source_label: "Orders", folder_name: "orders",
  };
  await processScanJob(job);
  const deleted = operations.filter(({ sql }) => sql.startsWith("DELETE FROM codebase_chunks"));
  assert.equal(deleted.length, 1);
  assert.match(deleted[0].sql, /target_app_id = \$1 AND source_id = \$2/);
  assert.deepEqual(deleted[0].values, ["app", "orders-source"]);
  assert.equal(operations.some(({ sql }) => sql.startsWith("DELETE FROM codebase_indexes")), false);
  assert.ok(operations.some(({ sql }) => sql.startsWith("INSERT INTO codebase_chunks")));
  const source = operations.find(({ sql }) => sql.includes("INSERT INTO codebase_sources"));
  assert.equal(source?.values[5], "upload");
  assert.match(source?.sql ?? "", /method = EXCLUDED\.method/);

  operations.length = 0;
  mismatchedModel = true;
  await assert.rejects(processScanJob(job), /embedding configuration changed/i);
  assert.ok(operations.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(operations.some(({ sql }) => sql.startsWith("DELETE FROM codebase_chunks")), false);
});

test("deletion is scoped to the selected codebase and is blocked during an active scan", async (t) => {
  const previousPool = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previousPool; await pool.end(); });
  const now = new Date();
  t.mock.method(pool, "query", async () => ({ rows: [{ id: "app", company_id: "company", company_name: "Company", name: "App", created_at: now, updated_at: now }] }));
  const operations: Array<{ sql: string; values: unknown[] }> = [];
  let active = true;
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      operations.push({ sql, values });
      if (sql.includes("SELECT id FROM codebase_scan_jobs")) return { rows: active ? [{ id: "job" }] : [], rowCount: active ? 1 : 0 };
      if (sql.includes("DELETE FROM codebase_sources")) return { rows: [{ name: "Orders" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release: () => {},
  };
  t.mock.method(pool, "connect", async () => client);
  const session: AdminSession = {
    user: { id: "user", tenantId: "company", name: "Test", email: "", roleId: "admin", isAdminRole: true, isActive: true, mustChangePassword: false },
    tenant: { tenantId: "company", slug: "company", name: "Company" }, modules: [], availableCompanies: [], expiresAt: now,
  };
  await assert.rejects(deleteCodebase(session, "app", "orders-id"), /active scan/);
  assert.ok(operations.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(operations.some(({ sql }) => sql.includes("DELETE FROM codebase_sources")), false);
  operations.length = 0;
  active = false;
  await deleteCodebase(session, "app", "orders-id");
  const deletion = operations.find(({ sql }) => sql.includes("DELETE FROM codebase_sources"));
  assert.ok(deletion);
  assert.match(deletion.sql, /s\.id = \$1 AND s\.target_app_id = \$2/);
  assert.match(deletion.sql, /app\.company_id = \$3/);
  assert.deepEqual(deletion.values, ["orders-id", "app", "company"]);
  const jobs = operations.find(({ sql }) => sql.startsWith("DELETE FROM codebase_scan_jobs"));
  assert.deepEqual(jobs?.values, ["app", "Orders"]);
  assert.ok(operations.some(({ sql }) => sql === "COMMIT"));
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
