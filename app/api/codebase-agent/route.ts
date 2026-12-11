import { NextResponse } from "next/server";
import { acceptAgentRequest } from "@/lib/codebase/agent";
import { readJsonBody, RequestValidationError } from "@/lib/validation/request";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const authorization = request.headers.get("authorization") || "";
  if (!authorization.startsWith("Bearer ")) return NextResponse.json({ message: "Agent credential required." }, { status: 401 });
  try {
    const body = await readJsonBody<unknown>(request, 512 * 1024);
    return NextResponse.json(await acceptAgentRequest(authorization.slice(7), body));
  } catch (error) {
    console.error("Codebase agent request failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ message: error instanceof Error ? error.message : "Agent request failed." }, {
      status: error instanceof RequestValidationError ? error.statusCode : 400,
    });
  }
}
