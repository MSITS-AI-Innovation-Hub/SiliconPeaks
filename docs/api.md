# API contracts

Current behavior of the FastAPI service (`backend/deeptrace/main.py` mounts `api.router` and `workflow.routes.router`). Interactive schema: `http://localhost:8000/docs`. Architecture context: [architecture.md](architecture.md). Score semantics: [models/registry.md](models/registry.md).

## Conventions

- JSON only. Frontend clients: `frontend/lib/api.ts` (analyze + legacy report API) and `frontend/lib/workflow.ts` (workflow API, shared `send()` helper).
- **Auth:** `Authorization: Bearer <JWT>` on everything except `/health`, `/v1/auth/config`, `/v1/auth/login`, and the opt-in `/v1/auth/local-login`. When `DEEPTRACE_AUTH_ENABLED=false`, every request acts as `{"sub":"local-development","role":"analyst"}`.
- **Errors:** FastAPI shape `{"detail": "<message>"}`; request validation errors are 422 with `detail` as a list. Workflow service errors are `WorkflowError(status, detail)` mapped by `_call()` in `workflow/routes.py`. Clients treat 401 as `SESSION_EXPIRED`.
- **Not-found vs forbidden:** workflow reads return **404** when the caller cannot read the analysis (existence is not leaked); 403 is used for role-disallowed actions on readable analyses.
- **CORS:** origins from `DEEPTRACE_FRONTEND_ORIGINS`; methods GET/POST/PUT/PATCH/DELETE; headers `Authorization`, `Content-Type`.
- Roles: `analyst` (env investigator) ≡ `investigator` (directory user), and `administrator`.

---

## Media analysis

### `POST /v1/analyze`

**Purpose.** Upload one audio, video or still-image file, run the detectors for the selected screening questions synchronously, collect the forensic evidence panel, persist results, return the advisory report.

**Request.** `multipart/form-data`:

| Field | Required | Meaning |
| --- | --- | --- |
| `file` | yes | The declared content type must be one of `audio/wav`, `audio/x-wav`, `audio/mpeg`, `audio/mp4`, `audio/x-m4a`, `audio/flac`, `video/mp4`, `video/quicktime`, `video/x-msvideo`, `video/avi`, `video/x-matroska`, `video/webm`, `image/jpeg`, `image/png`, `image/webp` (`media.ALLOWED_TYPES`). |
| `media_tab` | no | `audio`, `video` or `image`: the upload tab. Must agree with the detected media kind. |
| `tasks` | no | A screening question. **Repeat the field** for several (`tasks=face_manipulation&tasks=audio_spoof`); comma-separated values are not split and are rejected as unknown. Values: `face_manipulation`, `synthetic_video`, `audio_spoof`. |
| `detectors` | no | An individual model to run. **Repeat the field** for several. Values: `face` (EfficientNet-B4/Effort), `micro_expression` (SOFTNet), `scene` (Community Forensics), `gan_artifacts` (CNNDetection), `speech` (configured audio model, e.g. AASIST), `vocoder_artifacts` (LFCC-LCNN). Only the named models run; the screened questions are the ones they answer. If `tasks` is also sent it must name exactly those questions (422 otherwise). An unconfigured GAN model is still skipped; an unconfigured vocoder model still reports `unavailable`. |

