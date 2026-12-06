# Reporting guidance and scope

Report schema 0.2 records a unique report ID, UTC creation time, examination scope,
submitted-file metadata and complete SHA-256, processing methods, detector versions
and checkpoint hashes when supplied, component findings, summary, limitations and
pending human review. The web interface displays these fields. The PDF records the screening scope, submitted item, methods and results, investigator text, limitations, disposition and authorization status. Each page identifies the case or report and its page count.
No custody history, examiner identity, source assertion or certification is invented.

Reference mapping (full citations with versions: `frontend/lib/report-references.ts`, report section 15):

| Reference | Application | Boundary |
| --- | --- | --- |
| [SWGDE 18-Q-002-1.0, Requirements for Report Writing in Digital and Multimedia Forensics, November 20 2018](https://www.swgde.org/documents/published-complete-listing/18-q-002-swgde-requirements-for-report-writing-in-digital-and-multimedia-forensics/), approved | The report template. §5 minimum contents: title, examining organization, case identifier and page x of y on every page, date of report, acronyms (§5.1); request incl. authority (§5.2); submitted items uniquely identified (§5.3); results and supporting data a layperson can follow (§5.4); opinions with their basis (§5.5); disposition (§5.6); authorization with name and signature (§5.7) | §5 sets no format or order; fields DeepTrace does not hold (organization, agency case number, authority) print "Not recorded" rather than being invented |
| [SWGDE 18-V-001-2.0, Best Practices for Digital Forensic Video Analysis, December 10 2025](https://www.swgde.org/documents/published-complete-listing/18-v-001-2-0/), approved | §4.4.2 report contents (requestor, items, case numbers, results, opinions); §4.2.4 hash documentation; §4.3.3 reproducible processing record; §4.4.3 technical and administrative review (signature block) | No clarification or enhancement is performed |
| [SWGDE 23-V-001-1.2, Best Practices for Digital Video Authentication, March 7 2024](https://www.swgde.org/documents/published-complete-listing/23-v-001-best-practices-for-digital-video-authentication/), approved November 6 2024 | §8 Reporting: opinion scale (consistent / inconsistent with an original / inconclusive), contrary observations explained, limitations addressed, independent review, no absolute language; §8 says 18-Q-002 should be followed | Detector screening is not full authentication |
| [SWGDE 15-A-001-1.3, Best Practices for Digital Audio Authentication, September 20 2018](https://www.swgde.org/documents/published-complete-listing/15-a-001-swgde-best-practices-for-digital-audio-authentication/), approved | Cited for audio: §5.2.1 no absolute language | No full audio authentication or source-device comparison |

LEVA publishes no public report template; its course pages describe objectives only, so it is not cited as a template.
The layout follows the forensic video examination report structure (administrative information, requested examination,
evidence submitted, integrity, media interrogation, methodology, observations, limitations, disposition, signatures),
mapped onto the SWGDE minimums above. Model papers are cited by number where the recorded model name matches.

This is limited guidance alignment, not standards compliance or organizational
endorsement. The references are documentation guidance, not model-training data.
Each functional detector is reported independently. No cross-detector mean or
fused score is calculated (`overall_synthetic_confidence` is `null`). Partial
results explicitly disclose failed/unavailable components. Threshold observations
identify model concern and do not attribute blinking, noise, or other specific
artifacts that the models do not independently measure. Originality, source and
chain of custody remain outside this PoC. All conclusions require qualified review.

Web report outline (`frontend/lib/report-outline.ts`):
1 Administrative information · 2 Requested examination · 3 Evidence submitted · 4 Evidence integrity and technical
preparation · 5 Media interrogation and technical metadata · 6 Examination and processing methodology · 7 Observations and
findings (7.1 Detector results, 7.2 Video findings, 7.3 Audio findings) · 8 Opinions and conclusions · 9 Items requiring
additional review · 10 Limitations · 11 Disposition of evidence and deliverables · 12 Additional notes · 13 Signatures and
quality assurance review · 14 Acronyms and abbreviations · 15 References · Appendices A–C.
AI-drafted sections contain recorded values and rules applied to them only; the opinion is written by the
investigator in section 8. Working-copy hashes are not recomputed, and the report says so instead of claiming verification.

Creating a report records its creator when available. It does not record an examiner signature or an independent technical review. The PDF leaves detailed sample output in the workspace appendices.

## SWGDE self-review checklist (December 2026)

The team checked the report against each SWGDE requirement it cites. This is a self-review, not an independent review by a forensic examiner, which is still pending. "Report" means the web report; "PDF" means the exported summary.

| Requirement | Where the report meets it | Status |
| --- | --- | --- |
| 18-Q-002 §5.1 Title, examining organization, case identifier, report date | Report title; examining organization and agency case number recorded by the investigator (section 1); case ID and generated date | Met |
| 18-Q-002 §5.1 Case identifier and page x of y on every page | PDF footer on every page | Met (PDF) |
| 18-Q-002 §5.1.5 Acronyms | Section 14 | Met (report) |
| 18-Q-002 §5.2 Request, including authority | Requesting organization, request date and authority recorded by the investigator; screening questions (section 2) | Met |
| 18-Q-002 §5.3 Items uniquely identified | Item 01 with filename, type, size, duration and SHA-256 (sections 3-4) | Met |
| 18-Q-002 §5.4 Results and supporting data a layperson can follow | Per-detector table, plain-language summary, appendices A-C | Met |
| 18-Q-002 §5.5 Opinions with their basis | Investigator assessment is required before the report can be created; opinion-scale guidance (section 8) | Met, written by the investigator |
| 18-Q-002 §5.6 Disposition | Received-file disposition and deliverables (section 11); source evidence disposition is outside the PoC (no chain of custody) | Partly met, by scope |
| 18-Q-002 §5.7 Authorization with name and signature | Report creator recorded; examiner name, signature and date lines on the printed report (section 13) | Met on the printed report; no electronic signature |
| 18-V-001 §4.2.4 Hash documentation | SHA-256 at receipt; working copy not re-hashed, and the report says so | Met |
| 18-V-001 §4.3.3 Reproducible processing record | Model, version, checkpoint and decision rule per detector; methods in Appendix B.3 | Met |
| 18-V-001 §4.4.3 Technical and administrative review | Technical and administrative review sign-off lines (section 13); the software does not enforce a second reviewer | Met on the printed report |
| 23-V-001 §8 Opinion scale, contrary observations, limitations, no absolute language | Section 8 guidance; section 10 limitations; fixed wording avoids absolute claims | Met |
| 15-A-001 §5.2.1 No absolute language (audio) | Same fixed wording | Met |
| LEVA | No public report template; layout follows the common forensic video examination report structure | Not applicable |

Still open: an independent review of the report wording by a qualified forensic examiner, and electronic signatures.
