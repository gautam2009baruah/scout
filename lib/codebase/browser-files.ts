import { isEligibleCodeDirectory, isEligibleCodePath } from "./files";

type BrowserFileHandle = { kind: "file"; name: string; getFile(): Promise<File> };
export type BrowserDirectoryHandle = {
  kind: "directory";
  name: string;
  values(): AsyncIterableIterator<BrowserDirectoryHandle | BrowserFileHandle>;
};

function isNotFound(error: unknown): boolean {
  return error instanceof Error && error.name === "NotFoundError";
}

export async function* readBrowserFolder(
  handle: BrowserDirectoryHandle,
  prefix = "",
  rootName = handle.name,
): AsyncGenerator<{ file: File; filePath: string }> {
  try {
    for await (const entry of handle.values()) {
      const filePath = `${prefix}${entry.name}`;
      if (entry.kind === "directory") {
        if (isEligibleCodeDirectory(filePath)) yield* readBrowserFolder(entry, `${filePath}/`, rootName);
      } else if (isEligibleCodePath(filePath)) {
        let file: File;
        try {
          file = await entry.getFile();
        } catch (error) {
          if (!isNotFound(error)) throw error;
          throw new Error(`Cannot read file "${rootName}/${filePath}". It may have been moved, deleted, or be a broken link. Fix it, reselect the folder, and try again.`);
        }
        yield { file, filePath };
      }
    }
  } catch (error) {
    if (!isNotFound(error)) throw error;
    throw new Error(`Cannot read folder "${rootName}/${prefix}". It may have been moved, deleted, or be a broken link. Fix it, reselect the folder, and try again.`);
  }
}
