import { NextResponse } from "next/server";
import { getCurrentAdminSession } from "@/lib/admin/session";
import { hasModuleAccess, MODULE_KEYS } from "@/lib/admin/permissions";
import { isEligibleCodePath, MAX_FILE_BYTES, MAX_UPLOAD_BATCH_BYTES } from "@/lib/codebase/files";
import { uploadScanFiles } from "@/lib/codebase/jobs";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const session = await getCurrentAdminSession();
  if (!session) return NextResponse.json({ message: "Authentication required." }, { status: 401 });
  if (!hasModuleAccess(session, MODULE_KEYS.codebaseScanner)) {
    return NextResponse.json({ message: "You do not have permission to use Codebase Scanner." }, { status: 403 });
  }
  const length = Number(request.headers.get("content-length"));
  if (!Number.isFinite(length) || length <= 0 || length > MAX_UPLOAD_BATCH_BYTES + 1024 * 1024) {
    return NextResponse.json({ message: "Upload batch is missing a valid size or exceeds the limit." }, { status: 413 });
  }
  try {
    const form = await request.formData();
    const jobId = String(form.get("jobId") || "");
    const targetAppId = String(form.get("targetAppId") || "");
    const manifest: unknown = JSON.parse(String(form.get("manifest") || "[]"));
    const uploads = form.getAll("files");
    if (!Array.isArray(manifest) || manifest.length !== uploads.length || manifest.length > 200) throw new Error("Invalid upload batch.");
    let total = 0;
    const files = [];
    for (let i = 0; i < uploads.length; i++) {
      const upload = uploads[i];
      const item: unknown = manifest[i];
      if (!(upload instanceof File) || !item || typeof item !== "object" ||
          !("sourceName" in item) || typeof item.sourceName !== "string" ||
          !("filePath" in item) || typeof item.filePath !== "string" || !isEligibleCodePath(item.filePath)) {
        throw new Error("Invalid uploaded source file.");
      }
      total += upload.size;
      if (upload.size > MAX_FILE_BYTES || total > MAX_UPLOAD_BATCH_BYTES) throw new Error("Upload batch exceeds the file or size limit.");
      files.push({ sourceName: item.sourceName, filePath: item.filePath, data: new Uint8Array(await upload.arrayBuffer()) });
    }
    await uploadScanFiles(session, jobId, targetAppId, files);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Codebase upload failed:", error);
    return NextResponse.json({ message: error instanceof Error ? error.message : "Codebase upload failed." }, { status: 400 });
  }
}
