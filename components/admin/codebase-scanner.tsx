"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen, HelpCircle, X } from "lucide-react";
import { isEligibleCodeDirectory, isEligibleCodePath, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, MAX_UPLOAD_BATCH_BYTES } from "@/lib/codebase/files";
import type { ScanMethod, ScanSettings } from "@/lib/codebase/settings";

type App = { id: string; name: string };
type DirectoryHandle = {
  kind: "directory";
  name: string;
  values(): AsyncIterableIterator<DirectoryHandle | FileSystemFileHandle>;
};
type Folder = { name: string } & ({ files: File[]; handle?: never } | { handle: DirectoryHandle; files?: never });
type IndexInfo = {
  sources: string[];
  folders: Array<{ name: string; fileCount: number; chunkCount: number; scannedAt: string }>;
  fileCount: number;
  chunkCount: number;
  scannedAt: string;
  embeddingProvider: string;
  embeddingModel: string;
};
type Answer = { answer: string; sources: Array<{ source: string; path: string; startLine: number; endLine: number }> };
type ScanJob = { id: string; method: ScanMethod; status: "uploading" | "queued" | "scanning" | "completed" | "failed" | "cancelled"; uploadedFiles: number; processedFiles: number; chunkCount: number; errorMessage: string | null };

const methods = [
  { id: "direct", title: "1. Direct folder / network share", description: "The Scout worker reads folders it can access. No browser upload or separate agent." },
  { id: "agent", title: "2. Local scanner agent", description: "Run a standalone executable beside your code. Only code chunks are sent to Scout." },
  { id: "upload", title: "3. Browser upload", description: "Select folders on this computer. Supported files are uploaded to Scout in batches." },
] as const;

