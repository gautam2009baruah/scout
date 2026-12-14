import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { getInvestigationLoops } from "../lib/orchestrations/investigation-graph";
import { OrchestrationEngine } from "../lib/orchestrations/engine";
import { publishOrchestration } from "../lib/orchestrations/db";
import type { NodeConfig, NodeType, OrchestrationConnection, OrchestrationExecution, OrchestrationNode } from "../shared/orchestrationTypes";

const nodes = [
  { id: "insight", nodeType: "code_insight", label: "Investigate", config: {
    outputVariable: "codeInsight", investigation: { enabled: true, resultVariablePath: "apiResult.parsedJson", maxRequests: 2 },
  } },
  { id: "db", nodeType: "database", label: "Database", config: { schemaId: "schema", userRequestVariablePath: "codeInsight.dataRequest" } },
  { id: "api", nodeType: "api_call", label: "API", config: {} },
  { id: "done", nodeType: "end", label: "Done", config: {} },
  { id: "review", nodeType: "end", label: "Review", config: {} },
];
const edges = [
  { sourceNodeId: "insight", targetNodeId: "db", sourceHandle: "needs_data" },
  { sourceNodeId: "insight", targetNodeId: "done", sourceHandle: "finished" },
  { sourceNodeId: "insight", targetNodeId: "review", sourceHandle: "needs_review" },
  { sourceNodeId: "db", targetNodeId: "api" },
  { sourceNodeId: "api", targetNodeId: "insight" },
];

test("investigation graph accepts only the configured bounded loop", () => {
  assert.deepEqual(getInvestigationLoops(nodes, edges), [{
    insightId: "insight", databaseId: "db", apiId: "api", schemaId: "schema",
    resultVariablePath: "apiResult.parsedJson", maxRequests: 2,
  }]);
  assert.throws(() => getInvestigationLoops(nodes, edges.map((edge) =>
    edge.sourceHandle === "needs_data" ? { ...edge, targetNodeId: "done" } : edge,
  )), /connect Needs data to a Database node/);
  assert.throws(() => getInvestigationLoops(nodes, edges.filter((edge) => edge.sourceHandle !== "needs_review")), /connect exactly one needs review/);
  assert.throws(() => getInvestigationLoops(nodes, [...edges, { sourceNodeId: "done", targetNodeId: "insight" }]), /Only configured Code Insight/);
  assert.throws(() => getInvestigationLoops(nodes.map((node) => node.id === "db" ? {
    ...node, config: { schemaId: "schema", userRequestVariablePath: "trigger.input.bodyText" },
  } : node), edges), /request variable to codeInsight\.dataRequest/);
  assert.throws(() => getInvestigationLoops(nodes.map((node) => node.id === "insight" ? {
    ...node, config: { ...node.config, investigation: { enabled: true, resultVariablePath: "apiResult.parsedJson", maxRequests: 21 } },
  } : node), edges), /between 1 and 20/);
  assert.throws(() => getInvestigationLoops(nodes.map((node) => node.id === "insight" ? {
    ...node, config: { ...node.config, investigation: { enabled: true, resultVariablePath: "codeInsight.data", maxRequests: 2 } },
  } : node), edges), /separate, non-reserved/);
  assert.throws(() => getInvestigationLoops(nodes.map((node) => node.id === "db" ? {
    ...node, config: { ...node.config, outputVariable: "codeInsight" },
  } : node), edges), /Database output must use a separate/);
  assert.throws(() => getInvestigationLoops(nodes.map((node) => node.id === "insight" ? {
    ...node, config: { ...node.config, investigation: { enabled: false } },
  } : node), edges), /remove investigation connections/);
});

test("publishing requires a Database node when investigation is enabled", async (t) => {
  const previous = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previous; await pool.end(); });
  const now = new Date();
  t.mock.method(pool, "query", async (sql: string) => {
    if (sql.includes("FROM orchestrations o")) {
      return { rows: [{ id: "orchestration", company_id: "company", created_at: now, updated_at: now }] };
    }
    if (sql.includes("FROM orchestration_nodes")) {
      return { rows: [{ id: "insight", node_type: "code_insight", label: "Investigate",
        config: nodes[0].config, created_at: now, updated_at: now }] };
    }
    if (sql.includes("FROM orchestration_connections")) return { rows: [] };
    throw new Error(`Unexpected query: ${sql}`);
  });
  await assert.rejects(publishOrchestration("orchestration", "user"), /add a Database node/);
});

