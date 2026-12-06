from deeptrace.schemas import AdvisoryReport, Anomaly, ComponentResult, ForensicCheck, MediaMetadata, ReviewCheck, ScreeningScope
from deeptrace.screening import TASK_QUESTIONS, TASK_SUBJECTS

# "application" states only what each source actually contains (checked against the published text; the
# SWGDE video PDF uses an embedded font encoding that was not machine-readable when this was reviewed).
# Standards cited by the report (frontend/lib/report-references.ts holds the same list with the model papers; keep
# them in step). SWGDE asks that each citation give the version and say whether the document is a draft.
REFERENCES = [
    {"organization": "SWGDE", "title": "Requirements for Report Writing in Digital and Multimedia Forensics",
     "version": "18-Q-002-1.0, 2018-11-20, approved",
     "url": "https://www.swgde.org/documents/published-complete-listing/18-q-002-swgde-requirements-for-report-writing-in-digital-and-multimedia-forensics/",
     "application": "Report layout covers the section 5 minimum contents: general information with case identifier and page x of y, "
                    "request, submitted items, results and supporting data, opinions and their basis, disposition, report authorization."},
    {"organization": "SWGDE", "title": "Best Practices for Digital Forensic Video Analysis",
     "version": "18-V-001-2.0, 2025-12-10, approved",
     "url": "https://www.swgde.org/documents/published-complete-listing/18-v-001-2-0/",
     "application": "Section 4.4.2 report contents (requestor, items of evidence, case number(s), results, opinions); "
                    "section 4.2.4 hash documentation; section 4.4.3 technical and administrative review."},
    {"organization": "SWGDE", "title": "Best Practices for Digital Video Authentication",
     "version": "23-V-001-1.2, 2024-03-07, approved 2024-11-06",
     "url": "https://www.swgde.org/documents/published-complete-listing/23-v-001-best-practices-for-digital-video-authentication/",
     "application": "Section 8 opinion scale (consistent with an original, inconsistent with an original, inconclusive), "
                    "limitations and independent review. This report does not perform full video authentication."},
    {"organization": "SWGDE", "title": "Best Practices for Digital Audio Authentication",
     "version": "15-A-001-1.3, 2018-09-20, approved",
     "url": "https://www.swgde.org/documents/published-complete-listing/15-a-001-swgde-best-practices-for-digital-audio-authentication/",
     "application": "Section 5.2.1: conclusions are not stated in absolute terms. No full audio authentication is performed."},
]
LIMITATIONS = [
    "A low score does not establish authenticity; a high score does not establish manipulation.",
    "Model scores are uncalibrated. Where shown, a calibrated probability was fitted on public benchmark data and assumes a stated prior; recordings unlike that data (codecs, devices, newer generators) can make it unreliable, and its 95% interval covers only the fit.",
    "Source device, original-recording status, acquisition history, and asserted events were not verified.",
    "SHA-256 identifies the received file bytes only; it does not establish provenance or chain of custody.",
    "No forensic certification, chain-of-custody tracking, or LEVA/SWGDE endorsement is provided.",
    "Supplementary eye, motion, frequency, compression-grid, mel and low-energy measurements support review; they do not establish manipulation. Optional micro-expression spotting identifies candidate movement intervals, not emotion or deception. Exact GAN/vocoder attribution and compression-history reconstruction are not provided.",
]

DISCLAIMER = (
    "DeepTrace outputs are automated indicators intended to support investigator review. "
    "A flagged result does not establish that media is manipulated, and a non-flagged result "
    "does not establish authenticity."
)


def calibration_phrase(component: ComponentResult) -> str:
    """', calibrated probability 0.93 (95% interval 0.91-0.95), moderate support for manipulated' or ''."""
    details = component.calibration or {}
    if details.get("status") != "applied" or component.calibrated_probability is None:
        return ""
    low, high = details["interval"]
    phrase = f", calibrated probability {component.calibrated_probability:.2f} (95% interval {low:.2f}-{high:.2f})"
    evidence = details.get("evidence") or {}
    if evidence.get("supports"):
        phrase += f", {evidence['label']} support for {evidence['supports']}"
    elif evidence.get("label") == "inconclusive":
        phrase += ", inconclusive"
    return phrase


