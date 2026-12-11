import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AdminShell } from "@/components/admin";
import { CodebaseScanner } from "@/components/admin/codebase-scanner";
import { listGuidedWorkflowTargetApps } from "@/lib/admin/guided-workflows";
import { MODULE_KEYS, requireModuleAccess } from "@/lib/admin/permissions";
import { getCurrentAdminSession } from "@/lib/admin/session";

export const metadata: Metadata = { title: "Codebase Scanner | Scout" };

export default async function CodebaseScannerPage() {
  const session = await getCurrentAdminSession();
  if (!session) redirect("/control-panel/login");
  if (session.user.mustChangePassword) redirect("/control-panel/change-password");
  requireModuleAccess(session, MODULE_KEYS.codebaseScanner);
  const apps = (await listGuidedWorkflowTargetApps(session))
    .filter((app) => app.companyId === session.user.tenantId)
    .map((app) => ({ id: app.id, name: app.name }));
  return <AdminShell active={MODULE_KEYS.codebaseScanner} session={session}><CodebaseScanner targetApps={apps} /></AdminShell>;
}
