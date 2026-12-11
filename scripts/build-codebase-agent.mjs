import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { inject } from "postject";

if (!["win32", "linux"].includes(process.platform) || process.arch !== "x64") {
  throw new Error("Build on Windows x64 or Linux x64 using Node.js 22 or 24.");
}
const major = Number(process.versions.node.split(".")[0]);
if (![22, 24].includes(major)) throw new Error("Use Node.js 22 or 24 to package the standalone agent.");
const dist = path.resolve("codebase-agent", "dist");
await mkdir(dist, { recursive: true });
const main = path.join(dist, "agent.cjs");
await build({ entryPoints: [path.resolve("codebase-agent", "src", "main.ts")], outfile: main, bundle: true, platform: "node", format: "cjs", target: "node22" });
const blob = path.join(dist, "agent.blob");
const seaConfig = path.join(dist, "sea-config.json");
await writeFile(seaConfig, JSON.stringify({ main, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }));
execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });
const platform = process.platform === "win32" ? "windows-x64.exe" : "linux-x64";
const output = path.join(dist, `scout-codebase-agent-${platform}`);
await copyFile(process.execPath, output);
await inject(output, "NODE_SEA_BLOB", await readFile(blob), { sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2" });
console.log(`Built ${output}. Copy this file to codebase-agent/dist on the Scout server.`);
console.log("Build on the other operating system to produce its executable. No Node.js installation is needed on agent user machines.");
