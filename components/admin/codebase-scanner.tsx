"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isEligibleCodePath, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, MAX_UPLOAD_BATCH_BYTES } from "@/lib/codebase/files";

type App = { id: string; name: string };
type Folder = { name: string; files: File[] };
type IndexInfo = { sources: string[]; fileCount: number; chunkCount: number; scannedAt: string; embeddingProvider: string; embeddingModel: string };
type Answer = { answer: string; sources: Array<{ source: string; path: string; startLine: number; endLine: number }> };
type ScanJob = { id: string; status: "uploading" | "queued" | "scanning" | "completed" | "failed" | "cancelled"; uploadedFiles: number; processedFiles: number; chunkCount: number; errorMessage: string | null };

export function CodebaseScanner({ targetApps }: { targetApps: App[] }) {
  const [targetAppId, setTargetAppId] = useState("");
  const [folders, setFolders] = useState<Folder[]>([]);
  const [sharedFolders, setSharedFolders] = useState<string[]>([]);
  const [shareInput, setShareInput] = useState("");
  const [index, setIndex] = useState<IndexInfo | null>(null);
  const [job, setJob] = useState<ScanJob | null>(null);
  const [loadingIndex, setLoadingIndex] = useState(false);
  const [busy, setBusy] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const activeJob = job && ["uploading", "queued", "scanning"].includes(job.status);

  useEffect(() => {
    if (folderInput.current) folderInput.current.setAttribute("webkitdirectory", "");
  }, []);

  const refreshStatus = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(`/api/admin/codebase-scanner?targetAppId=${encodeURIComponent(targetAppId)}`, { signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Unable to load scan status.");
    if (signal?.aborted) return;
    setIndex(data.index);
    setJob(data.job);
  }, [targetAppId]);

  useEffect(() => {
    setIndex(null);
    setJob(null);
    setAnswer(null);
    setError("");
    if (!targetAppId) return;
    const controller = new AbortController();
    setLoadingIndex(true);
    refreshStatus(controller.signal)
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

  async function startScan() {
    setError("");
    setMessage("");
    if (!targetAppId || (!folders.length && !sharedFolders.length)) {
      setError("Select a target app and at least one folder.");
      return;
    }
    if (!acknowledged) {
      setError("Confirm that you are authorized to process the selected code.");
      return;
    }
    if (index && !window.confirm("Rescanning replaces the entire previous index with only the folders currently selected. Continue?")) return;
    const files = folders.flatMap((folder) => folder.files.map((file) => ({
      file, sourceName: folder.name, filePath: file.webkitRelativePath.slice(folder.name.length + 1),
    })));
    if (files.length > MAX_FILES || files.reduce((total, item) => total + item.file.size, 0) > MAX_TOTAL_BYTES ||
        files.some((item) => item.file.size > MAX_FILE_BYTES)) {
      setError("Selected files exceed the limits: 50,000 files, 512 MB total, and 1 MB per file.");
      return;
    }
    setBusy(true);
    let jobId = "";
    let queued = false;
    try {
      async function action(payload: Record<string, unknown>) {
        const response = await fetch("/api/admin/codebase-scanner", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "Scan request failed.");
        return data;
      }
      const created = await action({ action: "create", targetAppId, localSources: folders.map((folder) => folder.name), sharedFolders });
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
      setMessage("Upload complete. The background scan is queued.");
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

        <div className="mt-5 rounded-lg border border-slate-200 p-4">
          <h3 className="font-semibold text-slate-900">Folders to scan</h3>
          <p className="mt-1 text-sm text-slate-600">Add local folders one at a time, or enter network share paths accessible to the Scout server.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <input ref={folderInput} type="file" multiple className="hidden" onChange={addLocalFolder} />
            <button type="button" className={buttonClass} disabled={busy} onClick={() => folderInput.current?.click()}>Select local folder</button>
          </div>
          <div className="mt-3 flex gap-2">
            <input className={inputClass} value={shareInput} disabled={busy} onChange={(event) => setShareInput(event.target.value)} placeholder="Network folder path on the Scout server" aria-label="Network folder path" />
            <button type="button" className={buttonClass} disabled={busy} onClick={addSharedFolder}>Add network folder</button>
          </div>
          <p className="mt-2 text-xs text-slate-500">Network paths must be within server-configured allowed share roots. Dependencies, hidden files and common secret filenames are excluded; review your folders before scanning.</p>
          <ul className="mt-3 space-y-2 text-sm">
            {folders.map((folder) => <li key={`local-${folder.name}`} className="flex items-center justify-between gap-2"><span>Local: {folder.name} ({folder.files.length} files)</span><button type="button" className="text-red-700 underline" disabled={busy} onClick={() => setFolders((current) => current.filter((item) => item !== folder))}>Remove</button></li>)}
            {sharedFolders.map((folder) => <li key={`share-${folder}`} className="flex items-center justify-between gap-2"><span>Network: {folder}</span><button type="button" className="text-red-700 underline" disabled={busy} onClick={() => setSharedFolders((current) => current.filter((item) => item !== folder))}>Remove</button></li>)}
          </ul>
        </div>
        <label className="mt-4 flex items-start gap-2 text-sm text-slate-700">
          <input type="checkbox" className="mt-1" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} disabled={busy} />
          <span>I am authorized to process this code and understand that code is stored in Scout and sent to the configured embedding provider. Questions may send retrieved code to the configured AI provider.</span>
        </label>
        <p className="mt-2 text-xs text-slate-500">Maximum 50,000 supported files, 512 MB total and 1 MB per file. A rescan replaces the entire previous index for this app. Reselect every local folder for each scan.</p>
        <button type="button" className="mt-4 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50" onClick={startScan} disabled={busy || loadingIndex || Boolean(activeJob)}>
          {busy ? "Working..." : index ? "Rescan" : "Start Scan"}
        </button>
        <p className="mt-2 text-xs text-slate-500">Keep this page open during upload. Once queued, scanning continues in the background. The existing index stays available if the scan fails.</p>
        {job && <div className="mt-4 rounded-lg border border-slate-200 p-3 text-sm text-slate-700" role="status">
          <p>Scan status: <strong>{job.status}</strong> · {job.processedFiles} files processed · {job.chunkCount} chunks</p>
          {job.status === "uploading" && <p>{job.uploadedFiles} files uploaded. If an upload was interrupted, cancel it and start again.</p>}
          {job.status === "queued" && <p>Waiting for the Codebase Scan worker.</p>}
          {job.errorMessage && <p className="text-red-700">{job.errorMessage}</p>}
          {activeJob && <button type="button" className="mt-2 text-red-700 underline" disabled={busy} onClick={cancelScan}>Cancel scan</button>}
        </div>}
        {error && <p role="alert" className="mt-4 text-sm text-red-700">{error}</p>}
        {message && <p role="status" className="mt-4 text-sm text-green-700">{message}</p>}
        {index && <div className="mt-4 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
          <p>Last scan: {new Date(index.scannedAt).toLocaleString()} · {index.fileCount} files · {index.chunkCount} chunks</p>
          <p>Folders: {index.sources.join(", ")}</p>
          <p>Embedding: {index.embeddingProvider} / {index.embeddingModel}</p>
        </div>}
      </section>
      <section className="rounded-lg border border-slate-300 bg-white p-6">
        <h3 className="font-semibold text-slate-950">Ask about this codebase</h3>
        <p className="mt-1 text-sm text-slate-600">Answers use retrieved code and may be incomplete. Verify the cited source before acting.</p>
        <textarea className={`${inputClass} mt-3`} rows={3} maxLength={2000} value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="What would you like to understand?" disabled={busy || !index} />
        <button type="button" className={`${buttonClass} mt-2`} onClick={ask} disabled={busy || !index || !question.trim() || !acknowledged}>Ask</button>
        {answer && <div className="mt-4 space-y-3 text-sm text-slate-700">
          <p className="whitespace-pre-wrap">{answer.answer}</p>
          <div><strong>Retrieved sources</strong><ul className="mt-1 list-inside list-disc">{answer.sources.map((source, i) => <li key={`${source.source}-${source.path}-${source.startLine}-${i}`}>{source.source}/{source.path}:{source.startLine}-{source.endLine}</li>)}</ul></div>
        </div>}
      </section>
    </div>
  );
}