test("one-shot Code Insight does not require a Database node", () => {
  const oneShot = [{ ...nodes[0], config: { ...nodes[0].config, investigation: { enabled: false } } }];
  assert.deepEqual(getInvestigationLoops(oneShot, []), []);
});

async function runInvestigation(t: TestContext, options: {
  decisions: Array<{ status: string; answer: string; dataRequest: string }>;
  maxRequests?: number;
  missingApiResult?: boolean;
  apiFailure?: boolean;
  invalidReadiness?: boolean;
  afterApproval?: boolean;
}) {
  const previous = globalThis.scoutPgPool;
  const pool = new Pool();
  globalThis.scoutPgPool = pool;
  t.after(async () => { globalThis.scoutPgPool = previous; await pool.end(); });
  const now = new Date();
  const observedNodes: string[] = [];
  const investigationContexts: string[] = [];
  const dbPrompts: string[] = [];
  let nodeExecutionId = 0;
  let apiCalls = 0;
  let decisionIndex = 0;
  const schema = {
    tables: [{ name: "orders", columns: [{ name: "status", type: "text" }, { name: "order_id", type: "text" }] }],
  };
  t.mock.method(pool, "query", async (sql: string, values: unknown[] = []) => {
    if (sql.includes("FROM orchestrations o")) {
      return { rows: [{ id: "orchestration", company_id: "company", target_app_id: "app", created_at: now, updated_at: now }] };
    }
    if (sql.includes("FROM target_app_database_schemas schemas")) {
      assert.deepEqual(values, ["schema", "company", "app"]);
      return { rows: [{ id: "schema", target_app_id: "app", database_name: "Orders", database_type: "postgresql", schema_json: schema }] };
    }
    if (sql.includes("FROM orchestration_approvals oa")) {
      return { rows: [{ id: "approval", status: "approved", requested_at: now, responded_at: now }] };
    }
    if (sql.includes("FROM codebase_sources s")) return { rows: [{ id: "11111111-1111-1111-1111-111111111111" }] };
    if (sql.includes("FROM ai_embedding_provider_configs")) {
      return { rows: [{ provider: "local_bge", model: "model", dimension: 2, endpoint: "https://embedding.test" }] };
    }
    if (sql.includes("FROM ai_llm_provider_configs")) {
      return { rows: [{ provider: "custom", model: "model", endpoint: "https://llm.test" }] };
    }
    if (sql.includes("FROM codebase_chunks")) return { rows: [{
      source_name: "Orders", file_path: "orders.ts", start_line: 3, end_line: 7, content: "return order.status",
    }] };
    if (sql.includes("INSERT INTO orchestration_node_executions")) {
      observedNodes.push(String(values[1]));
      return { rows: [{ id: `step-${++nodeExecutionId}`, started_at: now }] };
    }
    if (sql.includes("UPDATE orchestration_node_executions")) return { rows: [{ id: "step", started_at: now }] };
    if (sql.includes("UPDATE orchestration_executions")) return { rows: [{ id: "execution", started_at: now }] };
    throw new Error(`Unexpected query: ${sql}`);
  });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://embedding.test") {
      return Response.json({ embeddings: [[0.5, 0.5]] });
    }
    if (url === "https://llm.test") {
      const body = JSON.parse(String(init?.body)) as { system_prompt: string; user_prompt: string; context: string };
      if (body.system_prompt.includes("Investigate a support issue")) {
        investigationContexts.push(body.context);
        const decision = options.decisions[decisionIndex++];
        assert.ok(decision, "unexpected investigation round");
        return Response.json({ answer: JSON.stringify(decision) });
      }
      if (body.system_prompt.includes("schema-aware database request planner")) {
        dbPrompts.push(body.user_prompt);
        return Response.json({ answer: JSON.stringify(options.invalidReadiness ? { uncertain: true } : { ready: true, confidence: 1 }) });
      }
      if (body.system_prompt.includes("SQL generation assistant")) {
        dbPrompts.push(body.user_prompt);
        return Response.json({ answer: JSON.stringify({ sql: "SELECT status FROM orders LIMIT 25" }) });
      }
      throw new Error(`Unexpected LLM prompt: ${body.system_prompt}`);
    }
    if (url === "https://db-api.test/query") {
      apiCalls++;
      if (options.apiFailure) return Response.json({ error: "API unavailable", rows: [] }, { status: 500 });
      return Response.json(options.missingApiResult ? { other: true } : { rows: [{ status: `result-${apiCalls}` }] });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const node = (id: string, nodeType: NodeType, nodeConfig: NodeConfig): OrchestrationNode => ({
    id, nodeType, config: nodeConfig, label: id, orchestrationId: "orchestration",
    positionX: 0, positionY: 0, createdAt: now.toISOString(), updatedAt: now.toISOString(),
  });
  const graphNodes = [
    node("trigger", "trigger", { type: "trigger", triggerType: "email" }),
    ...(options.afterApproval ? [node("approval", "human_approval", { type: "human_approval", approverEmail: "reviewer@example.test", title: "Review" })] : []),
    node("insight", "code_insight", {
      type: "code_insight", sourceIds: ["11111111-1111-1111-1111-111111111111"],
      input: "{{trigger.input.bodyText}}", outputVariable: "codeInsight",
      investigation: { enabled: true, resultVariablePath: options.missingApiResult ? "apiResult.parsedJson.rows" : "apiResult.parsedJson", maxRequests: options.maxRequests ?? 2 },
    }),
    node("db", "database", { type: "database", schemaId: "schema", userRequestVariablePath: "codeInsight.dataRequest", outputVariable: "databaseQuery" }),
    node("api", "api_call", {
      type: "api_call", apiUrl: "https://db-api.test/query", method: "POST", auth: { type: "none" },
      requestBodyTemplate: '{"sql":"{{databaseQuery.generatedQuery}}"}', timeout: 5000, retryAttempts: 0,
      retryDelayMs: 0, failureStrategy: options.apiFailure ? "continue" : "stop",
    }),
    node("done", "end", { type: "end" }),
    node("review", "end", { type: "end" }),
  ];
  const graphEdges: OrchestrationConnection[] = [
    { sourceNodeId: "trigger", targetNodeId: "insight" },
    ...(options.afterApproval ? [{ sourceNodeId: "approval", targetNodeId: "insight", sourceHandle: "approved" }] : []),
    ...edges,
  ].map((edge, index) => ({
    id: `edge-${index}`, orchestrationId: "orchestration", sourceNodeId: edge.sourceNodeId,
    targetNodeId: edge.targetNodeId, sourceHandle: "sourceHandle" in edge ? edge.sourceHandle ?? null : null,
    targetHandle: null, condition: null, createdAt: now.toISOString(),
  }));
  const execution: OrchestrationExecution = {
    id: "execution", orchestrationId: "orchestration", orchestrationVersionMajor: 1, orchestrationVersionBuild: 1,
    status: "running", context: {
      trigger: { input: { bodyText: "Order ORD-123 failed. Unrelated sensitive email details." } },
      extracted: { unrelated: "do not send to database" },
      apiResult: { parsedJson: { rows: [{ status: "stale" }] } },
    },
    triggerData: null, startedAt: now.toISOString(), completedAt: null, errorMessage: null,
    currentNodeId: options.afterApproval ? "approval" : "insight", triggeredBy: null,
  };
  const engine = new OrchestrationEngine(execution, graphNodes, graphEdges);
  const result = options.afterApproval ? await engine.resumeAfterApproval("approval") : await engine.execute();
  return { result, execution, observedNodes, investigationContexts, dbPrompts, apiCalls };
}

