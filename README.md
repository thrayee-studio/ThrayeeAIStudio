# Thrayee AI Studio

Thrayee AI Studio is a private workspace for managing landscape projects from the first project record through photo and video work, creative production, human review, and delivery. Each account sees only its own workspace data. Original media is kept separately from generated or edited outputs.

This guide explains how the application is put together and how to use every screen. Optional AI and social features are clearly identified where they need external services that are not included or enabled by default.

## Architecture at a glance

The browser talks to the Express API on the same origin. The API authenticates each request, checks authorization, and coordinates MySQL records and private files. Long-running media work is handed to separate workers rather than being performed in a normal web request.

```mermaid
flowchart LR
  Browser["React + Vite browser UI"] -->|"same-origin HTTPS /api"| Web["Express web application"]
  Web --> Auth["Authentication, authorization, validation"]
  Auth --> MySQL[("MySQL: users, projects, jobs, reviews, campaigns")]
  Auth --> Files["Private persistent media directory"]
  Web --> GPU["Optional photo job service"]
  GPU --> RunPod["Optional compatible RunPod endpoint"]
  Web --> Video["Separate FFmpeg video worker"]
  Video --> MySQL
  Video --> Files
  Video -. optional generation .-> RunPod
  Web -. optional text / audio .-> AI["Configured AI provider"]
  Web -. when adapters are supplied .-> Social["Official social platform APIs"]
```

### Main components

| Component | Responsibility |
| --- | --- |
| `src/` | React interface, navigation, screen state, forms, previews, and API client. Vite serves it during development and builds the production assets. |
| `server/` | Express application, authentication, API routes, domain services, validation, authorization, and worker coordination. |
| `server/mysql-db.ts` and `server/database-client.ts` | MySQL connection and shared database interface. The live application uses MySQL; SQLite is used only by test fixtures. |
| `migrations-mysql/` | Ordered MySQL schema migrations for application records. The web app and workers use the configured MySQL database. |
| `STORAGE_PATH` | Private filesystem location for uploaded originals and derived media. Files are stored separately from MySQL rows and are not served as a public static directory. |
| `gpu-service/` | Optional persistent API/queue for photo-processing work and the RunPod adapter. It does not contain image models or model weights. |
| `video-service/` | Separate API/worker for video rendering with FFmpeg/ffprobe and optional image-to-video submission. |
| `tests/` | API, workflow, storage, and worker tests. A small SQLite adapter makes database tests fast without changing the production database choice. |

### How a request becomes a saved result

1. A user takes an action in a screen, such as saving a project, uploading media, submitting a render, or approving an asset.
2. The browser sends an authenticated same-origin request to `/api`.
3. Express checks the session, input shape, ownership, and applicable workflow rules.
4. The service writes structured records to MySQL and, for files, uses the configured private storage adapter.
5. If work requires a separate worker, the web app records a job and calls the private worker using a shared service token. The worker stores progress and results in the same MySQL database and shared media volume.
6. The browser refreshes the persisted status. A generated result is still private and reviewable; it is not automatically published.

## First use and sign-in

When the database is enabled, the authentication screen shows either administrator setup (before the first account exists) or the sign-in form. The first administrator is created through the setup screen. The setup endpoint requires a private `SETUP_TOKEN`; setup locks once the first account exists. Use a valid email address and a password of at least 12 characters. After setup, remove or rotate the setup token in the hosting environment.

Passwords are salted and hashed on the server. Sessions use random identifiers in an `HttpOnly` cookie; only a hash of the session identifier is stored in MySQL. Sessions expire after seven days and are revoked when a user signs out or changes their password.

When persistence is explicitly disabled, or no MySQL database is configured, the app displays a database-free status screen instead of the workspace. It does not keep project data in memory or allow saved-data features in this mode.

## Using each screen

The sidebar is the main navigation. The top bar provides a shortcut to create a project, the account menu, and a notifications popover. The notifications popover is currently a placeholder, not a live job-notification feed.

### Dashboard

