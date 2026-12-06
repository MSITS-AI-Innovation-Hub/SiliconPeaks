from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict

# Voice detector names accepted by DEEPTRACE_{AUDIO,VIDEO}_TAB_VOICE_DETECTORS.
VOICE_DETECTORS = frozenset({"aasist", "vocoder_artifacts"})


class Settings(BaseSettings):
    # Unknown keys are ignored so .env files from older releases (e.g. retired supervisor accounts) still load.
    model_config = SettingsConfigDict(env_prefix="DEEPTRACE_", env_file=".env", extra="ignore")

    frontend_origins: list[str] = [
        "http://localhost:3000",
        "http://localhost:3001",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:3001",
    ]
    app_name: str = "DeepTrace PoC"
    max_upload_mb: int = 100
    ffprobe_path: str = "ffprobe"
    keep_uploads: bool = False
    upload_dir: Path = Path("uploads")
    report_db_path: Path = Path("data/deeptrace.db")
    ffmpeg_path: str = "ffmpeg"
    frame_interval_seconds: float = 1.0
    max_frames: int = 120
    video_model: Literal["efficientnetb4", "effort"] = "efficientnetb4"
    audio_model: Literal["aasist", "aasist-l", "nes2net"] = "aasist"
    efficientnet_command: str | None = None
    efficientnet_decision_rule: Literal["default_0_5", "ffpp_c23_kaggle_v1"] = "default_0_5"
    explain: bool = False
    aasist_command: str | None = None
    effort_command: str | None = None
    nes2net_command: str | None = None
    scene_command: str | None = None
    gan_artifact_command: str | None = None
    vocoder_artifact_command: str | None = None
    micro_expression_command: str | None = None
    # Versioned score calibrations (backend/calibrations). Empty disables calibrated probabilities.
    # Calibration adds a probability, 95% interval and evidence-strength label; it never changes scores.
    calibration_dir: str = str(Path(__file__).resolve().parents[1] / "calibrations")
    # calibrated_fpr_cap_0_05: detectors with a matching calibration use its selected threshold
    # when that is stricter than 0.5 (never looser). Community Forensics uses its separate 0.70 point.
    # default_0_5 restores the plain 0.5 rule.
    # An explicitly configured EfficientNet rule (DEEPTRACE_EFFICIENTNET_DECISION_RULE) takes precedence.
    threshold_policy: Literal["calibrated_fpr_cap_0_05", "default_0_5"] = "calibrated_fpr_cap_0_05"
    # Prior probability that a screened file is manipulated, used to re-target calibrated probabilities.
    calibration_prior: float = 0.5
    review_signals_command: str | None = None
    review_signals_timeout_seconds: int = 300
    # Orchestration. Both default to the previous behaviour: one-shot runner subprocesses, run one at a time.
    # model_workers keeps each runner's model loaded in a long-lived worker process (analyzers/runner.py).
    model_workers: bool = False
    # Independent detectors run concurrently, up to this many at once. Each concurrent runner holds its own
    # model in memory (RAM on CPU, VRAM on GPU), so raise this only as far as the host's memory allows.
    max_parallel_runners: int = 1
    # EfficientNet-B4 runner: processes used for per-frame dlib face detection and alignment. 1 keeps the
    # sequential path. Crops, frame order and scores are identical either way (scripts/inference/face_pool.py).
    face_detect_workers: int = 1
    # Voice detectors that answer "Is the voice synthetic or cloned?" (task audio_spoof), per upload tab.
    # Comma-separated from: aasist (= the configured DEEPTRACE_AUDIO_MODEL), vocoder_artifacts (LFCC-LCNN).
    audio_tab_voice_detectors: str = "aasist,vocoder_artifacts"
    video_tab_voice_detectors: str = "vocoder_artifacts"
    # Forensic evidence panel (deeptrace/forensics.py): timeout for each command-line tool call.
    forensics_timeout_seconds: int = 30
    exiftool_path: str = "exiftool"
    aasist_window_mode: Literal["first", "full"] = "first"
    deployment_mode: Literal["local", "sandbox"] = "local"
    visual_weight: float = 0.5
    auth_enabled: bool = False
    local_auto_login: bool = False
    auth_mode: Literal["employee", "cognito"] = "employee"
    employee_username: str | None = None
    employee_password: str | None = None
    jwt_secret: str | None = None
    token_minutes: int = 480
    report_media_dir: Path = Path("data/report-media")
    database_url: str = "sqlite:///data/workflow.db"
    storage_backend: Literal["local", "s3"] = "local"
    s3_bucket: str | None = None
    s3_prefix: str = "deeptrace"
    use_mock_detectors: bool = False
    assistant_provider: Literal["rules", "gemini", "bedrock"] = "rules"
    gemini_api_key: str | None = None
    gemini_model: str = "gemini-2.5-flash"
    # Bedrock assistant: the answer model reads the case record and the video model's observations.
    # IDs are cross-region inference profiles; confirm they are enabled for the account in the Bedrock console.
    bedrock_region: str | None = None
    bedrock_answer_model: str = "us.anthropic.claude-haiku-4-5-20251001-v1:0"
    bedrock_video_model: str = "us.amazon.nova-lite-v1:0"
    # Assistant usage caps, per user over a rolling 24 hours. They apply only when a paid model answers
    # (gemini or bedrock); the rules assistant costs nothing and is never capped. 0 turns a cap off.
    # Tokens count every model call a question makes (answer model, video model, tool calls).
    assistant_daily_messages: int = 50
    assistant_daily_tokens: int = 400_000
    assistant_messages_per_minute: int = 6
    # Ceiling across all users of this deployment, as a cost guard. 0 = none.
    assistant_global_daily_tokens: int = 0
    decision_threshold: float = 0.5
    admin_username: str | None = None
    admin_password: str | None = None
    aws_region: str | None = None
    cognito_user_pool_id: str | None = None
    cognito_app_client_id: str | None = None
    cognito_domain: str | None = None
    cognito_redirect_uri: str | None = None
    cognito_logout_uri: str | None = None
    # Workflow email (deeptrace/notifications.py). "log" writes messages to the API log instead of sending.
    email_backend: Literal["disabled", "log", "ses"] = "disabled"
    email_from: str | None = None
    ses_region: str | None = None
    # Address book for employee sign-in, where accounts have no email attribute: {"dps.employee": "a@b.gov"}.
    email_addresses: dict[str, str] = {}
    # Base URL used for links in emails. Defaults to the first frontend origin.
    app_url: str | None = None

    @property
    def cognito_issuer(self) -> str | None:
        if not self.aws_region or not self.cognito_user_pool_id:
            return None
        return f"https://cognito-idp.{self.aws_region}.amazonaws.com/{self.cognito_user_pool_id}"

    def voice_detectors(self, tab: Literal["audio", "video"]) -> tuple[str, ...]:
        raw = self.audio_tab_voice_detectors if tab == "audio" else self.video_tab_voice_detectors
        return tuple(dict.fromkeys(item.strip() for item in raw.split(",") if item.strip()))

    def model_post_init(self, __context: object) -> None:
        for tab in ("audio", "video"):
            detectors = self.voice_detectors(tab)
            if not detectors or not set(detectors) <= VOICE_DETECTORS:
                raise ValueError(f"DEEPTRACE_{tab.upper()}_TAB_VOICE_DETECTORS must list one or more of: "
                    + ", ".join(sorted(VOICE_DETECTORS)))
        if not 1 <= self.face_detect_workers <= 32:
            raise ValueError("DEEPTRACE_FACE_DETECT_WORKERS must be between 1 and 32")
        if not 1 <= self.forensics_timeout_seconds <= 600:
            raise ValueError("DEEPTRACE_FORENSICS_TIMEOUT_SECONDS must be between 1 and 600")
        if self.local_auto_login and (self.deployment_mode != 'local' or self.auth_mode != 'employee'
                or not self.auth_enabled or not self.employee_username or not self.employee_password
                or not self.jwt_secret or len(self.jwt_secret) < 32):
            raise ValueError('Local automatic login requires local employee authentication and configured credentials/JWT secret')
        if not 0 <= self.visual_weight <= 1:
            raise ValueError("DEEPTRACE_VISUAL_WEIGHT must be between 0 and 1")
        if not 0 < self.calibration_prior < 1:
            raise ValueError("DEEPTRACE_CALIBRATION_PRIOR must be between 0 and 1")
        if not 0 < self.decision_threshold < 1:
            raise ValueError("DEEPTRACE_DECISION_THRESHOLD must be between 0 and 1")
        if self.efficientnet_decision_rule == "ffpp_c23_kaggle_v1" and (self.frame_interval_seconds != 1.0 or self.max_frames != 120):
            raise ValueError("The FF++ c23 PoC rule requires the benchmark's 1-second interval and 120-frame cap")
        if self.storage_backend == "s3" and not self.s3_bucket:
            raise ValueError("DEEPTRACE_S3_BUCKET is required when DEEPTRACE_STORAGE_BACKEND=s3")
        if self.email_backend == "ses" and not self.email_from:
            raise ValueError("DEEPTRACE_EMAIL_FROM is required when DEEPTRACE_EMAIL_BACKEND=ses")
        if self.review_signals_timeout_seconds < 1:
            raise ValueError("Review signal timeout must be positive")
        if not 1 <= self.max_parallel_runners <= 16:
            raise ValueError("DEEPTRACE_MAX_PARALLEL_RUNNERS must be between 1 and 16")
        if self.deployment_mode == "sandbox":
            if not self.auth_enabled:
                raise ValueError("Sandbox mode requires authentication")
            if self.auth_mode == "employee" and (not self.employee_username or not self.employee_password or not self.jwt_secret or len(self.jwt_secret) < 32):
                raise ValueError("Sandbox employee access requires credentials and a JWT secret of at least 32 characters")
            if self.auth_mode == "cognito" and (not self.cognito_issuer or not self.cognito_app_client_id):
                raise ValueError("Sandbox Cognito access requires a pool, region, and application client")
            if "*" in self.frontend_origins:
                raise ValueError("Sandbox mode requires explicit frontend origins")
            # Bedrock runs inside the deployment's own AWS account; Gemini would send media to an outside provider.
            if self.assistant_provider not in ("rules", "bedrock"):
                raise ValueError("Sandbox mode keeps media inside the AWS account; use the rules or bedrock assistant")


settings = Settings()
