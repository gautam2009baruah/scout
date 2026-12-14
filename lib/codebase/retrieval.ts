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
  const result = await getPool().query<CodebaseChunk>(
    `SELECT c.source_name, c.file_path, c.start_line, c.end_line, c.content
     FROM codebase_chunks c JOIN codebase_indexes i USING (target_app_id)
     JOIN company_target_applications app ON app.id = c.target_app_id
     WHERE app.company_id = $1 AND c.target_app_id = $2 AND app.deleted_at IS NULL
       AND i.embedding_provider = $3 AND i.embedding_model = $4 AND i.embedding_dimension = $5
       AND c.source_id = $8
     ORDER BY (CASE WHEN to_tsvector('simple', c.content) @@ plainto_tsquery('simple', $6) THEN 0 ELSE 1 END),
              c.embedding <=> $7::vector
     LIMIT 8`,
    [companyId, targetAppId, provider.provider, provider.model, provider.dimensions, question, vector, sourceId]
  );
  return result.rows;
}
