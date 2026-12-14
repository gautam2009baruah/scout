# Scout Chatbot

A standalone, configurable chatbot that can be installed on any website.

## Database Configuration

The application has one database contract: `DATABASE_URL`. It does not branch on whether the database is bundled or externally managed.

### Mode 1: Bundled PostgreSQL With pgvector

Copy `.env.example` to `.env.local`, keep the bundled default `DATABASE_URL`, then start the database:

```bash
docker compose up -d postgres
```

The bundled service uses `pgvector/pgvector:pg16` and runs `docker/postgres/init/001-enable-pgvector.sql` on first database creation to enable the `vector` extension.

Default local URL:

```txt
postgresql://scout:scout_password@localhost:5432/scout
```

### Mode 2: External PostgreSQL With pgvector

Set `DATABASE_URL` in the deployment environment to the client-provided PostgreSQL connection string:

```txt
DATABASE_URL="postgresql://app_user:strong_password@db.example.com:5432/scout?sslmode=require"
```

The external database must have pgvector available and the `vector` extension enabled for the target database.

## Admin Authentication Setup

Run the admin auth schema migration:

```bash
npm run db:migrate
```

Create the first company and first owner admin directly via SQL (or your own tooling) — there is no seed script for this.

The migration creates:

- `companies`
- `roles`
- `users`
- `admin_sessions`

Admin sessions are stored in PostgreSQL, issued as HTTP-only cookies, and expire after 15 minutes.

## User Registration

Users are stored in `users` with company and role assignments. Registration creates an activation token and records an activation email in `email_outbox`; the email body contains `/admin/activate?token=...`.

If `SMTP_HOST` is configured, the activation email is sent through SMTP and the outbox record is marked `sent`. Without SMTP, the email remains queued in `email_outbox` for local development and testing.

The user list uses database-level filtering and pagination. Filters are applied in SQL and records are fetched with `LIMIT` and `OFFSET`, so the UI does not load every user for large companies.

## React Or Next.js Component

Import the component and mount it near the root of a customer app:

```tsx
import { ScoutChatbot } from "@/components";

export function AppShell() {
  return (
    <>
      <YourApplication />
      <ScoutChatbot
        variant="floating"
        position="bottom-right"
        assistantName="Acme Assistant"
        theme={{ brandColor: "#111827", accentColor: "#0ea5e9" }}
        onSendMessage={async (message, history) => {
          const response = await fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message, history })
          });

          return response.json();
        }}
      />
    </>
  );
}
```

## Main React Props

- `variant`: `floating` for a fixed launcher widget, or `inline` for embedding inside a page layout.
- `position`: `bottom-right` or `bottom-left` when using the floating variant.
- `assistantName`, `badge`, `subtitle`, `placeholder`: customer-facing copy.
- `theme`: brand and accent colors.
- `quickPrompts`: suggested prompt buttons.
- `initialMessages`: preloaded conversation messages.
- `onSendMessage`: async handler for your future backend API.
- `modeNotice`: optional message shown at the top of the chat.

## RAG Retrieval Defaults

The retrieval pipeline uses hybrid vector plus BM25 search with synonym-aware normalization, reciprocal-rank fusion, reranking, diversity filtering, and multi-step fallbacks.

Default tuning values:

- `RAG_VECTOR_TOP_K=20`
- `RAG_BM25_TOP_K=20`
- `RAG_RERANKER_TOP_K=8`
- `RAG_VECTOR_WEIGHT=0.55`
- `RAG_BM25_WEIGHT=0.45`

Retrieval behavior highlights:

- Procurement-domain synonym expansion for vendor/supplier, PR/requisition, RFP/RFQ/tender, PO/purchase order, contract/agreement/MSA/SOW, invoice/AP, compliance/due diligence, and TPRM.
- Fallback sequence when retrieval returns no evidence: synonym-expanded retry, keyword-only retry, metadata-filter relaxation, then broader document-category scope.
- Final evidence set is deduplicated and near-duplicate resistant, returning diverse chunks with citation metadata (document, section, page, and chunk id).

## Codebase Scanner

After running `npm run db:migrate`, grant the Codebase Scanner module to the
appropriate roles or users. In Administration > Codebase Scanner, select a
target app and use **Browser upload**. Enter a unique, case-insensitive
codebase name, select one folder and click Scan. Selection alone does not
upload files. Chrome and Edge on HTTPS or localhost use a directory picker;
other browsers may show an "Upload" confirmation that only grants local access.
Supported files are uploaded in batches; keep the page open until upload finishes.
Upload progress counts files received in completed batches, and a loading
indicator remains visible while each batch is being sent.
If preparation reports an unreadable file or folder, check that it still exists
and that any links point to existing locations, then reselect the folder and retry.
The scan stops rather than silently omitting the unreadable content.

