import { NextRequest, NextResponse } from "next/server";
import { executeConditionNode } from "@/lib/orchestrations/nodes/condition-node";
import { executeVariableNode } from "@/lib/orchestrations/nodes/variable-node";
import { executeNotificationNode } from "@/lib/orchestrations/nodes/notification-node";
import { executeApiCallNode } from "@/lib/orchestrations/nodes/api-call-node";
import { executeDatabaseNode } from "@/lib/orchestrations/nodes/database-node";
import { executeCodeInsightNode } from "@/lib/orchestrations/nodes/code-insight-node";
import { getExecutionById, getNodeById, getOrchestrationById, createNodeExecution, updateNodeExecution } from "@/lib/orchestrations/db";
import { getCurrentAdminSession } from "@/lib/admin/session";
import { assertChatbotApiKeyAccess, ChatbotApiKeyAccessError } from "@/lib/chat/api-key-access";
import { assertTargetAppScope, RequestScopeError } from "@/lib/orchestrations/request-scope";
import type { CodeInsightNodeConfig } from "@/shared/orchestrationTypes";

export const runtime = "nodejs";

function corsHeaders(request: Request) {
  const origin = request.headers.get("origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Api-Key, Authorization",
    "Vary": "Origin",
  };
}

export async function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

/**
 * Continue orchestration execution after client-side node completes
 * POST /api/orchestrations/execute/[executionId]/continue
 * 
 * Body: {
 *   nodeIndex: number,    // Index of the node in execution plan
 *   step: object,         // Step config with nodeType and config
 *   context: object       // Current execution context (including captured data)
 * }
 */
export async function POST(
  request: NextRequest,
  routeContext: { params: Promise<{ executionId: string }> }
) {
  const headers = corsHeaders(request);
  try {
    const { executionId } = await routeContext.params;
    const body = await request.json().catch(() => null);

    if (!body || typeof body.nodeIndex !== 'number' || !body.context || !body.step) {
      return NextResponse.json(
        { error: "nodeIndex, step, and context are required" },
        { status: 400, headers }
      );
    }

    const { nodeIndex, step, context } = body;

    // Verify the caller is actually allowed to drive this execution — either an
    // admin session (in-context testing from the control panel) or a valid embed
    // API key scoped to the company/target app the execution was created under.
    const execution = await getExecutionById(executionId);
    if (!execution) {
      return NextResponse.json({ error: "Execution not found" }, { status: 404, headers });
    }

    const orchestration = await getOrchestrationById(execution.orchestrationId);
    if (!orchestration) {
      return NextResponse.json({ error: "Execution not found" }, { status: 404, headers });
    }

    const session = await getCurrentAdminSession();
    if (session) {
      if (session.user.tenantId !== orchestration.companyId) {
        return NextResponse.json({ error: "Execution not found" }, { status: 404, headers });
      }
      if (step.nodeType === "code_insight" && orchestration.targetAppId) {
        try {
          await assertTargetAppScope(session, orchestration.targetAppId);
        } catch (error) {
          if (error instanceof RequestScopeError) return NextResponse.json({ error: "Execution not found" }, { status: 404, headers });
          throw error;
        }
      }
    } else {
      const triggerData = execution.triggerData as Record<string, unknown> | null;
      let apiKeyRecord;
      try {
        apiKeyRecord = await assertChatbotApiKeyAccess(request, {
          companyId: typeof triggerData?.companyId === "string" ? triggerData.companyId : undefined,
          targetAppId: typeof triggerData?.targetAppId === "string" ? triggerData.targetAppId : undefined,
        });
      } catch (error) {
        if (error instanceof ChatbotApiKeyAccessError) {
          return NextResponse.json({ error: error.message }, { status: error.statusCode, headers });
        }
        throw error;
      }

      // Always compare against the *authenticated* key's own companyId —
      // never a value from the (already server-stored, but still not the
      // authorization source of truth) triggerData.
      if (orchestration.companyId !== apiKeyRecord.companyId) {
        return NextResponse.json({ error: "Execution not found" }, { status: 404, headers });
      }
      if (step.nodeType === "code_insight" && orchestration.targetAppId !== apiKeyRecord.targetAppId) {
        return NextResponse.json({ error: "Execution not found" }, { status: 404, headers });
      }
    }

    console.log(`\n🔄 [SERVER] Execution request for: ${executionId}`);
    console.log(`   Node index: ${nodeIndex}`);
    console.log(`   Node type: ${step.nodeType}`);
    console.log(`   Context keys: ${Object.keys(context).join(', ')}`);

    let output: any = {};

    // Log this node's execution so it shows up in the triggers-monitoring dashboard
    // (previously only server-run `engine.execute()` orchestrations wrote to
    // orchestration_node_executions — client-driven executions never logged anything).
    const nodeExecution = await createNodeExecution({
      executionId,
      nodeId: step.id || `node-${nodeIndex}`,
      nodeType: step.nodeType,
      nodeLabel: step.label || step.nodeType,
      status: "running",
      input: context,
    });

    try {
      // Execute server-side node based on type
      switch (step.nodeType) {
        case 'condition':
          console.log('🔀 [SERVER] Executing condition node...');
          const conditionResult = await executeConditionNode(step.config, context);
          console.log('✅ [SERVER] Condition result:', conditionResult);
          output = conditionResult;
          break;

        case 'variable':
          console.log('📊 [SERVER] Executing variable node...');
          console.log('📊 [SERVER] Variable config:', JSON.stringify(step.config, null, 2));
          const variableResult = await executeVariableNode(step.config, context);
          console.log('✅ [SERVER] Variable result:', variableResult);
          output = variableResult;
          break;

        case 'notification':
          console.log('📧 [SERVER] Executing notification node...');
          output = await executeNotificationNode(step.config, context);
          console.log('✅ [SERVER] Notification result:', output);
          break;

        case 'api_call':
          console.log('🌐 [SERVER] Executing API call node...');
          output = await executeApiCallNode(step.config, context);
          console.log('✅ [SERVER] API call result:', output);
          break;

        case 'database':
          console.log('🗄️ [SERVER] Executing database node...');
          output = await executeDatabaseNode(step.config, context);
          console.log('✅ [SERVER] Database node result:', output);
          break;

        case 'code_insight': {
          const node = typeof step.id === "string" ? await getNodeById(step.id) : null;
          if (!node || node.orchestrationId !== execution.orchestrationId || node.nodeType !== "code_insight") {
            output = { success: false, error: "Code Insight node is unavailable for this execution." };
            break;
          }
          output = await executeCodeInsightNode(node.config as CodeInsightNodeConfig, context, {
            companyId: orchestration.companyId,
            targetAppId: orchestration.targetAppId,
          });
          break;
        }

        default:
          console.warn(`⚠️  [SERVER] Unknown node type: ${step.nodeType}`);
          output = { success: true, message: "Unknown node type" };
      }
    } catch (nodeError) {
      await updateNodeExecution(nodeExecution.id, {
        status: "failed",
        errorMessage: nodeError instanceof Error ? nodeError.message : "Unknown error",
      });
      throw nodeError;
    }

    await updateNodeExecution(nodeExecution.id, {
      status: output && output.success === false ? "failed" : "completed",
      output,
      errorMessage: output && output.success === false ? (output.error || null) : null,
    });

    return NextResponse.json({
      success: true,
      output,
    }, { headers });

  } catch (error) {
    console.error("❌ [SERVER] Execution failed:", error);
    return NextResponse.json(
      {
        error: "Server execution failed",
        message: error instanceof Error ? error.message : "Unknown error"
      },
      { status: 500, headers }
    );
  }
}
