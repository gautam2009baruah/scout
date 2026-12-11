import { randomUUID } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { AdminSession } from "@/lib/admin/auth";
import { listGuidedWorkflowTargetApps } from "@/lib/admin/guided-workflows";
import { getPool } from "@/lib/db/pool";
import { getEmbeddingProvider } from "@/lib/embedding/providers";
import { chunkCode, isEligibleCodePath, MAX_CHUNKS, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, type CodeChunk } from "./files";

type ScanJob = {
  id: string;
  company_id: string;
  target_app_id: string;
  requested_by: string;
  initial_revision: string | null;
  local_sources: string[];
  shared_folders: string[];
  lease_token: string;
};
type SourceFile = { sourceName: string; filePath: string; data: Uint8Array };

export async function assertAppAccess(session: AdminSession, targetAppId: string) {
  const apps = await listGuidedWorkflowTargetApps(session);
  if (!apps.some((app) => app.id === targetAppId && app.companyId === session.user.tenantId)) {
    throw new Error("Selected target application is unavailable.");
  }
}

export function isWithin(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function* readSharedFolder(folder: string, companyId: string): AsyncGenerator<SourceFile> {
  let configuration: unknown;
  try {
    configuration = JSON.parse(process.env.CODEBASE_SCANNER_SHARE_ROOTS || "{}");
  } catch {
    throw new Error("CODEBASE_SCANNER_SHARE_ROOTS must map company IDs to allowed share paths.");
  }
  const roots: unknown = configuration && typeof configuration === "object" && !Array.isArray(configuration)
    ? (configuration as Record<string, unknown>)[companyId] : undefined;
  if (!Array.isArray(roots) || !roots.length || roots.some((root) => typeof root !== "string" || !path.isAbsolute(root))) {
    throw new Error("Configure CODEBASE_SCANNER_SHARE_ROOTS with absolute allowed share paths for this company.");
  }
  if (!path.isAbsolute(folder)) throw new Error("Network folder paths must be absolute paths on the Scout server.");
  const allowedRoots = await Promise.all(roots.map((root: string) => realpath(root)));
  const resolved = await realpath(folder);
  if (!allowedRoots.some((root) => isWithin(root, resolved))) throw new Error("Network folder is outside the configured allowed share roots.");
  if (!(await stat(resolved)).isDirectory()) throw new Error("The selected network path is not a folder.");
  const sourceName = path.basename(resolved) || resolved;
  let directories = 0;
  let found = false;
  async function* visit(directory: string, relative: string): AsyncGenerator<SourceFile> {
    directories++;
    if (directories > 100000 || relative.split("/").length > 50) throw new Error("Network folder exceeds the directory traversal limit.");
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (isEligibleCodePath(`${childRelative}/placeholder.ts`)) yield* visit(child, childRelative);
      } else if (entry.isFile() && isEligibleCodePath(childRelative)) {
        const info = await stat(child);
        if (info.size > MAX_FILE_BYTES) throw new Error(`File exceeds ${MAX_FILE_BYTES} bytes: ${sourceName}/${childRelative}`);
        found = true;
        yield { sourceName, filePath: childRelative, data: await readFile(child) };
      }
    }
  }
  yield* visit(resolved, "");
  if (!found) throw new Error(`No supported files found in ${sourceName}.`);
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
         RETURNING id, company_id, target_app_id, requested_by, initial_revision, local_sources, shared_folders, lease_token`,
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
  const provider = await getEmbeddingProvider(job.company_id, job.target_app_id, undefined, { strict: true });
  let fileCount = 0;
  let byteCount = 0;
  let chunkCount = 0;
  const sources = [...job.local_sources];
  const sourceNames = new Set(sources.map((source) => source.toLowerCase()));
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
  for (const folder of job.shared_folders) {
    let folderName = "";
    for await (const file of readSharedFolder(folder, job.company_id)) {
      if (!folderName) {
        folderName = file.sourceName;
        if (sourceNames.has(folderName.toLowerCase())) throw new Error("Selected folders must have distinct names.");
        sourceNames.add(folderName.toLowerCase());
        sources.push(folderName);
      }
      await processFile(file);
    }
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
      const current = await client.query<{ revision: string }>(
        "SELECT revision FROM codebase_indexes WHERE company_id = $1 AND target_app_id = $2", [job.company_id, job.target_app_id]
      );
      if ((current.rows[0]?.revision ?? null) !== job.initial_revision) throw new Error("The index changed during the scan. Start a new scan.");
      await client.query("DELETE FROM codebase_indexes WHERE company_id = $1 AND target_app_id = $2", [job.company_id, job.target_app_id]);
      await client.query(
        `INSERT INTO codebase_indexes (company_id, target_app_id, source_names, file_count, chunk_count, embedding_provider, embedding_model, embedding_dimension, scanned_by)
         VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9)`,
        [job.company_id, job.target_app_id, JSON.stringify(sources), fileCount, chunkCount, provider.provider, provider.model, provider.dimensions, job.requested_by]
      );
      await client.query(
        `INSERT INTO codebase_chunks (company_id, target_app_id, source_name, file_path, start_line, end_line, content, embedding)
         SELECT $2, $3, source_name, file_path, start_line, end_line, content, embedding FROM codebase_scan_chunks WHERE job_id = $1`,
        [job.id, job.company_id, job.target_app_id]
      );
      await client.query("DELETE FROM codebase_scan_files WHERE job_id = $1", [job.id]);
      await client.query("DELETE FROM codebase_scan_chunks WHERE job_id = $1", [job.id]);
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
