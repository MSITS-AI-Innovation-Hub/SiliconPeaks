from datetime import datetime
from typing import Literal, Optional

from pydantic import BaseModel, Field
from deeptrace.schemas import ForensicCheck, ReviewCheck, ScreeningScope

Disposition = Literal["agree", "disagree", "uncertain", "needs_expert_review"]
AnalysisStatus = Literal["UPLOADED", "PROCESSING", "AI_SCREENING_COMPLETE", "FINALIZED"]
RoleName = Literal["investigator", "administrator"]


class ReviewOut(BaseModel):
    id: str
    actor_id: str
    previous_value: Optional[str]
    new_value: str
    comment: str
    created_at: datetime


class AttributionOut(BaseModel):
    method: str
    available: bool
    summary: str
    metadata: dict = Field(default_factory=dict)


class FindingOut(BaseModel):
    id: str
    modality: Literal["audio", "video"]
    start_time: float
    end_time: Optional[float]
    model_name: str
    model_version: str
    preprocessing_version: str
    raw_logits: Optional[list[float]]
    raw_score: float
    normalized_score: Optional[float]
    calibrated_probability: Optional[float]
    threshold: float
    predicted_class: str
    attribution_method: Optional[str]
    score_scope: str
    human_disposition: Optional[str]
    attribution: Optional[AttributionOut]
    reviews: list[ReviewOut]


class SampleScoreOut(BaseModel):
    start_time: float
    end_time: Optional[float] = None
    raw_score: float


class ModelRunOut(BaseModel):
    id: str
    modality: str
    model_name: str
    model_version: str
    checkpoint: Optional[str]
    preprocessing_version: str
    status: str
    threshold: float
    raw_score: Optional[float]
    calibrated_probability: Optional[float]
    calibration_version: Optional[str]
    # Applied calibration details: version, probability, 95% interval, reference prior, dataset, limitations.
    calibration: Optional[dict] = None
    notes: list[str]
    development_mock: bool
    coverage: Optional[dict] = None
    coverage_limited: bool = False
    # Every per-sample score the detector produced (frames or audio windows), not only flagged ones.
    samples: list[SampleScoreOut] = Field(default_factory=list)
    detector_id: Optional[str] = None
    task: Optional[str] = None
    # calibrated_fpr_cap_0_05:<version>, default_model_decision_rule, or None for runs stored before it was recorded.
    threshold_source: Optional[str] = None


class MediaOut(BaseModel):
    filename: str
    media_kind: Literal["audio", "video", "image"]
    content_type: str
    size_bytes: int
    sha256: str
    duration_seconds: Optional[float]
    container: Optional[str]


class CommentOut(BaseModel):
    id: str
    author: str
    author_role: str
    body: str
    finding_id: Optional[str]
    parent_id: Optional[str]
    timestamp_seconds: Optional[float]
    mentions: list[str]
    resolved: bool
    created_at: datetime


class AnalysisSummary(BaseModel):
    id: str
    title: str
    status: str
    owner: str
    media_kind: str
    created_at: datetime
    finding_count: int
    legacy_report_id: Optional[str]


class AnalysisDetail(AnalysisSummary):
    media: MediaOut
    model_runs: list[ModelRunOut]
    findings: list[FindingOut]
    comments: list[CommentOut]
    limitation: str
    development_mock: bool
    review_checks: list[ReviewCheck] = Field(default_factory=list)
    screening: Optional[ScreeningScope] = None
    forensics: Optional[list[ForensicCheck]] = None
    # Selectable detectors (screening.DETECTOR_TASKS ids) not yet run that can still run on this case.
    detectors_not_run: list[str] = Field(default_factory=list)


class RunModelsIn(BaseModel):
    detectors: list[str] = Field(min_length=1, max_length=16)


class DashboardOut(BaseModel):
    screening: list[AnalysisSummary]
    recently_reported: list[AnalysisSummary]


class DispositionIn(BaseModel):
    disposition: Disposition
    comment: str = Field(default="", max_length=4000)


class CommentIn(BaseModel):
    body: str = Field(min_length=1, max_length=4000)
    finding_id: Optional[str] = None
    parent_id: Optional[str] = None
    timestamp_seconds: Optional[float] = Field(default=None, ge=0)


class ReportSection(BaseModel):
    text: str = Field(default="", max_length=20000)
    origin: Literal["ai", "human"] = "human"


class ReportOut(BaseModel):
    id: str
    analysis_id: str
    status: str
    ai_original: dict[str, ReportSection]
    current: dict[str, ReportSection]
    revisions: list["RevisionOut"]


class RevisionOut(BaseModel):
    id: str
    author: str
    kind: str
    created_at: datetime


class ReportSave(BaseModel):
    sections: dict[str, ReportSection]


class RestoreIn(BaseModel):
    revision_id: str


class SectionDiff(BaseModel):
    section: str
    label: str
    ai_text: str
    current_text: str
    changed: bool
    current_origin: Literal["ai", "human"]


class AssistantTurn(BaseModel):
    role: Literal["user", "assistant"]
    text: str = Field(max_length=4000)


class AssistantIn(BaseModel):
    question: str = Field(min_length=1, max_length=2000)
    history: list[AssistantTurn] = Field(default_factory=list, max_length=12)
    # Where the investigator's player is (seconds), so "this frame" has a meaning.
    media_time: Optional[float] = Field(default=None, ge=0, le=86400)


class ConversationCitation(BaseModel):
    finding_id: str = Field(max_length=64)
    start_time: Optional[float] = None


