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
target app and add local folders one at a time. Local folders are uploaded from
the admin's browser; rescan requires selecting them again. Network folders
must be accessible to the Scout server and explicitly allowlisted per company
via `CODEBASE_SCANNER_SHARE_ROOTS`, a JSON object mapping company IDs to
arrays of absolute paths, for example:

```env
CODEBASE_SCANNER_SHARE_ROOTS={"company-uuid":["/mnt/code-shares"]}
```

On Windows, use JSON-escaped backslashes, for example
`{"company-uuid":["\\\\fileserver\\code"]}`. Replace `company-uuid` with
the company's actual ID and restart Scout and the scan worker after changing
this setting. The
Scout process account needs read access to the share. Symlinks are skipped.
Do not allowlist broad server directories or overlapping roots between
companies: scanner users can read supported files inside their company's roots.

Configure an embedding provider and an AI provider in AI Configuration. Source
text is stored in PostgreSQL and sent to the configured embedding provider;
retrieved code is sent to the AI provider when answering questions. Use only
providers authorized to receive the code. Common generated directories,
hidden files, binary file types and common secret filenames are excluded, but
these filters cannot guarantee that code contains no secrets. Review the
selected folders before scanning.

Start `npm run jobs:codebase` as a persistent background process on a machine
with the same Scout environment configuration and access to the database,
configured embedding provider, and allowed network shares. Install the
project's development dependencies as well: the worker uses `tsx` at runtime.
The page uploads local folders in batches; keep it open until
the upload is queued. The worker continues scanning after the page is closed.
If the worker stops, another worker can resume a stale job after 30 minutes;
an interrupted upload must be cancelled and started again.

Each scan is limited to 50,000 supported files, 512 MB in total, 1 MB per file
and 250,000 chunks. Local uploads and intermediate chunks are temporarily
stored in PostgreSQL and removed when the job completes, fails or is
cancelled. A successful rescan replaces the entire index for that target app,
including folders not selected this time; a failed scan preserves the previous
index. Changing the embedding provider or model requires a rescan. The page's
question feature is a bounded retrieval test, not a complete autonomous
investigation or an orchestration node.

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