The Dashboard is the workspace overview. Its cards summarize project counts, uploaded photos, processing jobs, and pending approvals. Recent project cards open the corresponding Project workspace. Use **New project** or **Start a new project** to create the first record; **View all projects** opens the project library.

### Projects

Projects is the searchable library of landscape work. Search by project name, client, or location; filter by project status and category; and switch to archived projects when needed. Open a project card to manage its photographs and history. Create, edit, archive, and restore project records here. Archiving hides a project from active work but does not delete its files.

### Project workspace

The Project workspace is the home for one landscape project:

1. Review the project name, client, location, description, project status, and workflow status. Use **Edit project** to change its details.
2. Add JPEG, PNG, or WebP photographs by choosing files or dropping them into the upload area. Uploads are shown individually with progress and a retry action for failures.
3. Select a cover photograph for the project. Open a thumbnail to view its original.
4. Review the activity timeline for uploads, processing, reviews, creative exports, and other recorded actions.

Images are stored as private, immutable originals. Duplicate image content is rejected within a project. A photo can be deleted only before a processing job has been created; after processing begins, the original is retained as source history.

### Media Library

The Media Library is a workspace-wide view of original project photographs. Use it to browse the source images and open the project they belong to. It is an index of originals, not a general-purpose upload location; add new images from the relevant Project workspace.

### AI Photo Studio

Use AI Photo Studio to prepare a source image for a landscape-cleaning workflow:

1. Choose a project and one of its original photos.
2. Select restrained image adjustments such as exposure, contrast, white balance, sharpness, noise reduction, natural color, or output scale.
3. Submit an analysis job. The original remains unchanged.
4. Review the proposed image and unwanted-material mask. Use the mask editor to mark areas for removal and areas to protect.
5. Submit the reviewed mask for cleaning, then compare the result with the original. The result is a separate asset and must be reviewed before downstream use.

This screen needs the separately deployed photo job service. **The repository does not include segmentation/inpainting models, weights, or the RunPod worker handler.** Without a compatible service and endpoint, AI processing is unavailable and must not be treated as completed work.

### Creative Studio

Creative Studio has three tabs:

- **Create:** Start a campaign linked to a project, choose a supported social format, select an image and layout, write the headline/caption and call to action, and adjust the preview. Approved processed images are offered by default. Using an original that has not been approved requires explicitly enabling originals. Save the campaign and export a PNG when the design is ready.
- **Campaigns:** Browse saved campaigns and reopen one to continue editing. Campaign exports are revision-bound: changing the campaign after export makes the prior creative no longer the current version for packages, while preserving its review history.
- **Brand settings:** Maintain logo, visual preferences, call to action, and contact details. The supplied Thrayee Studio brand name and default contact identity are prefilled. The uploaded logo is kept as an immutable private original.

Built-in formats include portrait, story/reel cover, square, YouTube thumbnail/community, carousel, and before-and-after layouts. Layouts can be saved as reusable templates. Optional AI copy generation requires a configured server-side OpenAI-compatible text endpoint. Review generated copy for accuracy; the model is not a source of verified project facts.

### Video Studio

Choose a project, then use one of the two workflow tabs:

- **Edit footage:** Upload project clips, background music, and voice-over audio. Add clips or project photographs to the timeline, arrange segments, set trim points or photo-slide duration, and configure transitions, framing, visual treatment, text, logo, and subtitles. Adjust source, music, and narration tracks and preview them. Submit a render only when the timeline is ready.
- **Image to video:** Submit an explicitly selected source image and generation settings to a configured image-to-video endpoint. This is separate from standard timeline editing and is unavailable until the worker, endpoint, and credentials are configured.

The screen also supports a voice-over script, optional generated speech, and audio transcription with editable timed subtitles. Speech and transcription require `OPENAI_API_KEY`; uploaded audio remains available without those features. Rendering requires the separate `video-service/` process with FFmpeg and ffprobe. The worker and web app must use the same MySQL database and the same persistent media directory mounted at the same path. A render creates a separate result and does not alter source clips or photos.

### Social Publishing

