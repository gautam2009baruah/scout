// Database operations for orchestrations
// Handles all CRUD operations for orchestrations, nodes, connections, executions, approvals, and versions

import { getPool } from "@/lib/db/pool";
import type {
  Orchestration,
  OrchestrationNode,
  OrchestrationConnection,
  OrchestrationExecution,
  OrchestrationNodeExecution,
  OrchestrationApproval,
  OrchestrationVersion,
  OrchestrationSnapshot,
  OrchestrationStatus,
  NodeType,
  OrchestrationExecutionStatus,
  NodeExecutionStatus,
  ApprovalStatus,
  SwitchNodeConfig,
  TriggerNodeConfig,
} from "@/shared/orchestrationTypes";
import type { AdminSession } from "@/lib/admin/auth";
import { assertTargetAppScope } from "@/lib/orchestrations/request-scope";
import { createTrigger } from "./triggers";
import { clearTriggerCache } from "./chatbot-trigger-matcher";
import { INPUT_LIMITS, assertCharacterLimit, assertSerializedByteLimit } from "@/lib/validation/input-limits";
import { indexOrchestration } from "./planner/orchestration-index";
import type { EmailTriggerConfig, ScheduleTriggerConfig } from "@/shared/orchestrationTypes";
import { calculateNextRunTime } from "./scheduler/cron-utils";
import { getSchedulerService } from "./scheduler-service";
import { buildHttpApiTriggerConfig } from "./http-trigger/config";
import { normalizeShortName } from "./http-trigger/endpoint-resolution";
import { findUnreachableNodes } from "./graph-reachability";
import { getInvestigationLoops } from "./investigation-graph";

// ============================================================================
// Orchestrations
// ============================================================================

type OrchestrationRow = {
  id: string;
  company_id: string;
  target_app_id?: string | null;
  name: string;
  description: string | null;
  published_version_major: number;
  published_version_build: number;
  next_major: number;
  next_build: number;
  status: OrchestrationStatus;

  variables: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
  updated_by: string | null;
  created_by_email: string | null;
  updated_by_email: string | null;
  published_at: Date | null;
  published_by: string | null;
  published_by_email: string | null;
  ai_planner_drafting_trigger_type: string | null;
  originating_external_user_id: string | null;
  released_version_major?: number;
  released_version_build?: number;
};

// Step 3b: best-effort re-index into orchestration_embeddings after a save.
// Never allowed to fail the orchestration save itself — the AI Planner match
// index is a matching aid, not a system of record. See ./planner/orchestration-index.ts.
async function reindexOrchestrationBestEffort(orchestration: Orchestration, nodes: OrchestrationNode[]) {
  try {
    await indexOrchestration(orchestration, nodes);
  } catch (error) {
    console.error("⚠️ Failed to update AI Planner orchestration index:", error);
  }
}

function mapOrchestrationRow(row: OrchestrationRow): Orchestration {
  return {
    id: row.id,
    companyId: row.company_id,
    targetAppId: row.target_app_id || null,
    name: row.name,
    description: row.description,
    versionMajor: row.published_version_major,
    versionBuild: row.published_version_build,
    nextVersionMajor: row.next_major,
    nextVersionBuild: row.next_build,
    status: row.status,
    variables: row.variables,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    createdById: row.created_by,
    updatedById: row.updated_by,
    createdByEmail: row.created_by_email,
    updatedByEmail: row.updated_by_email,
    publishedAt: row.published_at?.toISOString() || null,
    publishedById: row.published_by,
    publishedByEmail: row.published_by_email,
    isAiPlanner: row.ai_planner_drafting_trigger_type === "chatbot",
    originatingExternalUserId: row.originating_external_user_id,
    releasedVersionMajor: row.released_version_major,
    releasedVersionBuild: row.released_version_build,
  };
}

export async function createOrchestration(data: {
  companyId: string;
  targetAppId?: string | null;
  name: string;
  description?: string | null;
  variables?: Record<string, unknown>;
  // Optional (created_by is a nullable column): kept optional for callers
  // that create orchestrations without a human actor in the loop.
  createdById?: string | null;
}): Promise<Orchestration> {
  assertCharacterLimit(data.name.trim(), INPUT_LIMITS.resourceName, "Orchestration name");
  if (data.description) assertCharacterLimit(data.description.trim(), INPUT_LIMITS.description, "Orchestration description");
  assertSerializedByteLimit(data.variables || {}, INPUT_LIMITS.structuredJsonBytes, "Orchestration variables");
  const pool = getPool();
  const result = await pool.query<OrchestrationRow>(
    `INSERT INTO orchestrations
     (company_id, target_app_id, name, description, variables, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     RETURNING *`,
    [
      data.companyId,
      data.targetAppId || null,
      data.name,
      data.description || null,
      JSON.stringify(data.variables || {}),
      data.createdById || null,
    ]
  );

  const orchestration = await getOrchestrationById(result.rows[0].id);
  if (!orchestration) {
    throw new Error("Failed to load created orchestration");
  }
  await reindexOrchestrationBestEffort(orchestration, []);
  return orchestration;
}

export async function getOrchestrations(filters: {
  companyId?: string;
  status?: OrchestrationStatus;
  id?: string;
}): Promise<Orchestration[]> {
  const pool = getPool();
  let query = `
    SELECT
      o.*,
      created_user.email AS created_by_email,
      updated_user.email AS updated_by_email,
      published_user.email AS published_by_email
    FROM orchestrations o
    LEFT JOIN users created_user ON created_user.id = o.created_by
    LEFT JOIN users updated_user ON updated_user.id = o.updated_by
    LEFT JOIN users published_user ON published_user.id = o.published_by
    WHERE 1=1`;
  const params: any[] = [];

  if (filters.id) {
    params.push(filters.id);
    query += ` AND o.id = $${params.length}`;
  }

  if (filters.companyId) {
    params.push(filters.companyId);
    query += ` AND o.company_id = $${params.length}`;
  }

  if (filters.status) {
    params.push(filters.status);
    query += ` AND o.status = $${params.length}`;
  }

  query += " ORDER BY o.updated_at DESC";

  const result = await pool.query<OrchestrationRow>(query, params);
  return result.rows.map(mapOrchestrationRow);
}

