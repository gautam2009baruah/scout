import { claimScanJob, failScanJob, processScanJob } from "@/lib/codebase/scanner";
import { resetPool } from "@/lib/db/pool";

let stopping = false;
process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

async function main() {
  console.log("Codebase scan worker started.");
  while (!stopping) {
    try {
      const job = await claimScanJob();
      if (!job) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        continue;
      }
      console.log(`Processing codebase scan ${job.id}.`);
      try {
        await processScanJob(job);
        console.log(`Completed codebase scan ${job.id}.`);
      } catch (error) {
        console.error(`Codebase scan ${job.id} failed:`, error);
        await failScanJob(job, error);
      }
    } catch (error) {
      console.error("Codebase scan worker error:", error);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  await resetPool();
}

main().catch((error) => {
  console.error("Codebase scan worker stopped unexpectedly:", error);
  process.exitCode = 1;
});
