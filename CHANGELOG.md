# Changelog

## Official Innovation Hub repository import

- Import the team main snapshot with grouped commits, preserving the Hub initial commit and team attribution
- Publish the complete README and setup instructions for `MSITS-AI-Innovation-Hub/SiliconPeaks`
- Keep AWS deployment opt-in while retaining push and pull-request test CI
- Omit local tooling and screenshots exposing account lists, email headers or named report records
- Record source provenance, current software checks and known dependency advisories in the handoff documentation

## 1.0.0 — Closeout release (December 2026)

Final Proof of Concept release for the Mississippi AI Innovation Hub.

- Audio, video and image screening with five independent detectors: EfficientNet-B4 (face manipulation), Community Forensics (synthetic video), AASIST (synthetic audio), and, in the `all-models` profile, CNNDetection (GAN artifacts) and LFCC-LCNN (vocoder artifacts)
- Supplementary SOFTNet micro-expression intervals and descriptive review measurements
- Calibrated confidence and thresholds for supported media types (FF++ c23, CompEval, ASVspoof 2019 LA)
- Non-AI forensic evidence panel: Content Credentials, file facts, structure, integrity, audio continuity, keyframes, spectrogram
- Case workflow with investigator and administrator roles, findings review, report revisions, and PDF export
- Case Assistant (rules-based by default; Amazon Bedrock optional)
- AWS sandbox deployment: EC2, S3, Cognito, Aurora Serverless v2 (PostgreSQL), SES, CloudFront
- Validation on public test sets. See [docs/testing.md](docs/testing.md)
- Report records the examining organization, agency case number, request details and examiner/reviewer sign-off lines (SWGDE 18-Q-002); clause-by-clause self-review in [docs/reporting-guidance.md](docs/reporting-guidance.md)
- Case Assistant knows what each detector checks, the media facts and the investigator's player position, sees the exact frame being viewed, and keeps conversations (with unsent drafts) on the user's account across browsers
- CI and deploy merged into one CI/CD workflow (`.github/workflows/ci.yml`): the deploy job runs on `main` only, after the tests pass; `deploy.yml` and its unreliable `workflow_run` trigger are gone
- Case Assistant also sees the model-free forensic checks (audio continuity and the rest), including notices near the player position
- Repository prepared for publication: documentation grouped under `docs/`, README in the Hub format, `CONTRIBUTING.md`, standard MIT `LICENSE`