export function CodebaseScanner({ targetApps }: { targetApps: App[] }) {
  const [targetAppId, setTargetAppId] = useState("");
  const [folders, setFolders] = useState<Folder[]>([]);
  const [sharedFolders, setSharedFolders] = useState<string[]>([]);
  const [shareInput, setShareInput] = useState("");
  const [method, setMethod] = useState<ScanMethod>("direct");
  const [agentFolders, setAgentFolders] = useState<string[]>([]);
  const [agentFolderInput, setAgentFolderInput] = useState("");
  const [scoutUrl, setScoutUrl] = useState("");
  const [approvedRoots, setApprovedRoots] = useState<string[]>([]);
  const [canConfigureDirect, setCanConfigureDirect] = useState(false);
  const [downloads, setDownloads] = useState<Record<string, boolean>>({});
  const [index, setIndex] = useState<IndexInfo | null>(null);
  const [job, setJob] = useState<ScanJob | null>(null);
  const [loadingIndex, setLoadingIndex] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploadHelpOpen, setUploadHelpOpen] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const uploadHelpButton = useRef<HTMLButtonElement>(null);
  const activeJob = job && ["uploading", "queued", "scanning"].includes(job.status);

  useEffect(() => {
    if (folderInput.current) folderInput.current.setAttribute("webkitdirectory", "");
  }, []);

  const refreshStatus = useCallback(async (signal?: AbortSignal, loadSettings = false) => {
    const response = await fetch(`/api/admin/codebase-scanner?targetAppId=${encodeURIComponent(targetAppId)}`, { signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Unable to load scan status.");
    if (signal?.aborted) return;
    setIndex(data.index);
    setJob(data.job);
    setApprovedRoots(data.approvedRoots);
    setCanConfigureDirect(data.canConfigureDirect);
    setDownloads(data.agentDownloads);
    if (loadSettings) {
      const settings: ScanSettings = data.settings;
      setMethod(settings.method);
      setSharedFolders(settings.directFolders);
      setAgentFolders(settings.agentFolders);
      const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
      setScoutUrl(settings.scoutUrl || (window.location.protocol === "https:" || localHost ? window.location.origin : ""));
    }
  }, [targetAppId]);

  useEffect(() => {
    setIndex(null);
    setJob(null);
    setAnswer(null);
    setFolders([]);
    setSharedFolders([]);
    setAgentFolders([]);
    setShareInput("");
    setAgentFolderInput("");
    setUploadHelpOpen(false);
    setMessage("");
    setError("");
    if (!targetAppId) { setLoadingIndex(false); return; }
    const controller = new AbortController();
    setLoadingIndex(true);
    refreshStatus(controller.signal, true)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Unable to load scan status.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoadingIndex(false); });
    return () => controller.abort();
  }, [targetAppId, refreshStatus]);

  useEffect(() => {
    if (!activeJob) return;
    const controller = new AbortController();
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void refreshStatus(controller.signal)
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Unable to refresh scan status.");
        })
        .finally(() => { inFlight = false; });
    }, 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [activeJob, refreshStatus]);

  function addLocalFolder(event: React.ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files || []);
    event.target.value = "";
    if (!selected.length) return;
    const name = selected[0].webkitRelativePath.split("/")[0];
    if (!name || selected.some((file) => !file.webkitRelativePath.startsWith(`${name}/`))) {
      setError("Select one folder using a browser that supports folder selection.");
      return;
    }
    if (folders.some((folder) => folder.name.toLowerCase() === name.toLowerCase())) {
      setError("A local folder with this name is already selected.");
      return;
    }
    const files = selected.filter((file) => isEligibleCodePath(file.webkitRelativePath.slice(name.length + 1)));
    if (!files.length) {
      setError("This folder contains no supported source files.");
      return;
    }
    setFolders((current) => [...current, { name, files }]);
    setError("");
    setMessage(`${name}: selected ${files.length} supported files; excluded files were not added.`);
  }

  async function selectLocalFolder() {
    const browser: Window & { showDirectoryPicker?: (options: { mode: "read" }) => Promise<DirectoryHandle> } = window;
    if (!browser.showDirectoryPicker) {
      folderInput.current?.click();
      return;
    }
    try {
      const handle = await browser.showDirectoryPicker({ mode: "read" });
      if (folders.some((folder) => folder.name.toLowerCase() === handle.name.toLowerCase())) {
        setError("A local folder with this name is already selected.");
        return;
      }
      setFolders((current) => [...current, { name: handle.name, handle }]);
      setError("");
      setMessage(`${handle.name}: folder selected. Files will be read and uploaded only when you click Scan or Rescan.`);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setError(cause instanceof Error ? cause.message : "Unable to select the folder.");
    }
  }

  function addSharedFolder() {
    const value = shareInput.trim();
    if (!value) return;
    if (sharedFolders.includes(value)) {
      setError("This network folder is already selected.");
      return;
    }
    setSharedFolders((current) => [...current, value]);
    setShareInput("");
    setError("");
  }

  async function saveSettings() {
    const response = await fetch("/api/admin/codebase-scanner", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "settings", targetAppId, settings: { method, directFolders: sharedFolders, agentFolders, scoutUrl } }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Unable to save scanner settings.");
  }

  async function startScan() {
    setError("");
    setMessage("");
    if (!targetAppId || (method === "upload" ? !folders.length : method === "direct" ? !sharedFolders.length : !agentFolders.length)) {
      setError("Select a target app and at least one folder.");
      return;
    }
    if (index && !window.confirm("Rescanning replaces the entire previous index with only the folders currently selected. Continue?")) return;
    setBusy(true);
    let jobId = "";
    let queued = false;
    try {
      const files: Array<{ file: File; sourceName: string; filePath: string }> = [];
      let totalBytes = 0;
      function addFile(file: File, sourceName: string, filePath: string) {
        totalBytes += file.size;
        if (files.length >= MAX_FILES || totalBytes > MAX_TOTAL_BYTES || file.size > MAX_FILE_BYTES) {
          throw new Error("Selected files exceed the limits: 50,000 files, 512 MB total, and 1 MB per file.");
        }
        files.push({ file, sourceName, filePath });
      }
      async function readDirectory(handle: DirectoryHandle, sourceName: string, prefix = "") {
        for await (const entry of handle.values()) {
          const path = `${prefix}${entry.name}`;
          if (entry.kind === "directory") {
            if (isEligibleCodeDirectory(path)) await readDirectory(entry, sourceName, `${path}/`);
          } else if (isEligibleCodePath(path)) {
            addFile(await entry.getFile(), sourceName, path);
          }
        }
      }
      for (const folder of method === "upload" ? folders : []) {
        const previousCount = files.length;
        if (folder.handle) await readDirectory(folder.handle, folder.name);
        else for (const file of folder.files) addFile(file, folder.name, file.webkitRelativePath.slice(folder.name.length + 1));
        if (files.length === previousCount) throw new Error(`${folder.name}: this folder contains no supported source files.`);
      }
      await saveSettings();
      async function action(payload: Record<string, unknown>) {
        const response = await fetch("/api/admin/codebase-scanner", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "Scan request failed.");
        return data;
      }
      if (method === "agent") {
        const config = await action({ action: "agent-config", targetAppId });
        const url = URL.createObjectURL(new Blob([JSON.stringify(config, null, 2)], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = "scout-agent-config.json";
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        queued = true;
        setMessage("Configuration downloaded. Run the agent on the code machine within 24 hours. Treat this file as a secret.");
        await refreshStatus();
        return;
      }
      const created = await action({ action: "create", targetAppId, localSources: method === "upload" ? folders.map((folder) => folder.name) : [], sharedFolders: [] });
      jobId = created.jobId;
      await refreshStatus();
      let offset = 0;
      while (offset < files.length) {
        const batch: typeof files = [];
        let bytes = 0;
        while (offset < files.length && batch.length < 200 && bytes + files[offset].file.size <= MAX_UPLOAD_BATCH_BYTES) {
          batch.push(files[offset]);
          bytes += files[offset].file.size;
          offset++;
        }
        if (!batch.length) throw new Error("A file exceeds the upload batch size.");
        const form = new FormData();
        form.set("jobId", jobId);
        form.set("targetAppId", targetAppId);
        form.set("manifest", JSON.stringify(batch.map(({ sourceName, filePath }) => ({ sourceName, filePath }))));
        for (const { file } of batch) form.append("files", file);
        const response = await fetch("/api/admin/codebase-scanner/upload", { method: "POST", body: form });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "Upload failed.");
        setMessage(`Uploaded ${offset} of ${files.length} files.`);
      }
      await action({ action: "queue", targetAppId, jobId });
      queued = true;
      setFolders([]);
      setAnswer(null);
      setMessage(method === "direct" ? "Direct scan queued. The worker will read the saved folders." : "Upload complete. The background scan is queued.");
      await refreshStatus();
    } catch (cause) {
      let message = cause instanceof Error ? cause.message : "Scan failed.";
      if (jobId && !queued) {
        try {
          const response = await fetch("/api/admin/codebase-scanner", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "cancel", targetAppId, jobId }),
          });
          if (!response.ok) throw new Error("Could not cancel the incomplete upload; cancel it from the scan status.");
          await refreshStatus();
        } catch (cancelError) {
          message += ` ${cancelError instanceof Error ? cancelError.message : "Could not cancel the incomplete upload."}`;
        }
      }
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  async function cancelScan() {
    if (!job) return;
    setBusy(true);
    try {
      const response = await fetch("/api/admin/codebase-scanner", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cancel", targetAppId, jobId: job.id }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Unable to cancel scan.");
      await refreshStatus();
      setMessage("Scan cancelled. The previous index was preserved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to cancel scan.");
    } finally {
      setBusy(false);
    }
  }

  async function ask() {
    setError("");
    setAnswer(null);
    setBusy(true);
    try {
      const response = await fetch("/api/admin/codebase-scanner/ask", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetAppId, question }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Unable to answer the question.");
      setAnswer(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to answer the question.");
    } finally {
      setBusy(false);
    }
  }

  const inputClass = "w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900";
  const buttonClass = "rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50";
  const selectedFolderPaths = folders.map((folder) => `${folder.name}/`).join("; ");
  const scanControls = (
    <div className="relative mt-4 flex items-center gap-2">
      {method === "upload" && <div className="flex min-w-0 flex-1 overflow-hidden rounded-lg border border-slate-300 bg-white">
        <input type="text" readOnly value={selectedFolderPaths} title={selectedFolderPaths || "No folder selected"} aria-label="Selected folder paths" placeholder="No folder selected" className="min-w-0 flex-1 bg-slate-50 px-3 py-2 text-sm text-slate-900" />
        <button type="button" className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap border-l border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50" disabled={busy || loadingIndex || !targetAppId} onClick={selectLocalFolder}>
          <FolderOpen className="h-4 w-4" aria-hidden="true" />
          <span>Select folder</span>
        </button>
      </div>}
      <button type="button" className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50" onClick={startScan} disabled={busy || loadingIndex || Boolean(activeJob) || !targetAppId}>
        {busy ? "Working..." : method === "agent" ? "Generate scan configuration" : index ? "Rescan" : "Scan"}
      </button>
      <details className="group">
        <summary aria-label="Scan limits and exclusions" title="Scan limits and exclusions" className="inline-flex cursor-pointer list-none items-center justify-center rounded-lg border border-slate-300 bg-white p-2 text-slate-600 transition hover:bg-slate-50 [&::-webkit-details-marker]:hidden">
          <HelpCircle className="h-4 w-4" aria-hidden="true" />
        </summary>
        <div className="absolute bottom-full left-0 z-50 mb-2 w-[min(30rem,100%)] rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-700 shadow-2xl">
          50,000 supported files, 512 MB source text, 1 MB per file and 250,000 chunks. Dependencies, generated directories, hidden files and common secret filenames are excluded, but review folders for secrets yourself.
        </div>
      </details>
    </div>
  );
  return (
    <div className="space-y-5">
      <section className="rounded-lg border border-slate-300 bg-white p-6">
        <h2 className="text-xl font-semibold text-slate-950">Codebase Scanner</h2>
        <p className="mt-1 text-sm text-slate-600">Index source code for a target application, then ask questions using the saved index.</p>
        <label className="mt-5 block text-sm font-semibold text-slate-700" htmlFor="codebase-app">Target app</label>
        <select id="codebase-app" className={`${inputClass} mt-1`} value={targetAppId} disabled={busy} onChange={(event) => setTargetAppId(event.target.value)}>
          <option value="">Select a target app</option>
          {targetApps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
        </select>

        <fieldset className="mt-5" disabled={busy || loadingIndex || !targetAppId}>
          <legend className="text-sm font-semibold text-slate-900">Choose a scanning method</legend>
          <div className="mt-2 grid gap-3 lg:grid-cols-3">
            {methods.map((option) => <label key={option.id} className={`cursor-pointer rounded-lg border-2 p-4 ${method === option.id ? "border-blue-600 bg-blue-50" : "border-slate-200 bg-white"}`}>
              <span className="flex items-start gap-2"><input className="mt-1" type="radio" name="scan-method" value={option.id} checked={method === option.id} onChange={() => { setMethod(option.id); setUploadHelpOpen(false); setMessage(""); setError(""); }} /><span className="font-semibold text-slate-900">{option.title}</span></span>
              <span className="mt-2 block text-sm text-slate-600">{option.description}</span>
            </label>)}
          </div>
        </fieldset>
        <input ref={folderInput} type="file" multiple className="hidden" onChange={addLocalFolder} />

        {method === "direct" && <section className="mt-4 rounded-lg border border-blue-200 bg-blue-50/30 p-4" aria-labelledby="direct-heading">
          <h3 id="direct-heading" className="font-semibold text-slate-900">Direct folder / network-share setup</h3>
          <p className="mt-1 text-sm text-slate-600">Enter absolute paths as seen by the machine running <code>jobs:codebase</code>, not paths on your browser computer. The same worker reads local disks and mounted network shares. No complete source files are uploaded or saved in Scout; chunks and embeddings are saved.</p>
          <label htmlFor="direct-folder" className="mt-4 block text-sm font-semibold">Worker-accessible folder path</label>
          <div className="mt-1 flex gap-2">
            <input id="direct-folder" className={inputClass} value={shareInput} disabled={busy || !canConfigureDirect || loadingIndex || !targetAppId} onChange={(event) => setShareInput(event.target.value)} placeholder="C:\Projects\Orders or \\fileserver\code\Orders" />
            <button type="button" className={buttonClass} disabled={busy || !canConfigureDirect || !targetAppId || loadingIndex} onClick={addSharedFolder}>Add folder</button>
          </div>
          <ul className="mt-3 space-y-2 text-sm">
            {sharedFolders.map((folder) => <li key={folder} className="flex items-center justify-between gap-2"><span className="break-all">{folder}</span><button type="button" aria-label={`Remove direct folder ${folder}`} className="text-red-700 underline" disabled={busy || !canConfigureDirect} onClick={() => setSharedFolders((current) => current.filter((item) => item !== folder))}>Remove</button></li>)}
          </ul>
          <div className="mt-4 rounded border border-slate-200 bg-white p-3 text-sm text-slate-700">
            <strong>Server-approved roots</strong>
            {approvedRoots.length ? <ul className="mt-1 list-inside list-disc">{approvedRoots.map((root) => <li className="break-all" key={root}>{root}</li>)}</ul> : <p className="mt-1 text-amber-800">No roots configured. A server administrator must set CODEBASE_SCANNER_SHARE_ROOTS for this company before direct scanning is available.</p>}
            <p className="mt-2">Company admins can save project folders inside these roots. This page cannot expand server filesystem permissions. Scout web and worker processes must see these paths and have read permission; mount or authenticate network shares using their operating-system service accounts.</p>
            {!canConfigureDirect && <p className="mt-2 text-amber-800">Ask a company administrator to configure direct folders. You can scan folders already saved for this app.</p>}
          </div>
          <details className="mt-3 text-sm text-slate-700"><summary className="cursor-pointer font-semibold">First-time worker and network-share help</summary>
            <ol className="mt-2 list-inside list-decimal space-y-1">
              <li>On the Scout server, apply migrations and configure the app&apos;s embedding provider in AI Configuration.</li>
              <li>Allowlist company-specific parent folders in CODEBASE_SCANNER_SHARE_ROOTS. Restart the web app and worker after changing it.</li>
              <li>Run <code>npm run jobs:codebase</code> as a persistent service with read access to the selected folders.</li>
              <li>Add project folders here and start scanning. Settings are saved automatically. You may close the page once the scan is queued.</li>
            </ol>
            <p className="mt-2">For a worker on another OS or machine where paths are not visible to the web app, use the local-agent method instead. No share password is stored by this page.</p>
          </details>
        </section>}

        {method === "agent" && <section className="mt-4 rounded-lg border border-violet-200 bg-violet-50/30 p-4" aria-labelledby="agent-heading">
          <h3 id="agent-heading" className="font-semibold text-slate-900">Standalone local-agent setup</h3>
          <p className="mt-1 text-sm text-slate-600">Use this when the Scout worker cannot access the code. Run the executable on a Windows x64 or Linux x64 machine that can read the folders. No Node.js, database or AI installation is required on that machine. The agent sends source-code chunks, not a folder archive or complete files.</p>
          <label htmlFor="agent-scout-url" className="mt-4 block text-sm font-semibold">Scout address reachable from the agent machine</label>
          <input id="agent-scout-url" className={`${inputClass} mt-1`} value={scoutUrl} onChange={(event) => setScoutUrl(event.target.value)} placeholder="https://scout.example.com" disabled={busy || loadingIndex || !targetAppId} />
          <p className="mt-1 text-xs text-slate-600">HTTPS origin only, without a path. Localhost works only when the agent and Scout are on the same machine. The agent needs outbound HTTPS access to this address.</p>
          <label htmlFor="agent-folder" className="mt-4 block text-sm font-semibold">Absolute folder path on the agent machine</label>
          <div className="mt-1 flex gap-2">
            <input id="agent-folder" className={inputClass} value={agentFolderInput} onChange={(event) => setAgentFolderInput(event.target.value)} placeholder="C:\Projects\Orders or /srv/code/orders" disabled={busy || loadingIndex || !targetAppId} />
            <button type="button" className={buttonClass} disabled={busy || loadingIndex || !targetAppId} onClick={() => {
              const folder = agentFolderInput.trim();
              if (!folder) return;
              if (agentFolders.includes(folder)) { setError("This agent folder is already selected."); return; }
              setAgentFolders((current) => [...current, folder]); setAgentFolderInput(""); setError("");
            }}>Add folder</button>
          </div>
          <ul className="mt-3 space-y-2 text-sm">{agentFolders.map((folder) => <li key={folder} className="flex items-center justify-between gap-2"><span className="break-all">{folder}</span><button type="button" className="text-red-700 underline" aria-label={`Remove agent folder ${folder}`} disabled={busy} onClick={() => setAgentFolders((current) => current.filter((item) => item !== folder))}>Remove</button></li>)}</ul>
          <h4 className="mt-4 text-sm font-semibold">Download the executable for the code machine</h4>
          <div className="mt-2 flex flex-wrap gap-2">
            {(["windows-x64", "linux-x64"] as const).map((platform) => downloads[platform]
              ? <a key={platform} className={buttonClass} href={`/api/admin/codebase-scanner/agent-download?platform=${platform}`}>Download {platform === "windows-x64" ? "Windows x64 (.exe)" : "Linux x64"}</a>
              : <span key={platform} className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">{platform === "windows-x64" ? "Windows x64" : "Linux x64"} executable not installed on server</span>)}
          </div>
          <details className="mt-3 text-sm text-slate-700"><summary className="cursor-pointer font-semibold">How to install agent downloads on the Scout server</summary>
            <p className="mt-2">A developer runs <code>npm run codebase-agent:build</code> on Windows x64 and Linux x64 using Node.js 22 or 24, then copies both generated executable files into <code>codebase-agent/dist</code> on the Scout server. Builds bundle Node.js; end users do not install it. Sign executables according to your organization&apos;s policy.</p>
          </details>
          <ol className="mt-4 list-inside list-decimal space-y-2 text-sm text-slate-700">
            <li>Enter the folder paths and Scout address. Download the matching executable above.</li>
            <li>Click <strong>Generate scan configuration</strong> below. This saves the settings, creates a scan and downloads a credential file valid for 24 hours, restricted to that scan.</li>
            <li>Transfer the executable and <code>scout-agent-config.json</code> securely to the code machine. Review the paths and destination URL before running.</li>
            <li>Run one of the commands below. The agent reads folders locally and sends chunks in retryable batches. Scout&apos;s worker creates embeddings and activates the index.</li>
          </ol>
          <pre className="mt-3 overflow-x-auto rounded bg-slate-950 p-3 text-xs text-white">{'.\\scout-codebase-agent-windows-x64.exe --config scout-agent-config.json\n\nchmod +x ./scout-codebase-agent-linux-x64\n./scout-codebase-agent-linux-x64 --config scout-agent-config.json'}</pre>
          <p className="mt-2 text-xs text-slate-600">Keep the configuration private; do not commit it. Cancel the scan to revoke its upload credential. If the agent is interrupted, cancel and generate a fresh configuration. Each rescan needs a new configuration. Chunk contents still contain source code.</p>
        </section>}

        {method === "upload" && <section className="relative mt-4 rounded-lg border border-emerald-200 bg-emerald-50/30 p-4" aria-labelledby="upload-heading">
          <div className="flex items-center justify-between gap-3">
            <h3 id="upload-heading" className="font-semibold text-slate-900">Browser-upload setup</h3>
            <button ref={uploadHelpButton} type="button" className="inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white p-2 text-slate-600 transition hover:bg-slate-50" onClick={() => setUploadHelpOpen((current) => !current)} onKeyDown={(event) => { if (event.key === "Escape") setUploadHelpOpen(false); }} aria-label="Browser upload help" title="Browser upload help" aria-expanded={uploadHelpOpen} aria-controls="browser-upload-help">
              <HelpCircle className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          {uploadHelpOpen && <div id="browser-upload-help" role="region" aria-label="Browser upload help" className="scrollbar-autohide absolute right-4 top-16 z-50 max-h-[calc(100vh-6rem)] w-[min(30rem,calc(100%-2rem))] overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 shadow-2xl" onKeyDown={(event) => {
            if (event.key === "Escape") { setUploadHelpOpen(false); uploadHelpButton.current?.focus(); }
          }}>
            <div className="flex items-start justify-between gap-3">
              <h4 className="text-sm font-semibold text-slate-950">Browser upload help</h4>
              <button type="button" className="rounded p-1 text-slate-500 hover:bg-slate-100" aria-label="Close browser upload help" onClick={() => { setUploadHelpOpen(false); uploadHelpButton.current?.focus(); }}><X className="h-4 w-4" aria-hidden="true" /></button>
            </div>
            <p className="mt-3 text-sm text-slate-700"><strong>This option uploads supported source files.</strong> Files are sent in batches and temporarily stored in PostgreSQL for the worker. Temporary files are deleted after completion, failure or cancellation; the chunks and embeddings remain.</p>
            <p className="mt-2 text-sm text-slate-600">Add folders one at a time. Selecting a folder does not upload files; uploading and scanning start only when you click Scan or Rescan. Keep this page open until all uploads are queued. For large codebases or slow connections, prefer direct scanning or the agent. Browser selections cannot be saved: reselect every folder for each rescan.</p>
            <p className="mt-2 text-sm text-slate-600">Chrome and Edge on HTTPS or localhost use a folder picker and read files only after Scan. Other browsers use a file picker that may say &quot;Upload&quot; and count local files during selection; that browser prompt does not send files to Scout.</p>
          </div>}
          <p className="mt-1 text-sm text-slate-600">Select your codebase folder.</p>
          {scanControls}
          <ul className="mt-3 space-y-2 text-sm">
            {folders.map((folder) => <li key={folder.name} className="flex items-center justify-between gap-2"><span>{folder.name}{folder.files ? ` (${folder.files.length} supported files)` : " (selected)"}</span><button type="button" className="text-red-700 underline" aria-label={`Remove upload folder ${folder.name}`} disabled={busy} onClick={() => setFolders((current) => current.filter((item) => item !== folder))}>Remove</button></li>)}
          </ul>
        </section>}
        {method !== "upload" && scanControls}
        {job && <div className="mt-4 rounded-lg border border-slate-200 p-3 text-sm text-slate-700" role="status">
          <p>Scan method: {methods.find((option) => option.id === job.method)?.title || job.method}</p>
          <p>Scan status: <strong>{job.status}</strong> · {job.processedFiles} files processed · {job.chunkCount} chunks indexed</p>
          {job.status === "uploading" && <p>{job.uploadedFiles} files received. {job.method === "agent" ? "Run the downloaded agent with its configuration. If interrupted or expired, cancel and generate a fresh configuration." : "If the upload was interrupted, cancel it and start again."}</p>}
          {job.status === "queued" && <p>Waiting for the Codebase Scan worker.</p>}
          {job.errorMessage && <p className="text-red-700">{job.errorMessage}</p>}
          {activeJob && <button type="button" className="mt-2 text-red-700 underline" disabled={busy} onClick={cancelScan}>Cancel scan</button>}
        </div>}
        {error && <p role="alert" className="mt-4 text-sm text-red-700">{error}</p>}
        {message && <p role="status" className="mt-4 text-sm text-green-700">{message}</p>}
        {index && <section className="mt-4 rounded-lg bg-slate-50 p-3 text-sm text-slate-700" aria-labelledby="scanned-codebases-heading">
          <h3 id="scanned-codebases-heading" className="mb-2 font-semibold text-slate-900">Scanned codebases</h3>
          <p>Last scan: {new Date(index.scannedAt).toLocaleString()} · {index.fileCount} files · {index.chunkCount} chunks</p>
          <p>Embedding: {index.embeddingProvider} / {index.embeddingModel}</p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-300 text-slate-900">
                <tr>
                  <th scope="col" className="px-3 py-2 font-semibold">Folder</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Indexed files</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Chunks</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Last scanned</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {index.folders.map((folder) => <tr key={folder.name}>
                  <th scope="row" className="break-all px-3 py-2 font-medium text-slate-900">{folder.name}</th>
                  <td className="px-3 py-2">{folder.fileCount.toLocaleString()}</td>
                  <td className="px-3 py-2">{folder.chunkCount.toLocaleString()}</td>
                  <td className="whitespace-nowrap px-3 py-2">{new Date(folder.scannedAt).toLocaleString()}</td>
                </tr>)}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-slate-500">Indexed files contain searchable code chunks; empty or whitespace-only files are not included in these per-folder counts.</p>
        </section>}
      </section>
      <section className="rounded-lg border border-slate-300 bg-white p-6">
        <h3 className="font-semibold text-slate-950">Ask about this codebase</h3>
        <p className="mt-1 text-sm text-slate-600">Answers use retrieved code and may be incomplete. Verify the cited source before acting.</p>
        <textarea className={`${inputClass} mt-3`} rows={3} maxLength={2000} value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="What would you like to understand?" disabled={busy || !index} />
        <button type="button" className={`${buttonClass} mt-2`} onClick={ask} disabled={busy || !index || !question.trim()}>Ask</button>
        {answer && <div className="mt-4 space-y-3 text-sm text-slate-700">
          <p className="whitespace-pre-wrap">{answer.answer}</p>
          <div><strong>Retrieved sources</strong><ul className="mt-1 list-inside list-disc">{answer.sources.map((source, i) => <li key={`${source.source}-${source.path}-${source.startLine}-${i}`}>{source.source}/{source.path}:{source.startLine}-{source.endLine}</li>)}</ul></div>
        </div>}
      </section>
    </div>
  );
}