class ConversationMessage(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    role: Literal["user", "assistant"]
    text: str = Field(default="", max_length=20000)
    status: Literal["streaming", "done", "stopped", "error"] = "done"
    citations: list[ConversationCitation] = Field(default_factory=list, max_length=50)
    error: Optional[str] = Field(default=None, max_length=500)


class ConversationIn(BaseModel):
    case_id: str = Field(min_length=1, max_length=36)
    title: str = Field(min_length=1, max_length=200)
    messages: list[ConversationMessage] = Field(default_factory=list, max_length=200)
    draft: str = Field(default="", max_length=4000)


class ConversationOut(ConversationIn):
    id: str
    case_title: str
    updated_at: datetime


class AssistantUsageOut(BaseModel):
    """The caller's assistant usage over the rolling 24-hour window. `limited` is false for the free rules assistant."""

    limited: bool
    exhausted: bool
    percent_used: int
    messages_used: int
    messages_limit: int | None
    tokens_used: int
    tokens_limit: int | None
    resets_at: str | None


class AssistantOut(BaseModel):
    answer: str
    citations: list[dict]
    advisory_only: bool = True
    provider: str = "rules"
    usage: AssistantUsageOut | None = None


class AuditOut(BaseModel):
    id: str
    actor_id: str
    action: str
    entity_type: str
    entity_id: str
    timestamp: datetime
    metadata: dict


class UserIn(BaseModel):
    username: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=8, max_length=256)
    role: RoleName
    display_name: str = Field(default="", max_length=80)


class UserOut(BaseModel):
    username: str
    display_name: str
    role: str
    active: bool


class RoleUpdate(BaseModel):
    role: RoleName


class SupplementaryMethodInfo(BaseModel):
    task: str
    model: str
    configured: bool
    kind: Literal['detector', 'interval_spotter']


class ModelInfo(BaseModel):
    video_model: str
    video_configured: bool
    scene_model: str = "community_forensics"
    scene_configured: bool = False
    audio_model: str
    audio_configured: bool
    decision_threshold: float
    face_decision_rule: str = "default_0_5"
    face_decision_threshold: float = 0.5
    calibration_version: Optional[str]
    preprocessing: dict[str, str]
    limitation: str
    note: str
    supplementary_methods: list[SupplementaryMethodInfo] = Field(default_factory=list)
    # Voice detectors answering audio_spoof per upload tab ("aasist" = the configured audio model).
    tab_voice_detectors: dict[str, list[str]] = Field(default_factory=dict)


class ExplainIn(BaseModel):
    # Frame to explain for frame models; ignored for audio and still images. None = highest-scoring frame.
    time_seconds: Optional[float] = Field(default=None, ge=0)


class GridOcclusion(BaseModel):
    rows: int
    cols: int
    # baseline score minus masked score per cell; None where the model returned no score (face not aligned).
    deltas: list[list[Optional[float]]]


class WindowOcclusion(BaseModel):
    start_time: float
    end_time: float
    masked_score: float
    delta: float


class GradCam(BaseModel):
    heatmap: list[list[float]]
    crop_jpeg_base64: str
    target: str
    limitations: list[str] = []


class ExplanationOut(BaseModel):
    run_id: str
    model_name: str
    modality: str
    method: Literal["occlusion"]
    threshold: Optional[float] = None
    time_seconds: Optional[float] = None
    baseline_score: float
    grid: Optional[GridOcclusion] = None
    frame_jpeg_base64: Optional[str] = None
    windows: Optional[list[WindowOcclusion]] = None
    gradcam: Optional[GradCam] = None
    model_calls: int
    limitations: list[str]
    caveat: str


ThemeChoice = Literal["light", "dark", "system"]
MediaTabChoice = Literal["audio", "video", "image"]


class PreferencesOut(BaseModel):
    theme: ThemeChoice = "system"
    sidebar_collapsed: bool = False
    assistant_open: bool = False
    default_media_tab: MediaTabChoice = "audio"
    email_notifications: bool = True


class PreferencesUpdate(BaseModel):
    """Partial update: only the fields sent are changed."""

    theme: Optional[ThemeChoice] = None
    sidebar_collapsed: Optional[bool] = None
    assistant_open: Optional[bool] = None
    default_media_tab: Optional[MediaTabChoice] = None
    email_notifications: Optional[bool] = None


class AccountActivity(BaseModel):
    open_cases: int
    reported_cases: int
    comments: int
    finding_reviews: int
    report_edits: int
    media_files: int
    storage_bytes: int


class AccountEvent(BaseModel):
    id: str
    action: str
    entity_type: str
    analysis_id: Optional[str]
    analysis_title: Optional[str]
    timestamp: datetime


class AccountLimits(BaseModel):
    max_upload_mb: int
    max_frames: int
    session_minutes: Optional[int]
    assistant_metered: bool
    assistant_provider: str
    assistant_messages_per_minute: Optional[int]
    email_enabled: bool


class DeploymentInfo(BaseModel):
    """Administrator-only view of deployment-wide settings."""

    auth_mode: str
    deployment_mode: str
    email_backend: str
    assistant_global_daily_tokens: Optional[int]
    assistant_tokens_used_24h: int
    assistant_messages_24h: int
    assistant_active_users_24h: int
    known_users: int


class AccountOverview(BaseModel):
    username: str
    role: str
    auth_mode: str
    member_since: Optional[datetime]
    activity: AccountActivity
    recent_events: list[AccountEvent]
    limits: AccountLimits
    deployment: Optional[DeploymentInfo] = None


class UsageDay(BaseModel):
    date: str
    messages: int
    tokens: int


class AdminRoleIn(BaseModel):
    role: RoleName


class AdminEnabledIn(BaseModel):
    enabled: bool


class AdminInviteIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    role: RoleName = "investigator"
    username: Optional[str] = Field(default=None, max_length=128)
    name: Optional[str] = Field(default=None, max_length=80)


class AdminReassignIn(BaseModel):
    username: str = Field(min_length=1, max_length=128)