Social Publishing is the workspace for account connections, drafts, schedules, approval, and publication-job status. When a provider integration is configured, connect an account, prepare a draft or future schedule, review the exact text/media references, and explicitly approve it before queuing publication. Editing the post invalidates the previous approval. The page shows user-level counts; administrators also see aggregate job counts without other users' captions, media URLs, or account details.

Disconnecting an account clears its stored OAuth tokens but retains the post and publication history. OAuth state is expiring, one-time, and user-bound; tokens are encrypted at rest by the application. Social publishing is **not ready for live accounts by default**: official Instagram/YouTube adapters, platform app review, credentials, scopes, account eligibility, and a provider-compatible media URL strategy still have to be supplied and tested. No post is sent unless an adapter confirms provider success.

### Approval Center

The Approval Center gathers reviewable originals and generated assets from across the workspace, including photo results, creative exports, and completed video renders. Filter the queue, open an item's project, compare its version and history, and record a decision. Available decisions include approve, reject, or request changes with a comment; general comments can also be added.

Each decision applies to a particular immutable asset version. A regenerated or superseded asset must be reviewed as its own version. Failed photo/video jobs are shown separately when available and can be retried from the queue.

Use the project selector and export controls to download either the current approved project package or selected approved items. The package excludes pending, rejected, stale, and superseded versions. Export downloads do not publish anything to a social network.

### Settings

Settings updates the signed-in user's display name and email address and allows a password change. A successful password change signs out other active sessions. Account role is displayed for reference; member/admin roles do not grant one user access to another user's projects or content.

## Feature workflows and data boundaries

### Projects, media, and activity

Projects are the organizing unit for landscape records, source photos, video/audio uploads, generated assets, and activity. MySQL stores searchable metadata, relationships, and job/review state. The private filesystem stores the actual files. Storage keys are server-generated; uploaded originals are not overwritten by edits or generation. Back up MySQL and the media directory together so database references continue to resolve after a restore.

### Photo processing

The web application records a job and calls the authenticated photo service. That service manages a persistent queue and can submit/poll a configured RunPod endpoint. The web app validates returned image and mask signatures, dimensions, and alignment before recording assets. A valid integration must follow the typed request/response contract in `gpu-service/runpod.ts`; model selection, deployment, licensing, and the custom endpoint handler are external responsibilities.

### Creative production

Campaign data, chosen source references, layout/template, copy, and export revision are saved in MySQL. PNG exports are separate private assets. The canvas composes a new image; it does not alter the project photo or brand logo. Campaign export and review are separate steps.

### Video and audio

The web app stores upload/job records and asks the separate video worker to perform rendering. The worker builds FFmpeg commands for the submitted timeline, audio tracks, subtitles, and output format. It validates and stores the result separately from its inputs. Audio speech/transcription calls, when enabled, go from the server to the configured provider; their credentials are never sent to the browser.

### Human review and delivery

Approval records, comments, asset versions, and workflow history are persisted. Package generation selects current approved versions and streams a ZIP from the web server. The project's activity timeline combines these workflow events so users can understand what happened to each project and its outputs.

## Repository map

```text
src/
  App.tsx                    App bootstrap, authentication state, and screen routing
  api.ts                     Typed browser-to-server API calls
  components/                Shared shell, navigation, dialogs, and reusable UI
  pages/                     Dashboard and feature screens
server/
  app.ts                     Express app and route composition
  index.ts                   Web server entry point
  mysql-db.ts                Production MySQL client
  database-client.ts         Shared typed database interface
  video.ts, creative.ts      Feature routes and server-side workflows
  social-publishing*.ts      Social publishing service and API routes
  audio-ai.ts, subtitles.ts Audio provider integration and subtitle handling
migrations-mysql/            Production MySQL schema migrations
migrations/                  SQLite schemas used only by regression tests
gpu-service/                 Optional photo-processing queue and adapter
video-service/               Separate FFmpeg/video worker and adapter
tests/                       API, service, worker, and workflow tests
```

## Local development

Requirements: Node.js 20.19+ or 22.12+ and npm.

