# Architecture

Extended local PoC additions: `analyzers/review_signals.py` invokes a separate descriptive-measurement runner; it never imports model libraries into the API or changes detector decisions. `ReviewCheck` records and audio coverage persist in existing ModelRun JSON metadata and are exposed in both report and workflow contracts. No columns or tables were added. See [project/poc-implementation.md](project/poc-implementation.md) for the opt-in launcher, failure reports and remaining scientific limits. New reports no longer label unrelated task-score differences as MODEL_DISAGREEMENT; old reports remain readable.

Current state of the repository. Model specifics are in [models/registry.md](models/registry.md); endpoint contracts in [api.md](api.md).

## System overview

```mermaid
flowchart LR
  subgraph Browser
    UI["Next.js App Router<br/>frontend/app, components"]
    Clients["lib/api.ts<br/>lib/workflow.ts"]
    UI --> Clients
  end

  subgraph API["FastAPI process (backend/.venv, no torch)"]
    Routes["api.py<br/>workflow/routes.py"]
    Jobs["jobs.py<br/>in-memory background jobs<br/>(client polls /v1/jobs/{id})"]
    Auth["auth.py<br/>(employee JWT | Cognito)"]
    Media["media.py<br/>ffprobe / ffmpeg"]
    Analyzers["analyzers/<br/>video, audio, artifacts,<br/>review_signals"]
    Forensics["forensics.py, c2pa_probe.py<br/>non-AI evidence panel"]
    Reporting["reporting.py<br/>build_report"]
    Service["workflow/service.py<br/>state machine, authz, audit"]
    ML["ml/<br/>findings, explainers, assistant"]
    Routes --> Auth
    Routes --> Jobs
    Jobs --> Media
    Jobs --> Analyzers
    Jobs --> Forensics
    Jobs --> Reporting
    Routes --> Service
    Service --> ML
  end

  subgraph Runners["Model runners (backend/.venv-models, torch; scripts/inference/)"]
    EFF["efficientnetb4.py<br/>face manipulation"]
    CF["commfor.py<br/>synthetic video"]
    AAS["aasist.py<br/>synthetic audio"]
    CNN["cnn_artifacts.py<br/>GAN artifacts (all-models)"]
    LFCC["lfcc_lcnn.py<br/>vocoder artifacts (all-models)"]
    SOFT["softnet.py, review_signals.py<br/>supplementary checks"]
  end

  subgraph Storage
    WDB[("Workflow DB<br/>SQLite / PostgreSQL")]
    LDB[("Legacy report store<br/>SQLite data/deeptrace.db")]
    Disk[("Media on disk<br/>data/report-media<br/>(S3 cache when s3)")]
    S3[("S3 bucket<br/>record copy of media<br/>(DEEPTRACE_STORAGE_BACKEND=s3)")]
  end

  Clients -- "HTTPS JSON + Bearer JWT" --> Routes
  Analyzers -- "subprocess, JSON on stdout" --> EFF & CF & AAS & CNN & LFCC & SOFT
  Service --> WDB
  Routes --> LDB
  Routes --> Disk
  Routes -. "s3 backend" .-> S3
  Auth -. "JWKS (cognito mode)" .-> Cognito[(AWS Cognito)]
  ML -. "optional" .-> Gemini[(Google Gemini API)]
  ML -. "optional" .-> Bedrock[(Amazon Bedrock)]
```

Two independently deployable units: the static/standalone Next.js frontend (port 3000) and the FastAPI API (port 8000 locally, 8080 in its container). Docker Compose adds PostgreSQL 16. Analysis runs as an in-memory background job inside the single API process (`jobs.py`): the upload returns a job id and the client polls for the result, so long screenings outlast proxy timeouts. There is no external queue or worker service, and an API restart loses unfinished jobs. The `core` model profile runs EfficientNet-B4, Community Forensics, and AASIST; `all-models` adds CNNDetection, LFCC-LCNN, and SOFTNet. The non-AI forensic panel runs beside the detectors and is reported separately.

## Layers and ownership

