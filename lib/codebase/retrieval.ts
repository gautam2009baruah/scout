import { getPool } from "@/lib/db/pool";

type CodebaseChunk = {
  source_name: string;
  file_path: string;
  start_line: number;
  end_line: number;
  content: string;
};

export async function retrieveCodebaseChunks(
  companyId: string,
  targetAppId: string,
  sourceId: string,
  question: string,
  vector: string,
  provider: { provider: string; model: string; dimensions: number },
) {
  return retrieveSelectedCodebaseChunks(companyId, targetAppId, [sourceId], question, vector, provider);
}

export async function assertSelectedCodebases(companyId: string, targetAppId: string, sourceIds: string[]) {
  if (!sourceIds.length || sourceIds.some((id) => !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))) {
    throw new Error("Select at least one valid scanned codebase.");
  }
  const result = await getPool().query<{ id: string }>(
    `SELECT s.id FROM codebase_sources s
     JOIN company_target_applications app ON app.id = s.target_app_id
     WHERE app.company_id = $1 AND s.target_app_id = $2 AND app.deleted_at IS NULL
       AND s.id = ANY($3::uuid[])`,
    [companyId, targetAppId, sourceIds],
  );
  if (new Set(result.rows.map((row) => row.id)).size !== new Set(sourceIds).size) {
    throw new Error("A selected codebase is unavailable for this application. Update the node's selection.");
  }
}

export async function retrieveSelectedCodebaseChunks(
  companyId: string,
  targetAppId: string,
  sourceIds: string[],
  question: string,
  vector: string,
  provider: { provider: string; model: string; dimensions: number },
) {
  const result = await getPool().query<CodebaseChunk>(
    `SELECT c.source_name, c.file_path, c.start_line, c.end_line, c.content
     FROM codebase_chunks c JOIN codebase_indexes i USING (target_app_id)
     JOIN company_target_applications app ON app.id = c.target_app_id
     WHERE app.company_id = $1 AND c.target_app_id = $2 AND app.deleted_at IS NULL
       AND i.embedding_provider = $3 AND i.embedding_model = $4 AND i.embedding_dimension = $5
       AND c.source_id = ANY($8::uuid[])
     ORDER BY (CASE WHEN to_tsvector('simple', c.content) @@ plainto_tsquery('simple', $6) THEN 0 ELSE 1 END),
              c.embedding <=> $7::vector
     LIMIT 8`,
    [companyId, targetAppId, provider.provider, provider.model, provider.dimensions, question, vector, sourceIds]
  );
  return result.rows;
}