export async function getOrchestrationPage(filters: {
  companyId?: string;
  targetAppId?: string;
  status?: OrchestrationStatus;
  search?: string;
  page?: number;
  pageSize?: number;
  userId?: string;
  // Only set by the live, API-key-authenticated chat matching path (see
  // app/api/chatbot/workflow-router/route.ts) — never by admin-facing list
  // views, which must keep showing orchestrations regardless of release state.
  environmentId?: string;
}) {
  const pool = getPool();
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(filters.pageSize) || 25));
  // A draft orchestration is created the moment an admin opens a Pending AI
  // Plan request in the builder (see ensureDraftOrchestrationForPendingRequest);
  // if that request later gets rejected the orchestration must stay hidden from
  // this list rather than lingering as if it were a normal draft.
  const conditions = [
    `NOT EXISTS (
      SELECT 1 FROM ai_planner_pending_requests r
      WHERE r.draft_orchestration_id = o.id AND r.status = 'rejected'
    )`,
  ];
  const params: any[] = [];

  if (filters.companyId) {
    params.push(filters.companyId);
    conditions.push(`o.company_id = $${params.length}`);
  }
  if (filters.targetAppId) {
    params.push(filters.targetAppId);
    conditions.push(`o.target_app_id = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    conditions.push(`o.status = $${params.length}`);
  }
  if (filters.search?.trim()) {
    params.push(`%${filters.search.trim()}%`);
    conditions.push(`o.name ILIKE $${params.length}`);
  }
  if (filters.userId) {
    params.push(filters.userId);
    const userParam = params.length;
    conditions.push(`(
      o.target_app_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM user_target_app_access uta
        INNER JOIN company_target_applications scope_cta ON scope_cta.id = uta.target_app_id
        WHERE uta.user_id = $${userParam} AND uta.deleted_at IS NULL
          AND scope_cta.company_id = o.company_id
      )
      OR EXISTS (
        SELECT 1 FROM user_target_app_access uta
        WHERE uta.user_id = $${userParam} AND uta.deleted_at IS NULL
          AND uta.target_app_id = o.target_app_id
      )
    )`);
  }
  let releaseJoin = "";
  if (filters.environmentId) {
    params.push(filters.environmentId);
    releaseJoin = `INNER JOIN orchestration_environment_releases oer
      ON oer.orchestration_id = o.id AND oer.environment_id = $${params.length}
        AND oer.deleted_at IS NULL`;
  }

  const where = conditions.join(" AND ");
  const countResult = await pool.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM orchestrations o ${releaseJoin} WHERE ${where}`,
    params
  );
  const total = Number(countResult.rows[0]?.total || 0);
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, pageCount);
  const dataParams = [...params, pageSize, (safePage - 1) * pageSize];
  const result = await pool.query<OrchestrationRow>(`
    SELECT o.*, created_user.email AS created_by_email,
      updated_user.email AS updated_by_email,
      published_user.email AS published_by_email
      ${filters.environmentId ? ", oer.version_major AS released_version_major, oer.version_build AS released_version_build" : ""}
    FROM orchestrations o
    LEFT JOIN users created_user ON created_user.id = o.created_by
    LEFT JOIN users updated_user ON updated_user.id = o.updated_by
    LEFT JOIN users published_user ON published_user.id = o.published_by
    ${releaseJoin}
    WHERE ${where}
    ORDER BY o.updated_at DESC
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    dataParams
  );

  return { orchestrations: result.rows.map(mapOrchestrationRow), page: safePage, pageSize, pageCount, total };
}

export async function getOrchestrationById(id: string): Promise<Orchestration | null> {
  const orchestrations = await getOrchestrations({ id });
  return orchestrations[0] || null;
}

// Thrown by the assert*Ownership helpers below — a 404 (not 403) on
// purpose, so a foreign-company id doesn't confirm it exists.
export class OrchestrationAccessError extends Error {
  statusCode: number;
  constructor(message = "Orchestration not found", statusCode = 404) {
    super(message);
    this.statusCode = statusCode;
  }
}

// getOrchestrationById/getExecutionById/trigger lookups have no company
// filter of their own by design (many trusted internal call sites look up
// by an id already sourced from a company-scoped query). Any route handler
// receiving an id from the client (URL param, query string, or request
// body) MUST go through one of these instead of calling the bare getter
// directly.
export async function assertOrchestrationOwnership(session: AdminSession, orchestrationId: string): Promise<Orchestration> {
  const orchestration = await getOrchestrationById(orchestrationId);
  if (!orchestration || orchestration.companyId !== session.user.tenantId) {
    throw new OrchestrationAccessError();
  }
  if (orchestration.targetAppId) {
    await assertTargetAppScope(session, orchestration.targetAppId).catch(() => {
      throw new OrchestrationAccessError();
    });
  }
  return orchestration;
}

export async function assertExecutionOwnership(session: AdminSession, executionId: string): Promise<{ execution: OrchestrationExecution; orchestration: Orchestration }> {
  const execution = await getExecutionById(executionId);
  if (!execution) {
    throw new OrchestrationAccessError("Execution not found");
  }
  const orchestration = await assertOrchestrationOwnership(session, execution.orchestrationId).catch(() => {
    throw new OrchestrationAccessError("Execution not found");
  });
  return { execution, orchestration };
}

export async function updateOrchestration(
  id: string,
  data: {
    name?: string;
    description?: string | null;
    variables?: Record<string, unknown>;
    targetAppId?: string | null;
    updatedById: string;
  }
): Promise<Orchestration> {
  if (data.name !== undefined) assertCharacterLimit(data.name.trim(), INPUT_LIMITS.resourceName, "Orchestration name");
  if (data.description) assertCharacterLimit(data.description.trim(), INPUT_LIMITS.description, "Orchestration description");
  if (data.variables !== undefined) assertSerializedByteLimit(data.variables, INPUT_LIMITS.structuredJsonBytes, "Orchestration variables");
  const pool = getPool();

  const updates: string[] = ["updated_at = now()", "updated_by = $1"];
  const params: any[] = [data.updatedById];

  if (data.name !== undefined) {
    params.push(data.name);
    updates.push(`name = $${params.length}`);
  }

  if (data.description !== undefined) {
    params.push(data.description);
    updates.push(`description = $${params.length}`);
  }

  if (data.variables !== undefined) {
    params.push(JSON.stringify(data.variables));
    updates.push(`variables = $${params.length}`);
  }

  if (data.targetAppId !== undefined) {
    params.push(data.targetAppId || null);
    updates.push(`target_app_id = $${params.length}`);
  }

  params.push(id);
  const result = await pool.query<OrchestrationRow>(
    `UPDATE orchestrations SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
    params
  );

  if (result.rows.length === 0) {
    throw new Error(`Orchestration ${id} not found`);
  }

  const orchestration = await getOrchestrationById(result.rows[0].id);
  if (!orchestration) {
    throw new Error(`Orchestration ${id} not found`);
  }
  await reindexOrchestrationBestEffort(orchestration, await getNodes(id));
  return orchestration;
}