| Layer | Location | Responsibility | Must not |
| --- | --- | --- | --- |
| Pages / components | `frontend/app`, `frontend/components` | Rendering, local UI state, upload, playback, review UX | Enforce authorization; compute or reinterpret scores |
| API clients | `frontend/lib/api.ts`, `frontend/lib/workflow.ts` | Typed fetch wrappers, bearer header, `SESSION_EXPIRED` signalling | Hold business rules |
| Routes | `backend/deeptrace/api.py`, `workflow/routes.py` | HTTP parsing, `Depends(require_user)`, error mapping | Contain workflow rules (exception: `/v1/analyze` orchestration lives in `api.py`) |
| Auth | `backend/deeptrace/auth.py` | Issue/validate JWTs, resolve role | — |
| Media prep | `backend/deeptrace/media.py` | MIME allowlist, SHA-256, ffprobe metadata, frame + audio extraction | Run models |
| Detector adapters | `backend/deeptrace/analyzers/` | Invoke runner subprocess, validate JSON, build `ComponentResult`, apply 0.5 development rule for observations | Import torch; persist |
| Model runners | `backend/scripts/inference/` | Load checkpoint strictly, preprocess, infer, emit JSON | Know about HTTP, DB, or users |
| Reporting | `backend/deeptrace/reporting.py` | Summary, observations (`MODEL_DISAGREEMENT`, metadata warnings), methods, limitations | Fuse scores |
| Workflow service | `backend/deeptrace/workflow/service.py` | Persist screening, derive findings, status transitions, report revisions, audit events, authorization | — |
| ML post-processing | `backend/deeptrace/ml/` | `detection_from_component` (findings), explainer payload normalization, case assistant, evaluation math | Import torch; talk to HTTP |
| Persistence | `backend/deeptrace/db/`, `report_store.py` | Tables and sessions | — |

**Where things belong**

- Business/workflow logic → `workflow/service.py`.
- ML inference logic → `scripts/inference/*` (runner) + one adapter class in `analyzers/`.
- Score-to-finding mapping → `ml/detectors.py::detection_from_component`.
- API serialization → Pydantic `response_model`s in `schemas.py` / `workflow/schemas.py`; the workflow service returns plain dicts shaped by `_detail`, `_finding_out`, `_report_out`, etc.
- Persistence → `workflow/service.py` (SQLAlchemy session via `session_scope`/`get_session`) and `report_store.py` (raw `sqlite3`).

## End-to-end trace: video upload

1. **User** picks the Audio or Video tab and the screening questions, drops a file on `/detector` → `components/screening.tsx` `submit()` → `lib/api.ts::analyze()` posts multipart `file`, `media_tab` and repeated `tasks` to `POST /v1/analyze` with `Authorization: Bearer <token>` (token from `sessionStorage`). The progress UI is timer-driven; the request is a single blocking call.
2. **Route** `api.py::analyze` (requires `require_user`) streams the upload to `DEEPTRACE_UPLOAD_DIR` in 1 MB chunks, rejecting > `DEEPTRACE_MAX_UPLOAD_MB` with 413.
3. **Selection** `screening.parse_request` rejects unknown tabs/questions and empty lists (422) before the upload is stored; after probing, `screening.plan` checks them against the media kind (422) and decides which detectors run. Omitting both fields keeps the previous full run.
   **Media** `media.extract_metadata` checks the declared MIME type against `ALLOWED_TYPES` (415 otherwise), hashes the bytes (SHA-256), probes with ffprobe (failures become `extraction_warnings`). `media.prepare_video` writes JPEGs at `fps=1/DEEPTRACE_FRAME_INTERVAL_SECONDS` capped at `DEEPTRACE_MAX_FRAMES`, plus a mono 16 kHz PCM WAV, into a temp dir (frames are skipped when no frame-based question is selected).
4. **Detectors** run through `analyzers/runner.py::run_command` (no shell, 900 s timeout): by default each as a one-shot subprocess, one after another. `DEEPTRACE_MAX_PARALLEL_RUNNERS` runs these independent jobs concurrently, and `DEEPTRACE_MODEL_WORKERS` serves each runner from a warm worker process that keeps its model loaded (see [models/orchestration.md](models/orchestration.md)):
   - face: `EfficientNetVideoAnalyzer` (or `EffortVideoAnalyzer` if `DEEPTRACE_VIDEO_MODEL=effort`) on the frames dir;
   - whole frame: `SceneVideoAnalyzer` (Community Forensics) on the same frames dir;
   - audio: `AASISTAudioAnalyzer` (or Nes2Net) on the extracted WAV.
   Only the selected questions' detectors are started. Alongside them, on its own thread, `forensics.run_forensics` collects the forensic evidence panel (c2pa probe subprocess, ffprobe, ExifTool, box walker, numpy noise floor; no models, see [forensics.md](forensics.md)).
   Each runner prints `{"model_version", "checkpoint", "samples"|"fake_probability", "notes", ...}`; the adapter validates it and returns a `ComponentResult` with `status` ∈ functional / unavailable / error / not_applicable.
