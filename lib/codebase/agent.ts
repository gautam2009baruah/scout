import { createHash, randomBytes } from "node:crypto";
import type { AdminSession } from "@/lib/admin/auth";
import { getPool } from "@/lib/db/pool";
import { createScanJob } from "./jobs";
import { normalizeScoutUrl, type ScanSettings } from "./settings";
import { parseAgentBatch } from "./agent-protocol";
import { MAX_CHUNKS, MAX_FILES, MAX_TOTAL_BYTES } from "./files";

export function tokenHash(token: string) { return createHash("sha256").update(token).digest("hex"); }

export async function createAgentConfig(session: AdminSession, targetAppId: string, settings: ScanSettings) {
  const scoutUrl = normalizeScoutUrl(settings.scoutUrl);
  const folders = settings.agentFolders;
  const sources = folders.map((folder) => folder.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || "");
  const token = randomBytes(32).toString("base64url");
  const jobId = await createScanJob(session, targetAppId, sources, [], "agent", tokenHash(token));
  return { version: 1, scoutUrl, jobId, token, folders };
}

export async function acceptAgentRequest(token: string, body: unknown) {
  if (!token || token.length > 256 || !body || typeof body !== "object") throw new Error("Invalid agent request or credential.");
  const input = body as Record<string, unknown>;
  if (typeof input.jobId !== "string" || typeof input.action !== "string") throw new Error("Invalid agent request.");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await client.query<{ local_sources: string[]; next_batch: number; uploaded_files: number; uploaded_bytes: string; incoming_chunks: number; status: string }>(
        `SELECT local_sources, next_batch, uploaded_files, uploaded_bytes, incoming_chunks, status FROM codebase_scan_jobs
         WHERE id = $1 AND method = 'agent' AND agent_token_hash = $2
           AND agent_token_expires_at > now() AND status IN ('uploading', 'queued', 'scanning', 'completed') FOR UPDATE`,
        [input.jobId, tokenHash(token)]
      );
      const job = result.rows[0];
      if (!job) throw new Error("Agent credential expired, revoked or unavailable. Generate a new scan configuration.");
      if (input.action === "finish") {
        if (input.sequence !== job.next_batch || !job.uploaded_files || !job.incoming_chunks) throw new Error("Agent upload is incomplete.");
        if (job.status === "uploading") {
          await client.query(
            "UPDATE codebase_scan_jobs SET status = 'queued', updated_at = now() WHERE id = $1", [input.jobId]
          );
        }
      } else if (input.action === "batch") {
        if (job.status !== "uploading") throw new Error("This scan no longer accepts chunks.");
        const batch = parseAgentBatch(input.batch, job.local_sources);
        const hash = tokenHash(JSON.stringify(batch));
        if (batch.sequence < job.next_batch) {
          const previous = await client.query<{ payload_hash: string }>(
            "SELECT payload_hash FROM codebase_agent_batches WHERE job_id = $1 AND sequence = $2", [input.jobId, batch.sequence]
          );
          if (previous.rows[0]?.payload_hash !== hash) throw new Error("A retried batch differs from the accepted batch.");
        } else {
          if (batch.sequence !== job.next_batch) throw new Error("Agent batches must be sent in sequence.");
          const bytes = batch.chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.content), 0);
          if (job.uploaded_files + batch.filesCompleted > MAX_FILES ||
              Number(job.uploaded_bytes) + bytes > MAX_TOTAL_BYTES || job.incoming_chunks + batch.chunks.length > MAX_CHUNKS) {
            throw new Error("Agent scan exceeds the file, chunk or size limit.");
          }
          await client.query(
            `INSERT INTO codebase_agent_chunks (job_id, source_name, file_path, start_line, end_line, content)
             SELECT $1, x."sourceName", x."filePath", x."startLine", x."endLine", x.content
             FROM jsonb_to_recordset($2::jsonb) AS x("sourceName" text, "filePath" text, "startLine" integer, "endLine" integer, content text)`,
            [input.jobId, JSON.stringify(batch.chunks)]
          );
          await client.query("INSERT INTO codebase_agent_batches (job_id, sequence, payload_hash) VALUES ($1,$2,$3)", [input.jobId, batch.sequence, hash]);
          await client.query(
            `UPDATE codebase_scan_jobs SET next_batch = next_batch + 1, uploaded_files = uploaded_files + $2,
             uploaded_bytes = uploaded_bytes + $3, incoming_chunks = incoming_chunks + $4, updated_at = now() WHERE id = $1`,
            [input.jobId, batch.filesCompleted, bytes, batch.chunks.length]
          );
        }
      } else throw new Error("Unknown agent action.");
      await client.query("COMMIT");
      return { success: true };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally { client.release(); }
}