1. Copy `.env.example` to `.env`. Never commit `.env` or paste its secrets into chat or logs.
2. Set `DATABASE_MODE=mysql`, provide a MySQL `DATABASE_URL`, and set a private `SETUP_TOKEN` of at least 32 characters. The application does not fall back to a runtime SQLite database.
3. Install packages with `npm install`.
4. Run `npm run dev`. Vite serves the UI at `http://127.0.0.1:5173` and proxies `/api` requests to the Express development server.
5. Open the UI and create the first administrator through the setup screen.
6. Use `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` to validate changes.
7. For a production-style local run, set `NODE_ENV=production`, run `npm run build`, then `npm start`. The API serves the built UI on `PORT` (3001 by default).

## Deployment architecture

The web application is intended for a single Node.js instance with persistent writable media storage. MySQL provides durable application records; it does not store the image/video bytes. `STORAGE_PATH` must survive restarts and deployments. The current storage adapter is local-filesystem based; multiple web instances need shared durable storage and a shared rate-limit strategy, neither of which is configured here.

For production:

1. Build with `npm ci && npm run build` and start the web app with `npm start`.
2. Set `NODE_ENV=production`, `DATABASE_MODE=mysql`, `DATABASE_URL`, `STORAGE_PATH`, and the hosting `PORT` in private runtime configuration.
3. Serve through HTTPS. Production session cookies are `Secure`; preserve the public `Host` header and configure `TRUST_PROXY_HOPS` to match the real trusted proxy chain. Do not loosen origin checking or enable wildcard CORS to work around proxy errors.
4. Set `SETUP_TOKEN` before first startup, create the administrator, then remove or rotate the token. Setup locks once an account exists.
5. Set proxy request-body limits high enough for the configured upload sizes. Confirm the hosting plan supports persistent processes, writable disk, the intended upload sizes, and long enough ZIP downloads.
6. Keep media outside public static directories. Back up the media volume and MySQL database together, and verify that both can be restored.
7. Monitor `GET /api/health`.
8. Deploy `gpu-service/` and `video-service/` only on infrastructure that supports their persistent processes, private networking, shared MySQL, and durable storage. Do not expose worker ports publicly.

If setup or another API request reports **“Request origin does not match this application”**, check that the reverse proxy preserves the external host and HTTPS scheme and that `TRUST_PROXY_HOPS` matches the actual proxy chain. The social OAuth callback has a narrow exception for its exact top-level callback paths, protected by one-time user-bound state; it is not a general cross-origin allowance.

## Optional services and configuration

Unset optional integration variables leave the corresponding feature unavailable; the UI should report that state instead of claiming a job succeeded.

