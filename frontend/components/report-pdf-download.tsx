'use client';

import {useEffect, useRef, useState} from 'react';
import {getReport, type Report} from '../lib/api';
import {createReportPdf} from '../lib/report-pdf';
import {getCaseReport, type CaseReport} from '../lib/workflow';
import {useAuth} from './auth';

export function ReportPdfDownload({reportId, report, sections}: {
  reportId: string;
  report?: Report;
  sections?: CaseReport['current'];
}) {
  const {token, expire} = useAuth();
  const onExpire = useRef(expire);
  onExpire.current = expire;
  const [download, setDownload] = useState<{reportId: string; url: string} | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    let url: string | undefined;
    async function prepare() {
      try {
        const published = report ?? await getReport(reportId, token);
        const reviewed = sections ?? (published.analysis_id ? (await getCaseReport(published.analysis_id, token)).current : undefined);
        if (!active) return;
        url = URL.createObjectURL(createReportPdf(published, reviewed));
        setDownload({reportId, url});
      } catch (reason) {
        if (!active) return;
        if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') onExpire.current();
        else setError(true);
      }
    }
    void prepare();
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [reportId, report, sections, token, attempt]);

  if (download?.reportId === reportId) {
    return <a className="secondary-button" href={download.url} download={`deeptrace-screening-${reportId}.pdf`}>Download PDF</a>;
  }
  if (error) return <button type="button" className="secondary-button" onClick={() => {setError(false); setAttempt(value => value + 1);}}>Retry PDF download</button>;
  return <button type="button" className="secondary-button" disabled>Download PDF</button>;
}