The saved list appears below all scanning tabs and shows the friendly name,
selected folder name, scan method, file count and last scan. Browsers do not disclose the
full local path. To rescan,
click the row's rescan icon and select the original folder again; uploading
starts after selection. Scanning under an existing name also replaces that
codebase after confirmation. A successful rescan replaces only that codebase;
failed or cancelled scans preserve it and all other codebases. The delete icon
removes that codebase, its chunks, embeddings and related scan jobs.
Use the ask icon on a row to ask questions using only that codebase's indexed
chunks; answers may be incomplete, so verify their cited sources.
Because browsers hide parent paths, Scout cannot distinguish two folders with
the same name; verify the selected folder carefully before rescanning.

In Orchestration Designer, **Code Insight** searches one or more scanned
codebases for the orchestration's target app. Configuring it requires Codebase
Scanner access. Its default input is the incoming email subject and plain-text
body; it can instead use an earlier node's text or extracted data. Later nodes
can reference `{{codeInsight.answer}}` and `{{codeInsight.sources}}` (or the
configured output variable). It searches the saved index, not the live folders,
and returns the most relevant passages rather than an exhaustive analysis.
Rescan after releases and verify citations and suggested fixes. The issue text
and selected code excerpts are sent to the configured AI providers. Image
attachments are not analyzed by this node.

For an automated email, schedule or HTTP-triggered investigation, enable
**Investigate with database data** on Code Insight. Interactive client-player
investigations are not supported. Connect its **Needs data** output to a Database node, that node
to an API Call node, and the API node back to the same Code Insight node.
Publishing requires a Database node connected to **Needs data**.
Connect **Finished** and **Needs review** to their respective next steps.
Choose an active schema on the Database node and set its request-variable path
to `codeInsight.dataRequest` (or the configured Code Insight output name).
Configure the API node normally to execute the generated query and save its
response; set Code Insight's API result path to that response, for example
`apiResult.parsedJson`. Paths are relative to the connected API node's output.
Use separate, non-reserved variables for Code Insight, Database and the API result.
The Database node receives the targeted request, not the full email.

Code Insight can request more data until the configured limit, then routes to
Needs review if it still needs data. Missing inputs, an unavailable index or
schema, invalid AI responses, API errors and missing result paths fail the
execution explicitly. The existing Triggers Monitoring execution detail shows
the repeated node steps and investigation-round numbers. The selected API
results and exposed schema are sent to the configured AI provider. Configure
the database API with appropriate read-only, tenant-scoped permissions. A run's
request/result history is limited to 100,000 serialized characters; exceeding
the limit fails the execution. Investigation state is held in memory during the
run; it does not resume automatically after a process restart.

For **Direct folder / network share**, a company administrator enters a unique
codebase name and one absolute folder path, then clicks Scan. The Scout web
process and scan worker must both be able to access the path. The path is not
scanned until Scan is clicked; it is recorded with the codebase after a
successful scan. The list shows the resolved full path. Scanning the same
resolved path again rescans the existing codebase under its original name.
The row's rescan icon also queues a scan using its saved path; users with access
to the target app can rescan an existing direct codebase. A failed or cancelled
rescan preserves the previous index.

The local scanner agent remains temporarily unavailable while it is updated
for per-codebase indexing. Its configuration guidance below is retained for
future use.

Codebase indexes, chunks, scan jobs and scan settings are scoped by
`target_app_id`; company ownership is resolved through
`company_target_applications`. Migration `085_codebase_target_app_scope.sql`
removes the redundant company columns from existing installations without
discarding scan data. **Migration 086 deletes all previous codebase indexes,
chunks and scan jobs**, as they lack reliable individual folder identities.
Scanner settings are retained. Migration 087 records the scan method for each
codebase; existing post-086 entries are browser uploads. Back up any data you
need before migrating.
Stop the web app and codebase worker, run migrations, then restart both with
the updated code.

Direct folders must be accessible to Scout and explicitly allowlisted per
company via `CODEBASE_SCANNER_SHARE_ROOTS`, a JSON object mapping company IDs
to arrays of absolute paths, for example:

