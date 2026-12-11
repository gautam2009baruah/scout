import { getPool } from "@/lib/db/pool";
import type { AdminSession } from "@/lib/admin/auth";
import { assertAppAccess } from "./scanner";
import { isEligibleCodePath, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from "./files";
import { validateDirectFolders, type ScanMethod } from "./settings";

type Upload = { sourceName: string; filePath: string; data: Uint8Array };

function validSourceName(name: string) {
  return name.length > 0 && name.length <= 255 && !/[/\\\0]/.test(name) && name !== "." && name !== "..";
}

export async function createScanJob(session: AdminSession, targetAppId: string, localSources: string[], sharedFolders: string[], method: ScanMethod = "upload", agentCredentialHash?: string) {
  await assertAppAccess(session, targetAppId);
  if ((!localSources.length && !sharedFolders.length) || localSources.length + sharedFolders.length > 100 ||
      localSources.some((name) => !validSourceName(name)) ||
      new Set(localSources.map((name) => name.toLowerCase())).size !== localSources.length ||
      sharedFolders.some((folder) => !folder.trim() || folder.length > 4096)) {
    throw new Error("Select up to 100 distinct folders with valid names.");
  }
  if (method === "direct") {
    if (localSources.length || !sharedFolders.length) throw new Error("Direct scans require worker-accessible folders only.");
    await validateDirectFolders(session.user.tenantId, sharedFolders);
  } else if (sharedFolders.length) {
    throw new Error("Choose one scanning method per scan.");
  }
  if (method === "agent" && !agentCredentialHash) throw new Error("An agent scan requires a scoped credential.");
  const result = await getPool().query<{ id: string }>(
    `INSERT INTO codebase_scan_jobs (target_app_id, requested_by, status, initial_revision, local_sources, shared_folders, method, agent_token_hash, agent_token_expires_at)
     SELECT $2, $3, 'uploading',
       (SELECT revision FROM codebase_indexes WHERE target_app_id = $2), $4::jsonb, $5::jsonb, $6, $7,
       CASE WHEN $7::text IS NOT NULL THEN now() + interval '24 hours' ELSE NULL END
     FROM company_target_applications app WHERE app.id = $2 AND app.company_id = $1 AND app.deleted_at IS NULL
     ON CONFLICT (target_app_id) WHERE status IN ('uploading', 'queued', 'scanning') DO NOTHING
     RETURNING id`,
    [session.user.tenantId, targetAppId, session.user.id, JSON.stringify(localSources), JSON.stringify(sharedFolders), method, agentCredentialHash ?? null]
  );
  if (!result.rows.length) throw new Error("Another scan is already active for this application.");
  return result.rows[0].id;
}

export async function uploadScanFiles(session: AdminSession, jobId: string, targetAppId: string, uploads: Upload[]) {
  if (!uploads.length || uploads.length > 200) throw new Error("Upload between 1 and 200 files per batch.");
  await assertAppAccess(session, targetAppId);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await client.query<{ target_app_id: string; local_sources: string[]; uploaded_files: number; uploaded_bytes: string }>(
        `SELECT j.target_app_id, j.local_sources, j.uploaded_files, j.uploaded_bytes FROM codebase_scan_jobs j
         JOIN company_target_applications app ON app.id = j.target_app_id
         WHERE j.id = $1 AND app.company_id = $2 AND j.requested_by = $3 AND j.target_app_id = $4
           AND app.deleted_at IS NULL AND j.status = 'uploading' AND j.method = 'upload' FOR UPDATE OF j`,
        [jobId, session.user.tenantId, session.user.id, targetAppId]
      );
      const job = result.rows[0];
      if (!job) throw new Error("Upload job is unavailable or no longer accepts files.");
      let bytes = 0;
      for (const upload of uploads) {
        if (!job.local_sources.includes(upload.sourceName) || !isEligibleCodePath(upload.filePath) || upload.data.byteLength > MAX_FILE_BYTES) {
          throw new Error("Upload contains an unsupported file or exceeds the per-file limit.");
        }
        bytes += upload.data.byteLength;
      }
      if (job.uploaded_files + uploads.length > MAX_FILES || Number(job.uploaded_bytes) + bytes > MAX_TOTAL_BYTES) {
        throw new Error("Selected files exceed the scan file or total size limit.");
      }
      for (const upload of uploads) {
        await client.query(
          "INSERT INTO codebase_scan_files (job_id, source_name, file_path, content) VALUES ($1, $2, $3, $4)",
          [jobId, upload.sourceName, upload.filePath, Buffer.from(upload.data)]
        );
      }
      await client.query(
        "UPDATE codebase_scan_jobs SET uploaded_files = uploaded_files + $2, uploaded_bytes = uploaded_bytes + $3, updated_at = now() WHERE id = $1",
        [jobId, uploads.length, bytes]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
}

export async function queueScanJob(session: AdminSession, jobId: string, targetAppId: string) {
  await assertAppAccess(session, targetAppId);
  const result = await getPool().query(
    `UPDATE codebase_scan_jobs j SET status = 'queued', updated_at = now()
     WHERE j.id = $1 AND j.target_app_id = $3 AND j.requested_by = $4 AND j.status = 'uploading' AND j.method <> 'agent'
       AND EXISTS (SELECT 1 FROM company_target_applications app WHERE app.id = j.target_app_id AND app.company_id = $2 AND app.deleted_at IS NULL)
       AND (j.uploaded_files > 0 OR jsonb_array_length(j.shared_folders) > 0)
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(j.local_sources) AS source(name)
         WHERE NOT EXISTS (SELECT 1 FROM codebase_scan_files f WHERE f.job_id = j.id AND f.source_name = source.name)
       )
     RETURNING id`,
    [jobId, session.user.tenantId, targetAppId, session.user.id]
  );
  if (!result.rowCount) throw new Error("Upload is incomplete, unavailable, or already queued.");
}

export async function cancelScanJob(session: AdminSession, jobId: string, targetAppId: string) {
  await assertAppAccess(session, targetAppId);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await client.query(
        `UPDATE codebase_scan_jobs j SET status = 'cancelled', completed_at = now(), updated_at = now(), lease_token = NULL, agent_token_hash = NULL
         WHERE j.id = $1 AND j.target_app_id = $3 AND j.status IN ('uploading', 'queued', 'scanning')
           AND EXISTS (SELECT 1 FROM company_target_applications app WHERE app.id = j.target_app_id AND app.company_id = $2 AND app.deleted_at IS NULL)
         RETURNING j.id`,
        [jobId, session.user.tenantId, targetAppId]
      );
      if (!result.rowCount) throw new Error("The scan is no longer active.");
      await client.query("DELETE FROM codebase_scan_files WHERE job_id = $1", [jobId]);
      await client.query("DELETE FROM codebase_scan_chunks WHERE job_id = $1", [jobId]);
      await client.query("DELETE FROM codebase_agent_chunks WHERE job_id = $1", [jobId]);
      await client.query("DELETE FROM codebase_agent_batches WHERE job_id = $1", [jobId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
}
