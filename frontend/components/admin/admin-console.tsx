'use client';
import {useEffect, useState} from 'react';
import {useAuth} from '../auth';
import {usePageControls} from '../dashboard-shell';
import {PageFrame} from '../page-frame';
import {AssistantTab} from './assistant-tab';
import {AuditTab} from './audit-tab';
import {CasesTab} from './cases-tab';
import {DetectorsTab} from './detectors-tab';
import {OverviewTab} from './overview-tab';
import {PeopleTab} from './people-tab';
import {SystemTab} from './system-tab';

export const ADMIN_TABS = [
  ['overview', 'Overview'],
  ['people', 'People'],
  ['cases', 'Cases'],
  ['detectors', 'Detectors'],
  ['assistant', 'Assistant'],
  ['audit', 'Audit log'],
  ['system', 'System'],
] as const;
export type AdminTab = typeof ADMIN_TABS[number][0];
const isTab = (value: string | null): value is AdminTab => ADMIN_TABS.some(([id]) => id === value);

export function AdminConsole() {
  const auth = useAuth();
  const controls = usePageControls();
  const [tab, setTab] = useState<AdminTab>('overview');

  // The tab lives in the URL (?tab=people) so links and the back button work.
  useEffect(() => {
    const read = () => {
      const value = new URLSearchParams(window.location.search).get('tab');
      setTab(isTab(value) ? value : 'overview');
    };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);

  function open(next: string) {
    if (!isTab(next) || next === tab) return;
    setTab(next);
    const url = new URL(window.location.href);
    if (next === 'overview') url.searchParams.delete('tab'); else url.searchParams.set('tab', next);
    window.history.pushState(null, '', url);
  }

  if (auth.role !== 'administrator') return <PageFrame>
    <section className="empty-panel"><h2>Administrators only</h2><p>Ask an administrator if you need access to the admin console.</p></section>
  </PageFrame>;

  return <PageFrame>
    <div className="admin-console">
      <h1 className="visually-hidden">Admin console</h1>
      {/* One bar: the section tabs, with the theme and assistant controls at its right end. */}
      <div className="admin-tabbar">
        <nav className="admin-tabs" aria-label="Admin console sections">
          {ADMIN_TABS.map(([id, label]) => <a key={id} href={id === 'overview' ? '?' : `?tab=${id}`} aria-current={tab === id ? 'page' : undefined}
            onClick={event => { event.preventDefault(); open(id); }}>{label}</a>)}
        </nav>
        {controls}
      </div>
      <div className="admin-panel">
        {tab === 'overview' && <OverviewTab onOpenTab={open}/>}
        {tab === 'people' && <PeopleTab/>}
        {tab === 'cases' && <CasesTab/>}
        {tab === 'detectors' && <DetectorsTab/>}
        {tab === 'assistant' && <AssistantTab/>}
        {tab === 'audit' && <AuditTab/>}
        {tab === 'system' && <SystemTab/>}
      </div>
    </div>
  </PageFrame>;
}