export async function publishOrchestration(
  id: string,
  publishedById: string
): Promise<Orchestration> {
  const pool = getPool();

  // Create version snapshot before publishing
  const orchestration = await getOrchestrationById(id);
  if (!orchestration) {
    throw new Error(`Orchestration ${id} not found`);
  }

  const nodes = await getNodes(id);
  const connections = await getConnections(id);

  // Validate orchestration before publishing
  const investigationLoops = getInvestigationLoops(nodes, connections);
  const firstTrigger = nodes.find((node) => node.nodeType === "trigger");
  if (investigationLoops.length &&
      !["email", "schedule", "http_api"].includes((firstTrigger?.config as TriggerNodeConfig | undefined)?.triggerType || "")) {
    throw new Error("Cannot publish: Code Insight investigation loops require an automated trigger.");
  }
  const triggerNodes = nodes.filter(n => n.nodeType === "trigger");
  if (triggerNodes.length === 0) {
    throw new Error("Cannot publish: Orchestration must have at least one trigger node");
  }

  const endNodes = nodes.filter(n => n.nodeType === "end");
  const aiPlannerNodes = nodes.filter(n => n.nodeType === "ai_planner");
  if (aiPlannerNodes.length > 1) {
    throw new Error("Cannot publish: Orchestration must have at most one AI Planner node");
  }
  if (endNodes.length === 0 && aiPlannerNodes.length === 0) {
    throw new Error("Cannot publish: Orchestration must have at least one end node");
  }

  if (nodes.length < 2) {
    throw new Error("Cannot publish: Orchestration must have at least a trigger and an end node");
  }

  for (const switchNode of nodes.filter(node => node.nodeType === "switch")) {
    const hasDefaultConnection = connections.some(connection =>
      connection.sourceNodeId === switchNode.id && connection.sourceHandle === "default"
    );
    if (!hasDefaultConnection) {
      throw new Error(`Cannot publish: Switch / Router "${switchNode.label}" must have its Default output connected`);
    }

    const routes = (switchNode.config as SwitchNodeConfig | undefined)?.routes ?? [];
    const unusedRoute = routes.find(route =>
      !connections.some(connection => connection.sourceNodeId === switchNode.id && connection.sourceHandle === route.id)
    );
    if (unusedRoute) {
      throw new Error(`Cannot publish: Switch / Router "${switchNode.label}" has an unconnected route "${unusedRoute.name || "Untitled route"}"`);
    }
  }

  // Reject disconnected/orphan node groups: an orchestration must be a single
  // flow reachable from its trigger(s) — branching via switch nodes is fine,
  // but a second island of nodes with no path from the trigger is not.
  const unreachableNodes = findUnreachableNodes(nodes, connections, triggerNodes.map(n => n.id));
  if (unreachableNodes.length > 0) {
    const labels = unreachableNodes.map(n => `"${n.label}"`).join(", ");
    throw new Error(
      `Cannot publish: ${unreachableNodes.length === 1 ? "node" : "nodes"} ${labels} ${unreachableNodes.length === 1 ? "is" : "are"} not connected to the trigger. Every node must be part of a single flow starting from the trigger.`
    );
  }

  // Check if trigger is configured
  const triggerNode = triggerNodes[0];
  if (!triggerNode.config || Object.keys(triggerNode.config).length === 0) {
    throw new Error("Cannot publish: Trigger node must be configured");
  }

  // AI Planner drafting-entry-point scope: if this graph's (at most one)
  // ai_planner node is checked, this orchestration is registered as THE
  // drafting entry point for its trigger type in its (company, target app)
  // scope — enforced unique below and via a partial unique index (see
  // migration 137_ai_planner_node.sql). See AiPlannerNodeConfig's doc
  // comment in shared/orchestrationTypes.ts.
  const aiPlannerNode = aiPlannerNodes[0];
  const aiPlannerNodeConfig = aiPlannerNode?.config as { isDraftingEntryPoint?: boolean } | undefined;
  const draftingTriggerType =
    aiPlannerNodeConfig?.isDraftingEntryPoint === true
      ? ((triggerNode.config as any).triggerType as string)
      : null;

  if (draftingTriggerType) {
    const conflict = await pool.query<{ id: string }>(
      `
        SELECT id FROM orchestrations
        WHERE company_id = $1
          AND COALESCE(target_app_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
          AND ai_planner_drafting_trigger_type = $3
          AND id <> $4
      `,
      [orchestration.companyId, orchestration.targetAppId, draftingTriggerType, id]
    );
    if ((conflict.rowCount ?? 0) > 0) {
      throw new Error(`Cannot publish: another orchestration is already the AI Planner entry point for "${draftingTriggerType}" triggers on this target app.`);
    }
  }

  // This publish becomes (nextMajor, nextBuild); only the build counter
  // advances here — major only moves via a first-time production promotion
  // (see promoteOrchestrationToEnvironment).
  const versionMajor = orchestration.nextVersionMajor;
  const versionBuild = orchestration.nextVersionBuild;
  await pool.query(
    `UPDATE orchestrations
     SET next_build = next_build + 1, published_version_major = $1, published_version_build = $2, updated_at = now()
     WHERE id = $3`,
    [versionMajor, versionBuild, id]
  );

  // Create version snapshot with the new version
  await createOrchestrationVersion({
    orchestrationId: id,
    versionMajor,
    versionBuild,
    snapshot: { orchestration, nodes, connections },
    createdById: publishedById,
    changeNotes: "Published",
  });

  // Auto-create orchestration_triggers record for trigger node types that run outside manual execution.
  const triggerNodeConfig = triggerNode.config as any;
  if (triggerNodeConfig.triggerType === 'chatbot') {
    console.log('📝 Auto-creating/updating chatbot trigger record...');
    
    try {
      // Check if trigger already exists
      const existingTriggers = await pool.query(
        `SELECT id FROM orchestration_triggers 
         WHERE orchestration_id = $1 AND trigger_type = 'chatbot'`,
        [id]
      );
      
      const chatbotTriggerConfig = {
        type: 'chatbot' as const,
        triggerPhrases: triggerNodeConfig.triggerPhrases || triggerNodeConfig.examplePhrases || [],
        examplePhrases: triggerNodeConfig.examplePhrases || [],
        requiredVariables: triggerNodeConfig.requiredVariables || [],
        allowedRoles: triggerNodeConfig.allowedRoles || [],
        allowedUsers: triggerNodeConfig.allowedUsers || [],
        minConfidence: triggerNodeConfig.minConfidence ?? 0.6,
        enabled: triggerNodeConfig.enabled !== false,
      };
      
      if (existingTriggers.rows.length === 0) {
        // Create new chatbot trigger
        await createTrigger({
          orchestrationId: id,
          triggerType: 'chatbot',
          name: `${orchestration.name} - Chatbot Trigger`,
          description: `Auto-created chatbot trigger for ${orchestration.name}`,
          config: chatbotTriggerConfig,
          createdById: publishedById,
        });
        
        console.log('✅ Chatbot trigger created successfully');
      } else {
        // Update existing trigger
        const triggerId = existingTriggers.rows[0].id;
        await pool.query(
          `UPDATE orchestration_triggers 
           SET name = $1, 
               description = $2, 
               config = $3,
               updated_at = NOW()
           WHERE id = $4`,
          [
            `${orchestration.name} - Chatbot Trigger`,
            `Auto-created chatbot trigger for ${orchestration.name}`,
            JSON.stringify(chatbotTriggerConfig),
            triggerId
          ]
        );
        console.log('✅ Chatbot trigger updated successfully');
      }
      
      // Clear cache so updated trigger is immediately available
      clearTriggerCache();
    } catch (error) {
      console.error('⚠️ Failed to auto-create/update chatbot trigger:', error);
      // Don't fail the publish if trigger creation fails
    }
  }

  if (triggerNodeConfig.triggerType === 'email') {
    console.log('Auto-creating/updating email trigger record(s)...');

    try {
      // Fan out into one orchestration_triggers row per (environment,
      // credential) pair selected in emailCredentialIdsByEnvironment — each
      // environment can poll multiple inboxes. No unscoped fallback: every
      // polled inbox must be assigned to an environment, same "no backward
      // compatibility" posture as Schedule/HTTP — without a resolved
      // environment there's no way to know which environment a matched
      // email belongs to.
      const byEnvironment: Record<string, string[]> = triggerNodeConfig.emailCredentialIdsByEnvironment || {};
      const desiredPairs: Array<{ environmentId: string; credentialId: string }> = [];
      for (const [environmentId, credentialIds] of Object.entries(byEnvironment)) {
        for (const credentialId of Array.isArray(credentialIds) ? credentialIds : []) {
          if (credentialId) {
            desiredPairs.push({ environmentId, credentialId });
          }
        }
      }

      if (desiredPairs.length === 0) {
        throw new Error("At least one email inbox is required for email trigger");
      }

      const credentialIds = Array.from(new Set(desiredPairs.map((pair) => pair.credentialId)));
      const credentialsResult = await pool.query<{
        id: string;
        provider: "gmail" | "outlook" | "imap";
        email_address: string;
        target_app_id: string | null;
        environment_ids: string[];
      }>(
        `SELECT ec.id, ec.provider, ec.email_address, ec.target_app_id,
                COALESCE(array_agg(ece.environment_id) FILTER (WHERE ece.environment_id IS NOT NULL), ARRAY[]::uuid[]) AS environment_ids
         FROM email_credentials ec
         LEFT JOIN email_credential_environments ece ON ece.email_credential_id = ec.id
         WHERE ec.id = ANY($1::uuid[]) AND ec.company_id = $2 AND ec.is_active = true
         GROUP BY ec.id, ec.provider, ec.email_address, ec.target_app_id`,
        [credentialIds, orchestration.companyId]
      );
      const credentialsById = new Map(credentialsResult.rows.map((row) => [row.id, row]));

      const environmentIds = Array.from(
        new Set(desiredPairs.map((pair) => pair.environmentId).filter((envId): envId is string => Boolean(envId)))
      );
      const environmentsResult = environmentIds.length
        ? await pool.query<{ id: string; name: string }>(
            `SELECT id, name FROM target_app_environments WHERE id = ANY($1::uuid[]) AND target_app_id = $2`,
            [environmentIds, orchestration.targetAppId]
          )
        : { rows: [] as Array<{ id: string; name: string }> };
      const environmentNamesById = new Map(environmentsResult.rows.map((row) => [row.id, row.name]));

      const existingTriggers = await pool.query<{ id: string; environment_id: string | null; config: any }>(
        `SELECT id, environment_id, config FROM orchestration_triggers
         WHERE orchestration_id = $1 AND trigger_type = 'email'`,
        [id]
      );

      const findExisting = (environmentId: string, credentialId: string) =>
        existingTriggers.rows.find(
          (row) => row.environment_id === environmentId && row.config?.credentialId === credentialId
        );

      const keptTriggerIds = new Set<string>();

      for (const pair of desiredPairs) {
        const credential = credentialsById.get(pair.credentialId);
        if (!credential || credential.target_app_id !== orchestration.targetAppId || !credential.environment_ids.includes(pair.environmentId)) {
          throw new Error("Selected email credential is not active and linked to this target application and environment");
        }

        const emailTriggerConfig: EmailTriggerConfig = {
          type: "email",
          provider: credential.provider,
          mailbox: credential.email_address,
          folder: triggerNodeConfig.folder || "INBOX",
          senderFilter: triggerNodeConfig.senderFilter || undefined,
          subjectContains: triggerNodeConfig.subjectContains || undefined,
          bodyContains: triggerNodeConfig.bodyContains || undefined,
          unreadOnly: triggerNodeConfig.unreadOnly !== false,
          hasAttachment: triggerNodeConfig.hasAttachment === true,
          pollingIntervalMinutes: Number(triggerNodeConfig.pollingIntervalMinutes) || 5,
          markAsProcessed: triggerNodeConfig.markAsProcessed !== false,
          credentialId: credential.id,
          enabled: triggerNodeConfig.enabled !== false,
        };

        const triggerName = `${orchestration.name} - Email Trigger (${environmentNamesById.get(pair.environmentId) || pair.environmentId})`;

        const existing = findExisting(pair.environmentId, pair.credentialId);

        if (!existing) {
          const created = await createTrigger({
            orchestrationId: id,
            triggerType: "email",
            name: triggerName,
            description: `Auto-created email trigger for ${orchestration.name}`,
            config: emailTriggerConfig,
            createdById: publishedById,
            environmentId: pair.environmentId,
          });
          keptTriggerIds.add(created.id);
          console.log(`Email trigger created (environment: ${pair.environmentId})`);
        } else {
          await pool.query(
            `UPDATE orchestration_triggers
             SET name = $1,
                 description = $2,
                 config = $3,
                 status = $4,
                 updated_by = $5,
                 updated_at = NOW()
             WHERE id = $6`,
            [
              triggerName,
              `Auto-created email trigger for ${orchestration.name}`,
              JSON.stringify(emailTriggerConfig),
              emailTriggerConfig.enabled ? "active" : "inactive",
              publishedById,
              existing.id,
            ]
          );
          keptTriggerIds.add(existing.id);
          console.log(`Email trigger updated (environment: ${pair.environmentId})`);
        }
      }

      // Remove rows for (environment, credential) pairs no longer selected.
      const staleTriggerIds = existingTriggers.rows.map((row) => row.id).filter((rowId) => !keptTriggerIds.has(rowId));
      if (staleTriggerIds.length > 0) {
        await pool.query(`DELETE FROM orchestration_triggers WHERE id = ANY($1::uuid[])`, [staleTriggerIds]);
        console.log(`Removed ${staleTriggerIds.length} stale email trigger row(s)`);
      }
    } catch (error) {
      console.error('Failed to auto-create/update email trigger:', error);
      throw error;
    }
  }

  if (triggerNodeConfig.triggerType === "schedule") {
    console.log("Auto-creating/updating schedule trigger record...");

    try {
      const scheduleTriggerConfig: ScheduleTriggerConfig = {
        type: "schedule",
        scheduleType: triggerNodeConfig.scheduleType || "daily",
        cronExpression: triggerNodeConfig.cronExpression || undefined,
        specificTimeUtc: triggerNodeConfig.specificTimeUtc || triggerNodeConfig.specificTime || undefined,
        dayOfWeek:
          triggerNodeConfig.dayOfWeek === undefined || triggerNodeConfig.dayOfWeek === null
            ? undefined
            : Number(triggerNodeConfig.dayOfWeek),
        dayOfMonth:
          triggerNodeConfig.dayOfMonth === undefined || triggerNodeConfig.dayOfMonth === null
            ? undefined
            : Number(triggerNodeConfig.dayOfMonth),
        oneTimeDate: triggerNodeConfig.oneTimeDate || undefined,
        timezone: triggerNodeConfig.timezone || "UTC",
        startDate: triggerNodeConfig.startDate || undefined,
        endDate: triggerNodeConfig.endDate || undefined,
        enabled: triggerNodeConfig.enabled !== false,
      };

      const nextRunAt = calculateNextRunTime(scheduleTriggerConfig);
      if (nextRunAt) {
        scheduleTriggerConfig.nextRunAt = nextRunAt;
      }

      const existingTriggers = await pool.query(
        `SELECT id, last_triggered_at FROM orchestration_triggers
         WHERE orchestration_id = $1 AND trigger_type = 'schedule'`,
        [id]
      );

      let scheduleTriggerId: string;
      const scheduleStatus = scheduleTriggerConfig.enabled ? "active" : "inactive";

      if (existingTriggers.rows.length === 0) {
        const created = await createTrigger({
          orchestrationId: id,
          triggerType: "schedule",
          name: `${orchestration.name} - Schedule Trigger`,
          description: `Auto-created schedule trigger for ${orchestration.name}`,
          config: scheduleTriggerConfig,
          createdById: publishedById,
        });

        scheduleTriggerId = created.id;
        await pool.query(
          `UPDATE orchestration_triggers
           SET status = $1, updated_by = $2, updated_at = NOW()
           WHERE id = $3`,
          [scheduleStatus, publishedById, scheduleTriggerId]
        );

        console.log("Schedule trigger created successfully");
      } else {
        scheduleTriggerId = existingTriggers.rows[0].id;

        await pool.query(
          `UPDATE orchestration_triggers
           SET name = $1,
               description = $2,
               config = $3,
               status = $4,
               updated_by = $5,
               updated_at = NOW()
           WHERE id = $6`,
          [
            `${orchestration.name} - Schedule Trigger`,
            `Auto-created schedule trigger for ${orchestration.name}`,
            JSON.stringify(scheduleTriggerConfig),
            scheduleStatus,
            publishedById,
            scheduleTriggerId,
          ]
        );

        console.log("Schedule trigger updated successfully");
      }

      const scheduler = getSchedulerService();
      if (scheduleTriggerConfig.enabled) {
        await scheduler.registerTrigger({
          id: scheduleTriggerId,
          orchestrationId: id,
          name: `${orchestration.name} - Schedule Trigger`,
          config: scheduleTriggerConfig,
          status: "active",
          lastTriggeredAt: existingTriggers.rows[0]?.last_triggered_at?.toISOString?.() || null,
          nextRunAt: scheduleTriggerConfig.nextRunAt || null,
        });
      } else {
        await scheduler.disableTrigger(scheduleTriggerId);
      }
    } catch (error) {
      console.error("Failed to auto-create/update schedule trigger:", error);
      throw error;
    }
  }

  if (triggerNodeConfig.triggerType === "http_api") {
    console.log("Auto-creating/updating HTTP/API trigger record(s)...");

    try {
      // No unscoped endpoint: every callable URL must be explicitly assigned
      // to an environment (shortNamesByEnvironment), same "must be promoted"
      // posture as Schedule — without a resolved environment the system has
      // no way to know which environment is calling or what to log against.
      // Auth/methods/rate-limit/etc. are shared across every environment's
      // endpoint (not meaningfully environment-specific); only the shortName
      // (and, via resolution, the executed version) varies per row.
      const shortNamesByEnvironment: Record<string, string> = triggerNodeConfig.shortNamesByEnvironment || {};
      const desiredPairs = Object.entries(shortNamesByEnvironment)
        .map(([environmentId, shortName]) => ({ environmentId, shortName: normalizeShortName(String(shortName || "").trim()) }))
        .filter((pair) => pair.shortName);

      const shortNameCounts = new Map<string, number>();
      for (const pair of desiredPairs) {
        shortNameCounts.set(pair.shortName, (shortNameCounts.get(pair.shortName) || 0) + 1);
      }
      const duplicateShortName = [...shortNameCounts.entries()].find(([, count]) => count > 1)?.[0];
      if (duplicateShortName) {
        throw new Error(`Short name "${duplicateShortName}" is used by more than one environment — each environment needs its own distinct short name.`);
      }

      const existingTriggers = await pool.query<{ id: string; environment_id: string | null; config: any }>(
        `SELECT id, environment_id, config FROM orchestration_triggers
         WHERE orchestration_id = $1 AND trigger_type = 'http_api'`,
        [id]
      );

      const findExisting = (environmentId: string, shortName: string) =>
        existingTriggers.rows.find(
          (row) => row.environment_id === environmentId && row.config?.shortName === shortName
        );

      const keptTriggerIds = new Set<string>();

      for (const pair of desiredPairs) {
        const rawWithShortName = { ...triggerNodeConfig, shortName: pair.shortName };
        const httpTriggerConfig = await buildHttpApiTriggerConfig(rawWithShortName, id);

        const existing = findExisting(pair.environmentId, pair.shortName);

        if (!existing) {
          const created = await createTrigger({
            orchestrationId: id,
            triggerType: "http_api",
            name: `${orchestration.name} - HTTP/API Trigger (${pair.shortName})`,
            description: `Auto-created HTTP/API trigger for ${orchestration.name}`,
            config: httpTriggerConfig,
            createdById: publishedById,
            environmentId: pair.environmentId,
          });

          keptTriggerIds.add(created.id);
          console.log(`HTTP/API trigger created (environment: ${pair.environmentId}, short name: ${pair.shortName})`);
        } else {
          await pool.query(
            `UPDATE orchestration_triggers
             SET name = $1,
                 description = $2,
                 config = $3,
                 endpoint_slug = $4,
                 status = $5,
                 updated_by = $6,
                 updated_at = NOW()
             WHERE id = $7`,
            [
              `${orchestration.name} - HTTP/API Trigger (${pair.shortName})`,
              `Auto-created HTTP/API trigger for ${orchestration.name}`,
              JSON.stringify(httpTriggerConfig),
              httpTriggerConfig.shortName,
              httpTriggerConfig.status === "active" ? "active" : httpTriggerConfig.status,
              publishedById,
              existing.id,
            ]
          );

          keptTriggerIds.add(existing.id);
          console.log(`HTTP/API trigger updated (environment: ${pair.environmentId}, short name: ${pair.shortName})`);
        }
      }

      const staleTriggerIds = existingTriggers.rows.map((row) => row.id).filter((rowId) => !keptTriggerIds.has(rowId));
      if (staleTriggerIds.length > 0) {
        await pool.query(`DELETE FROM orchestration_triggers WHERE id = ANY($1::uuid[])`, [staleTriggerIds]);
        console.log(`Removed ${staleTriggerIds.length} stale HTTP/API trigger row(s)`);
      }
    } catch (error) {
      console.error("Failed to auto-create/update HTTP/API trigger:", error);
      throw error;
    }
  }

  // Update status to published
  let result;
  try {
    result = await pool.query<OrchestrationRow>(
      `UPDATE orchestrations
       SET status = 'published', published_at = now(), published_by = $1, updated_by = $1, updated_at = now(), ai_planner_drafting_trigger_type = $3
       WHERE id = $2
       RETURNING *`,
      [publishedById, id, draftingTriggerType]
    );
  } catch (error) {
    // Last-resort backstop against a genuine concurrent-publish race — the
    // pre-write check above already covers the common case.
    if ((error as { code?: string; constraint?: string })?.constraint === "orchestrations_one_ai_planner_drafting_entry_per_scope") {
      throw new Error(`Cannot publish: another orchestration is already the AI Planner entry point for "${draftingTriggerType}" triggers on this target app.`);
    }
    throw error;
  }

  const updated = await getOrchestrationById(result.rows[0].id);
  if (!updated) {
    throw new Error(`Orchestration ${id} not found after publish`);
  }
  await reindexOrchestrationBestEffort(updated, nodes);
  return updated;
}