Screening questions (rules in `deeptrace/screening.py`, detector mapping in [models/registry.md](models/registry.md#targeted-screening-questions-and-detectors)):

| Task | Question | Applies to |
| --- | --- | --- |
| `audio_spoof` | Is the voice synthetic or cloned? | audio, video |
| `face_manipulation` | Was a real person's face swapped or edited? | video |
| `synthetic_video` | Is the scene AI-generated? | video |

- **Both fields omitted** (older clients): the previous behaviour. Every question that applies to the media kind, and the historical detector set (configured audio model, plus the vocoder detector when its command is set). Audio uploads still return `not_applicable` face and scene components.
- **`media_tab` without `tasks`**: every question of that tab. **`tasks` without `media_tab`**: the tab is taken from the detected media kind.
- Only the selected questions' detectors are started (no worker or model load for the others). Frames are extracted only when a frame-based question is selected. The voice detectors answering `audio_spoof` come from `DEEPTRACE_AUDIO_TAB_VOICE_DETECTORS` / `DEEPTRACE_VIDEO_TAB_VOICE_DETECTORS`; a selected detector without a configured command returns its normal `unavailable` component.
- Supplementary review checks are filtered to the selected questions. The forensic evidence panel always runs.

Validation is enforced by the backend (422, `detail` is a string): unknown `media_tab`, unknown task, empty task list (`tasks=`), a task that does not apply to the detected media kind (e.g. `face_manipulation` on audio), a `media_tab` that disagrees with the detected media kind, and a detector that cannot run on the media kind (`micro_expression` on an image). Unknown tab/task and empty lists are rejected before the upload is stored; media-kind checks run after the media probe.

**Response 200.** `AdvisoryReport` (`backend/deeptrace/schemas.py`, `report_version="0.3"`):

| Field | Meaning |
| --- | --- |
| `report_id` | Legacy report ID (key for `/v1/reports/*`) |
| `analysis_id` | Workflow analysis ID (key for `/v1/analyses/*`) |
| `media` | filename, `media_kind`, content type, size, SHA-256, duration, container, codecs, `extraction_warnings` |
| `components` | One independent `ComponentResult` per detector that ran, in order: face manipulation, whole-frame synthetic video, synthetic audio, GAN artifacts (video), vocoder artifacts (audio). Legacy requests (no `tasks`/`media_tab`) keep the original three-plus-opt-in shape. Map results by `task`/`detector_id`, never by position or count. |
| `screening` | Optional (absent on older stored reports). `{media_tab, tasks_requested, tasks_not_screened, detectors_by_task}`: `media_tab` is `null` for legacy requests; `tasks_not_screened` lists questions that apply to the media but were not selected; `detectors_by_task` maps each requested question to the `detector_id`s that answered it. Each unscreened question also adds a limitation `Not screened: <subject> (not selected).` and a sentence in `summary`. |
| `forensics` | Optional (absent on older stored reports). List of `ForensicCheck` in panel order: `provenance`, `file_facts`, `structure`, `integrity`, `audio_continuity`. See below and [forensics.md](forensics.md). |
| `evidence_summary` | One entry per component: `task`, `detector_id`, `model_score`, `calibrated_probability`, `threshold`, `threshold_validated`, `status` |
| `overall_synthetic_confidence` | **Always `null`** for new reports (kept for stored v0.2 reports) |
| `anomalies` | Observations from components plus `METADATA_WARNING`. Old reports may retain `MODEL_DISAGREEMENT`. |
| `summary`, `recommended_action`, `methods`, `limitations`, `references`, `disclaimer`, `integrity` | Deterministic report text |
| `owner`, `reviewer`, `workflow_status` | Legacy store status (`draft` on creation) |

**Images.** The `image` tab (JPEG, PNG, WebP) answers `face_manipulation` (face model) and `synthetic_video` ("Is the image AI-generated?": Community Forensics, plus CNNDetection when configured); both are selected by default. `audio_spoof`, `speech`, `vocoder_artifacts` and `micro_expression` are rejected with 422. The upload's bytes are passed unchanged to the frame models as a single frame (`frame_000001.jpg`; the runners decode by content), so no recompression is added. Components keep `component: "video"`; each has one sample at `start_time` 0. `media.duration_seconds` is `null`. Supplementary review signals and SOFTNet do not run (`review_checks` is empty). An image upload with no `media_tab`/`tasks` is screened as the Image tab; there is no legacy shape for images. Forensics: provenance, file facts (`image_codec`, `resolution`, `pixel_format`, `orientation`, `lens_model`, `datetimeoriginal`; no frame rate or duration), integrity; structure and audio continuity are `not_applicable`. Keyframes and spectrogram artifacts are not available for images.

**Errors.** 401 (no/invalid token), 413 (exceeds `DEEPTRACE_MAX_UPLOAD_MB`, default 100), 415 (unsupported MIME), 422 (invalid screening selection, see above). A forensic check failure never fails the request. Video preparation failure now produces an incomplete report with error video components, while the audio adapter can still attempt the original file. A failing detector yields a component with `status="error"`. Storage failures are recorded in `processing` and limitations; the current response remains available to download, but history/workspace retrieval is not promised when storage is unavailable.

**Files.** `api.py::analyze`, `media.py`, `analyzers/`, `reporting.py`, `workflow/service.py::record_screening`, `report_store.py`.

### Background jobs: `POST /v1/analyze/jobs`, `POST /v1/analyses/{id}/runs/jobs`, `GET /v1/jobs/{job_id}`

Screening and adding models can take longer than a proxy allows (CloudFront returns its own HTML 504 after `OriginReadTimeout`, 60 s by default, 180 s at most). The `/jobs` variants take exactly the same input as `POST /v1/analyze` and `POST /v1/analyses/{id}/runs`, answer **202** at once, and run the work in the background. The frontend uses them; the synchronous endpoints remain for scripts and tests.

- Submit response and `GET /v1/jobs/{job_id}`: `{job_id, kind ("analyze" | "runs"), status ("queued" | "running" | "done" | "error"), result, status_code, detail}`.
- `done`: `result` is the body the synchronous endpoint would have returned (`AdvisoryReport` or `AnalysisDetail`), `status_code` 200.
- `error`: `status_code` and `detail` are what the synchronous endpoint would have answered (for example 415 unsupported MIME, 409/422 for runs); unexpected failures are 500 with a generic `detail`.
- Checked before queueing: 401, 413 (upload size) and 422 (invalid screening selection) for analyze; the runs job checks everything in the background.
- `GET /v1/jobs/{job_id}` returns 404 for an unknown or expired job and for another user's job. Jobs live in the API process's memory (`deeptrace/jobs.py`): at most 4 run at once (further ones are `queued`), finished jobs are kept for one hour, and a restart loses unfinished jobs (the poll then returns 404).

### Forensic evidence: `ForensicCheck`

Non-AI facts, deliberately separate from detector results. No score, no verdict, never combined with detectors.

| Field | Meaning |
| --- | --- |
| `check_id` | `provenance`, `file_facts`, `structure`, `integrity`, `audio_continuity` (`keyframes` and `spectrogram` are reserved for the on-demand artifacts and do not appear in reports) |
| `title` | Display title |
| `status` | `measured`, `unavailable` (tool not installed), `error` (timeout or crash), `not_applicable` |
| `tool` | Tool name and version actually used, e.g. `ffprobe 5.1.6; exiftool 12.57` |
| `facts` | Flat map of scalar facts (`str`/`int`/`float`/`bool`/`null`). Location metadata is reduced to `gps_present`; coordinates are never copied. |
| `findings[]` | `{code, level, text, time_seconds}`; `level` is `info` or `notice` only. `time_seconds` is set when the notice is tied to a moment (audio continuity), otherwise `null`. Leads for a human, never flags. Codes in [forensics.md](forensics.md#inconsistency-rules). |
| `limitations[]` | What the check cannot show |
| `version`, `validated` | `forensics-v1`, always `false` |

### Detector result: `ComponentResult`

Each detector is reported **independently**. There is no aggregation across detectors. New reports no longer infer disagreement from numerical differences between unrelated task scores. Stored reports retaining `MODEL_DISAGREEMENT` remain readable.

| Field | Meaning |
| --- | --- |
| `component` | `video` or `audio` (both video detectors use `video`) |
| `task` | `face_manipulation` / `synthetic_video` / `audio_spoof` — the field that distinguishes detectors |
| `detector_id`, `detector_name`, `model_name`, `model_version`, `checkpoint` | Provenance (`checkpoint` = `filename#sha256=…`) |
| `status` | `functional` (scored), `not_applicable` (e.g. video detectors on audio), `unavailable` (unconfigured or no faces), `error` (runner failed), `stub` |
| `raw_score` | Model score in [0,1], **uncalibrated**. Video: unweighted mean over scored frames. Audio: file-level |
| `display_score`, `synthetic_confidence` | Aliases of `raw_score` (`synthetic_confidence` is deprecated) |
| `calibrated_probability` | Always `null` |
| `threshold`, `threshold_source`, `threshold_validated` | Recorded detector rule and its source. Current rules have `threshold_validated=false`. |
| `thresholds`, `threshold_validation`, `operational_status` | Validated-threshold scaffolding; status is `threshold_not_validated` |
| `detector_status` | `score_only` / `not_available` / `error` |
| `aggregation_method`, `num_samples` | e.g. `mean_aligned_face_frame_score`, `mean_frame_score`, `file_level_model_output` |
| `samples[]` | `start_time`, `end_time`, `raw_score`, `raw_logits`, `predicted_class` (`possible_manipulation` at or above the detector rule), `score_scope` (`sample`/`file`) |
| `timestamps_seconds` | Sample starts at or above the detector rule. Whole-frame detectors return them when the mean reaches the rule. |
| `anomalies`, `notes`, `limitations`, `attribution` | Observations, runner notes (coverage, preprocessing), raw attribution payload |

Community Forensics uses a calibrated **0.70** threshold on mean frame scores for images and videos, recorded as `threshold_source=calibrated_separate:community_forensics-v1`. This is the separately calibrated operating point supplied by the project owner. Existing stored screenings retain their original threshold and source. No API fields or database columns change.

The model-validator in `ComponentResult` fills aliases and derived fields; adapters set the semantic fields explicitly.

---

## Workflow API (case review)

All in `backend/deeptrace/workflow/routes.py` → `service.py`; schemas in `workflow/schemas.py`; client in `frontend/lib/workflow.ts`. Every route requires a bearer token.

| Method & path | Purpose | Who | Notable errors |
| --- | --- | --- | --- |
| `GET /v1/dashboard` | `screening` and `recently_reported` lists of `AnalysisSummary` (max 8 each; own cases, or all for admin) | any | — |
| `GET /v1/queue` | Cases in screening (own, or all for administrators) | any | — |
| `GET /v1/search?q=` | Match filename, title, or comment text among visible analyses | any | 422 empty query |
| `GET /v1/analyses/{id}` | `AnalysisDetail`: media, `model_runs`, `findings`, `comments` | readable | 404 |
| `GET /v1/analyses/{id}/media` | Original upload (`FileResponse`) | readable | 404 |
| `GET /v1/analyses/{id}/forensics/keyframes.zip` | Up to 8 scene-change JPEGs (fallback one per 5 s, then the first frame), generated on demand from the retained media in a temp dir | same as `/media` (`service.media_path`) | 404 unreadable, not video, or media missing; 503 generation failed |
| `GET /v1/analyses/{id}/forensics/spectrogram.png` | ffmpeg `showspectrumpic` 1600×600 with legend, on demand | same as `/media` | 404 unreadable, no audio stream, or media missing; 503 generation failed |
| `GET /v1/analyses/{id}/forensics/spectrogram-track.png` | ffmpeg `showspectrumpic` 1600×200 without legend or axes, so it spans the recording edge to edge; drawn as the workbench timeline's spectrogram lane | same as `/media` | as `spectrogram.png` |
| `POST /v1/analyses/{id}/runs` | `{detectors: [...]}` (ids from `detectors_not_run`) → run those models on the retained media and add their results to this case; returns `AnalysisDetail`. Lives in `api.py` because it runs detectors | owner investigator, editable status | 404, 409 not editable / no stored report / already added, 422 already ran or cannot run, 503 save failed |
| `POST /v1/analyses/{id}/model-runs/{run_id}/explain` | `{time_seconds?}` → `ExplanationOut`. Occlusion for one detector run (`deeptrace/score_explain.py`): the run's own detector re-scores masked copies of the retained media. Frame models: one frame (`time_seconds`, default the highest-scoring sample; ignored for images) plus a 4×4 grid of mid-gray masks, scored in one runner call; `grid.deltas[r][c]` = baseline − masked score, `null` where the model returned no score (face not aligned). EfficientNet-B4 also returns `gradcam` from its `--explain` mode. Audio models: up to 8 spans of the analyzed audio silenced in turn → `windows[]` `{start_time, end_time, masked_score, delta}`. Nothing is stored or audited | same as `/media` | 404 unknown run or media missing, 409 run not `functional` / demonstration values / model not re-runnable, 422 bad `time_seconds` or baseline frame not scored, 502/504 runner failed/timed out, 503 detector unconfigured or media not decodable |
| `POST /v1/analyses/{id}/findings/{fid}/reviews` | Append a disposition `{disposition, comment}` | owner investigator; admin | 403, 404, 409 report created, 422 |
| `POST /v1/analyses/{id}/comments` | `{body, finding_id?, parent_id?, timestamp_seconds?}`; `@mentions` parsed | readable | 404, 422 |
| `POST /v1/analyses/{id}/comments/{cid}/resolve?resolved=` | Resolve/unresolve thread | author, admin | 403, 404 |
| `GET /v1/analyses/{id}/report` | `ReportOut`: `ai_original`, `current`, `revisions` | readable | 404 |
| `PUT /v1/analyses/{id}/report` | Save sections `{sections: {key: {text, origin}}}` → new `human_edit` revision if changed | owner investigator while in screening | 403, 409 |
| `GET /v1/analyses/{id}/report/diff` | Per-section AI vs current text | readable | 404 |
| `POST /v1/analyses/{id}/report/restore` | `{revision_id}` → new `restore` revision | owner investigator, editable | 403, 404, 409 |
| `POST /v1/analyses/{id}/report/create` | Create the report: → `FINALIZED`, and publish the linked saved report (`workflow_status` → `reviewed`, the investigator as `reviewer`) | owner investigator while in screening | 403, 409, 503 if publishing fails |
| `POST /v1/analyses/{id}/report/reopen` | Recreate: → `AI_SCREENING_COMPLETE`, and take the saved report off the Reports list (`draft`) until it is created again | owner investigator while `FINALIZED` | 403, 409, 503 |
| `POST /v1/analyses/{id}/assistant` | `{question, history[≤12], media_time?}` (`media_time`: the investigator's player position in seconds, so "this frame" has a meaning) → `{answer, citations, advisory_only, provider, usage}`; `provider` is `rules`, `gemini`, `gemini-without-media`, `bedrock` or `bedrock-without-media`; `usage` is the caller's `AssistantUsage` (below), or `null` for the uncapped rules assistant | readable | 404; 429 at a usage cap |
| `GET /v1/assistant/conversations` | → the caller's saved assistant conversations, newest first (at most 30): `{id, case_id, case_title, title, messages[], draft, updated_at}`. Private to the caller; cases they can no longer read are left out | signed in | — |
| `PUT /v1/assistant/conversations/{id}` | `{case_id, title, messages[≤200], draft}` → the saved conversation. The client chooses `id`; a conversation stays with its case; an answer still `streaming` is stored as `stopped` | case readable | 404 for another user's ID or an unreadable case; 409 when `case_id` changes; 422 over the size limits |
| `DELETE /v1/assistant/conversations/{id}` | → 204. Conversations are also deleted with their case | owner | 404 |
| `GET /v1/assistant/usage` | → `{limited, exhausted, percent_used, messages_used, messages_limit, tokens_used, tokens_limit, resets_at}`: the caller's assistant use over a rolling 24 hours. Caps (`DEEPTRACE_ASSISTANT_DAILY_MESSAGES`, `_DAILY_TOKENS`, `_MESSAGES_PER_MINUTE`, `_GLOBAL_DAILY_TOKENS`) apply only to `gemini`/`bedrock`; a question counts once it used model tokens, so a model outage that falls back to rules is free. `resets_at` is set only while exhausted | signed in | — |
| `GET /v1/audit?analysis_id=` | Up to 200 audit events | admin; investigators see own analyses | 403 |
| `GET /v1/settings/models` | Configured models, decision threshold, preprocessing, limitation | any | — |
| `GET /v1/users` · `POST /v1/users` · `PATCH /v1/users/{username}` | Directory users (password ≥ 8 chars, PBKDF2) | administrator | 403 |

"Editable status" = `AI_SCREENING_COMPLETE`, `INVESTIGATOR_REVIEW`, `CHANGES_REQUESTED`. State transitions are diagrammed in [architecture.md](architecture.md#workflow-state-machine-workflow-db).

`AnalysisDetail` adds optional `screening` and `forensics` (same shapes as the report), stored in the first model run's JSON metadata; `null` for older analyses. Forensic artifact responses carry `Cache-Control: no-store` and are not cached server-side; nothing is sent to an external service.

`AnalysisDetail.detectors_not_run` lists the selectable models (`face`, `micro_expression`, `scene`, `gan_artifacts`, `speech`, `vocoder_artifacts`) the case has not run and that can still run on its media kind; optional models whose command is unconfigured are left out. It is empty for runs recorded without `detector_id`/`task`, since what ran is then unknown.

Adding models (`POST /v1/analyses/{id}/runs`) appends `model_runs`, `findings` and new review checks, widens `screening` (requested questions and `detectors_by_task`; `tasks_not_screened` shrinks), rebuilds the linked saved report (same `report_id`; forensic evidence is kept, not recomputed), and writes `MODELS_ADDED` and `REPORT_GENERATED` audit events. Models that already ran cannot be re-run. The new AI draft is appended as an `ai_generated` revision (the stored `ai_original` column is never modified); report sections the investigator has not edited follow it, edited sections are kept, and when both exist an `ai_merged` revision records the result. `ReportOut.ai_original` and the report diff use the latest `ai_generated` revision.

`GET /v1/settings/models` also returns `tab_voice_detectors` (`{"audio": [...], "video": [...]}`, values `aasist` = the configured audio model, `vocoder_artifacts`).

`GET /v1/settings/models` returns `video_model` / `video_configured` for the selected face detector, `audio_model` / `audio_configured` for the selected speech detector, and the additive fields `scene_model` (`community_forensics`) / `scene_configured` for the whole-frame detector. Scene fields default to `community_forensics` / `false` in the response schema. Configuration flags report whether the selected command is set; they do not establish checkpoint readiness or validated performance. No database schema changed.

### How detector results appear in the workflow API

`record_screening` converts each `ComponentResult` into:

- one **`model_runs[]`** entry: `modality`, `model_name`, `model_version`, `checkpoint`, `status`, `threshold` (= `DEEPTRACE_DECISION_THRESHOLD`), `raw_score` (the component's aggregate score), `calibrated_probability: null`, `preprocessing_version`, `notes`, plus `samples[]` (every per-frame or per-window score, `{start_time, end_time, raw_score}`, sorted by time, including those below the threshold), `detector_id` and `task` (both `null` on runs recorded without them);
- zero or more **`findings[]`**: one per sample with `raw_score ≥ DEEPTRACE_DECISION_THRESHOLD` (`score_scope="sample"` for frames, `"file"` for audio). If no sample qualifies but the aggregate does, aggregate findings are created instead. Each finding has an `attribution` (`method`, `available`, `summary`, `metadata` — Grad-CAM heatmap/crop or audio occlusion windows).

`findings` do not carry `detector_id`/`task`; match a finding to its run by `model_name` and `modality`. The whole-frame detector's frames ≥ threshold become findings even when its mean is below 0.5.

---

## Auth

| Method & path | Purpose | Notes |
| --- | --- | --- |
| `GET /v1/auth/config` | `{enabled, mode, domain, client_id, redirect_uri, logout_uri, local_auto_login}` | Public |
| `POST /v1/auth/login` | `{username, password}` → `{access_token, token_type, expires_in, role}` | 404 unless employee mode; 401 bad credentials; 503 if not configured |
| `POST /v1/auth/local-login` | No credentials in request → existing `LoginResponse` | Explicit local opt-in only; 404 when off/nonlocal deployment/nonemployee mode; 403 for nonloopback Host or unapproved/nonloopback Origin |
| `GET /health` | `{"status":"ok"}` | Used by Docker healthchecks |

## Legacy report API (`api.py` + `report_store.py`)

Still used by `/reports`, `/reports/[id]`, and `ReportView`. Keyed by `report_id`; separate status (`draft` ↔ `reviewed`, driven by the case's report/create and report/reopen; `submitted`/`in_review` only on old rows) and separate comment/notebook tables.

| Method & path | Purpose | Who |
| --- | --- | --- |
| `GET /v1/reports` | Summaries of **created** (`reviewed`) reports only, each with its `analysis_id`: the owner's, or all for administrators. Cases in screening are opened from the workspace. The UI offers a PDF only for created reports. | any |
| `GET /v1/reports/{id}` | Stored `AdvisoryReport` | owner / administrator |
| `DELETE /v1/reports/{id}` (204) | Delete legacy report, linked workflow analysis, and media | owner or administrator |
| `GET/POST /v1/reports/{id}/comments` | Shared comments (`body` ≤ 2000) | owner / administrator |
| `GET/PUT /v1/reports/{id}/notebook` | Private per-author notes (≤ 10000) | owner / administrator |
| `GET /v1/reports/{id}/media` | Original upload | owner / administrator |
| `GET/PATCH /v1/profile` | Display name and title | any |

Missing or inaccessible legacy reports return 404; invalid transitions 409.

## Runner JSON contract (internal)

Not HTTP, but a contract: `analyzers/` ↔ `scripts/inference/*`. Commands are `shlex`-split, then `{frames_dir}`, `{explain_dir}`, `{audio_path}` are substituted; no shell. Stdout = one JSON object, stderr = diagnostics, nonzero exit = failure.

```json
{"model_version": "...", "checkpoint": "file#sha256=...", "samples": [{"path": "frame_000001.jpg", "fake_probability": 0.73, "logits": [..], "attribution": {..}}], "notes": ["Scored N of M ..."]}
{"model_version": "...", "checkpoint": "file#sha256=...", "fake_probability": 0.61, "logits": [..], "attribution": {..}, "notes": []}
```

`fake_probability` is a model score in [0,1] (fake/spoof-oriented), not a calibrated probability. A `Scored N of M` note is parsed for face coverage.


## Extended local PoC (additive contracts)

`python scripts/run_local_poc.py` from the API environment opts into complete AASIST audio windows and supplementary measurements while preserving configured model selectors and authentication. It binds to 127.0.0.1; PORT defaults to 8000. Ordinary settings retain the original first-window policy and an unconfigured supplementary command.

- `ComponentResult.coverage` is optional: `{mode: "first"|"full", analyzed_seconds, duration_seconds, windows, complete}`. Window starts/ends exclude repeated padding. Full mode reports the unweighted mean of this detector's window scores and flags any window at or above the existing 0.5 development rule, even if the mean is lower. No cross-detector score is produced. This is a new unvalidated inference policy, not an operational threshold claim.
- `AdvisoryReport.review_checks` defaults to `[]`. Each entry contains technique, title, modality, status (`measured`, `unavailable`, `error`, `not_applicable`), method, measurements, timestamped intervals, limitations, method version, and `validated=false`. Measured means a descriptive statistic was computed; it does not mean a manipulation was detected. Seven techniques are represented: gan_frequency, blink, facial_motion, compression, mel_spectrogram, vocoder, background_noise.
- `AdvisoryReport.processing` defaults to `{}`. New responses include screening status, elapsed_seconds up to report persistence, and media_storage/workflow_storage/report_storage (`saved` or `unavailable`; internal pending states are replaced before return). No stored report is claimed when media retention fails. Storage failures do not erase the in-memory report response.
- `AnalysisDetail.review_checks` and `ModelRunOut.coverage` expose the same persisted data in the workspace. Existing JSON metadata columns carry these additions; no database migration or column change is required. Old rows return empty/absent values.
- Accepted uploads with absent/octet-stream MIME can use the PoC extensions (.mp4 .mov .avi .mp3 .wav .m4a .jpg .jpeg .png .webp) to determine the declared media category; unknown extensions remain rejected. Metadata decoding still records failures. JPEG extraction explicitly uses yuvj420p; sub-interval videos fall back to a single initial frame if the fps filter produces none.
- `DEEPTRACE_DEPLOYMENT_MODE=sandbox` refuses missing authentication configuration, wildcard browser origins, and the external Gemini media assistant (the `rules` and in-account `bedrock` assistants are allowed). It does not replace network isolation, provisioning, TLS, or agency acceptance. Local mode remains available for synthetic functional tests.

Accuracy and false-positive acceptance work is deferred at the user's request pending the next dataset discussion. Public/synthetic functional inputs are not treated as an approved labeled validation set.
## Optional PoC artifact records

`/v1/settings/models` adds optional/default-empty `supplementary_methods[]` records (`task`, `model`, `configured`, `kind=detector|interval_spotter`). These describe configuration, not successful inference or validated capability. The Models page lists them within its existing method table.

`DEEPTRACE_GAN_ARTIFACT_COMMAND` and `DEEPTRACE_VOCODER_ARTIFACT_COMMAND` default to unset. When configured, `/v1/analyze` appends independent `ComponentResult` entries with detector IDs `cnn_gan_artifacts` (`synthetic_video`) and `lfcc_lcnn_artifacts` (`audio_spoof`). The portable response still has its original three components. Consumers must map by detector identity, not assume a fixed count. Existing task enums/DB columns are unchanged. New elevated observation codes are `ELEVATED_GAN_ARTIFACT_SCORE` and `ELEVATED_VOCODER_ARTIFACT_SCORE`.

`DEEPTRACE_MICRO_EXPRESSION_COMMAND` optionally appends `ReviewCheck` technique `micro_expression`, containing SOFTNet candidate intervals and raw regression measurements/provenance. It is not a synthetic-media score or finding. Check status remains `measured|unavailable|error|not_applicable`, validation remains false, and existing stored reports need no migration. Review-check ordering is not significant. Components, raw scores, samples, timestamps and coverage flow into existing ModelRun JSON; micro-expression intervals flow through review-check JSON to the workspace/PDF. No new route or authorization exception is introduced.

`processing.supplementary_status` records `completed|partial` separately from detector completion so an unavailable or failed supplementary method is visible without discarding usable detector results.

Whole-frame detectors with `aggregation_method=mean_frame_score` produce workflow review findings only when their within-detector mean reaches the declared threshold, matching their report rule. Per-sample values remain available even when no review finding is raised. Facial and windowed speech models retain their per-sample review rules. No cross-detector fusion is performed.

## Versioned face PoC decision rule (November 11, 2026)

`DEEPTRACE_EFFICIENTNET_DECISION_RULE` accepts `default_0_5` (the default everywhere; the calibrated EfficientNet threshold applies when it matches) or `ffpp_c23_kaggle_v1` (opt-in rollback). The latter uses the development-selected threshold `0.9967585206031799`, with `threshold_source=ffpp_c23_kaggle_v1_development_only_any_frame`. The matching checkpoint/source/landmark identifiers and benchmark sampling settings are required. A mismatch produces an error or configuration failure, not a fallback rule.

This is an opt-in behavior change, not a runner JSON or database-column change. The existing component `threshold` applies to frame classes, timestamps, observations and EfficientNet workflow findings. `DEEPTRACE_DECISION_THRESHOLD` no longer overrides an EfficientNet component's own declared rule; other workflow detectors retain their existing global-setting behavior. Face detection-level predicted class follows the any-frame rule while the reported raw score remains the within-detector frame mean. New ModelRun JSON metadata includes `threshold_source` and `threshold_validated`. Existing records remain unchanged and readable. No calibration, operational validation, new authorization route or score fusion is introduced.

`GET /v1/settings/models` adds defaulted fields `face_decision_rule: string` and `face_decision_threshold: number`; older clients can ignore them. The existing `decision_threshold` still describes the other workflow finding threshold, not a universal detector threshold. For the Effort selector the face rule remains `default_0_5`. Frontend types mirror the additions. Models, report technical details, workspace finding details and PDFs retain the threshold's full numeric precision rather than rounding the PoC threshold to 1.00. Recorded small-subset performance is documented in `models/registry.md`; it is not a promise for new uploads or DPS acceptance.


### Additive face-coverage metadata (2026-11-11)

EfficientNet runner results can include `coverage` with `mode="face_alignment_v1"` and integer counts `frames_sampled`, `frames_with_detected_face`, `frames_without_detected_face`, `frames_with_unalignable_face`, `frames_scored`, plus `complete`. These describe sampled frames, not full-video or multi-face coverage. The initial dlib source-frame detection is observed without changing its outputs or the official alignment. Detected-but-unalignable faces are distinct from no detection; no detection does not establish absence of a face. Inconsistent counts fail closed. Zero scored crops remain `unavailable`, never automatically `not_applicable`.

`ComponentResult.coverage` and workflow `ModelRunOut.coverage` accept this shape or the existing first/full audio shape. Historical null/missing coverage is supported. The workflow adds optional `coverage_limited` (default false) in existing JSON run metadata; no DB column/migration or authorization change is required. New runs persist the `LIMITED_FACE_COVERAGE` warning. The investigator workspace now treats fewer than half of sampled frames scored as incomplete when nothing flags; flags remain visible alongside the coverage warning. Historical runner notes are retained/read for that warning. This aligns the workspace with the existing report overview's limited-coverage behavior and is versioned as workspace banner v2 in evaluation. Archived v1 evaluation remains replayable.


### Opt-in automatic login for a local workstation

`DEEPTRACE_LOCAL_AUTO_LOGIN=true` (default false) lets the loopback frontend obtain a normal expiring employee JWT from `POST /v1/auth/local-login`. Username/password stay on the backend; the token uses the configured employee username, preserving access to existing cases. Regular bearer validation, permissions, role separation and token lifetime are unchanged. Configuration refuses this flag with sandbox deployment, Cognito, disabled authentication, missing employee credentials or a JWT secret shorter than 32 characters.

The endpoint checks loopback Host and a configured loopback browser Origin. Run this opt-in only on a loopback-bound API: local Docker Compose now binds ports 3000/8000 to 127.0.0.1, and the local launcher already does so. Host/Origin checks are not a substitute for that network binding. Other deployments leave the flag off.

The frontend only requests this session on localhost/127.0.0.1/IPv6 loopback, when the server advertises the opt-in and no unexpired session exists. Valid manually selected accounts are retained. Automatic sessions renew after expiry/rejection. Explicit sign-out pauses automatic login for that tab, allowing another account to be chosen; a new browser tab/session can auto-login again. Failures show the existing sign-in/error flow; no fabricated token or client-side authorization bypass is used. Optional `AuthConfig.local_auto_login` is additive; no DB schema changes or stored-report changes.
