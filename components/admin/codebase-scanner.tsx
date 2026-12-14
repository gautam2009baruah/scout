"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen, HelpCircle, Loader2, MessageSquareText, RefreshCw, Trash2, X } from "lucide-react";
import { isEligibleCodePath, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, MAX_UPLOAD_BATCH_BYTES } from "@/lib/codebase/files";
import { readBrowserFolder, type BrowserDirectoryHandle } from "@/lib/codebase/browser-files";
import type { ScanMethod, ScanSettings } from "@/lib/codebase/settings";
import { ModalCloseButton } from "./modal-close-button";
import { useToast } from "./toast";

type App = { id: string; name: string };
type Folder = { name: string } & ({ files: File[]; handle?: never } | { handle: BrowserDirectoryHandle; files?: never });
type ScannedFolder = { id: string; name: string; folderName: string; method: ScanMethod; fileCount: number; chunkCount: number; scannedAt: string };
type IndexInfo = {
  sources: string[];
  folders: ScannedFolder[];
  fileCount: number;
  chunkCount: number;
  scannedAt: string;
  embeddingProvider: string;
  embeddingModel: string;
};
type Answer = { answer: string; sources: Array<{ source: string; path: string; startLine: number; endLine: number }> };
type ScanJob = { id: string; method: ScanMethod; sourceLabel: string | null; status: "uploading" | "queued" | "scanning" | "completed" | "failed" | "cancelled"; uploadedFiles: number; processedFiles: number; chunkCount: number; errorMessage: string | null };
type UploadProgress = { phase: "preparing" | "queueing" | "cleaning" } | { phase: "uploading"; completed: number; total: number };

const methods = [
  { id: "upload", title: "Browser upload" },
  { id: "direct", title: "Direct folder / network share" },
  { id: "agent", title: "Local scanner agent" },
] as const;

