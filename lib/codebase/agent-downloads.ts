import { stat } from "node:fs/promises";
import path from "node:path";

export const AGENT_FILENAMES = { "windows-x64": "scout-codebase-agent-windows-x64.exe", "linux-x64": "scout-codebase-agent-linux-x64" } as const;
export type AgentPlatform = keyof typeof AGENT_FILENAMES;
export function agentDownloadPath(platform: AgentPlatform) {
  return path.join(process.cwd(), "codebase-agent", "dist", AGENT_FILENAMES[platform]);
}
export async function availableAgentDownloads() {
  const entries = await Promise.all(Object.keys(AGENT_FILENAMES).map(async (key) => {
    const platform = key as AgentPlatform;
    try { return [platform, (await stat(agentDownloadPath(platform))).isFile()] as const; }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [platform, false] as const;
      throw error;
    }
  }));
  return Object.fromEntries(entries) as Record<AgentPlatform, boolean>;
}
