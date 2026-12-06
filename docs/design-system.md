# Design system

DeepTrace should read as **professional digital-forensics / investigative software**: evidence first, calm, dense where analysts need density, explicit about uncertainty. It should not read as a generic AI SaaS marketing site.

All styling lives in `frontend/app/globals.css` (no CSS modules, Tailwind, or UI kit). Components use plain class names. Reuse classes and tokens before adding new ones.

## Two surfaces

| Surface | Where | Character today | Direction |
| --- | --- | --- | --- |
| **Public / marketing** | `/`, `/about`, `/docs` (`SiteHeader` + `SiteFooter`); `/signin` has its own split layout (`.signin-page`) | System typography, plain descriptions of actual checks, restrained borders and surfaces. `/how-it-works` and `/security` redirect home | Keep copy useful and readable. No simulated output or decorative analysis animations |
| **Workspace** | `/detector`, `/queue`, `/analyses/*`, `/reports/*`, `/audit`, `/settings`, `/admin/users`, `/account` (`DashboardShell`) | Light canvas `--paper`, `--surface` panels with 1px `--line` borders, `--surface` collapsible sidebar with page links and the profile control, theme and assistant controls inside the page, blue accent (`--accent`) | This is the reference for new product UI |

## Tokens (`:root` in `globals.css`)

| Purpose | Token / value |
| --- | --- |
| Palette (bases) | `--black #0e1218`, `--white #fff`; one light/dark pair per hue: `--blue-light #3d4fd6` / `--blue-dark #93a4ff`, `--red-light #b91c1c` / `--red-dark #f87171`, `--green-light #087a55` / `--green-dark #6ee7b7`, `--teal-light #1f7a70` / `--teal-dark #6fb3ab`, `--violet-light #5b3cc4` / `--violet-dark #c4b5fd`, `--amber-light #c2690e` / `--amber-dark #e0a63a`. `--blue`, `--red`, `--green`, `--teal`, `--violet`, `--amber` point at the light or dark base for the current theme. These are the only colour literals; everything else is a `color-mix()` of them |
| Text | `--ink` (`--black`), `--ink-2` (80% black), `--muted` (73% black); `--on-ink` for text on filled controls |
| Surfaces | `--paper` (4% black, the page canvas), `--surface` (`--white`), `--surface-2` (5%), `--surface-3` (10%) |
| Lines | `--line` (15% black) |
| Accent | `--accent`, `--accent-deep`, `--accent-fill` (all `--blue`), `--accent-soft` (10% blue on surface), `--accent-line` (30%); `--accent-2` (`--violet`) is for the DeepTrace Assistant only; `--focus-ring` (`--accent`) |
| Controls | `--control-fill`, `--control-fill-hover`, `--control-on-fill`, `--control-border`, `--control-hover`, `--control-selected-bg`, `--control-selected-ink`, `--control-indicator`, `--control-disabled-opacity .5`; radii `--radius-control 10px`, `--radius-control-sm 8px` |
| Status | `--warn` (`--amber`), `--danger` (`--red`); tints `--tint-warn` / `--tint-warn-ink` / `--tint-warn-line`, `--tint-ok` / `--tint-ok-ink`, `--tint-danger` / `--tint-danger-ink`, `--tint-violet` / `--tint-violet-ink` (7–8% of the hue on `--surface`, 16% in dark); forensic leads `--lead`, `--lead-soft`, `--lead-ink`, `--lead-line` (amber) |
| Elevation | `--shadow-sm`, `--shadow-panel`, `--shadow-popover` (black at 5–13% alpha) |
| Media stage | Always dark: `--stage-bg`, `--stage-surface`, `--stage-line`, `--stage-subtle`, `--stage-muted`, `--stage-ink-2`, `--stage-ink`, `--stage-scrim`, `--stage-link`, `--stage-accent` |
| Data | `--viz-up` (`--red`), `--viz-down` (`--blue`), `--viz-audio` (`--teal`) |
| Dark theme | `:root[data-theme="dark"]` swaps the hue bases to their dark values and re-mixes the neutrals as white into black; set by `components/theme.tsx` |
| Type | Scale `--text-xs .8125rem`, `--text-sm .875rem`, `--text-md .9375rem`, `--text-base 1rem`, `--text-lg 1.125rem`, `--text-xl 1.25rem`. `--sans` Apple system font (`-apple-system` / SF Pro on Apple platforms), Segoe UI fallback; `--display` and legacy `--serif` alias it. `--mono` is system mono for IDs and timestamps. No font downloads |
| Layout | `--page 90rem`, `--narrow 48rem`, `--gutter clamp(1.25rem, 3vw, 4rem)`; root type scales gently from 100% to 118.75% of the browser default |
| Motion | `--motion-fast 160ms`, `--motion-base 280ms`, `--motion-slow 480ms`, `--ease-out cubic-bezier(.22,1,.36,1)`, `--ease-in-out cubic-bezier(.45,0,.2,1)` |