5. **Report** `reporting.build_report` assembles an `AdvisoryReport` with one component per detector that ran, `screening` (requested and not-screened questions, plus "Not screened" limitations), `forensics`, `overall_synthetic_confidence=None`, an `evidence_summary`, observations, methods and limitations.
6. **Persistence**
   - `storage.persist_media` saves the upload. Local backend: `DEEPTRACE_REPORT_MEDIA_DIR/<report_id>/<filename>`, stored as that path. S3 backend: `s3://<bucket>/<prefix>/media/<report_id>/<filename>`, stored as that URI, with a disposable local cache under `DEEPTRACE_REPORT_MEDIA_DIR/s3-cache/`. Reads (`resolve_media`) and deletes dispatch on the stored key, so local records stay readable after switching to S3. See [deployment/s3-storage.md](deployment/s3-storage.md).
   - `workflow.service.record_screening` creates `Analysis` (status `AI_SCREENING_COMPLETE`), `MediaFile`, one `ModelRun` per component, `Finding` rows via `ml.detectors.detection_from_component` (one per sample with `raw_score ≥ DEEPTRACE_DECISION_THRESHOLD`), `AttributionArtifact` per finding, `screening`/`forensics` in the first `ModelRun`'s JSON metadata (no new columns), a `Report` whose `ai_original` and `current_body` are the generated sections, an `ai_generated` `ReportRevision`, and audit events.
   - `report_store.save_report` stores the full `AdvisoryReport` JSON in the legacy SQLite DB.
7. **Response** returns the `AdvisoryReport` (with `analysis_id`). Temp upload and frames are deleted in `finally` unless `DEEPTRACE_KEEP_UPLOADS=true`.
8. **Render** `components/report.tsx::ReportView` shows one card per component ("Face manipulation", "AI-generated video", "Synthetic / spoofed speech") with "MODEL SCORE", the threshold-validation note, and frame timelines. "Open workspace" links to `/analyses/{analysis_id}`.
9. **Review** `components/analysis-workspace.tsx` loads `GET /v1/analyses/{id}`, `/report`, `/media` and renders findings grouped by question, the forensic evidence panel (keyframes and spectrogram fetched on demand from `/forensics/*` with the bearer token), attribution (Grad-CAM crops, audio occlusion windows), comments, and the AI draft. Dispositions, comments, report edits, and creating/recreating the report go through `/v1/analyses/{id}/…` and mutate workflow DB state.

## Frontend ↔ backend state

- Backend is the source of truth. Pages fetch on mount (`useEffect` + `Promise.all`), keep results in component state, and patch local state from mutation responses. There is no client cache library or global store beyond `AuthProvider`.
- `AuthProvider` (`components/auth.tsx`) holds token and role in `sessionStorage`; any 401 surfaces as `Error('SESSION_EXPIRED')` and callers invoke `auth.expire()`.
- Two parallel representations of a screening exist: the legacy `Report` (`/v1/reports/{report_id}`) and the workflow `AnalysisDetail` (`/v1/analyses/{analysis_id}`). They are linked by `Analysis.legacy_report_id` / `AdvisoryReport.analysis_id`.

## Workflow state machine (workflow DB)

```text
AI_SCREENING_COMPLETE ("Screening") ─(report/create, owner investigator)─▶ FINALIZED ("Report created")
FINALIZED ─(report/reopen, owner investigator: "Recreate report")─▶ AI_SCREENING_COMPLETE
```

Dispositions, comments and report edits do not change the status. `needs_expert_review` is a disposition label only.
`UPLOADED` and `PROCESSING` exist as frontend labels but are never written by the backend (analysis is synchronous).
Statuses from the earlier review workflow (`INVESTIGATOR_REVIEW`, `EXPERT_REVIEW_REQUESTED`, `SUPERVISOR_REVIEW`,
`CHANGES_REQUESTED`) and the retired `supervisor`/`forensic_reviewer` roles are folded into screening/investigator
by `db/session.py::init_db` at startup.

Creating a report publishes the linked legacy report (`workflow_status` → `reviewed`, listed under Reports); reopening sets it back to `draft`.

## Auth and roles

- `DEEPTRACE_AUTH_ENABLED=false` (settings default): every request is `{"sub": "local-development", "role": "analyst"}`.
- `employee` mode: `POST /v1/auth/login` checks env-configured accounts (investigator=`analyst`, admin) with constant-time compare, then directory users in the `users` table (PBKDF2-SHA256, 200k iterations). Issues HS256 JWT (`iss=deeptrace`, `aud=deeptrace-frontend`).
- `cognito` mode: RS256 access tokens validated against the pool JWKS; role from `cognito:groups` (`administrator`, else `investigator`; otherwise `analyst`). The user's identity (`sub` in DeepTrace) is the Cognito `username`; the Cognito UUID is kept as `cognito_sub`. The frontend signs in through the Hosted UI (authorization code + PKCE, `lib/cognito.ts`, `/auth/callback/`).
- Workflow email: `notifications.py` queues notices on the DB session and sends them after commit (SES, or the log in development). See [`deployment/aws-services.md`](deployment/aws-services.md).
- `analyst` and `investigator` are the same canonical role (`workflow/access.canonical_role`).
- Read access per analysis: owner investigator; any administrator. Only the owner investigator edits, creates or recreates the report.

