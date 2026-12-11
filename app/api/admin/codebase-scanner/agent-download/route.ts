import { NextResponse } from "next/server";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { getCurrentAdminSession } from "@/lib/admin/session";
import { hasModuleAccess, MODULE_KEYS } from "@/lib/admin/permissions";
import { AGENT_FILENAMES, agentDownloadPath } from "@/lib/codebase/agent-downloads";

export const runtime = "nodejs";
export async function GET(request: Request) {
  const session = await getCurrentAdminSession();
  if (!session) return NextResponse.json({ message: "Authentication required." }, { status: 401 });
  if (!hasModuleAccess(session, MODULE_KEYS.codebaseScanner)) return NextResponse.json({ message: "Scanner access required." }, { status: 403 });
  const platform = new URL(request.url).searchParams.get("platform");
  if (platform !== "windows-x64" && platform !== "linux-x64") return NextResponse.json({ message: "Unsupported agent platform." }, { status: 400 });
  try {
    const file = agentDownloadPath(platform);
    const info = await stat(file);
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, {
      headers: { "Content-Type": "application/octet-stream", "Content-Length": String(info.size),
        "Content-Disposition": `attachment; filename="${AGENT_FILENAMES[platform]}"`, "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("Agent download failed:", error);
    return NextResponse.json({ message: "This platform's executable has not been installed on the Scout server. Follow the packaging instructions." }, { status: 503 });
  }
}