export async function deleteOrchestration(id: string): Promise<void> {
  const pool = getPool();
  await pool.query("DELETE FROM orchestrations WHERE id = $1", [id]);
}

// ============================================================================
// Nodes
// ============================================================================

type NodeRow = {
  id: string;
  orchestration_id: string;
  node_type: NodeType;
  label: string;
  position_x: number;
  position_y: number;
  config: Record<string, unknown>;
  display_description?: string;
  created_at: Date;
  updated_at: Date;
};

function mapNodeRow(row: NodeRow): OrchestrationNode {
  return {
    id: row.id,
    orchestrationId: row.orchestration_id,
    nodeType: row.node_type,
    label: row.label,
    positionX: row.position_x,
    positionY: row.position_y,
    config: row.config as any,
    displayDescription: row.display_description,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function createNode(data: {
  orchestrationId: string;
  nodeType: NodeType;
  label: string;
  positionX: number;
  positionY: number;
  config: Record<string, unknown>;
  displayDescription?: string;
}): Promise<OrchestrationNode> {
  assertCharacterLimit(data.label.trim(), INPUT_LIMITS.resourceName, "Node label");
  if (data.displayDescription) assertCharacterLimit(data.displayDescription.trim(), INPUT_LIMITS.shortDescription, "Node description");
  assertSerializedByteLimit(data.config, INPUT_LIMITS.structuredJsonBytes, "Node configuration");
  const pool = getPool();
  const result = await pool.query<NodeRow>(
    `INSERT INTO orchestration_nodes 
     (orchestration_id, node_type, label, position_x, position_y, config, display_description)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [
      data.orchestrationId,
      data.nodeType,
      data.label,
      Math.round(data.positionX),
      Math.round(data.positionY),
      JSON.stringify(data.config),
      data.displayDescription,
    ]
  );

  return mapNodeRow(result.rows[0]);
}

export async function getNodes(orchestrationId: string): Promise<OrchestrationNode[]> {
  const pool = getPool();
  const result = await pool.query<NodeRow>(
    "SELECT * FROM orchestration_nodes WHERE orchestration_id = $1 ORDER BY created_at",
    [orchestrationId]
  );

  return result.rows.map(mapNodeRow);
}

export async function getNodeById(id: string): Promise<OrchestrationNode | null> {
  const pool = getPool();
  const result = await pool.query<NodeRow>(
    "SELECT * FROM orchestration_nodes WHERE id = $1",
    [id]
  );

  return result.rows[0] ? mapNodeRow(result.rows[0]) : null;
}

export async function updateNode(
  id: string,
  data: {
    label?: string;
    positionX?: number;
    positionY?: number;
    config?: Record<string, unknown>;
    displayDescription?: string;
  }
): Promise<OrchestrationNode> {
  if (data.label !== undefined) assertCharacterLimit(data.label.trim(), INPUT_LIMITS.resourceName, "Node label");
  if (data.displayDescription) assertCharacterLimit(data.displayDescription.trim(), INPUT_LIMITS.shortDescription, "Node description");
  if (data.config !== undefined) assertSerializedByteLimit(data.config, INPUT_LIMITS.structuredJsonBytes, "Node configuration");
  const pool = getPool();

  const updates: string[] = ["updated_at = now()"];
  const params: any[] = [];

  if (data.label !== undefined) {
    params.push(data.label);
    updates.push(`label = $${params.length}`);
  }

  if (data.positionX !== undefined) {
    params.push(Math.round(data.positionX));
    updates.push(`position_x = $${params.length}`);
  }

  if (data.positionY !== undefined) {
    params.push(Math.round(data.positionY));
    updates.push(`position_y = $${params.length}`);
  }

  if (data.config !== undefined) {
    params.push(JSON.stringify(data.config));
    updates.push(`config = $${params.length}`);
  }

  if (data.displayDescription !== undefined) {
    params.push(data.displayDescription);
    updates.push(`display_description = $${params.length}`);
  }

  params.push(id);
  const result = await pool.query<NodeRow>(
    `UPDATE orchestration_nodes SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
    params
  );

  if (result.rows.length === 0) {
    throw new Error(`Node ${id} not found`);
  }

  const node = result.rows[0];

  // Also update parent orchestration's updated_at to mark it as having unsaved changes
  await pool.query(
    `UPDATE orchestrations SET updated_at = now() WHERE id = $1`,
    [node.orchestration_id]
  );

  return mapNodeRow(node);
}

export async function deleteNode(id: string): Promise<void> {
  const pool = getPool();
  await pool.query("DELETE FROM orchestration_nodes WHERE id = $1", [id]);
}

// ============================================================================
// Connections
// ============================================================================

type ConnectionRow = {
  id: string;
  orchestration_id: string;
  source_node_id: string;
  target_node_id: string;
  source_handle: string | null;
  target_handle: string | null;
  condition: Record<string, unknown> | null;
  created_at: Date;
};

function mapConnectionRow(row: ConnectionRow): OrchestrationConnection {
  return {
    id: row.id,
    orchestrationId: row.orchestration_id,
    sourceNodeId: row.source_node_id,
    targetNodeId: row.target_node_id,
    sourceHandle: row.source_handle,
    targetHandle: row.target_handle,
    condition: row.condition,
    createdAt: row.created_at.toISOString(),
  };
}

export async function createConnection(data: {
  orchestrationId: string;
  sourceNodeId: string;
  targetNodeId: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
  condition?: Record<string, unknown> | null;
}): Promise<OrchestrationConnection> {
  const pool = getPool();
  const result = await pool.query<ConnectionRow>(
    `INSERT INTO orchestration_connections 
     (orchestration_id, source_node_id, target_node_id, source_handle, target_handle, condition)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      data.orchestrationId,
      data.sourceNodeId,
      data.targetNodeId,
      data.sourceHandle || null,
      data.targetHandle || null,
      data.condition ? JSON.stringify(data.condition) : null,
    ]
  );

  return mapConnectionRow(result.rows[0]);
}

export async function getConnections(orchestrationId: string): Promise<OrchestrationConnection[]> {
  const pool = getPool();
  const result = await pool.query<ConnectionRow>(
    "SELECT * FROM orchestration_connections WHERE orchestration_id = $1 ORDER BY created_at",
    [orchestrationId]
  );

  return result.rows.map(mapConnectionRow);
}

export async function getConnectionById(id: string): Promise<OrchestrationConnection | null> {
  const pool = getPool();
  const result = await pool.query<ConnectionRow>(
    "SELECT * FROM orchestration_connections WHERE id = $1",
    [id]
  );

  return result.rows[0] ? mapConnectionRow(result.rows[0]) : null;
}

export async function deleteConnection(id: string): Promise<void> {
  const pool = getPool();
  await pool.query("DELETE FROM orchestration_connections WHERE id = $1", [id]);
}

// ============================================================================
// Executions
// ============================================================================

type ExecutionRow = {
  id: string;
  orchestration_id: string;
  orchestration_version_major: number;
  orchestration_version_build: number;
  status: OrchestrationExecutionStatus;
  context: Record<string, unknown>;
  trigger_data: Record<string, unknown> | null;
  started_at: Date;
  completed_at: Date | null;
  error_message: string | null;
  current_node_id: string | null;
  triggered_by: string | null;
};

function mapExecutionRow(row: ExecutionRow): OrchestrationExecution {
  return {
    id: row.id,
    orchestrationId: row.orchestration_id,
    orchestrationVersionMajor: row.orchestration_version_major,
    orchestrationVersionBuild: row.orchestration_version_build,
    status: row.status,
    context: row.context,
    triggerData: row.trigger_data,
    startedAt: row.started_at.toISOString(),
    completedAt: row.completed_at?.toISOString() || null,
    errorMessage: row.error_message,
    currentNodeId: row.current_node_id,
    triggeredBy: row.triggered_by,
  };
}

export async function createExecution(data: {
  orchestrationId: string;
  orchestrationVersionMajor: number;
  orchestrationVersionBuild: number;
  context?: Record<string, unknown>;
  triggerData?: Record<string, unknown> | null;
  triggeredBy: string;
}): Promise<OrchestrationExecution> {
  const pool = getPool();
  const result = await pool.query<ExecutionRow>(
    `INSERT INTO orchestration_executions
     (orchestration_id, orchestration_version_major, orchestration_version_build, context, trigger_data, triggered_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      data.orchestrationId,
      data.orchestrationVersionMajor,
      data.orchestrationVersionBuild,
      JSON.stringify(data.context || {}),
      data.triggerData ? JSON.stringify(data.triggerData) : null,
      data.triggeredBy,
    ]
  );

  return mapExecutionRow(result.rows[0]);
}

export async function getExecutions(filters: {
  orchestrationId?: string;
  id?: string;
  status?: OrchestrationExecutionStatus;
  // Scopes the result to executions whose owning orchestration belongs to
  // this company. Callers that already resolved a single orchestration's
  // ownership (e.g. via assertOrchestrationOwnership) don't strictly need
  // this, but any route listing executions without a known-safe
  // orchestrationId must pass it — orchestration_executions has no
  // company_id column of its own, only via this join.
  companyId?: string;
}): Promise<OrchestrationExecution[]> {
  const pool = getPool();
  let query = "SELECT oe.* FROM orchestration_executions oe";
  const params: any[] = [];

  if (filters.companyId) {
    query += " INNER JOIN orchestrations o ON o.id = oe.orchestration_id";
  }

  query += " WHERE 1=1";

  if (filters.id) {
    params.push(filters.id);
    query += ` AND oe.id = $${params.length}`;
  }

  if (filters.orchestrationId) {
    params.push(filters.orchestrationId);
    query += ` AND oe.orchestration_id = $${params.length}`;
  }

  if (filters.status) {
    params.push(filters.status);
    query += ` AND oe.status = $${params.length}`;
  }

  if (filters.companyId) {
    params.push(filters.companyId);
    query += ` AND o.company_id = $${params.length}`;
  }

  query += " ORDER BY oe.started_at DESC";

  const result = await pool.query<ExecutionRow>(query, params);
  return result.rows.map(mapExecutionRow);
}

export async function getExecutionById(id: string): Promise<OrchestrationExecution | null> {
  const executions = await getExecutions({ id });
  return executions[0] || null;
}

export async function updateExecution(
  id: string,
  data: {
    status?: OrchestrationExecutionStatus;
    context?: Record<string, unknown>;
    currentNodeId?: string | null;
    errorMessage?: string | null;
  }
): Promise<OrchestrationExecution> {
  const pool = getPool();

  const updates: string[] = [];
  const params: any[] = [];

  if (data.status !== undefined) {
    params.push(data.status);
    updates.push(`status = $${params.length}`);

    // Set completed_at when status changes to completed, failed, or cancelled
    if (["completed", "failed", "cancelled"].includes(data.status)) {
      updates.push("completed_at = now()");
    }
  }

  if (data.context !== undefined) {
    params.push(JSON.stringify(data.context));
    updates.push(`context = $${params.length}`);
  }

  if (data.currentNodeId !== undefined) {
    params.push(data.currentNodeId);
    updates.push(`current_node_id = $${params.length}`);
  }

  if (data.errorMessage !== undefined) {
    params.push(data.errorMessage);
    updates.push(`error_message = $${params.length}`);
  }

  if (updates.length === 0) {
    throw new Error("No updates provided");
  }

  params.push(id);
  const result = await pool.query<ExecutionRow>(
    `UPDATE orchestration_executions SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
    params
  );

  if (result.rows.length === 0) {
    throw new Error(`Execution ${id} not found`);
  }

  return mapExecutionRow(result.rows[0]);
}

// ============================================================================
// Clarifications
// ============================================================================

export type OrchestrationClarificationRequest = {
  id: string;
  executionId: string;
  nodeExecutionId: string;
  nodeId: string;
  conversationId: string | null;
  targetAppId: string | null;
  outputVariable: string;
  partialOutput: Record<string, unknown>;
  missingFields: Array<{
    key: string;
    type: string;
    description?: string;
  }>;
  prompt: string;
  expiresAt: string;
  status: "active" | "resolved" | "expired";
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  responseText: string | null;
  responseData: Record<string, unknown> | null;
};

type ClarificationRow = {
  id: string;
  execution_id: string;
  node_execution_id: string;
  node_id: string;
  conversation_id: string | null;
  target_app_id: string | null;
  output_variable: string;
  partial_output_json: Record<string, unknown>;
  missing_fields_json: Array<{ key: string; type: string; description?: string }>;
  prompt: string;
  expires_at: Date;
  status: "active" | "resolved" | "expired";
  created_at: Date;
  updated_at: Date;
  resolved_at: Date | null;
  response_text: string | null;
  response_json: Record<string, unknown> | null;
};

function mapClarificationRow(row: ClarificationRow): OrchestrationClarificationRequest {
  return {
    id: row.id,
    executionId: row.execution_id,
    nodeExecutionId: row.node_execution_id,
    nodeId: row.node_id,
    conversationId: row.conversation_id,
    targetAppId: row.target_app_id,
    outputVariable: row.output_variable,
    partialOutput: row.partial_output_json ?? {},
    missingFields: row.missing_fields_json ?? [],
    prompt: row.prompt,
    expiresAt: row.expires_at.toISOString(),
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    resolvedAt: row.resolved_at?.toISOString() || null,
    responseText: row.response_text,
    responseData: row.response_json ?? null,
  };
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || "").trim());
}

async function resolvePersistedConversationId(
  pool: ReturnType<typeof getPool>,
  companyId: string,
  conversationId?: string | null
): Promise<string | null> {
  const candidate = String(conversationId || "").trim();
  if (!candidate || !isUuid(candidate)) {
    return null;
  }

  const result = await pool.query<{ id: string }>(
    `
      SELECT id
      FROM conversations
      WHERE id = $1
        AND company_id = $2
      LIMIT 1
    `,
    [candidate, companyId]
  );

  return result.rows[0]?.id || null;
}

export async function createClarificationRequest(data: {
  executionId: string;
  nodeExecutionId: string;
  nodeId: string;
  conversationId?: string | null;
  companyId: string;
  targetAppId?: string | null;
  outputVariable: string;
  partialOutput: Record<string, unknown>;
  missingFields: Array<{
    key: string;
    type: string;
    description?: string;
  }>;
  prompt: string;
  expiresAt: string;
}): Promise<OrchestrationClarificationRequest> {
  const pool = getPool();
  // companyId isn't stored on this table (derivable via execution →
  // orchestration) — it's only needed here to validate the conversation
  // belongs to this company before persisting conversation_id.
  const persistedConversationId = await resolvePersistedConversationId(pool, data.companyId, data.conversationId);
  const result = await pool.query<ClarificationRow>(
    `INSERT INTO orchestration_clarifications
     (execution_id, node_execution_id, node_id, conversation_id, target_app_id, output_variable, partial_output_json, missing_fields_json, prompt, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      data.executionId,
      data.nodeExecutionId,
      data.nodeId,
      persistedConversationId,
      data.targetAppId || null,
      data.outputVariable,
      JSON.stringify(data.partialOutput || {}),
      JSON.stringify(data.missingFields || []),
      data.prompt,
      data.expiresAt,
    ]
  );

  return mapClarificationRow(result.rows[0]);
}

export async function getActiveClarificationRequestForConversation(input: {
  companyId: string;
  conversationId: string;
}): Promise<OrchestrationClarificationRequest | null> {
  const pool = getPool();
  const result = await pool.query<ClarificationRow>(
    `SELECT c.*
     FROM orchestration_clarifications c
     INNER JOIN orchestration_executions oe ON oe.id = c.execution_id
     INNER JOIN orchestrations o ON o.id = oe.orchestration_id
     WHERE o.company_id = $1
       AND c.conversation_id = $2
       AND c.status = 'active'
       AND c.expires_at > now()
     ORDER BY c.created_at DESC
     LIMIT 1`,
    [input.companyId, input.conversationId]
  );

  return result.rows[0] ? mapClarificationRow(result.rows[0]) : null;
}

export async function resolveClarificationRequest(id: string, data: {
  responseText: string;
  responseData: Record<string, unknown>;
}): Promise<OrchestrationClarificationRequest> {
  const pool = getPool();
  const result = await pool.query<ClarificationRow>(
    `UPDATE orchestration_clarifications
     SET status = 'resolved',
         resolved_at = now(),
         response_text = $2,
         response_json = $3,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [id, data.responseText, JSON.stringify(data.responseData || {})]
  );

  if (result.rows.length === 0) {
    throw new Error(`Clarification ${id} not found`);
  }

  return mapClarificationRow(result.rows[0]);
}

// ============================================================================
// Node Executions
// ============================================================================

type NodeExecutionRow = {
  id: string;
  execution_id: string;
  node_id: string;
  node_type: NodeType;
  node_label: string;
  status: NodeExecutionStatus;
  input: Record<string, unknown> | null;
  output: Record<string, unknown> | null;
  error_message: string | null;
  started_at: Date;
  completed_at: Date | null;
  duration_ms: number | null;
  retry_count: number;
};

function mapNodeExecutionRow(row: NodeExecutionRow): OrchestrationNodeExecution {
  return {
    id: row.id,
    executionId: row.execution_id,
    nodeId: row.node_id,
    nodeType: row.node_type,
    nodeLabel: row.node_label,
    status: row.status,
    input: row.input,
    output: row.output,
    errorMessage: row.error_message,
    startedAt: row.started_at.toISOString(),
    completedAt: row.completed_at?.toISOString() || null,
    durationMs: row.duration_ms,
    retryCount: row.retry_count,
  };
}

export async function createNodeExecution(data: {
  executionId: string;
  nodeId: string;
  nodeType: NodeType;
  nodeLabel: string;
  status: NodeExecutionStatus;
  input?: Record<string, unknown> | null;
  output?: Record<string, unknown> | null;
  errorMessage?: string | null;
}): Promise<OrchestrationNodeExecution> {
  const pool = getPool();
  const result = await pool.query<NodeExecutionRow>(
    `INSERT INTO orchestration_node_executions 
     (execution_id, node_id, node_type, node_label, status, input, output, error_message)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      data.executionId,
      data.nodeId,
      data.nodeType,
      data.nodeLabel,
      data.status,
      data.input ? JSON.stringify(data.input) : null,
      data.output ? JSON.stringify(data.output) : null,
      data.errorMessage || null,
    ]
  );

  return mapNodeExecutionRow(result.rows[0]);
}

export async function updateNodeExecution(
  id: string,
  data: {
    status?: NodeExecutionStatus;
    output?: Record<string, unknown> | null;
    errorMessage?: string | null;
  }
): Promise<OrchestrationNodeExecution> {
  const pool = getPool();

  const updates: string[] = [];
  const params: any[] = [];

  if (data.status !== undefined) {
    params.push(data.status);
    updates.push(`status = $${params.length}`);

    // Set completed_at and calculate duration when status changes to completed or failed
    if (["completed", "failed", "skipped"].includes(data.status)) {
      updates.push("completed_at = now()");
      updates.push("duration_ms = EXTRACT(EPOCH FROM (now() - started_at)) * 1000");
    }
  }

  if (data.output !== undefined) {
    params.push(data.output ? JSON.stringify(data.output) : null);
    updates.push(`output = $${params.length}`);
  }

  if (data.errorMessage !== undefined) {
    params.push(data.errorMessage);
    updates.push(`error_message = $${params.length}`);
  }

  if (updates.length === 0) {
    throw new Error("No updates provided");
  }

  params.push(id);
  const result = await pool.query<NodeExecutionRow>(
    `UPDATE orchestration_node_executions SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
    params
  );

  if (result.rows.length === 0) {
    throw new Error(`Node execution ${id} not found`);
  }

  return mapNodeExecutionRow(result.rows[0]);
}

export async function getNodeExecutions(executionId: string): Promise<OrchestrationNodeExecution[]> {
  const pool = getPool();
  const result = await pool.query<NodeExecutionRow>(
    "SELECT * FROM orchestration_node_executions WHERE execution_id = $1 ORDER BY started_at",
    [executionId]
  );

  return result.rows.map(mapNodeExecutionRow);
}

// ============================================================================
// Approvals
// ============================================================================

type ApprovalRow = {
  id: string;
  execution_id: string;
  node_execution_id: string;
  approver_email: string;
  status: ApprovalStatus;
  request_data: Record<string, unknown> | null;
  response_data: Record<string, unknown> | null;
  requested_at: Date;
  responded_at: Date | null;
  responded_by: string | null;
  responded_by_email: string | null;
  notes: string | null;
};

function mapApprovalRow(row: ApprovalRow): OrchestrationApproval {
  return {
    id: row.id,
    executionId: row.execution_id,
    nodeExecutionId: row.node_execution_id,
    approverEmail: row.approver_email,
    status: row.status,
    requestData: row.request_data,
    responseData: row.response_data,
    requestedAt: row.requested_at.toISOString(),
    respondedAt: row.responded_at?.toISOString() || null,
    respondedById: row.responded_by,
    respondedByEmail: row.responded_by_email,
    notes: row.notes,
  };
}

export async function createApproval(data: {
  executionId: string;
  nodeExecutionId: string;
  approverEmail: string;
  requestData?: Record<string, unknown>;
}): Promise<OrchestrationApproval> {
  const pool = getPool();
  const result = await pool.query<ApprovalRow>(
    `INSERT INTO orchestration_approvals 
     (execution_id, node_execution_id, approver_email, request_data)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [
      data.executionId,
      data.nodeExecutionId,
      data.approverEmail,
      data.requestData ? JSON.stringify(data.requestData) : null,
    ]
  );

  return mapApprovalRow(result.rows[0]);
}

export async function updateApproval(
  id: string,
  data: {
    status: ApprovalStatus;
    responseData?: Record<string, unknown>;
    respondedById: string;
    notes?: string;
  }
): Promise<OrchestrationApproval> {
  const pool = getPool();
  const result = await pool.query<ApprovalRow>(
    `UPDATE orchestration_approvals 
     SET status = $1, response_data = $2, responded_at = now(), responded_by = $3, notes = $4
     WHERE id = $5
     RETURNING *,
       (SELECT users.email FROM users WHERE users.id = orchestration_approvals.responded_by) AS responded_by_email`,
    [
      data.status,
      data.responseData ? JSON.stringify(data.responseData) : null,
      data.respondedById,
      data.notes || null,
      id,
    ]
  );

  if (result.rows.length === 0) {
    throw new Error(`Approval ${id} not found`);
  }

  return mapApprovalRow(result.rows[0]);
}

export async function getApprovals(filters: {
  executionId?: string;
  approverEmail?: string;
  status?: ApprovalStatus;
}): Promise<OrchestrationApproval[]> {
  const pool = getPool();
  let query = `
    SELECT oa.*, responded_user.email AS responded_by_email
    FROM orchestration_approvals oa
    LEFT JOIN users responded_user ON responded_user.id = oa.responded_by
    WHERE 1=1`;
  const params: any[] = [];

  if (filters.executionId) {
    params.push(filters.executionId);
    query += ` AND oa.execution_id = $${params.length}`;
  }

  if (filters.approverEmail) {
    params.push(filters.approverEmail);
    query += ` AND oa.approver_email = $${params.length}`;
  }

  if (filters.status) {
    params.push(filters.status);
    query += ` AND oa.status = $${params.length}`;
  }

  query += " ORDER BY oa.requested_at DESC";

  const result = await pool.query<ApprovalRow>(query, params);
  return result.rows.map(mapApprovalRow);
}

// ============================================================================
// Versions
// ============================================================================

type VersionRow = {
  id: string;
  orchestration_id: string;
  version_major: number;
  version_build: number;
  promoted_to_production: boolean;
  snapshot: OrchestrationSnapshot;
  created_at: Date;
  created_by: string | null;
  created_by_email: string | null;
  change_notes: string | null;
};

function mapVersionRow(row: VersionRow): OrchestrationVersion {
  return {
    id: row.id,
    orchestrationId: row.orchestration_id,
    versionMajor: row.version_major,
    versionBuild: row.version_build,
    promotedToProduction: row.promoted_to_production,
    snapshot: row.snapshot,
    createdAt: row.created_at.toISOString(),
    createdById: row.created_by,
    createdByEmail: row.created_by_email,
    changeNotes: row.change_notes,
  };
}

export async function createOrchestrationVersion(data: {
  orchestrationId: string;
  versionMajor: number;
  versionBuild: number;
  snapshot: OrchestrationSnapshot;
  createdById: string;
  changeNotes?: string;
}): Promise<OrchestrationVersion> {
  const pool = getPool();
  const result = await pool.query<VersionRow>(
    `INSERT INTO orchestration_versions
     (orchestration_id, version_major, version_build, snapshot, created_by, change_notes)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      data.orchestrationId,
      data.versionMajor,
      data.versionBuild,
      JSON.stringify(data.snapshot),
      data.createdById,
      data.changeNotes || null,
    ]
  );

  return mapVersionRow(result.rows[0]);
}

export async function getOrchestrationVersions(
  orchestrationId: string
): Promise<OrchestrationVersion[]> {
  const pool = getPool();
  const result = await pool.query<VersionRow>(
    `SELECT v.*, created_user.email AS created_by_email
     FROM orchestration_versions v
     LEFT JOIN users created_user ON created_user.id = v.created_by
     WHERE v.orchestration_id = $1
     ORDER BY v.version_major DESC, v.version_build DESC`,
    [orchestrationId]
  );

  return result.rows.map(mapVersionRow);
}

// Loads the exact graph published at a given version, for version-pinned
// execution (see app/api/chatbot/workflow-router/route.ts) — the snapshot's
// nodes/connections are stored in the same shape getNodes/getConnections
// return, so no reconstruction is needed.
export async function getOrchestrationVersionSnapshot(
  orchestrationId: string,
  versionMajor: number,
  versionBuild: number
): Promise<OrchestrationSnapshot | null> {
  const pool = getPool();
  const result = await pool.query<{ snapshot: OrchestrationSnapshot }>(
    `SELECT snapshot FROM orchestration_versions WHERE orchestration_id = $1 AND version_major = $2 AND version_build = $3 AND deleted_at IS NULL LIMIT 1`,
    [orchestrationId, versionMajor, versionBuild]
  );

  return result.rows[0]?.snapshot ?? null;
}

// ============================================================================
// Environment releases (version-pinned promotion — see
// db/migrations/004_versioned_environment_releases.sql,
// db/migrations/005_major_build_versioning.sql)
// ============================================================================

export type OrchestrationEnvironmentReleaseRow = {
  id: string;
  name: string;
  isProduction: boolean;
  releasedVersionMajor: number | null;
  releasedVersionBuild: number | null;
  releasedAt: string | null;
};

export async function getOrchestrationEnvironmentReleases(
  orchestrationId: string
): Promise<OrchestrationEnvironmentReleaseRow[]> {
  const pool = getPool();
  const orchestration = await getOrchestrationById(orchestrationId);
  if (!orchestration) {
    throw new Error(`Orchestration ${orchestrationId} not found`);
  }

  const result = await pool.query<{
    id: string;
    name: string;
    is_production: boolean;
    released_version_major: number | null;
    released_version_build: number | null;
    released_at: Date | null;
  }>(
    `
      SELECT env.id, env.name, env.is_production,
        oer.version_major AS released_version_major, oer.version_build AS released_version_build, oer.released_at
      FROM target_app_environments env
      LEFT JOIN orchestration_environment_releases oer
        ON oer.environment_id = env.id AND oer.orchestration_id = $2 AND oer.deleted_at IS NULL
      WHERE env.target_app_id = $1
      ORDER BY env.name ASC
    `,
    [orchestration.targetAppId, orchestrationId]
  );

  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    isProduction: row.is_production,
    releasedVersionMajor: row.released_version_major,
    releasedVersionBuild: row.released_version_build,
    releasedAt: row.released_at?.toISOString() ?? null,
  }));
}

// versionMajor/versionBuild select which published snapshot to promote — not
// necessarily the latest. Lets an admin promote an older, already-tested
// build instead of (or to roll back from) whatever was published most
// recently. The major ratchet only advances the first time THIS build is
// promoted to a production-flagged environment — re-promoting an
// already-released build (to the same or a different production
// environment) never bumps it again, and demoting a production environment
// back to an old build never moves it backward either, since the ratchet
// lives on the orchestration row, not on any environment's current pin.
export async function promoteOrchestrationToEnvironment(
  orchestrationId: string,
  environmentId: string,
  versionMajor: number,
  versionBuild: number,
  actorUserId: string
): Promise<{ prunedVersionsCount: number }> {
  const pool = getPool();

  const versionResult = await pool.query<{ id: string; promoted_to_production: boolean }>(
    `SELECT id, promoted_to_production FROM orchestration_versions WHERE orchestration_id = $1 AND version_major = $2 AND version_build = $3 LIMIT 1`,
    [orchestrationId, versionMajor, versionBuild]
  );
  if ((versionResult.rowCount ?? 0) === 0) {
    throw new Error(`Version ${versionMajor}.${String(versionBuild).padStart(3, "0")} of this orchestration was not found.`);
  }

  const envResult = await pool.query<{ is_production: boolean }>(
    `SELECT is_production FROM target_app_environments WHERE id = $1`,
    [environmentId]
  );
  if ((envResult.rowCount ?? 0) === 0) {
    throw new Error("Environment not found.");
  }

  await pool.query(
    `
      INSERT INTO orchestration_environment_releases
        (orchestration_id, environment_id, version_major, version_build, released_at, released_by)
      VALUES ($1, $2, $3, $4, now(), $5)
      ON CONFLICT (orchestration_id, environment_id) DO UPDATE
      SET version_major = EXCLUDED.version_major, version_build = EXCLUDED.version_build,
        deleted_at = NULL, deleted_by = NULL, released_at = now(), released_by = $5
    `,
    [orchestrationId, environmentId, versionMajor, versionBuild, actorUserId]
  );

  let prunedVersionsCount = 0;

  if (envResult.rows[0].is_production) {
    if (!versionResult.rows[0].promoted_to_production) {
      await pool.query(`UPDATE orchestration_versions SET promoted_to_production = true WHERE id = $1`, [versionResult.rows[0].id]);
      await pool.query(
        `UPDATE orchestrations SET next_major = next_major + 1, next_build = 0 WHERE id = $1`,
        [orchestrationId]
      );
    }

    prunedVersionsCount = await pruneOldOrchestrationVersions(orchestrationId, versionMajor, actorUserId);
  }

  return { prunedVersionsCount };
}

// Promoting a version to a production-flagged environment keeps only the
// promoted major plus the 3 majors before it (e.g. promoting major 5 keeps
// majors 2-5) — anything older is soft-deleted, except any specific
// (major, build) still actively pinned by a live release to ANY environment
// (not just the one just promoted to), which is always kept regardless of
// age. This is per-version, not per-major: an old major with one pinned
// build keeps just that build, its other unpinned builds still get pruned.
async function pruneOldOrchestrationVersions(
  orchestrationId: string,
  promotedVersionMajor: number,
  actorUserId: string
): Promise<number> {
  const cutoffMajor = promotedVersionMajor - 3;
  if (cutoffMajor < 1) {
    return 0;
  }

  const pool = getPool();

  const pinnedResult = await pool.query<{ version_major: number; version_build: number }>(
    `SELECT DISTINCT version_major, version_build FROM orchestration_environment_releases WHERE orchestration_id = $1 AND deleted_at IS NULL`,
    [orchestrationId]
  );
  const pinnedKeys = new Set(pinnedResult.rows.map((row) => `${row.version_major}.${row.version_build}`));

  const candidatesResult = await pool.query<{ id: string; version_major: number; version_build: number }>(
    `SELECT id, version_major, version_build FROM orchestration_versions
     WHERE orchestration_id = $1 AND version_major < $2 AND deleted_at IS NULL`,
    [orchestrationId, cutoffMajor]
  );

  const idsToDelete = candidatesResult.rows
    .filter((row) => !pinnedKeys.has(`${row.version_major}.${row.version_build}`))
    .map((row) => row.id);

  if (idsToDelete.length === 0) {
    return 0;
  }

  await pool.query(
    `UPDATE orchestration_versions SET deleted_at = now(), deleted_by = $2 WHERE id = ANY($1::uuid[])`,
    [idsToDelete, actorUserId]
  );

  return idsToDelete.length;
}

export type OrchestrationVersionSummary = {
  versionMajor: number;
  versionBuild: number;
  promotedToProduction: boolean;
  createdAt: string;
  changeNotes: string | null;
};

export async function listOrchestrationVersionSummaries(orchestrationId: string): Promise<OrchestrationVersionSummary[]> {
  const result = await getPool().query<{ version_major: number; version_build: number; promoted_to_production: boolean; created_at: Date; change_notes: string | null }>(
    `SELECT version_major, version_build, promoted_to_production, created_at, change_notes FROM orchestration_versions WHERE orchestration_id = $1 AND deleted_at IS NULL ORDER BY version_major DESC, version_build DESC`,
    [orchestrationId]
  );

  return result.rows.map((row) => ({
    versionMajor: row.version_major,
    versionBuild: row.version_build,
    promotedToProduction: row.promoted_to_production,
    createdAt: row.created_at.toISOString(),
    changeNotes: row.change_notes,
  }));
}

export async function revokeOrchestrationFromEnvironment(
  orchestrationId: string,
  environmentId: string,
  actorUserId: string
): Promise<void> {
  await getPool().query(
    `
      UPDATE orchestration_environment_releases
      SET deleted_at = now(), deleted_by = $3
      WHERE orchestration_id = $1 AND environment_id = $2 AND deleted_at IS NULL
    `,
    [orchestrationId, environmentId, actorUserId]
  );
}
