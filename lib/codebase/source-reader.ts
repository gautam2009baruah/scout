import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isEligibleCodePath, MAX_FILE_BYTES } from "./files";

export async function* readCodeFolder(folder: string) {
  if (!path.isAbsolute(folder)) throw new Error("Source folder paths must be absolute.");
  const resolved = await realpath(folder);
  if (!(await stat(resolved)).isDirectory()) throw new Error("Source path is not a folder.");
  const sourceName = path.basename(resolved);
  if (!sourceName) throw new Error("Select a named project folder, not a filesystem root.");
  let directories = 0;
  let found = false;
  async function* visit(directory: string, relative: string): AsyncGenerator<{ sourceName: string; filePath: string; data: Uint8Array }> {
    directories++;
    if (directories > 100000 || relative.split("/").length > 50) throw new Error("Folder exceeds the directory traversal limit.");
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const filePath = relative ? `${relative}/${entry.name}` : entry.name;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (isEligibleCodePath(`${filePath}/placeholder.ts`)) yield* visit(child, filePath);
      } else if (entry.isFile() && isEligibleCodePath(filePath)) {
        if ((await stat(child)).size > MAX_FILE_BYTES) throw new Error(`File exceeds the 1 MB limit: ${sourceName}/${filePath}`);
        const data = await readFile(child);
        if (data.length > MAX_FILE_BYTES) throw new Error(`File exceeds the 1 MB limit: ${sourceName}/${filePath}`);
        found = true;
        yield { sourceName, filePath, data };
      }
    }
  }
  yield* visit(resolved, "");
  if (!found) throw new Error(`No supported files found in ${sourceName}.`);
}
