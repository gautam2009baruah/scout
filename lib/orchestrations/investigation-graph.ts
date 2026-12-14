import type { CodeInsightNodeConfig, DatabaseNodeConfig } from "@/shared/orchestrationTypes";

type GraphNode = { id: string; nodeType: string; label: string; config: unknown };
type GraphConnection = {
  sourceNodeId: string;
  targetNodeId: string;
  sourceHandle?: string | null;
  condition?: unknown;
};

export type InvestigationLoop = {
  insightId: string;
  databaseId: string;
  apiId: string;
  schemaId: string;
  resultVariablePath: string;
  maxRequests: number;
};

export function getInvestigationDatabaseRequirementError(nodes: Pick<GraphNode, "nodeType" | "label" | "config">[]): string | null {
  const insight = nodes.find((node) =>
    node.nodeType === "code_insight" && (node.config as CodeInsightNodeConfig | undefined)?.investigation?.enabled === true,
  );
  if (insight && !nodes.some((node) => node.nodeType === "database")) {
    return `${insight.label || "Code Insight"}: add a Database node when Investigate with database data is enabled.`;
  }
  return null;
}

export function getInvestigationLoops(nodes: GraphNode[], connections: GraphConnection[]): InvestigationLoop[] {
  const databaseError = getInvestigationDatabaseRequirementError(nodes);
  if (databaseError) throw new Error(databaseError);
  for (const node of nodes) {
    if (node.nodeType === "code_insight" && (node.config as CodeInsightNodeConfig | undefined)?.investigation?.enabled !== true &&
        connections.some((edge) => edge.sourceNodeId === node.id &&
          ["needs_data", "finished", "needs_review"].includes(edge.sourceHandle || ""))) {
      throw new Error(`${node.label || "Code Insight"}: remove investigation connections before disabling investigation mode.`);
    }
  }
  const investigations = nodes.filter((node) =>
    node.nodeType === "code_insight" && (node.config as CodeInsightNodeConfig | undefined)?.investigation?.enabled === true,
  );
  if (!investigations.length) return [];

  const loops: InvestigationLoop[] = [];
  const reservedNames = new Set(["trigger", "companyId", "targetAppId", "_system", "_chatbot", "_nodeResponses"]);
  const outgoing = (id: string) => connections.filter((edge) => edge.sourceNodeId === id);
  const nodeById = (id: string) => nodes.find((node) => node.id === id);
  for (const insight of investigations) {
    const config = insight.config as CodeInsightNodeConfig;
    const settings = config.investigation!;
    const label = insight.label || "Code Insight";
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(config.outputVariable || "") ||
        ["__proto__", "prototype", "constructor"].includes(config.outputVariable) || reservedNames.has(config.outputVariable)) {
      throw new Error(`${label}: enter a valid output variable.`);
    }
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/.test(settings.resultVariablePath || "") ||
        settings.resultVariablePath.split(".").some((part) => ["__proto__", "prototype", "constructor"].includes(part))) {
      throw new Error(`${label}: enter a valid API result variable path.`);
    }
    if (reservedNames.has(settings.resultVariablePath.split(".")[0]) ||
        settings.resultVariablePath.split(".")[0] === config.outputVariable) {
      throw new Error(`${label}: the API result must use a separate, non-reserved variable.`);
    }
    if (!Number.isInteger(settings.maxRequests) || settings.maxRequests < 1 || settings.maxRequests > 20) {
      throw new Error(`${label}: maximum data requests must be between 1 and 20.`);
    }
    const edges = outgoing(insight.id);
    for (const handle of ["needs_data", "finished", "needs_review"]) {
      if (edges.filter((edge) => edge.sourceHandle === handle && !edge.condition).length !== 1) {
        throw new Error(`${label}: connect exactly one ${handle.replace("_", " ")} output.`);
      }
    }
    if (edges.length !== 3) throw new Error(`${label}: remove extra or conditional output connections.`);
    const dataEdge = edges.find((edge) => edge.sourceHandle === "needs_data")!;
    const database = nodeById(dataEdge.targetNodeId);
    if (database?.nodeType !== "database") throw new Error(`${label}: connect Needs data to a Database node.`);
    const databaseConfig = database.config as DatabaseNodeConfig;
    if (!databaseConfig?.schemaId) throw new Error(`${label}: select a schema on the connected Database node.`);
    const databaseOutputRoot = (databaseConfig.outputVariable || "databaseQuery").split(".")[0];
    if (databaseOutputRoot === config.outputVariable || reservedNames.has(databaseOutputRoot)) {
      throw new Error(`${label}: the Database output must use a separate, non-reserved variable.`);
    }
    if (databaseConfig.userRequestVariablePath?.trim() !== `${config.outputVariable}.dataRequest`) {
      throw new Error(`${label}: set the Database node's request variable to ${config.outputVariable}.dataRequest.`);
    }
    const dbEdges = outgoing(database.id);
    if (dbEdges.length !== 1 || dbEdges[0].condition) throw new Error(`${label}: connect the Database node directly to one API Call node.`);
    const api = nodeById(dbEdges[0].targetNodeId);
    if (api?.nodeType !== "api_call") throw new Error(`${label}: connect the Database node directly to an API Call node.`);
    const apiEdges = outgoing(api.id);
    if (apiEdges.length !== 1 || apiEdges[0].condition || apiEdges[0].targetNodeId !== insight.id) {
      throw new Error(`${label}: connect the API Call node back to this Code Insight node.`);
    }
    if (connections.filter((edge) => edge.targetNodeId === database.id).length !== 1 ||
        connections.filter((edge) => edge.targetNodeId === api.id).length !== 1 ||
        loops.some((loop) => loop.databaseId === database.id || loop.apiId === api.id)) {
      throw new Error(`${label}: the Database and API nodes must be dedicated to this investigation.`);
    }
    loops.push({
      insightId: insight.id, databaseId: database.id, apiId: api.id, schemaId: databaseConfig.schemaId,
      resultVariablePath: settings.resultVariablePath, maxRequests: settings.maxRequests,
    });
  }

  const backEdges = new Set(loops.map((loop) => `${loop.apiId}:${loop.insightId}`));
  const visited = new Set<string>();
  const active = new Set<string>();
  const visit = (id: string): void => {
    if (active.has(id)) throw new Error("Only configured Code Insight investigation loops are allowed.");
    if (visited.has(id)) return;
    active.add(id);
    for (const edge of outgoing(id)) {
      if (!backEdges.has(`${edge.sourceNodeId}:${edge.targetNodeId}`)) visit(edge.targetNodeId);
    }
    active.delete(id);
    visited.add(id);
  };
  for (const node of nodes) visit(node.id);
  return loops;
}