def build_report(media: MediaMetadata, components: list[ComponentResult], *, processing_methods: list[str] | None = None,
                 review_checks: list[ReviewCheck] | None = None, screening: ScreeningScope | None = None,
                 forensics: list[ForensicCheck] | None = None,
                 keep_uploads: bool = False, visual_weight: float = 0.5) -> AdvisoryReport:
    scored_components = [c for c in components if c.status == "functional" and c.synthetic_confidence is not None]
    scored = [c.synthetic_confidence for c in scored_components]
    # These detectors answer different forensic questions. Until a fusion model
    # is trained and validated, a mathematical overall score is misleading.
    overall = None
    anomalies = [a for component in components for a in component.anomalies]
    # Unrelated tasks are not competing estimates of the same event. A numerical
    # score difference between face/image/speech models is not an anomaly.
    anomalies.extend(Anomaly(component="media", code="METADATA_WARNING", description=w, severity="low")
                     for w in media.extraction_warnings)
    if any(c.status == "stub" for c in components):
        summary = "The media was processed successfully, but one or more detection components are placeholders; no authenticity conclusion can be drawn."
        action = "Use this result to test workflow integration only. Do not use the placeholder score for case decisions."
    elif not scored:
        summary = "No applicable detector produced a score."
        action = "Confirm the media format and request qualified technical review."
    else:
        # Facts only: which detectors met their own recorded decision rule, with the numbers that decided it.
        elevated = [c for c in scored_components if any(a.code.startswith('ELEVATED_') for a in c.anomalies)]
        def fact(c: ComponentResult) -> str:
            value = c.raw_score if c.raw_score is not None else c.synthetic_confidence
            calibrated = calibration_phrase(c)
            return (f"{c.detector_name or c.model_name} (model score {value:.3f}, threshold "
                    f"{c.threshold if c.threshold is not None else 'not reported'}{calibrated})")
        summary = (f"{len(elevated)} of {len(scored_components)} scored detectors met their decision rule: "
                   + "; ".join(fact(c) for c in elevated) + "."
                   if elevated else f"None of {len(scored_components)} scored detectors met its decision rule.")
        summary += (" Each detector is reported independently and scores are not combined"
                    + ("; calibrated probabilities assume the stated prior." if any(c.calibrated_probability is not None
                       for c in scored_components) else "; scores are uncalibrated."))
        action = "Review each detector and its evidence independently; seek corroborating evidence and qualified human review."
    incomplete = [c.model_name for c in components if c.status in {"unavailable", "error"}]
    if scored and incomplete:
        summary += " Screening is incomplete: " + ", ".join(incomplete) + " produced no score."
    not_screened = list(screening.tasks_not_screened) if screening else []
    if not_screened:
        # "Nothing flagged" must never read as "all clear" for questions that were not asked.
        summary += " Not screened (not selected): " + ", ".join(TASK_SUBJECTS[task] for task in not_screened) + "."
    methods = ["SHA-256 calculated on received upload; basic metadata extraction with warnings recorded.",
        *(processing_methods or []),
        "Detector scores are reported independently; no cross-detector average or fusion score is calculated.",
        "Each detector's recorded development/default decision rule is not a validated DPS operational threshold."]
    if screening is not None:
        methods.append("Screening questions selected: " + "; ".join(
            f"{TASK_QUESTIONS[task]} answered by {', '.join(screening.detectors_by_task.get(task) or ['no detector'])}"
            for task in screening.tasks_requested) + ".")
    methods.extend(f"{c.component}: {c.model_name} ({c.model_version}); status={c.status}; checkpoint={c.checkpoint or 'not reported'}" for c in components)
    methods.extend(f"Calibration {c.calibration['version']} for {c.model_name}: Platt scaling on score log-odds fitted on "
        f"{c.calibration['dataset']}; reference prior {c.calibration['reference_prior']:g}; 95% interval from a group bootstrap."
        for c in components if (c.calibration or {}).get("status") == "applied")
    if any((c.calibration or {}).get("evidence") for c in components):
        methods.append("Evidence strength: the cautious end of the 95% interval converted to a likelihood ratio (posterior odds / "
            "prior odds) and named on the ENFSI 2015 verbal scale (weak 1-10, moderate 10-100, moderately strong 100-1,000, "
            "strong 1,000-10,000, very strong >10,000); 'inconclusive' when the interval spans the prior. It describes "
            "this detector's output only, not the case as a whole.")
    methods.extend(f"Decision threshold for {c.model_name}: {c.threshold:.6g} ({c.threshold_source}), the calibration's "
        "5%-false-alarm operating point on benchmark data; not a validated DPS threshold."
        for c in components if (c.threshold_source or "").startswith("calibrated_fpr_cap_0_05:"))
    methods.extend(f"Decision threshold for {c.model_name}: {c.threshold:.6g} (calibrated)."
        for c in components if (c.threshold_source or "").startswith("calibrated_separate:"))
    methods.extend(f"Supplementary {c.title}: {c.method}; version={c.version}; status={c.status}; not a validated classifier."
        for c in review_checks or [])
    methods.extend(f"Forensic evidence {c.title}: {c.tool}; version={c.version}; status={c.status}; facts only, "
        "no score, not combined with detector results." for c in forensics or [])
    return AdvisoryReport(forensics=forensics, integrity={"hash_algorithm": "SHA-256", "received_file_hash": media.sha256,
        "provenance": "Not established", "custody": "Not tracked (outside PoC scope)",
        "upload_retention": "Configured to retain upload" if keep_uploads else "Upload scheduled for deletion at request completion"},
        methods=methods, limitations=[*LIMITATIONS, *(f"Not screened: {TASK_SUBJECTS[task]} (not selected)."
            for task in not_screened)], references=REFERENCES, screening=screening,
        disclaimer=DISCLAIMER, media=media, overall_synthetic_confidence=overall,
        evidence_summary=[{"task": c.task, "detector_id": c.detector_id, "model_score": c.raw_score,
            "calibrated_probability": c.calibrated_probability, "threshold": c.threshold,
            "threshold_validated": c.threshold_validated, "status": c.detector_status}
            for c in components],
        summary=summary, anomalies=anomalies, components=components, review_checks=review_checks or [], recommended_action=action)