export function CodebaseScanner({ targetApps }: { targetApps: App[] }) {
  const { showToast } = useToast();
  const [targetAppId, setTargetAppId] = useState("");
  const [folders, setFolders] = useState<Folder[]>([]);
  const [codebaseName, setCodebaseName] = useState("");
  const [sharedFolders, setSharedFolders] = useState<string[]>([]);
  const [shareInput, setShareInput] = useState("");
  const [directName, setDirectName] = useState("");
  const [method, setMethod] = useState<ScanMethod>("upload");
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
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [uploadHelpOpen, setUploadHelpOpen] = useState(false);
  const [scanHelpOpen, setScanHelpOpen] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [askTarget, setAskTarget] = useState<ScannedFolder | null>(null);
  const [askError, setAskError] = useState("");
  const [asking, setAsking] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ScannedFolder | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const rescanSelection = useRef<ScannedFolder | null>(null);
  const uploadHelpButton = useRef<HTMLButtonElement>(null);
  const scanHelpButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement | null>(null);
  const cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const askButton = useRef<HTMLButtonElement | null>(null);
  const askDialog = useRef<HTMLDivElement>(null);
  const questionInput = useRef<HTMLTextAreaElement>(null);
  const askRequest = useRef<AbortController | null>(null);
  const activeJob = job && ["uploading", "queued", "scanning"].includes(job.status);

  useEffect(() => {
    const input = folderInput.current;
    if (!input) return;
    input.setAttribute("webkitdirectory", "");
    const cancel = () => { rescanSelection.current = null; };
    input.addEventListener("cancel", cancel);
    return () => input.removeEventListener("cancel", cancel);
  }, []);

  useEffect(() => {
    if (deleteTarget) cancelDeleteButton.current?.focus();
  }, [deleteTarget]);

  useEffect(() => {
    if (askTarget) questionInput.current?.focus();
  }, [askTarget]);

  useEffect(() => () => { askRequest.current?.abort(); }, []);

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
    setCodebaseName("");
    setMethod("upload");
    rescanSelection.current = null;
    setSharedFolders([]);
    setAgentFolders([]);
    setShareInput("");
    setDirectName("");
    setAgentFolderInput("");
    setUploadHelpOpen(false);
    setScanHelpOpen(false);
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

  function acceptFolder(folder: Folder, rescan: ScannedFolder | null) {
    if (rescan && folder.name !== rescan.folderName) {
      setError(`Select the original folder "${rescan.folderName}" for this rescan.`);
      return;
    }
    setFolders([folder]);
    setError("");
    if (rescan) {
      setCodebaseName(rescan.name);
      void startScan(folder, rescan.name, true);
    } else {
      setMessage(`${folder.name}: selected. Upload begins when you click Scan.`);
    }
  }

  function addLocalFolder(event: React.ChangeEvent<HTMLInputElement>) {
    const rescan = rescanSelection.current;
    rescanSelection.current = null;
    const selected = Array.from(event.target.files || []);
    event.target.value = "";
    if (!selected.length) return;
    const name = selected[0].webkitRelativePath.split("/")[0];
    if (!name || selected.some((file) => !file.webkitRelativePath.startsWith(`${name}/`))) {
      setError("Select one folder using a browser that supports folder selection.");
      return;
    }
    const files = selected.filter((file) => isEligibleCodePath(file.webkitRelativePath.slice(name.length + 1)));
    if (!files.length) {
      setError("This folder contains no supported source files.");
      return;
    }
    acceptFolder({ name, files }, rescan);
  }

  async function selectLocalFolder(rescan: ScannedFolder | null = null) {
    setError("");
    setMessage("");
    const browser: Window & { showDirectoryPicker?: (options: { mode: "read" }) => Promise<BrowserDirectoryHandle> } = window;
    if (!browser.showDirectoryPicker) {
      rescanSelection.current = rescan;
      folderInput.current?.click();
      return;
    }
    try {
      const handle = await browser.showDirectoryPicker({ mode: "read" });
      acceptFolder({ name: handle.name, handle }, rescan);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setError(cause instanceof Error ? cause.message : "Unable to select the folder.");
    }
  }

  async function saveSettings() {
    const response = await fetch("/api/admin/codebase-scanner", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "settings", targetAppId, settings: { method: "upload", directFolders: sharedFolders, agentFolders, scoutUrl } }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || "Unable to save scanner settings.");
  }

  async function startScan(folder: Folder | undefined = folders[0], name = codebaseName, confirmed = false) {
    setError("");
    setMessage("");
    const sourceName = name.trim();
    if (!targetAppId || !folder || !sourceName) {
      setError("Enter a codebase name and select a folder.");
      return;
    }
    if (sourceName.length > 255 || /[/\\\0]/.test(sourceName) || sourceName === "." || sourceName === "..") {
      setError("Enter a codebase name without slashes, up to 255 characters.");
      return;
    }
    if (index?.folders.some((item) => item.name.toLowerCase() === sourceName.toLowerCase() && item.method !== "upload")) {
      setError("This name belongs to a codebase scanned using another method. Choose a unique name.");
      return;
    }
    if (!confirmed && index?.folders.some((item) => item.name.toLowerCase() === sourceName.toLowerCase()) &&
        !window.confirm(`Rescan "${sourceName}"? Its existing index will be replaced when the scan succeeds.`)) return;
    setBusy(true);
    setUploadProgress({ phase: "preparing" });
    let jobId = "";
    let queued = false;
    try {
      const files: Array<{ file: File; sourceName: string; filePath: string }> = [];
      let totalBytes = 0;
      function addFile(file: File, sourceName: string, filePath: string) {
        totalBytes += file.size;
        if (files.length >= MAX_FILES || totalBytes > MAX_TOTAL_BYTES || file.size > MAX_FILE_BYTES) {
          throw new Error("Selected files exceed the limits: 50,000 files, 512 MB total, and 5 MB per file.");
        }
        files.push({ file, sourceName, filePath });
      }
      if (folder.handle) {
        for await (const { file, filePath } of readBrowserFolder(folder.handle)) addFile(file, sourceName, filePath);
      }
      else for (const file of folder.files) addFile(file, sourceName, file.webkitRelativePath.slice(folder.name.length + 1));
      if (!files.length) throw new Error(`${folder.name}: this folder contains no supported source files.`);
      await saveSettings();
      async function action(payload: Record<string, unknown>) {
        const response = await fetch("/api/admin/codebase-scanner", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "Scan request failed.");
        return data;
      }
      const created = await action({ action: "create", targetAppId, name: sourceName, folderName: folder.name });
      jobId = created.jobId;
      await refreshStatus();
      setUploadProgress({ phase: "uploading", completed: 0, total: files.length });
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
        setUploadProgress({ phase: "uploading", completed: offset, total: files.length });
      }
      setUploadProgress({ phase: "queueing" });
      await action({ action: "queue", targetAppId, jobId });
      queued = true;
      setFolders([]);
      setCodebaseName("");
      setAnswer(null);
      setMessage("Upload complete. The background scan is queued.");
      await refreshStatus();
    } catch (cause) {
      let message = cause instanceof Error ? cause.message : "Scan failed.";
      if (jobId && !queued) {
        setUploadProgress({ phase: "cleaning" });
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
      setUploadProgress(null);
      setBusy(false);
    }
  }

  async function startDirectScan(rescan?: ScannedFolder) {
    setError("");
    setMessage("");
    const name = directName.trim();
    const folder = shareInput.trim();
    if (!rescan && (!name || !folder)) {
      setError("Enter a codebase name and worker-accessible folder path.");
      return;
    }
    if (!rescan && (name.length > 255 || /[/\\\0]/.test(name) || name === "." || name === "..")) {
      setError("Enter a codebase name without slashes, up to 255 characters.");
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/admin/codebase-scanner", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rescan
          ? { action: "rescan-direct", targetAppId, sourceId: rescan.id }
          : { action: "scan-direct", targetAppId, name, folder }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Unable to start direct scan.");
      showToast(`${data.isRescan ? "Rescan" : "Scan"} of "${data.name}" is queued.`, "success");
      setDirectName("");
      setShareInput("");
      setAnswer(null);
      await refreshStatus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to start direct scan.");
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

  async function removeCodebase(folder: ScannedFolder) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/admin/codebase-scanner", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete-codebase", targetAppId, sourceId: folder.id }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Unable to delete codebase.");
      setAnswer(null);
      showToast(`Deleted "${folder.name}".`, "success");
      await refreshStatus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to delete codebase.");
    } finally {
      setBusy(false);
    }
  }

  function closeDeleteDialog() {
    setDeleteTarget(null);
    deleteButton.current?.focus();
  }

  function closeAskDialog() {
    askRequest.current?.abort();
    askRequest.current = null;
    setAsking(false);
    setAskTarget(null);
    setQuestion("");
    setAnswer(null);
    setAskError("");
    askButton.current?.focus();
  }

  async function ask() {
    if (!askTarget || asking) return;
    const controller = new AbortController();
    askRequest.current = controller;
    setAskError("");
    setAnswer(null);
    setAsking(true);
    askDialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    try {
      const response = await fetch("/api/admin/codebase-scanner/ask", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ targetAppId, sourceId: askTarget.id, question }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Unable to answer the question.");
      if (!controller.signal.aborted) setAnswer(data);
    } catch (cause) {
      if (!controller.signal.aborted) setAskError(cause instanceof Error ? cause.message : "Unable to answer the question.");
    } finally {
      if (askRequest.current === controller) {
        askRequest.current = null;
        setAsking(false);
      }
    }
  }

  const inputClass = "w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900";
  const buttonClass = "rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50";
  const selectedFolderPaths = folders.map((folder) => `${folder.name}/`).join("; ");
  const scanControls = (
    <div className="relative mt-4 flex items-center gap-2">
      {method === "upload" && <div className="flex min-w-0 flex-1 overflow-hidden rounded-lg border border-slate-300 bg-white">
        <input type="text" readOnly value={selectedFolderPaths} title={selectedFolderPaths || "No folder selected"} aria-label="Selected folder paths" placeholder="No folder selected" className="min-w-0 flex-1 bg-slate-50 px-3 py-2 text-sm text-slate-900" />
        <button type="button" className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap border-l border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50" disabled={busy || loadingIndex || !targetAppId} onClick={() => void selectLocalFolder()}>
          <FolderOpen className="h-4 w-4" aria-hidden="true" />
          <span>Select folder</span>
        </button>
      </div>}
      <button type="button" className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50" onClick={() => void startScan()} disabled={busy || loadingIndex || Boolean(activeJob) || !targetAppId || method !== "upload"}>
        {busy ? "Working..." : method === "agent" ? "Generate scan configuration" : "Scan"}
      </button>
      <div className="relative">
        <button ref={scanHelpButton} type="button" aria-label="Scan limits and exclusions" title="Scan limits and exclusions"
          aria-expanded={scanHelpOpen} aria-controls="scan-limits-help" onClick={() => setScanHelpOpen((current) => !current)}
          onKeyDown={(event) => { if (event.key === "Escape") setScanHelpOpen(false); }}
          className="inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white p-2 text-slate-600 transition hover:bg-slate-50">
          <HelpCircle className="h-4 w-4" aria-hidden="true" />
        </button>
        {scanHelpOpen && <div id="scan-limits-help" role="region" aria-label="Scan limits and exclusions"
          className="absolute right-0 top-full z-50 mt-2 max-h-[calc(100vh-2rem)] w-72 max-w-[calc(100vw-6rem)] overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-700 shadow-2xl sm:w-96"
          onKeyDown={(event) => { if (event.key === "Escape") { setScanHelpOpen(false); scanHelpButton.current?.focus(); } }}>
          <div className="flex items-start justify-between gap-3">
            <h4 className="font-semibold text-slate-950">Scan limits and exclusions</h4>
            <button type="button" className="rounded p-1 text-slate-500 hover:bg-slate-100" aria-label="Close scan limits help"
              onClick={() => { setScanHelpOpen(false); scanHelpButton.current?.focus(); }}><X className="h-4 w-4" aria-hidden="true" /></button>
          </div>
          <p className="mt-3">50,000 supported files, 512 MB source text, 5 MB per file and 250,000 chunks. Dependencies, generated directories, hidden files and common secret filenames are excluded, but review folders for secrets yourself.</p>
        </div>}
      </div>
    </div>
  );
  return (
    <div className="space-y-5">
      {askTarget && <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/30 p-4 backdrop-blur-sm"
        onMouseDown={(event) => { if (event.target === event.currentTarget) closeAskDialog(); }}>
        <div ref={askDialog} role="dialog" aria-modal="true" aria-labelledby="ask-codebase-title" aria-describedby="ask-codebase-description"
          className="relative max-h-[calc(100vh-2rem)] w-full max-w-2xl overflow-y-auto rounded-lg border border-slate-200 bg-white p-6 shadow-xl"
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); closeAskDialog(); }
            if (event.key === "Tab") {
              const elements = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), textarea:not(:disabled)"));
              if (!elements.length) return;
              if (event.shiftKey && (document.activeElement === elements[0] || !event.currentTarget.contains(document.activeElement))) {
                event.preventDefault(); elements[elements.length - 1].focus();
              } else if (!event.shiftKey && (document.activeElement === elements[elements.length - 1] || !event.currentTarget.contains(document.activeElement))) {
                event.preventDefault(); elements[0].focus();
              }
            }
          }}>
          <ModalCloseButton onClick={closeAskDialog} />
          <div className="flex items-center gap-3 pr-10">
            <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white"><MessageSquareText className="h-5 w-5" aria-hidden="true" /></span>
            <div className="min-w-0">
              <h3 id="ask-codebase-title" className="text-lg font-semibold text-slate-950">Ask about this codebase</h3>
              <p className="break-all text-sm text-slate-500">{askTarget.name}</p>
            </div>
          </div>
          <p id="ask-codebase-description" className="mt-4 text-sm text-slate-600">Answers use retrieved code from this codebase and may be incomplete. Verify the cited source before acting.</p>
          <textarea ref={questionInput} aria-label="What would you like to understand?" className={`${inputClass} mt-3`} rows={3} maxLength={2000}
            value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="What would you like to understand?" disabled={asking} />
          <button type="button" className={`${buttonClass} mt-2 inline-flex items-center gap-2`} onClick={() => void ask()} disabled={asking || !question.trim()}>
            {asking && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}{asking ? "Asking..." : "Ask"}
          </button>
          {askError && <p role="alert" className="mt-4 text-sm text-red-700">{askError}</p>}
          {answer && <div className="mt-4 space-y-3 text-sm text-slate-700">
            <p className="whitespace-pre-wrap">{answer.answer}</p>
            <div><strong>Retrieved sources</strong><ul className="mt-1 list-inside list-disc">{answer.sources.map((source, i) => <li key={`${source.source}-${source.path}-${source.startLine}-${i}`}>{source.source}/{source.path}:{source.startLine}-{source.endLine}</li>)}</ul></div>
          </div>}
        </div>
      </div>}
      {deleteTarget && <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/30 backdrop-blur-sm">
        <div role="dialog" aria-modal="true" aria-labelledby="delete-codebase-title" aria-describedby="delete-codebase-message"
          className="relative mx-4 max-w-md rounded-lg border border-slate-200 bg-white p-6 shadow-xl"
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); closeDeleteDialog(); }
            if (event.key === "Tab") {
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
              if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons[buttons.length - 1]?.focus(); }
              else if (!event.shiftKey && document.activeElement === buttons[buttons.length - 1]) { event.preventDefault(); buttons[0]?.focus(); }
            }
          }}>
          <ModalCloseButton onClick={closeDeleteDialog} />
          <h3 id="delete-codebase-title" className="text-base font-semibold text-slate-950">Please confirm</h3>
          <p id="delete-codebase-message" className="mt-2 text-sm text-slate-600">Delete &quot;{deleteTarget.name}&quot; and all its indexed code and embeddings?</p>
          <div className="mt-6 flex justify-end gap-3">
            <button ref={cancelDeleteButton} type="button" className="rounded-lg px-4 py-2 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-100" onClick={closeDeleteDialog}>Cancel</button>
            <button type="button" className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-red-700"
              onClick={() => { const folder = deleteTarget; closeDeleteDialog(); void removeCodebase(folder); }}>Delete</button>
          </div>
        </div>
      </div>}
      <section className="rounded-lg border border-slate-300 bg-white p-6">
        <h2 className="text-xl font-semibold text-slate-950">Codebase Scanner</h2>
        <p className="mt-1 text-sm text-slate-600">Index source code for a target application, then ask questions using the saved index.</p>
        <label className="mt-5 block text-sm font-semibold text-slate-700" htmlFor="codebase-app">Target app</label>
        <select id="codebase-app" className={`${inputClass} mt-1`} value={targetAppId} disabled={busy} onChange={(event) => { setDeleteTarget(null); if (askTarget) closeAskDialog(); setTargetAppId(event.target.value); }}>
          <option value="">Select a target app</option>
          {targetApps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
        </select>

        <div className="mt-5 flex flex-wrap gap-2 border-b border-slate-200" role="tablist" aria-label="Scanning method">
          {methods.map((option, position) => <button key={option.id} type="button" role="tab"
            id={`scanner-tab-${option.id}`} aria-controls="scanner-tabpanel" aria-selected={method === option.id}
            tabIndex={method === option.id ? 0 : -1} disabled={busy || loadingIndex || !targetAppId}
            className={`rounded-t-lg border-b-2 px-4 py-2 text-sm font-semibold disabled:opacity-50 ${method === option.id ? "border-blue-600 text-blue-700" : "border-transparent text-slate-600 hover:bg-slate-50"}`}
            onClick={() => { setMethod(option.id); setUploadHelpOpen(false); setScanHelpOpen(false); setMessage(""); setError(""); }}
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const next = event.key === "Home" ? 0 : event.key === "End" ? methods.length - 1
                : (position + (event.key === "ArrowRight" ? 1 : -1) + methods.length) % methods.length;
              setMethod(methods[next].id);
              setUploadHelpOpen(false);
              setScanHelpOpen(false);
              document.getElementById(`scanner-tab-${methods[next].id}`)?.focus();
            }}>
            {option.title}
          </button>)}
        </div>
        <input ref={folderInput} type="file" multiple className="hidden" onChange={addLocalFolder} />

        <div role="tabpanel" id="scanner-tabpanel" aria-labelledby={`scanner-tab-${method}`}>
        {method === "agent" && <p className="mt-4 text-sm text-amber-800">This method is temporarily unavailable while per-codebase scanning is being updated.</p>}
        {method === "direct" && <section className="mt-4 rounded-lg border border-blue-200 bg-blue-50/30 p-4" aria-labelledby="direct-heading">
          <h3 id="direct-heading" className="font-semibold text-slate-900">Direct folder / network-share setup</h3>
          <p className="mt-1 text-sm text-slate-600">Enter absolute paths as seen by the machine running <code>jobs:codebase</code>, not paths on your browser computer. The same worker reads local disks and mounted network shares. No complete source files are uploaded or saved in Scout; chunks and embeddings are saved.</p>
          <label htmlFor="direct-name" className="mt-4 block text-sm font-semibold text-slate-700">Codebase name <span aria-hidden="true">*</span></label>
          <input id="direct-name" className={`${inputClass} mt-1`} value={directName} maxLength={255} disabled={busy || !canConfigureDirect || loadingIndex || !targetAppId}
            onChange={(event) => setDirectName(event.target.value)} placeholder="Enter a unique name for this codebase" />
          <label htmlFor="direct-folder" className="mt-4 block text-sm font-semibold">Worker-accessible folder path</label>
          <div className="mt-1 flex gap-2">
            <input id="direct-folder" className={inputClass} value={shareInput} disabled={busy || !canConfigureDirect || loadingIndex || !targetAppId} onChange={(event) => setShareInput(event.target.value)} placeholder="C:\Projects\Orders or \\fileserver\code\Orders" />
            <button type="button" className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
              disabled={busy || !canConfigureDirect || !targetAppId || loadingIndex || Boolean(activeJob)} onClick={() => void startDirectScan()}>{busy ? "Working..." : "Scan"}</button>
          </div>
          <div className="mt-4 rounded border border-slate-200 bg-white p-3 text-sm text-slate-700">
            <strong>Server-approved roots</strong>
            {approvedRoots.length ? <ul className="mt-1 list-inside list-disc">{approvedRoots.map((root) => <li className="break-all" key={root}>{root}</li>)}</ul> : <p className="mt-1 text-amber-800">No roots configured. A server administrator must set CODEBASE_SCANNER_SHARE_ROOTS for this company before direct scanning is available.</p>}
            <p className="mt-2">Company admins can scan folders inside these roots. This page cannot expand server filesystem permissions. Scout web and worker processes must see these paths and have read permission; mount or authenticate network shares using their operating-system service accounts.</p>
            {!canConfigureDirect && <p className="mt-2 text-amber-800">Ask a company administrator to scan a new direct folder. You can rescan direct codebases already listed for this app.</p>}
          </div>
          <details className="mt-3 text-sm text-slate-700"><summary className="cursor-pointer font-semibold">First-time worker and network-share help</summary>
            <ol className="mt-2 list-inside list-decimal space-y-1">
              <li>On the Scout server, apply migrations and configure the app&apos;s embedding provider in AI Configuration.</li>
              <li>Allowlist company-specific parent folders in CODEBASE_SCANNER_SHARE_ROOTS. Restart the web app and worker after changing it.</li>
              <li>Run <code>npm run jobs:codebase</code> as a persistent service with read access to the selected folders.</li>
              <li>Enter a codebase name and folder path, then click Scan. The path is saved with the codebase after a successful scan. You may close the page once the scan is queued.</li>
            </ol>
            <p className="mt-2">No share password is stored by this page. The local-agent method for folders not visible to Scout is currently unavailable.</p>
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
            <p className="mt-2 text-sm text-slate-600">Enter a unique codebase name and select one folder. Selecting a folder does not upload files; click Scan to start. For a rescan, click its icon and select the original folder again; upload starts after selection. Keep this page open until uploads are queued. Browsers do not reveal full local paths, so check that you have selected the correct folder even when folders have the same name.</p>
            <p className="mt-2 text-sm text-slate-600">Chrome and Edge on HTTPS or localhost use a folder picker and read files only after Scan. Other browsers use a file picker that may say &quot;Upload&quot; and count local files during selection; that browser prompt does not send files to Scout.</p>
          </div>}
          <p className="mt-1 text-sm text-slate-600">Select your codebase folder.</p>
          <label htmlFor="codebase-name" className="mt-4 block text-sm font-semibold text-slate-700">Codebase name <span aria-hidden="true">*</span></label>
          <input id="codebase-name" type="text" required maxLength={255} className={`${inputClass} mt-1`}
            value={codebaseName} onChange={(event) => setCodebaseName(event.target.value)} disabled={busy || loadingIndex || !targetAppId}
            placeholder="Enter a unique name for this codebase" />
          {scanControls}
          {uploadProgress && <div role="status" className="mt-3 text-sm text-slate-700">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-blue-700" aria-hidden="true" />
              <span>{uploadProgress.phase === "preparing" ? "Preparing files for upload..."
                : uploadProgress.phase === "uploading" ? `Uploading files: ${uploadProgress.completed.toLocaleString()} of ${uploadProgress.total.toLocaleString()} received.`
                : uploadProgress.phase === "queueing" ? "Upload complete. Queueing scan..."
                : "Cleaning up the incomplete upload..."}</span>
            </div>
            {uploadProgress.phase === "uploading" && <progress aria-label="Files uploaded" value={uploadProgress.completed} max={uploadProgress.total} className="mt-2 h-2 w-full accent-blue-700" />}
          </div>}
        </section>}
        </div>
        {job?.method === "direct" && (activeJob || job.status === "completed") && <p role="status" className="mt-4 text-sm text-slate-700">
          {job.status === "queued" ? `Direct scan of "${job.sourceLabel}" is queued.`
            : job.status === "completed" ? `Direct scan of "${job.sourceLabel}" completed: ${job.processedFiles.toLocaleString()} files processed.`
            : `Direct scan of "${job.sourceLabel}" is ${job.status}: ${job.processedFiles.toLocaleString()} files processed.`}
        </p>}
        {activeJob && <button type="button" className="mt-4 text-sm text-red-700 underline" disabled={busy} onClick={cancelScan}>Cancel scan</button>}
        {job?.status === "failed" && job.errorMessage && <p role="alert" className="mt-4 text-sm text-red-700">Scan failed: {job.errorMessage}</p>}
        {error && <p role="alert" className="mt-4 text-sm text-red-700">{error}</p>}
        {message && <p role="status" className="mt-4 text-sm text-green-700">{message}</p>}
      </section>
      {index && <section className="rounded-lg border border-slate-300 bg-white p-6 text-sm text-slate-700" aria-labelledby="scanned-codebases-heading">
          <h3 id="scanned-codebases-heading" className="mb-2 font-semibold text-slate-900">Scanned codebases</h3>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-300 text-slate-900">
                <tr>
                  <th scope="col" className="px-3 py-2 font-semibold">Sno</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Codebase name</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Folder</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Scan method</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Files</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Last scanned</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {index.folders.map((folder, position) => <tr key={folder.id}>
                  <td className="px-3 py-2">{position + 1}</td>
                  <th scope="row" className="break-all px-3 py-2 font-medium text-slate-900">{folder.name}</th>
                  <td className="break-all px-3 py-2">{folder.folderName}</td>
                  <td className="px-3 py-2">{methods.find((option) => option.id === folder.method)?.title ?? folder.method}</td>
                  <td className="px-3 py-2">{folder.fileCount.toLocaleString()}</td>
                  <td className="whitespace-nowrap px-3 py-2">{new Date(folder.scannedAt).toLocaleString()}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <button type="button" aria-label={`Rescan ${folder.name}`} title="Rescan" disabled={busy || loadingIndex || Boolean(activeJob) || folder.method === "agent"}
                      className="rounded p-2 text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                      onClick={() => {
                        if (folder.method === "direct") { setMethod("direct"); void startDirectScan(folder); }
                        else { setMethod("upload"); void selectLocalFolder(folder); }
                      }}><RefreshCw className="h-4 w-4" aria-hidden="true" /></button>
                    <button type="button" aria-label={`Delete ${folder.name}`} title="Delete" disabled={busy || loadingIndex || Boolean(activeJob)}
                      className="rounded p-2 text-red-700 hover:bg-red-50 disabled:opacity-50"
                      onClick={(event) => { deleteButton.current = event.currentTarget; setDeleteTarget(folder); }}><Trash2 className="h-4 w-4" aria-hidden="true" /></button>
                    <button type="button" aria-label={`Ask about ${folder.name}`} title="Ask about this codebase" disabled={busy || loadingIndex}
                      className="rounded p-2 text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
                      onClick={(event) => { askButton.current = event.currentTarget; setQuestion(""); setAnswer(null); setAskError(""); setAskTarget(folder); }}><MessageSquareText className="h-4 w-4" aria-hidden="true" /></button>
                  </td>
                </tr>)}
              </tbody>
            </table>
          </div>
      </section>}
    </div>
  );
}
