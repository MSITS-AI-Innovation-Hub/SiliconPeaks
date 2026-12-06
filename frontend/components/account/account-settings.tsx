'use client';
import {useEffect, useRef, useState} from 'react';
import {useAuth} from '../auth';
import {usePageControls} from '../dashboard-shell';
import {PageFrame} from '../page-frame';
import {ProfileSection} from '../profile-panel';
import {ActivitySection} from './activity-section';
import {PreferencesSection} from './preferences-section';
import {SecuritySection} from './security-section';
import {UsageSection} from './usage-section';
import {getAccountOverview, getUsageHistory, type AccountOverview, type UsageDay} from '../../lib/account';
import {getCognitoUser, hasAccountScope, type CognitoUser} from '../../lib/cognito';
import {getAssistantUsage, type AssistantUsage} from '../../lib/workflow';

const SECTIONS = [
  ['profile', 'Profile'],
  ['security', 'Security'],
  ['usage', 'Usage & limits'],
  ['activity', 'Activity'],
  ['preferences', 'Preferences'],
] as const;

const HISTORY_DAYS = 14;

export function AccountSettings() {
  const auth = useAuth();
  const pageControls = usePageControls();
  const expire = useRef(auth.expire);
  expire.current = auth.expire;
  const [overview, setOverview] = useState<AccountOverview | null>(null);
  const [usage, setUsage] = useState<AssistantUsage | null>(null);
  const [history, setHistory] = useState<UsageDay[] | null>(null);
  const [cognitoUser, setCognitoUser] = useState<CognitoUser | null>(null);
  const [cognitoError, setCognitoError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [current, setCurrent] = useState<string>('profile');

  useEffect(() => {
    if (!auth.token) return;
    let active = true;
    const failed = (error: unknown) => {
      if (error instanceof Error && error.message === 'SESSION_EXPIRED') expire.current();
      return null;
    };
    getAccountOverview(auth.token).then(item => {
      if (!active) return;
      setOverview(item);
      if (item.limits.assistant_metered) {
        getAssistantUsage(auth.token).then(value => { if (active) setUsage(value); }, failed);
        getUsageHistory(auth.token, HISTORY_DAYS).then(value => { if (active) setHistory(value); }, failed);
      }
    }).catch(error => {
      if (!active) return;
      if (error instanceof Error && error.message === 'SESSION_EXPIRED') expire.current();
      else setLoadFailed(true);
    });
    if (auth.config.mode === 'cognito' && hasAccountScope(auth.token)) {
      getCognitoUser(auth.token).then(user => { if (active) setCognitoUser(user); })
        .catch(error => { if (active) setCognitoError(error instanceof Error ? error.message : 'Could not load your Cognito account.'); });
    }
    return () => { active = false; };
  }, [auth.token, auth.config.mode, attempt]);

  // Highlight the section in view in the side menu.
  useEffect(() => {
    if (!overview || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(entry => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (visible) setCurrent(visible.target.id.replace(/^settings-/, ''));
    }, {rootMargin: '-10% 0px -70% 0px'});
    document.querySelectorAll('.settings-section').forEach(node => observer.observe(node));
    return () => observer.disconnect();
  }, [overview]);

  const sections = SECTIONS;
  const email = auth.config.mode === 'cognito' ? (cognitoUser?.attributes.email ?? (cognitoUser ? null : undefined)) : undefined;

  return <PageFrame>
    <div className="account-settings">
      {pageControls && <div className="page-menu-only">{pageControls}</div>}
      {loadFailed ? <div className="profile-panel profile-form-actions">
        <span role="alert">Couldn’t load your settings.</span>
        <button type="button" className="secondary-button" onClick={() => { setLoadFailed(false); setAttempt(n => n + 1); }}>Try again</button>
      </div> : !overview ? <p className="profile-loading" role="status">Loading settings…</p> : <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {sections.map(([id, label]) => <a key={id} href={`#settings-${id}`} aria-current={current === id ? 'true' : undefined}
            onClick={() => setCurrent(id)}>{label}</a>)}
        </nav>
        <div className="settings-body">
          <Section id="profile" title="Profile" description="How you appear on cases, comments and reports.">
            <ProfileSection email={email} emailVerified={cognitoUser?.attributes.email_verified === 'true'} memberSince={overview.member_since}/>
          </Section>
          <Section id="security" title="Security" description="Your password and sign-in sessions.">
            <SecuritySection cognitoUser={cognitoUser} cognitoError={cognitoError}/>
          </Section>
          <Section id="usage" title="Usage & limits" description="What you’ve used and what this deployment allows.">
            <UsageSection overview={overview} usage={usage} history={history}/>
          </Section>
          <Section id="activity" title="Activity" description="Your work across DeepTrace.">
            <ActivitySection overview={overview}/>
          </Section>
          <Section id="preferences" title="Preferences" description="Saved to your account, so they follow you to any browser.">
            <PreferencesSection/>
          </Section>
        </div>
      </div>}
    </div>
  </PageFrame>;
}

function Section({id, title, description, children}: {id: string; title: string; description: string; children: React.ReactNode}) {
  return <section id={`settings-${id}`} className="profile-panel settings-section" aria-labelledby={`settings-${id}-heading`}>
    <header className="settings-section-head">
      <h2 id={`settings-${id}-heading`}>{title}</h2>
      <p>{description}</p>
    </header>
    {children}
  </section>;
}
