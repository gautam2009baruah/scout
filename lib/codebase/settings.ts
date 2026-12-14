import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { getPool } from "@/lib/db/pool";
import type { AdminSession } from "@/lib/admin/auth";

export type ScanMethod = "direct" | "agent" | "upload";
export type ScanSettings = { method: ScanMethod; directFolders: string[]; agentFolders: string[]; scoutUrl: string };
export const DEFAULT_SCAN_SETTINGS: ScanSettings = { method: "direct", directFolders: [], agentFolders: [], scoutUrl: "" };

export function isWithin(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function approvedShareRoots(companyId: string): string[] {
  const config: unknown = JSON.parse(process.env.CODEBASE_SCANNER_SHARE_ROOTS || "{}");
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Server share roots must map company IDs to folder arrays.");
  const roots: unknown = (config as Record<string, unknown>)[companyId] ?? [];
  if (!Array.isArray(roots) || roots.some((root) => typeof root !== "string" || !path.isAbsolute(root))) {
    throw new Error("Server-approved roots must be absolute paths on the worker machine.");
  }
  return roots;
}

export async function validateDirectFolders(companyId: string, folders: string[]) {
  const roots = await Promise.all(approvedShareRoots(companyId).map((root) => realpath(root)));
  if (!roots.length && folders.length) throw new Error("Ask the server administrator to configure approved share roots for this company first.");
  const resolvedFolders: string[] = [];
  for (const folder of folders) {
    if (!path.isAbsolute(folder)) throw new Error("Direct folder paths must be absolute paths on the Scout worker machine.");
    const resolved = await realpath(folder);
    if (!roots.some((root) => isWithin(root, resolved))) throw new Error("A direct folder is outside the server-approved roots.");
    if (!(await stat(resolved)).isDirectory()) throw new Error("Each direct path must identify a readable folder.");
    resolvedFolders.push(resolved);
  }
  return resolvedFolders;
}

export function normalizeScoutUrl(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Use an HTTPS Scout origin without a path, query or credentials (HTTP is allowed only for localhost).");
  }
  return url.origin;
}

export function parseScanSettings(input: unknown): ScanSettings {
  if (!input || typeof input !== "object") throw new Error("Scanner settings are required.");
  const data = input as Record<string, unknown>;
  if (data.method !== "direct" && data.method !== "agent" && data.method !== "upload") throw new Error("Select a valid scanning method.");
  function folders(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 100 || value.some((folder) => typeof folder !== "string" || !folder.trim() || folder.length > 4096)) {
      throw new Error("Provide up to 100 valid folder paths.");
    }
    return [...new Set(value.map((folder: string) => folder.trim()))];
  }
  if (typeof data.scoutUrl !== "string") throw new Error("Scout URL must be text.");
  const agentFolders = folders(data.agentFolders);
  if (agentFolders.some((folder) => !path.win32.isAbsolute(folder) && !path.posix.isAbsolute(folder))) {
    throw new Error("Agent folder paths must be absolute Windows or Linux paths.");
  }
  return {
    method: data.method, directFolders: folders(data.directFolders), agentFolders,
    scoutUrl: data.scoutUrl.trim() ? normalizeScoutUrl(data.scoutUrl.trim()) : "",
  };
}

export async function getScanSettings(companyId: string, targetAppId: string): Promise<ScanSettings> {
  const result = await getPool().query<ScanSettings>(
    `SELECT s.method, s.direct_folders AS "directFolders", s.agent_folders AS "agentFolders", s.scout_url AS "scoutUrl"
     FROM codebase_scan_settings s JOIN company_target_applications app ON app.id = s.target_app_id
     WHERE app.company_id = $1 AND s.target_app_id = $2 AND app.deleted_at IS NULL`, [companyId, targetAppId]
  );
  return result.rows[0] ?? { ...DEFAULT_SCAN_SETTINGS };
}

export async function saveScanSettings(session: AdminSession, targetAppId: string, settings: ScanSettings) {
  if (settings.method === "direct") await validateDirectFolders(session.user.tenantId, settings.directFolders);
  const result = await getPool().query(
    `INSERT INTO codebase_scan_settings (target_app_id, method, direct_folders, agent_folders, scout_url)
     SELECT $2,$3,$4::jsonb,$5::jsonb,$6
     FROM company_target_applications app WHERE app.id = $2 AND app.company_id = $1 AND app.deleted_at IS NULL
     ON CONFLICT (target_app_id) DO UPDATE SET method = EXCLUDED.method,
       direct_folders = EXCLUDED.direct_folders, agent_folders = EXCLUDED.agent_folders,
       scout_url = EXCLUDED.scout_url, updated_at = now()`,
    [session.user.tenantId, targetAppId, settings.method, JSON.stringify(settings.directFolders), JSON.stringify(settings.agentFolders), settings.scoutUrl]
  );
  if (!result.rowCount) throw new Error("Selected target application is unavailable.");
}
