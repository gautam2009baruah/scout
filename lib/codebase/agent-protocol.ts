import { isEligibleCodePath, type CodeChunk } from "./files";

export type AgentBatch = { sequence: number; chunks: CodeChunk[]; filesCompleted: number };
export function parseAgentBatch(input: unknown, sources: string[]): AgentBatch {
  if (!input || typeof input !== "object") throw new Error("Invalid agent batch.");
  const data = input as Record<string, unknown>;
  if (!Number.isSafeInteger(data.sequence) || Number(data.sequence) < 0 ||
      !Number.isSafeInteger(data.filesCompleted) || Number(data.filesCompleted) < 0 || Number(data.filesCompleted) > 100 ||
      !Array.isArray(data.chunks) || data.chunks.length > 32 || (!data.chunks.length && !data.filesCompleted)) {
    throw new Error("Invalid agent batch sequence, file count or chunk count.");
  }
  const chunks = data.chunks.map((value: unknown) => {
    if (!value || typeof value !== "object") throw new Error("Invalid code chunk.");
    const chunk = value as Record<string, unknown>;
    if (typeof chunk.sourceName !== "string" || !sources.includes(chunk.sourceName) ||
        typeof chunk.filePath !== "string" || !isEligibleCodePath(chunk.filePath) ||
        !Number.isSafeInteger(chunk.startLine) || !Number.isSafeInteger(chunk.endLine) ||
        Number(chunk.startLine) < 1 || Number(chunk.endLine) < Number(chunk.startLine) ||
        typeof chunk.content !== "string" || !chunk.content.trim() || chunk.content.length > 2400 || chunk.content.includes("\0")) {
      throw new Error("Invalid code chunk source, path, lines or content.");
    }
    return { sourceName: chunk.sourceName, filePath: chunk.filePath, startLine: Number(chunk.startLine), endLine: Number(chunk.endLine), content: chunk.content };
  });
  return { sequence: Number(data.sequence), filesCompleted: Number(data.filesCompleted), chunks };
}