```env
CODEBASE_SCANNER_SHARE_ROOTS={"company-uuid":["/mnt/code-shares"]}
```

On Windows, use JSON-escaped backslashes, for example
`{"company-uuid":["\\\\fileserver\\code"]}`. Replace `company-uuid` with
the company's actual ID and restart Scout and the scan worker after changing
this setting. Scout process accounts need read access to the share.
Symlinks are skipped.
Do not allowlist broad server directories or overlapping roots between
companies: scanner users can read supported files inside their company's roots.

Configure an embedding provider and an AI provider in AI Configuration. Source
text is stored in PostgreSQL and sent to the configured embedding provider;
retrieved code is sent to the AI provider when answering questions. Use only
providers authorized to receive the code. Common generated directories,
hidden files, binary file types and common secret filenames are excluded, but
these filters cannot guarantee that code contains no secrets. Review the
selected folders before scanning.

### Standalone agent downloads

The local-agent scanning method is currently unavailable; the following
installation steps apply when it is re-enabled.

Run `npm run codebase-agent:build` on **Windows x64** to produce the `.exe`,
and run the same command on **Linux x64** to produce the Linux executable.
Packaging requires Node.js 22 or 24 and the project's development dependencies.
Copy `scout-codebase-agent-windows-x64.exe` and
`scout-codebase-agent-linux-x64` from their build machines into
`codebase-agent/dist` on the Scout server. Do not copy intermediate SEA
configuration/blob files. Sign executables according to your organization's
policy before distributing them. The UI shows unavailable platforms explicitly.

Generate a new agent configuration for every scan, transfer it securely with
the executable, and run from a terminal:

```powershell
.\scout-codebase-agent-windows-x64.exe --config scout-agent-config.json
```

```sh
chmod +x ./scout-codebase-agent-linux-x64
./scout-codebase-agent-linux-x64 --config scout-agent-config.json
```

The configuration contains a **secret, scan-scoped credential**, stored only
as a hash on the server, expiring after 24 hours. Do not commit or log it.
Cancel the scan in Scout to revoke upload access. Delete the file after use.
The agent retries identical batches safely, but does not resume a restarted
process: cancel an interrupted scan and generate a fresh configuration. The
agent machine needs outbound HTTPS access to Scout; no inbound ports, share
credentials, database connection, embedding model or AI installation are needed.
HTTP is accepted only for localhost development.

### Background processing and limits

Start `npm run jobs:codebase` as a persistent background process on a machine
with the same Scout environment configuration and access to the database,
configured embedding provider, and allowed network shares. Install the
project's development dependencies as well: the worker uses `tsx` at runtime.
The worker processes queued browser scans and continues after the page is closed.
If the worker stops, another worker can resume a stale job after 30 minutes;
an interrupted upload must be cancelled and started again.

Each scan is limited to 50,000 supported files, 512 MB of source text, 5 MB per file
and 250,000 chunks. Local uploads and intermediate chunks are temporarily
stored in PostgreSQL and removed when the job completes, fails or is
cancelled. Codebases for one target app must use the same embedding provider,
model and dimensions. If that configuration changes, delete the other indexed
codebases before scanning with the new configuration, then add them again. The page's
question feature is a bounded retrieval test, not a complete autonomous
investigation or an orchestration node.

Browser upload requests can be up to 6 MiB including multipart overhead. Any
reverse proxy in front of Scout must allow requests of at least that size.

## Backend Hook Shape

`onSendMessage` receives the latest user message and the visible message history:

```ts
onSendMessage?: (
  message: string,
  history: ScoutChatMessage[]
) => Promise<ScoutChatMessage | string | void>;
```

Return a string for a simple assistant reply, or a `ScoutChatMessage` if you need richer message metadata.

## Universal Embed Config

- `mount`: CSS selector or DOM element where the widget should mount.
- `assistantName`, `badge`, `subtitle`, `placeholder`: customer-facing copy.
- `brandColor`, `accentColor`: customer branding.
- `position`: `bottom-right` or `bottom-left`.
- `width`: default widget width in pixels.
- `heightRatio`: default widget height as a ratio of viewport height. The default is `0.75`.
- `quickPrompts`: suggested prompt buttons.
- `initialMessages`: preloaded conversation messages.
- `apiUrl`: backend endpoint that receives `{ message, history }`.
- `headers`: optional extra request headers for the API call.
- `modeNotice`: optional message shown at the top of the chat.

The universal widget can be dragged by its header, resized from the bottom-right handle, minimized, closed, and restored to its default size and position.
