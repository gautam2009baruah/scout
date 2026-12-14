import { randomUUID } from "node:crypto";
import type { AdminSession } from "@/lib/admin/auth";
import { listGuidedWorkflowTargetApps } from "@/lib/admin/guided-workflows";
import { getPool } from "@/lib/db/pool";
import { getEmbeddingProvider } from "@/lib/embedding/providers";
import { chunkCode, MAX_CHUNKS, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, type CodeChunk } from "./files";
import { readCodeFolder } from "./source-reader";
import { validateDirectFolders } from "./settings";
export { isWithin } from "./settings";

type ScanJob = {
  id: string;
  company_id: string;
  target_app_id: string;
  requested_by: string;
  initial_revision: string | null;
  local_sources: string[];
  shared_folders: string[];
  lease_token: string;
  method: string;
  uploaded_files: number;
  source_label: string | null;
  folder_name: string | null;
};
type SourceFile = { sourceName: string; filePath: string; data: Uint8Array };

export async function assertAppAccess(session: AdminSession, targetAppId: string) {
  const apps = await listGuidedWorkflowTargetApps(session);
  if (!apps.some((app) => app.id === targetAppId && app.companyId === session.user.tenantId)) {
    throw new Error("Selected target application is unavailable.");
  }
}

async function* readSharedFolder(folder: string, companyId: string): AsyncGenerator<SourceFile> {
  await validateDirectFolders(companyId, [folder]);
  yield* readCodeFolder(folder);
}

export function validateVector(vector: number[] | undefined, dimensions: number) {
  if (!Number.isInteger(dimensions) || dimensions <= 0 || !Array.isArray(vector) || vector.length !== dimensions ||
      vector.some((value) => !Number.isFinite(value)) || vector.every((value) => value === 0)) {
    throw new Error("Embedding provider returned an invalid vector or unexpected dimension.");
  }
  return `[${vector.join(",")}]`;
}

export async function claimScanJob(): Promise<ScanJob | null> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await client.query<ScanJob>(
        `UPDATE codebase_scan_jobs SET status = 'scanning', lease_token = $1, updated_at = now(),
           processed_files = 0, chunk_count = 0, error_message = NULL
         WHERE id = (
           SELECT id FROM codebase_scan_jobs
           WHERE status = 'queued' OR (status = 'scanning' AND updated_at < now() - interval '30 minutes')
           ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
         )
         RETURNING id, (SELECT company_id FROM company_target_applications WHERE id = codebase_scan_jobs.target_app_id) AS company_id,
                   target_app_id, requested_by, initial_revision, local_sources, shared_folders, lease_token, method, uploaded_files,
                   source_label, folder_name`,
        [randomUUID()]
      );
      const job = result.rows[0];
      if (job) await client.query("DELETE FROM codebase_scan_chunks WHERE job_id = $1", [job.id]);
      await client.query("COMMIT");
      return job || null;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
}

