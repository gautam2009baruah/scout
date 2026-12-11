import { NextResponse } from "next/server";
import { getCurrentAdminSession } from "@/lib/admin/session";
import { hasModuleAccess, MODULE_KEYS } from "@/lib/admin/permissions";
import { getPool } from "@/lib/db/pool";
import { assertAppAccess } from "@/lib/codebase/scanner";
import { cancelScanJob, createScanJob, queueScanJob } from "@/lib/codebase/jobs";
import { approvedShareRoots, getScanSettings, parseScanSettings, saveScanSettings } from "@/lib/codebase/settings";
import { createAgentConfig } from "@/lib/codebase/agent";
import { availableAgentDownloads } from "@/lib/codebase/agent-downloads";

export const runtime = "nodejs";

async function authorize() {
  const session = await getCurrentAdminSession();
  if (!session) return { error: NextResponse.json({ message: "Authentication required." }, { status: 401 }) };
  if (!hasModuleAccess(session, MODULE_KEYS.codebaseScanner)) {
    return { error: NextResponse.json({ message: "You do not have permission to use Codebase Scanner." }, { status: 403 }) };
  }
  return { session };
}

export async function GET(request: Request) {
  const auth = await authorize();
  if (!auth.session) return auth.error;
  const targetAppId = new URL(request.url).searchParams.get("targetAppId") || "";
  try {
    await assertAppAccess(auth.session, targetAppId);
    const [indexes, jobs, settings, agentDownloads] = await Promise.all([
      getPool().query(
        `SELECT i.source_names AS "sources", i.file_count AS "fileCount", i.chunk_count AS "chunkCount",
                i.embedding_provider AS "embeddingProvider", i.embedding_model AS "embeddingModel", i.scanned_at AS "scannedAt",
                (
                  SELECT jsonb_agg(jsonb_build_object(
                    'name', source.name,
                    'fileCount', COALESCE(counts.file_count, 0),
                    'chunkCount', COALESCE(counts.chunk_count, 0),
                    'scannedAt', i.scanned_at
                  ) ORDER BY source.position)
                  FROM jsonb_array_elements_text(i.source_names) WITH ORDINALITY AS source(name, position)
                  LEFT JOIN (
                    SELECT source_name, COUNT(DISTINCT file_path)::integer AS file_count, COUNT(*)::integer AS chunk_count
                    FROM codebase_chunks WHERE target_app_id = $2
                    GROUP BY source_name
                  ) counts ON counts.source_name = source.name
                ) AS folders
         FROM codebase_indexes i JOIN company_target_applications app ON app.id = i.target_app_id
         WHERE app.company_id = $1 AND i.target_app_id = $2 AND app.deleted_at IS NULL`,
        [auth.session.user.tenantId, targetAppId]
      ),
      getPool().query(
        `SELECT j.id, j.status, j.method, j.uploaded_files AS "uploadedFiles", j.processed_files AS "processedFiles",
                j.chunk_count AS "chunkCount", j.error_message AS "errorMessage", j.updated_at AS "updatedAt"
         FROM codebase_scan_jobs j JOIN company_target_applications app ON app.id = j.target_app_id
         WHERE app.company_id = $1 AND j.target_app_id = $2 AND app.deleted_at IS NULL
         ORDER BY j.created_at DESC LIMIT 1`,
        [auth.session.user.tenantId, targetAppId]
      ),
      getScanSettings(auth.session.user.tenantId, targetAppId),
      availableAgentDownloads(),
    ]);
    return NextResponse.json({
      index: indexes.rows[0] || null, job: jobs.rows[0] || null, settings, agentDownloads,
      approvedRoots: approvedShareRoots(auth.session.user.tenantId),
      canConfigureDirect: auth.session.user.isAdminRole,
    });
  } catch (error) {
    console.error("Unable to load codebase index:", error);
    return NextResponse.json({ message: error instanceof Error ? error.message : "Unable to load codebase index." }, { status: 400 });
  }
}

export async function POST(request: Request) {
  const auth = await authorize();
  if (!auth.session) return auth.error;
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || !("action" in body) || !("targetAppId" in body) ||
        typeof body.action !== "string" || typeof body.targetAppId !== "string") {
      throw new Error("Invalid scan request.");
    }
    await assertAppAccess(auth.session, body.targetAppId);
    if (body.action === "settings") {
      if (!("settings" in body)) throw new Error("Scanner settings are required.");
      const settings = parseScanSettings(body.settings);
      const previous = await getScanSettings(auth.session.user.tenantId, body.targetAppId);
      if (!auth.session.user.isAdminRole && JSON.stringify(settings.directFolders) !== JSON.stringify(previous.directFolders)) {
        return NextResponse.json({ message: "A company administrator must configure direct folder access." }, { status: 403 });
      }
      await saveScanSettings(auth.session, body.targetAppId, settings);
      return NextResponse.json({ settings });
    }
    if (body.action === "agent-config") {
      const settings = await getScanSettings(auth.session.user.tenantId, body.targetAppId);
      if (settings.method !== "agent") throw new Error("Save the local-agent settings first.");
      return NextResponse.json(await createAgentConfig(auth.session, body.targetAppId, settings), {
        headers: { "Cache-Control": "no-store", "Content-Disposition": 'attachment; filename="scout-agent-config.json"' },
      });
    }
    if (body.action === "create") {
      if (!("localSources" in body) || !Array.isArray(body.localSources) || body.localSources.some((value) => typeof value !== "string") ||
          !("sharedFolders" in body) || !Array.isArray(body.sharedFolders) || body.sharedFolders.some((value) => typeof value !== "string")) {
        throw new Error("Invalid folder selection.");
      }
      const settings = await getScanSettings(auth.session.user.tenantId, body.targetAppId);
      if (settings.method === "agent") throw new Error("Use a downloaded configuration to run the local agent.");
      const directFolders = settings.method === "direct" ? settings.directFolders : [];
      const jobId = await createScanJob(auth.session, body.targetAppId, settings.method === "upload" ? body.localSources : [], directFolders, settings.method);
      return NextResponse.json({ jobId }, { status: 201 });
    }
    if (!("jobId" in body) || typeof body.jobId !== "string") throw new Error("A scan job is required.");
    if (body.action === "queue") await queueScanJob(auth.session, body.jobId, body.targetAppId);
    else if (body.action === "cancel") await cancelScanJob(auth.session, body.jobId, body.targetAppId);
    else throw new Error("Unknown scan action.");
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Codebase scan request failed:", error);
    return NextResponse.json({ message: error instanceof Error ? error.message : "Codebase scan request failed." }, { status: 400 });
  }
}