| Variable | Purpose |
| --- | --- |
| `PORT`, `HOST` | Express listen port and interface. Production hosts commonly provide `PORT`; `HOST` may need to be `0.0.0.0`. |
| `DATABASE_MODE`, `DATABASE_URL` | Select MySQL mode and provide the private `mysql://` connection string. |
| `STORAGE_PATH` | Private persistent media directory used by the web app. |
| `MAX_UPLOAD_BYTES`, `MAX_VIDEO_UPLOAD_BYTES` | Per-file image limit (default 25 MiB) and video/audio limit (default 250 MiB). |
| `TRUST_PROXY_HOPS` | Number of trusted reverse proxies in front of Express. Match hosting topology; do not guess. |
| `SETUP_TOKEN` | Private first-administrator setup token; at least 32 characters and remove/rotate after setup. |
| `GPU_SERVICE_URL`, `GPU_SERVICE_TOKEN` | Private web-to-photo-service address and shared bearer token. |
| `GPU_SERVICE_HOST`, `GPU_SERVICE_PORT`, `GPU_STORAGE_PATH` | Photo-service listen settings and durable private worker storage. |
| `GPU_MAX_CONCURRENT_JOBS`, `GPU_RETRY_LIMIT` | Photo-worker concurrency and retry bounds. |
| `RUNPOD_API_KEY`, `RUNPOD_ENDPOINT_ID` | Photo-service credentials and compatible endpoint ID. |
| `TEXT_GENERATION_URL`, `TEXT_GENERATION_API_KEY`, `TEXT_GENERATION_MODEL` | Server-side OpenAI-compatible endpoint for optional creative copy. Require HTTPS except localhost in development. |
| `OPENAI_API_KEY`, `OPENAI_TRANSCRIPTION_MODEL`, `OPENAI_TTS_MODEL` | Optional server-side transcription/speech credentials and models. |
| `VIDEO_SERVICE_URL`, `VIDEO_SERVICE_TOKEN` | Private web-to-video-worker address and shared bearer token. |
| `VIDEO_SERVICE_HOST`, `VIDEO_SERVICE_PORT`, `VIDEO_STORAGE_PATH` | Video-worker listen settings and path to the exact same media volume as the web app. |
| `VIDEO_MAX_CONCURRENT_JOBS`, `VIDEO_RETRY_LIMIT` | Video-worker concurrency and retry bounds. |
| `FFMPEG_PATH`, `FFPROBE_PATH`, `VIDEO_FONT_PATH` | Executable/font locations on the video worker. |
| `VIDEO_RUNPOD_API_KEY`, `VIDEO_RUNPOD_ENDPOINT_ID`, `VIDEO_GENERATION_MODEL` | Optional video-generation provider configuration on the video worker. |
| `SOCIAL_TOKEN_ENCRYPTION_KEY` | Private AES-256-GCM key for OAuth tokens (64 hexadecimal characters or 32 base64-encoded bytes); only useful after provider adapters are supplied. |

See `.env.example` for the full variable list and local defaults. Keep all service credentials server-side; never expose them as Vite/client variables.

### Running the separate workers

- **Photo jobs:** Build the project and run `npm run start:gpu` in a separate process after configuring the photo service variables. The service needs durable `GPU_STORAGE_PATH`, shared MySQL, and private access from the web app. A RunPod endpoint alone is not the persistent queue/API and must implement the documented adapter contract.
- **Video jobs:** Run `npm run start:video` in a separate process/container with FFmpeg and ffprobe available. Set `VIDEO_STORAGE_PATH` to the same mounted directory used by the web app's `STORAGE_PATH`. The supplied video Dockerfile includes FFmpeg dependencies and runs as the non-root `node` user; make the shared volume writable for that user.
- **AI copy, speech, and transcription:** Configure provider credentials only on the web server. Requests send the selected prompt or audio to the configured external service; check its current privacy, retention, and billing terms before enabling.

## Security, privacy, and known limitations

- Runtime persistence is MySQL-only. The legacy SQLite migration set and SQLite adapter are for tests, not production data storage or automatic migration.
- Authenticated API operations are owner-scoped. The `admin` role can see aggregate social publishing metrics, not other users' project content.
- Browser-origin validation applies to API requests. The social OAuth callback exception is limited to exact provider callback paths and remains protected by expiring one-time state.
- Passwords use salted scrypt hashes. Session IDs are random and stored as hashes; cookies are HTTP-only and same-site.
- Uploads are size/type/signature checked, assigned server-generated storage keys, and checked for duplicate content. These controls are not malware scanning.
- Original media remains immutable. Derived assets, exports, and render outputs are stored separately and private until reviewed.
- MySQL and the media directory must be backed up and restored together. Local filesystem storage is not object storage and is not suitable for independent multi-instance disks.
- Rate limiting uses in-process state; horizontally scaled production needs a shared rate-limit store.
- The repository does not bundle photo models/weights, a RunPod worker handler, an external text provider, an image-to-video endpoint, official Instagram/YouTube publishing adapters, or platform approval/credentials.
- Tests use synthetic inputs and fake providers where needed. They do not prove live GPU processing, production FFmpeg performance, external social publication, or deployment behavior on a specific hosting plan.

## Validation and CI

`npm run build` runs TypeScript checks for the browser, server, GPU service, and then builds the Vite frontend. `npm run lint` runs ESLint. `npm test` runs the Node test suite. GitHub Actions runs the repository checks on pushes and pull requests using Node.js 22.
