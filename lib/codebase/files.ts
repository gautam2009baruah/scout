export const MAX_FILES = 50000;
export const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_CHUNKS = 250000;
export const MAX_UPLOAD_BATCH_BYTES = 5 * 1024 * 1024;

const excludedDirectories = new Set([
  ".git", ".svn", ".hg", "node_modules", "vendor", "dist", "build", ".next",
  "coverage", "__pycache__", ".venv", "venv", "target", "bin", "obj",
]);
const extensions = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "java", "kt", "kts", "go",
  "rs", "cs", "cpp", "cc", "c", "h", "hpp", "rb", "php", "swift", "scala",
  "sql", "graphql", "gql", "html", "css", "scss", "vue", "svelte", "md",
  "yml", "yaml", "json", "xml", "sh", "ps1",
]);

export function isEligibleCodeDirectory(input: string): boolean {
  if (input.length > 4096) return false;
  const parts = input.replace(/\\/g, "/").split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  if (parts.some((part) => part.startsWith("."))) return false;
  if (parts.some((part) => excludedDirectories.has(part.toLowerCase()))) return false;
  return true;
}

export function isEligibleCodePath(input: string): boolean {
  if (!isEligibleCodeDirectory(input)) return false;
  const parts = input.replace(/\\/g, "/").split("/");
  const name = parts[parts.length - 1].toLowerCase();
  if (name.startsWith(".") || /(^|[._-])(secrets?|credentials?|private|passwords?|tokens?)([._-]|$)/.test(name)) return false;
  if (name === "package-lock.json" || name === "pnpm-lock.yaml") return false;
  if (name.endsWith(".lock") || name.endsWith(".min.js") || name.endsWith(".map")) return false;
  const extension = name.split(".").pop() || "";
  return name.includes(".") && extensions.has(extension);
}

export type CodeChunk = {
  sourceName: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
};

export function chunkCode(sourceName: string, filePath: string, content: string): CodeChunk[] {
  const chunks: CodeChunk[] = [];
  const lines = content.split("\n");
  let buffer: string[] = [];
  let size = 0;
  let start = 1;
  const flush = (end: number) => {
    if (buffer.length) {
      chunks.push({ sourceName, filePath, startLine: start, endLine: end, content: buffer.join("\n") });
      buffer = [];
      size = 0;
    }
  };
  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    if (size && size + line.length + 1 > 2400) flush(lineNumber - 1);
    if (line.length > 2400) {
      for (let offset = 0; offset < line.length; offset += 2400) {
        chunks.push({ sourceName, filePath, startLine: lineNumber, endLine: lineNumber, content: line.slice(offset, offset + 2400) });
      }
      return;
    }
    if (!buffer.length) start = lineNumber;
    buffer.push(line);
    size += line.length + 1;
  });
  flush(lines.length);
  return chunks.filter((chunk) => chunk.content.trim().length > 0);
}
