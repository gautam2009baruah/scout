import { readFile } from "node:fs/promises";
import path from "node:path";
import { chunkCode, MAX_CHUNKS, MAX_FILES, MAX_TOTAL_BYTES, type CodeChunk } from "../../lib/codebase/files";
import { readCodeFolder } from "../../lib/codebase/source-reader";

type AgentConfig = { version: number; scoutUrl: string; jobId: string; token: string; folders: string[] };

async function main() {
  if (process.argv.includes("--help")) {
    console.log("Scout Codebase Agent\nUsage: scout-codebase-agent --config scout-agent-config.json\nReads selected folders locally and sends only code chunks to Scout. No Node.js installation is required for the packaged executable.");
    return;
  }
  const flag = process.argv.indexOf("--config");
  const configPath = flag >= 0 ? process.argv[flag + 1] : path.join(path.dirname(process.execPath), "scout-agent-config.json");
  if (!configPath) throw new Error("Provide a configuration file after --config.");
  const input: unknown = JSON.parse(await readFile(configPath, "utf8"));
  if (!input || typeof input !== "object") throw new Error("Invalid configuration file.");
  const config = input as AgentConfig;
  if (config.version !== 1 || typeof config.scoutUrl !== "string" || typeof config.jobId !== "string" ||
      typeof config.token !== "string" || !config.token || !Array.isArray(config.folders) || !config.folders.length ||
      config.folders.some((folder) => typeof folder !== "string" || !path.isAbsolute(folder))) throw new Error("Invalid configuration. Export a new configuration from Scout.");
  const url = new URL(config.scoutUrl);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Scout URL must be an HTTPS origin (HTTP is allowed only for localhost).");
  }
  async function send(payload: Record<string, unknown>) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(new URL("/api/codebase-agent", url), {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
          body: JSON.stringify({ ...payload, jobId: config.jobId }), redirect: "error", signal: AbortSignal.timeout(60000),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(typeof result.message === "string" ? result.message : `Scout rejected the request (${response.status}).`);
        return;
      } catch (error) {
        if (attempt === 2) throw error;
        console.error(`Request failed; retrying (${attempt + 1}/2).`);
        await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      }
    }
  }
  let sequence = 0;
  let fileCount = 0;
  let chunkCount = 0;
  let bytes = 0;
  let pending: CodeChunk[] = [];
  let completed = 0;
  async function flush() {
    if (!pending.length && !completed) return;
    await send({ action: "batch", batch: { sequence, chunks: pending, filesCompleted: completed } });
    sequence++;
    pending = [];
    completed = 0;
  }
  console.log(`Scanning ${config.folders.length} folder(s) for job ${config.jobId}.`);
  const names = new Set<string>();
  for (const folder of config.folders) {
    let first = true;
    for await (const file of readCodeFolder(folder)) {
      if (first) {
        if (names.has(file.sourceName.toLowerCase())) throw new Error("Selected folders must have distinct names.");
        names.add(file.sourceName.toLowerCase());
        first = false;
      }
      fileCount++;
      bytes += file.data.byteLength;
      if (fileCount > MAX_FILES || bytes > MAX_TOTAL_BYTES) throw new Error("The scan exceeds the supported file or size limit.");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(file.data);
      if (text.includes("\0")) throw new Error(`Binary file cannot be scanned: ${file.filePath}`);
      const chunks = chunkCode(file.sourceName, file.filePath, text);
      chunkCount += chunks.length;
      if (chunkCount > MAX_CHUNKS) throw new Error("The scan exceeds the supported chunk limit.");
      for (const chunk of chunks) {
        pending.push(chunk);
        if (pending.length === 32) await flush();
      }
      completed++;
      if (completed === 100) await flush();
      if (fileCount % 100 === 0) console.log(`${fileCount} files read, ${chunkCount} chunks created.`);
    }
  }
  if (!chunkCount) throw new Error("No non-empty source code was found.");
  await flush();
  await send({ action: "finish", sequence });
  console.log(`Sent ${chunkCount} chunks from ${fileCount} files. Scout's worker will now build the searchable index.`);
  console.log("You may delete the configuration file. Check scan status in Scout.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Agent failed.");
  console.error("The previous index is unchanged. For an interrupted upload, cancel the scan in Scout, generate a fresh configuration, and run again.");
  process.exitCode = 1;
});