test("investigation loops through fresh API variables and sends only targeted requests to Database", async (t) => {
  const run = await runInvestigation(t, { decisions: [
    { status: "needs_data", answer: "Check status", dataRequest: "Fetch status for order ORD-123" },
    { status: "needs_data", answer: "Check failure", dataRequest: "Fetch failure reason for order ORD-123" },
    { status: "finished", answer: "The issue is supported by orders.ts:3-7", dataRequest: "" },
  ] });
  assert.equal(run.result.status, "completed");
  assert.deepEqual(run.observedNodes, ["insight", "db", "api", "insight", "db", "api", "insight", "done"]);
  assert.equal(run.apiCalls, 2);
  assert.doesNotMatch(run.investigationContexts[0], /stale/);
  assert.match(run.investigationContexts[1], /result-1/);
  assert.match(run.investigationContexts[2], /result-1/);
  assert.match(run.investigationContexts[2], /result-2/);
  assert.ok(run.dbPrompts.every((prompt) => !prompt.includes("Unrelated sensitive email details") && !prompt.includes("do not send to database")));
  assert.match(run.dbPrompts[0], /Fetch status for order ORD-123/);
  assert.match(run.dbPrompts[2], /Fetch failure reason for order ORD-123/);
  const result = run.execution.context.codeInsight as { status: string; investigationRound: number };
  assert.equal(result.status, "finished");
  assert.equal(result.investigationRound, 3);
});