async function stageBatch(job: ScanJob, rows: Array<{ sourceName: string; filePath: string; startLine: number; endLine: number; content: string; embedding: string }>) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    try {
      const lease = await client.query(
        `UPDATE codebase_scan_jobs SET chunk_count = chunk_count + $3, updated_at = now()
         WHERE id = $1 AND lease_token = $2 AND status = 'scanning' RETURNING id`,
        [job.id, job.lease_token, rows.length]
      );
      if (!lease.rowCount) throw new Error("Scan was cancelled or its worker lease expired.");
      await client.query(
        `INSERT INTO codebase_scan_chunks (job_id, source_name, file_path, start_line, end_line, content, embedding)
         SELECT $1, x."sourceName", x."filePath", x."startLine", x."endLine", x.content, x.embedding::vector
         FROM jsonb_to_recordset($2::jsonb) AS x("sourceName" text, "filePath" text, "startLine" integer, "endLine" integer, content text, embedding text)`,
        [job.id, JSON.stringify(rows)]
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

async function markFileProcessed(job: ScanJob) {
  const result = await getPool().query(
    `UPDATE codebase_scan_jobs SET processed_files = processed_files + 1, updated_at = now()
     WHERE id = $1 AND lease_token = $2 AND status = 'scanning'`,
    [job.id, job.lease_token]
  );
  if (!result.rowCount) throw new Error("Scan was cancelled or its worker lease expired.");
}

export async function processScanJob(job: ScanJob) {
  if (!job.source_label || !job.folder_name) {
    throw new Error("This scan method is not available for per-codebase indexing.");
  }
  const provider = await getEmbeddingProvider(job.company_id, job.target_app_id, undefined, { strict: true });
  let fileCount = 0;
  let byteCount = 0;
  let chunkCount = 0;
  let pending: CodeChunk[] = [];
  async function flushChunks() {
    if (!pending.length) return;
    const batch = pending;
    const result = await provider.embed_batch(batch.map((chunk) => `${chunk.filePath}\n${chunk.content}`));
    if (!Array.isArray(result) || result.length !== batch.length) throw new Error("Embedding provider returned an incomplete batch.");
    await stageBatch(job, batch.map((chunk, index) => ({ ...chunk, embedding: validateVector(result[index], provider.dimensions) })));
    pending = [];
  }
  async function processFile(file: SourceFile) {
    fileCount++;
    byteCount += file.data.byteLength;
    if (fileCount > MAX_FILES || byteCount > MAX_TOTAL_BYTES) throw new Error("The scan exceeds the file or total size limit.");
    if (file.data.byteLength > MAX_FILE_BYTES) throw new Error(`File exceeds the per-file limit: ${file.sourceName}/${file.filePath}`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(file.data);
    } catch {
      throw new Error(`File is not valid UTF-8: ${file.sourceName}/${file.filePath}`);
    }
    if (text.includes("\0")) throw new Error(`Binary file cannot be scanned: ${file.sourceName}/${file.filePath}`);
    const chunks = chunkCode(file.sourceName, file.filePath, text);
    chunkCount += chunks.length;
    if (chunkCount > MAX_CHUNKS) throw new Error(`The scan exceeds ${MAX_CHUNKS} code chunks.`);
    for (const chunk of chunks) {
      pending.push(chunk);
      if (pending.length === 16) await flushChunks();
    }
    await markFileProcessed(job);
  }
  let afterId = "0";
  if (job.method === "agent") {
    fileCount = job.uploaded_files;
    while (true) {
      const result = await getPool().query<CodeChunk & { id: string }>(
        `SELECT id, source_name AS "sourceName", file_path AS "filePath", start_line AS "startLine", end_line AS "endLine", content
         FROM codebase_agent_chunks WHERE job_id = $1 AND id > $2::bigint ORDER BY id LIMIT 100`, [job.id, afterId]
      );
      if (!result.rows.length) break;
      for (const row of result.rows) {
        pending.push(row);
        chunkCount++;
        if (chunkCount > MAX_CHUNKS) throw new Error("Agent scan exceeds the chunk limit.");
        if (pending.length === 16) await flushChunks();
      }
      afterId = result.rows[result.rows.length - 1].id;
    }
    await getPool().query("UPDATE codebase_scan_jobs SET processed_files = $3 WHERE id = $1 AND lease_token = $2", [job.id, job.lease_token, fileCount]);
  }
  afterId = "0";
  while (true) {
    const result = await getPool().query<{ id: string; source_name: string; file_path: string; content: Buffer }>(
      `SELECT id, source_name, file_path, content FROM codebase_scan_files
       WHERE job_id = $1 AND id > $2::bigint ORDER BY id LIMIT 1`, [job.id, afterId]
    );
    if (!result.rows.length) break;
    const file = result.rows[0];
    afterId = file.id;
    await processFile({ sourceName: file.source_name, filePath: file.file_path, data: file.content });
  }
  if (job.method === "direct") {
    if (job.local_sources.length || job.shared_folders.length !== 1 || job.shared_folders[0] !== job.folder_name) {
      throw new Error("A direct scan must identify one worker-accessible folder.");
    }
    for await (const file of readSharedFolder(job.shared_folders[0], job.company_id)) {
      await processFile({ ...file, sourceName: job.source_label });
    }
  } else if (job.shared_folders.length) {
    throw new Error("Unexpected direct folders in this scan.");
  }
  if (!chunkCount) throw new Error("No non-empty supported source code was found.");
  await flushChunks();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL statement_timeout = '30min'");
      const lease = await client.query(
        "SELECT id FROM codebase_scan_jobs WHERE id = $1 AND lease_token = $2 AND status = 'scanning' FOR UPDATE",
        [job.id, job.lease_token]
      );
      if (!lease.rowCount) throw new Error("Scan was cancelled or its worker lease expired.");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${job.company_id}:${job.target_app_id}`]);
      const current = await client.query<{ revision: string; embedding_provider: string; embedding_model: string; embedding_dimension: number }>(
        `SELECT revision, embedding_provider, embedding_model, embedding_dimension
         FROM codebase_indexes WHERE target_app_id = $1`, [job.target_app_id]
      );
      if ((current.rows[0]?.revision ?? null) !== job.initial_revision) throw new Error("The index changed during the scan. Start a new scan.");
      const existing = current.rows[0];
      const namedSource = await client.query<{ method: string; folder_name: string }>(
        "SELECT method, folder_name FROM codebase_sources WHERE target_app_id = $1 AND lower(name) = lower($2)",
        [job.target_app_id, job.source_label]
      );
      const previousSource = namedSource.rows[0];
      const sameDirectFolder = previousSource && (process.platform === "win32"
        ? previousSource.folder_name.toLowerCase() === job.folder_name.toLowerCase()
        : previousSource.folder_name === job.folder_name);
      if (previousSource && (previousSource.method !== job.method || (job.method === "direct" && !sameDirectFolder))) {
        throw new Error("This codebase name belongs to another folder or scan method. Choose a unique name.");
      }
      if (existing && (existing.embedding_provider !== provider.provider || existing.embedding_model !== provider.model ||
          existing.embedding_dimension !== provider.dimensions)) {
        const otherSources = await client.query(
          "SELECT id FROM codebase_sources WHERE target_app_id = $1 AND lower(name) <> lower($2) LIMIT 1",
          [job.target_app_id, job.source_label]
        );
        if (otherSources.rowCount) throw new Error("The embedding configuration changed. Delete the other indexed codebases before scanning with the new configuration.");
      }
      const source = await client.query<{ id: string }>(
        `INSERT INTO codebase_sources (target_app_id, name, folder_name, file_count, chunk_count, method)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (target_app_id, lower(name)) DO UPDATE SET name = EXCLUDED.name, folder_name = EXCLUDED.folder_name,
           file_count = EXCLUDED.file_count, chunk_count = EXCLUDED.chunk_count, method = EXCLUDED.method, scanned_at = now()
         RETURNING id`,
        [job.target_app_id, job.source_label, job.folder_name, fileCount, chunkCount, job.method]
      );
      await client.query("DELETE FROM codebase_chunks WHERE target_app_id = $1 AND source_id = $2", [job.target_app_id, source.rows[0].id]);
      await client.query(
        `INSERT INTO codebase_indexes (target_app_id, source_names, file_count, chunk_count, embedding_provider, embedding_model, embedding_dimension, scanned_by)
         SELECT $1, jsonb_agg(name ORDER BY name), SUM(file_count)::integer, SUM(chunk_count)::integer, $2, $3, $4, $5
         FROM codebase_sources WHERE target_app_id = $1
         ON CONFLICT (target_app_id) DO UPDATE SET revision = gen_random_uuid(), source_names = EXCLUDED.source_names,
           file_count = EXCLUDED.file_count, chunk_count = EXCLUDED.chunk_count, embedding_provider = EXCLUDED.embedding_provider,
           embedding_model = EXCLUDED.embedding_model, embedding_dimension = EXCLUDED.embedding_dimension,
           scanned_by = EXCLUDED.scanned_by, scanned_at = now()`,
        [job.target_app_id, provider.provider, provider.model, provider.dimensions, job.requested_by]
      );
      await client.query(
        `INSERT INTO codebase_chunks (target_app_id, source_id, source_name, file_path, start_line, end_line, content, embedding)
         SELECT $2, $3, source_name, file_path, start_line, end_line, content, embedding FROM codebase_scan_chunks WHERE job_id = $1`,
        [job.id, job.target_app_id, source.rows[0].id]
      );
      await client.query("DELETE FROM codebase_scan_files WHERE job_id = $1", [job.id]);
      await client.query("DELETE FROM codebase_scan_chunks WHERE job_id = $1", [job.id]);
      await client.query("DELETE FROM codebase_agent_chunks WHERE job_id = $1", [job.id]);
      await client.query("DELETE FROM codebase_agent_batches WHERE job_id = $1", [job.id]);
      await client.query("UPDATE codebase_scan_jobs SET status = 'completed', lease_token = NULL, updated_at = now(), completed_at = now() WHERE id = $1", [job.id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
}

export async function failScanJob(job: ScanJob, error: unknown) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await client.query(
        `UPDATE codebase_scan_jobs SET status = 'failed', error_message = $3, lease_token = NULL, updated_at = now(), completed_at = now()
         WHERE id = $1 AND lease_token = $2 AND status = 'scanning' RETURNING id`,
        [job.id, job.lease_token, error instanceof Error ? error.message.slice(0, 1000) : "Scan failed."]
      );
      if (result.rowCount) {
        await client.query("DELETE FROM codebase_scan_files WHERE job_id = $1", [job.id]);
        await client.query("DELETE FROM codebase_scan_chunks WHERE job_id = $1", [job.id]);
        await client.query("DELETE FROM codebase_agent_chunks WHERE job_id = $1", [job.id]);
        await client.query("DELETE FROM codebase_agent_batches WHERE job_id = $1", [job.id]);
      }
      await client.query("COMMIT");
    } catch (failure) {
      await client.query("ROLLBACK");
      throw failure;
    }
  } finally {
    client.release();
  }
}