## Configuration

All backend settings are `DEEPTRACE_*` env vars defined in `backend/deeptrace/config.py` (loaded from `backend/.env`; Compose reads the root `.env` on the Mac and `infra/ec2/.env` on the AWS host). The frontend has one build-time public variable, `NEXT_PUBLIC_API_BASE_URL`. CORS allows only `DEEPTRACE_FRONTEND_ORIGINS`.

## Architectural invariants

- The API process never imports torch, dlib, timm, or upstream model code. Inference is out-of-process and communicates only via the runner JSON contract.
- Runner stdout is exactly one JSON object; diagnostics go to stderr; failure exits nonzero. Adapters **fail closed** (`status="error"`/`"unavailable"`, no score) — never substitute a default score or another model.
- Each detector answers a distinct question (`task` = `face_manipulation` | `synthetic_video` | `audio_spoof`) and is reported independently. `overall_synthetic_confidence` is always `null` for new reports.
- `calibrated_probability` is `null` everywhere until a calibration is fitted and versioned.
- Scores are oriented 0 = real/bona fide, 1 = fake/spoof regardless of the upstream class order.
- Frame filenames (`frame_%06d.jpg`, 1-based) encode sample time; skipped frames must not shift timestamps.
- The AI-generated report body (`Report.ai_original`) is immutable; human edits append `ReportRevision`s.
- Finding dispositions append `FindingReview` history; they never overwrite it silently.
- Authorization is decided server-side for every workflow request.
- Production API code does not import `deeptrace.experimental`.

## Known architectural debt

Visible in the code today:

- **Two persistence systems** for one screening: `report_store.py` (raw SQLite, path `DEEPTRACE_REPORT_DB_PATH`, used even when the workflow DB is PostgreSQL) and the SQLAlchemy workflow DB, each with its own status model and comment system.
- **No real migrations.** `alembic/versions/20260930_0001_initial_workflow.py` and `db/session.init_db` both call `Base.metadata.create_all`; column changes will not apply to existing databases.
- **Findings lose detector identity.** `ModelRun` and `Finding` store `modality` (`video`/`audio`) but not `detector_id`/`task`, so face and whole-frame findings are both "video". The frontend infers the task from `model_name` with a regex (`detectorTask()` in `workspace/findings-inspector.tsx`). The workspace's "Video screening score" reads the first video `ModelRun` (the face model) even when a whole-frame finding is selected.
- **Thresholds outside EfficientNet remain duplicated.** EfficientNet now declares its versioned threshold on the component and workflow findings honor it. Other analyzers still use `0.5` for observations while workflow findings use `DEEPTRACE_DECISION_THRESHOLD`; keep that setting at 0.5 for their existing policies. The face-only PoC rule is documented in `models/registry.md`.
- **Whole-frame findings ignore the aggregate rule.** `SceneVideoAnalyzer` raises an observation only when the frame mean ≥ 0.5, but `detection_from_component` still creates a finding for every frame ≥ threshold.
- **Dead or unwired code:** `CombinedVideoAnalyzer` (max fusion; only tests use it), `DEEPTRACE_USE_MOCK_DETECTORS` and `MockVideoDetector`/`MockAudioDetector` (not wired), `visual_weight` (accepted by `build_report`, unused), `EfficientNetB4Detector`/`AASISTDetector` wrappers (tests only).
- **In-process jobs only.** Inference runs in the API process's in-memory job pool, not a durable queue; a restart drops unfinished jobs. Model reload per request and sequential detectors remain the defaults. Warm workers and parallel detectors are opt-in ([models/orchestration.md](models/orchestration.md)) and are not yet a job queue. Suitable for a PoC only.
- **`/v1/analyze` orchestration lives in the route function** rather than a service.
The explicit local PoC launcher additionally configures subprocess-only CNNDetection and LFCC-LCNN artifact adapters. They append independent results through the same component-to-ModelRun persistence boundary. SOFTNet is a separate interval-spotting subprocess whose output is a supplementary ReviewCheck, never a fake-score component. No neural library is imported by the API, no database column is added, and existing authorization/storage boundaries are preserved. Dataset-dependent benchmarking remains outside request-time analysis.