Do not add colour literals outside the palette bases. Use a token, or `color-mix()` with a token for transparency or a lighter/darker step.

## Visual principles

Prefer:

- **Evidence-first hierarchy.** Analysis opens on Summary. When screening flags material, an amber status badge appears beside Technical details. Summary shows coverage gaps, media, flagged timestamps, and human assessments. Technical details contains model scores, thresholds, versions, processing notes, attribution, file hashes, and attribution. Technical details is laid out as a workbench that covers the whole window (its own header with a Back button and Create report; Esc also returns): the media fills the stage (zoom and pan for video, Full screen beside the zoom controls, timeline transport instead of native controls, keyboard shortcuts), a tabbed inspector holds Models, Forensic evidence and Notes (the DeepTrace Assistant sidebar docks beside the workbench; the header's Assistant button or `A` toggles it), and a track timeline keeps three groups apart: one lane per AI detector (per-sample screening scores against its own dashed development threshold), the non-AI forensic checks (timed notices on a hatched lane; whole-file checks live only in the Forensic evidence tab), and review notes. Detector lanes are never combined, and forensic lanes never show scores. Both views pair the media (left) with a tabbed dashboard (right): Models lists every detector that ran with its own screening score, development threshold and the frames it highlighted (flagged frames, or its highest per-frame scores labelled as below threshold), each as a thumbnail with time and score; Forensic evidence shows one row per check with a one-line headline and the full property table, tool and limitations on demand. Forensic notices stay inside their own check (every check starts collapsed; checks with notices are highlighted) and use one amber "lead" colour (`--lead`). A flag shows once per item: the flagged card has a restrained amber surface, with a matching sub-nav dot and score; notice rows, frame cards, sub-nav counts and secondary metrics stay neutral, and cards carry no "Flagged" pill or notice-count pill (the tab badge and the headline already say it), and the Summary header has no "Flagged for review" button. The tab badge and timeline markers stay amber. Timed notices get frame cards that seek the media. The summary dashboard shows scores but not raw output, run details or attribution; those stay in the technical workbench. Neither view may label a recording authentic or manipulated as a model determination. Media and findings lead; explanation and documentation follow (e.g. `ReportView` puts detector cards before observations, and methods inside a `<details>`).
- **One question per card.** Each detector card states its task ("Face manipulation", "AI-generated video", "Synthetic / spoofed speech"), its model score, and its threshold-validation status. Never combine detectors into one number or one gauge.
- **Restrained color.** Neutral surfaces; indigo for interaction and selection; status color only where it carries meaning.
- **Subtle borders over shadows.** 1px borders; shadows, if any, very low alpha (`--shadow-sm` / `--shadow-panel`).
- **Readable technical data.** Mono for hashes, IDs, timestamps (`clock()` → `mm:ss.s`), and scores shown to two decimals or as `formatModelScore` percentages.
- **Intentional density** in the workspace (findings list, timelines, attribution facts) with consistent 8–16px gaps.
- **Consistent radii:** 8–12px for controls and panels, 999px for pills/badges, 50% for dots. Avoid adding new large radii (20–30px are marketing-only).

Avoid:

- New gradients, glow, `backdrop-filter`, or glassmorphism in the workspace.
  - **Exception: DeepTrace Assistant.** The assistant sidebar (`components/assistant/`) intentionally uses `--accent-2` with its gradients and glow: the `--assistant-wash` / `--assistant-wash-2` radial washes behind the panel and the `.assistant-orb` gradient mark with its glow shadow. This is the only place gradients and glow are allowed.
- Decorative or looping animation outside explicit "analysis in progress" states.
- Generic AI-dashboard tropes: confidence gauges, "AI score" rings, "consensus" meters, sparkle icons.
- Copy that implies certainty: no "probability", "confidence", "fake", "authentic", or "verified" for model output.

The homepage uses plain descriptions of the actual checks and review workflow, with explicitly labeled illustrative detector and frame examples requested for the homepage. Its example scores are static and separate; never present them as a real analysis or animate simulated processing. Keep help tours available through Guide without opening them automatically.

Keep interface labels at least `.875rem` (14 CSS px at the minimum root size). Badges, meta text and mono labels may use `.75rem` or `.6875rem`. Use the type tokens in `:root` (`--text-xs` `.8125rem` through `--text-xl` `1.25rem`) where a size matches one. Body text uses `1rem` or larger. Bound gutters so very wide monitors do not shrink the usable content area. Render waveforms at their displayed size and device pixel ratio, and redraw on resize and theme changes.

### Status and meaning colors

| Meaning | Current treatment |
| --- | --- |
| Detector functional | `.status.functional` — accent text on `--accent-soft` (neutral, not "good") |
| Detector error | `.status.error` — `--danger` on `--tint-danger` |
| Detector unavailable | `.status.unavailable` — `--warn` on `--tint-warn` |
| Review signals present | `.result-banner.has-signals` — `--tint-warn-line` border on `--tint-warn` (not red: signals are not conclusions) |
| Observation severity | `.severity.low/.medium` `--lead` (amber), `.severity.high` `--danger` |
| Attribution heatmap | `--viz-up` (red) where a region pushed the score up, `--viz-down` (blue) where it pulled it down, mixed at the value's alpha; overlay opacity controlled by the user |
| Audio occlusion | same `--viz-up` / `--viz-down` pair; the trace audio lane uses `--viz-audio` (teal) |
| Report section origin | `.origin-ai` `--tint-violet-ink` on `--tint-violet`, `.origin-human` `--tint-ok-ink` on `--tint-ok` |
| Development / experimental | `.mock-banner`, `.experimental-warning` — amber notices |

Green must never signal "authentic". There is currently no green "clear" state for detectors; keep it that way unless validated thresholds exist (`operational_status`).

## Motion system

Motion communicates **progress, state change, causality, and hierarchy** — not decoration.

| Situation | Convention |
| --- | --- |
| Hover | Color/background/border change only, `--motion-fast` (buttons transition at `--motion-fast`). No lift/scale on dense workspace items |
| Press | No custom animation; rely on focus ring and state change |
| Page / panel entrance | At most one `fx-enter`-style fade + 12px rise (`--motion-slow`, `--ease-out`). No staggered cascades in the workspace |
| Loading (data fetch) | `.empty-panel` with `.loading-orb` (`signal-pulse`) and an `aria-live` message |
| Analysis in progress | The upload scan overlay (`.scan-visual`, `.scan-beam`, `.scan-progress`) is the one place for continuous motion. Its stage text is timer-driven, not backend progress — never present it as measured progress or add fake precision |
| Success / error | Text change in an `aria-live` region or `role="alert"`; no celebratory animation |
| State transitions | Prefer `transform` and `opacity`; avoid animating layout properties |

Rules:

- `prefers-reduced-motion: reduce` is honored globally: `globals.css` disables **all** animations and transitions and smooth scrolling. Do not override this with `!important` or JS-driven animation that ignores it.
- Use the motion tokens instead of new ad-hoc durations.
- Never run more than one attention-seeking animation in the same viewport.

## Components and primitives

Reuse before creating.

**Layout:** `DashboardShell` (authenticated shell: collapsible sidebar with role-filtered page links and a Profile control beneath them, plus theme and assistant toggles inside the page; on narrow screens the sidebar opens as a drawer), `PageFrame` (vertical stack wrapper), `SiteHeader` / `SiteFooter` (public pages), `BrandLogo`.

**Workflow:** `Screening` (upload), `ReportView` (advisory report), `AnalysisWorkspace` composed of `workspace/CaseCommand`, `MediaCanvas`, `BookmarkRail`, `FindingsInspector`, `ActivityNotes`; `ReportReview` (opened by Create report: the generated report with every section editable); `QueueView` / `AuditView` / `SettingsView` / `UsersView` (`workflow-home.tsx`); `SavedReports`; `ProfilePanel`.

**Shared UI:** `Terms` (glossary of Model score / Decision threshold / Estimated probability / Attribution — include it wherever scores are shown), `GuidedTour` + `GuideButton` (anchors via `data-tour="…"`, copy in `guide/tour-copy.ts`).

**DeepTrace Assistant** (`components/assistant/`): a right-hand sidebar docked beside the content in every `DashboardShell` page. It narrows the page instead of covering it (default 400px, 320–720px via the divider; full width below 900px) and the technical workbench yields the same room. `AssistantProvider` (root layout) owns open state and width (localStorage; open state also on the account). Conversations and each conversation's unsent draft are saved to the user's account (`/v1/assistant/conversations`): private to the user, the same in every browser, deleted with their case, and cleared from the page on sign-out. Answers come from `POST /v1/analyses/{id}/assistant` through the `AssistantProvider` contract in `lib/assistant.ts`, one case per conversation; off case pages the user picks a case. Pages report their case with `useAssistantCase(caseFacts(analysis))` to tailor the suggested prompts. Prompts never ask for a verdict or a combined score, and answers render through the safe `Markdown` component (no HTML). The icon is a speech bubble, not a sparkle. The empty state is a centred greeting under a gradient speech-bubble mark with suggestion pills above the composer; user turns are soft rounded bubbles and answers stay unboxed. The composer is one large rounded card: a context pill on top naming the case the answer comes from ("Reading …", amber "Other case" when it is not the case on the page), the field, and a round send. A faint accent wash rises from the bottom of the panel. Usage against the assistant caps stays out of sight until 50% is used, then shows a one-line meter above the composer; at a cap the composer locks with the time it frees up, and History always shows the 24-hour meter.

**CSS primitives:** `.primary-button`, `.secondary-button`, `.text-button`, `.primary-link`; `.empty-panel`, `.loading-orb`, `.route-gate`; `.section-heading`, `.card-label`, `.micro-label`, `.pane-head`; `.status.*`, `.severity.*`, `.workflow-badge`, `.result-banner`; `.form-error`; `.stack`; `.work-stat`, `.work-filters`.

Wording helpers live in code: `formatModelScore` (`lib/api.ts`), `clock`, `STATUS_LABEL`, `ROLE_LABEL`, `LIMITATION` (`lib/workflow.ts`). Use them instead of reformatting inline.

## Responsive behavior

Desktop-first `max-width` queries. Breakpoints in use:

| Width | Effect (examples) |
| --- | --- |
| 1180px | `.case-grid` collapses to one column (media above findings); workspace top-bar links fold into a menu button named after the current page |
| 980px | Marketing hero and security layouts stack; account grid 2-up |
| 900px | Public top nav hidden; work tables drop columns; review layout stacks; stats 2-up |
| 720px / 700px | Top bar hides the wordmark; work rows show 2 columns; face compare and attribution facts stack; chat panel height capped |

Use these existing breakpoints rather than introducing new ones. Grids use `minmax(0, …)` to prevent overflow from long hashes/filenames; keep `overflow-wrap: break-word` on technical values.

## Accessibility

Preserve and extend the existing patterns:

- **Focus:** global `:focus-visible` outline (2px `--accent`, 3px offset) on buttons, links, summaries, and the drop zone; textarea focus rings. Never remove outlines without a visible replacement.
- **Semantics:** real `<button>`, `<form>`, `<fieldset>/<legend>` for dispositions, `<dl>` for facts, `<details>/<summary>` for secondary info, `<nav aria-label>` in the shell, `<ol>` for findings and timelines.
- **Live regions:** `aria-live="polite"` for loading and save state; `role="alert"` for errors; `aria-busy` on the upload form.
- **ARIA:** `aria-pressed` on toggle-like chart bars, `aria-expanded` on the chat toggle, `aria-label` on icon-only controls and charts, `aria-hidden` on decorative scan visuals; `HeroSequence` exposes one `role="img"` description.
- **Keyboard:** guided tour is a `role="dialog"` dismissible with Escape; result panels receive programmatic focus (`ReportView` focuses its heading).
- **Contrast:** keep body text at `--ink`, `--ink-2` or `--muted` on `--surface`. Paler mixes are for de-emphasized meta text only.
- **Reduced motion:** see Motion system.
