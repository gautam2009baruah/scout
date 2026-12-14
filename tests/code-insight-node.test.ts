import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import type { CodeInsightNodeConfig, OrchestrationExecution, OrchestrationNode } from "../shared/orchestrationTypes";
import { executeCodeInsightNode } from "../lib/orchestrations/nodes/code-insight-node";
import { OrchestrationEngine } from "../lib/orchestrations/engine";

const first = "11111111-1111-1111-1111-111111111111";
const second = "22222222-2222-2222-2222-222222222222";
const config: CodeInsightNodeConfig = {
  type: "code_insight",
  sourceIds: [first, second],
  input: "{{trigger.input.subject}}\n{{trigger.input.bodyText}}",
  outputVariable: "codeInsight",
};

test("Code Insight searches only selected sources in the authoritative app and returns citations", async (t) => {
  const previous = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previous; await pool.end(); });
  let embeddingInput = "";
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    embeddingInput = JSON.parse(String(init?.body)).input[0];
    return new Response(JSON.stringify({ embeddings: [[0.5, 0.5]] }), { status: 200 });
  });
  t.mock.method(pool, "query", async (sql: string, values: unknown[] = []) => {
    if (sql.includes("FROM codebase_sources s")) {
      assert.deepEqual(values, ["company", "app", [first, second]]);
      return { rows: [{ id: first }, { id: second }] };
    }
    if (sql.includes("FROM ai_embedding_provider_configs")) {
      assert.deepEqual(values, ["company", "app", null]);
      return { rows: [{ provider: "local_bge", model: "model", dimension: 2, endpoint: "http://localhost/test" }] };
    }
    if (sql.includes("FROM ai_llm_provider_configs")) return { rows: [{ provider: "mock", model: "mock" }] };
    if (sql.includes("FROM codebase_chunks")) {
      assert.match(sql, /app\.company_id = \$1 AND c\.target_app_id = \$2/);
      assert.match(sql, /c\.source_id = ANY\(\$8::uuid\[\]\)/);
      assert.deepEqual(values, ["company", "app", "local_bge", "model", 2, "Cannot order\nCheckout fails", "[0.5,0.5]", [first, second]]);
      return { rows: [
        { source_name: "Orders", file_path: "checkout.ts", start_line: 10, end_line: 15, content: "return error" },
        { source_name: "Payments", file_path: "pay.ts", start_line: 4, end_line: 5, content: "validate()" },
      ] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
  const result = await executeCodeInsightNode(config, {
    companyId: "spoofed", targetAppId: "spoofed",
    trigger: { input: { subject: "Cannot order", bodyText: "Checkout fails" } },
  }, { companyId: "company", targetAppId: "app" });
  assert.equal(result.success, true);
  assert.equal(embeddingInput, "Cannot order\nCheckout fails");
  const output = result.output?.codeInsight as { answer: string; sources: unknown[] };
  assert.match(output.answer, /Cannot order\nCheckout fails/);
  assert.deepEqual(output.sources, [
    { source: "Orders", path: "checkout.ts", startLine: 10, endLine: 15 },
    { source: "Payments", path: "pay.ts", startLine: 4, endLine: 5 },
  ]);
});

test("Code Insight rejects missing input, invalid selection and missing authoritative scope", async () => {
  assert.match((await executeCodeInsightNode(config, {}, {})).error || "", /target application/);
  assert.match((await executeCodeInsightNode(config, {}, { companyId: "company", targetAppId: "app" })).error || "", /empty problem statement/);
  assert.match((await executeCodeInsightNode({ ...config, sourceIds: [] }, { trigger: { input: { subject: "Problem" } } }, { companyId: "company", targetAppId: "app" })).error || "", /valid scanned codebase/);
  assert.match((await executeCodeInsightNode({ ...config, outputVariable: "__proto__" }, { trigger: { input: { subject: "Problem" } } }, { companyId: "company", targetAppId: "app" })).error || "", /valid output variable/);
});

test("Code Insight rejects deleted or cross-app sources instead of searching a subset", async (t) => {
  const previous = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previous; await pool.end(); });
  t.mock.method(pool, "query", async (sql: string, values: unknown[] = []) => {
    assert.match(sql, /app\.company_id = \$1 AND s\.target_app_id = \$2/);
    assert.deepEqual(values, ["company", "app", [first, second]]);
    return { rows: [{ id: first }] };
  });
  const result = await executeCodeInsightNode(config, {
    trigger: { input: { subject: "Problem", bodyText: "Details" } },
  }, { companyId: "company", targetAppId: "app" });
  assert.equal(result.success, false);
  assert.match(result.error || "", /selected codebase is unavailable/);
});