test("investigation routes to review at the request limit", async (t) => {
  const run = await runInvestigation(t, { maxRequests: 1, decisions: [
    { status: "needs_data", answer: "Check status", dataRequest: "Fetch status for order ORD-123" },
    { status: "needs_data", answer: "More data is required", dataRequest: "Fetch another record" },
  ] });
  assert.equal(run.result.status, "completed");
  assert.equal(run.apiCalls, 1);
  assert.equal(run.observedNodes.at(-1), "review");
  assert.equal((run.execution.context.codeInsight as { status: string }).status, "needs_review");
});

test("investigation can start after an approval is resumed", async (t) => {
  const run = await runInvestigation(t, { afterApproval: true, decisions: [
    { status: "needs_data", answer: "Check status", dataRequest: "Fetch status for order ORD-123" },
    { status: "finished", answer: "The issue is supported by orders.ts:3-7", dataRequest: "" },
  ] });
  assert.equal(run.result.status, "completed");
  assert.deepEqual(run.observedNodes, ["insight", "db", "api", "insight", "done"]);
});

test("investigation fails rather than reading a stale or missing API variable", async (t) => {
  const run = await runInvestigation(t, { missingApiResult: true, decisions: [
    { status: "needs_data", answer: "Check status", dataRequest: "Fetch status for order ORD-123" },
  ] });
  assert.equal(run.result.status, "failed");
  assert.match(run.result.error || "", /API result does not contain/);
  assert.equal(run.apiCalls, 1);
});

test("investigation routes missing identifiers to review without querying", async (t) => {
  const run = await runInvestigation(t, { decisions: [
    { status: "needs_review", answer: "The order identifier is missing.", dataRequest: "" },
  ] });
  assert.equal(run.result.status, "completed");
  assert.equal(run.apiCalls, 0);
  assert.deepEqual(run.observedNodes, ["insight", "review"]);
});

test("investigation fails on an invalid AI decision", async (t) => {
  const run = await runInvestigation(t, { decisions: [
    { status: "unknown", answer: "Unknown", dataRequest: "" },
  ] });
  assert.equal(run.result.status, "failed");
  assert.match(run.result.error || "", /invalid investigation decision/);
  assert.equal(run.apiCalls, 0);
});

test("investigation fails on invalid database assessment and failed API responses", async (t) => {
  const decision = { status: "needs_data", answer: "Check status", dataRequest: "Fetch status for order ORD-123" };
  await t.test("invalid assessment", async (child) => {
    const run = await runInvestigation(child, { invalidReadiness: true, decisions: [decision] });
    assert.equal(run.result.status, "failed");
    assert.match(run.result.error || "", /assessment returned an invalid response/);
    assert.equal(run.apiCalls, 0);
  });
  await t.test("API continue strategy", async (child) => {
    const run = await runInvestigation(child, { apiFailure: true, decisions: [decision] });
    assert.equal(run.result.status, "failed");
    assert.match(run.result.error || "", /API returned status 500/);
  });
});