test("the engine resolves Code Insight scope from the orchestration rather than trigger context", async (t) => {
  const previous = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previous; await pool.end(); });
  t.mock.method(pool, "query", async (sql: string, values: unknown[] = []) => {
    if (sql.includes("FROM orchestrations o")) {
      return { rows: [{ id: "orchestration", company_id: "company", target_app_id: "app", created_at: new Date(), updated_at: new Date() }] };
    }
    if (sql.includes("FROM codebase_sources s")) {
      assert.deepEqual(values, ["company", "app", [first, second]]);
      return { rows: [] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
  const execution: OrchestrationExecution = {
    id: "execution", orchestrationId: "orchestration", orchestrationVersionMajor: 1, orchestrationVersionBuild: 1,
    status: "running", context: {
      companyId: "other-company", targetAppId: "other-app",
      trigger: { input: { subject: "Problem", bodyText: "Details" } },
    },
    triggerData: null, startedAt: new Date().toISOString(), completedAt: null, errorMessage: null,
    currentNodeId: null, triggeredBy: null,
  };
  const node: OrchestrationNode = {
    id: "node", orchestrationId: "orchestration", nodeType: "code_insight", label: "Code Insight",
    positionX: 0, positionY: 0, config, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const engine = new OrchestrationEngine(execution, [node], []);
  const result = await engine["executeNodeByType"](node);
  assert.equal(result.success, false);
  assert.match(result.error || "", /selected codebase is unavailable/);
});

test("a Code Insight failure marks the orchestration execution as failed", async (t) => {
  const previous = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previous; await pool.end(); });
  let recordedFailure = false;
  const now = new Date();
  const nodeRow = { id: "node-execution", started_at: now, completed_at: null };
  t.mock.method(pool, "query", async (sql: string, values: unknown[] = []) => {
    if (sql.includes("FROM orchestrations o")) {
      return { rows: [{ id: "orchestration", company_id: "company", target_app_id: "app", created_at: now, updated_at: now }] };
    }
    if (sql.includes("INSERT INTO orchestration_node_executions") || sql.includes("UPDATE orchestration_node_executions")) {
      return { rows: [nodeRow] };
    }
    if (sql.includes("UPDATE orchestration_executions")) {
      assert.equal(values[0], "failed");
      assert.match(String(values[2]), /empty problem statement/);
      recordedFailure = true;
      return { rows: [{ id: "execution", started_at: now, completed_at: now }] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
  const execution: OrchestrationExecution = {
    id: "execution", orchestrationId: "orchestration", orchestrationVersionMajor: 1, orchestrationVersionBuild: 1,
    status: "running", context: {}, triggerData: null, startedAt: now.toISOString(), completedAt: null,
    errorMessage: null, currentNodeId: "node", triggeredBy: null,
  };
  const node: OrchestrationNode = {
    id: "node", orchestrationId: "orchestration", nodeType: "code_insight", label: "Code Insight",
    positionX: 0, positionY: 0, config, createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  const result = await new OrchestrationEngine(execution, [node], []).execute();
  assert.equal(result.status, "failed");
  assert.equal(recordedFailure, true);
  assert.equal(execution.status, "failed");
});
