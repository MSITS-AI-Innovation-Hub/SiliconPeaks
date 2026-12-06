'use client';
import {useState} from 'react';
import {getAdminAssistant, type AdminAssistant, type PeriodDays} from '../../lib/admin';
import {formatCount, formatDateTime, formatRelative, formatTokens} from '../account/format';
import {MiniBars} from './mini-bars';
import {AdminSection, LoadState, PeriodPicker} from './parts';
import {useAdminLoad} from './use-admin-load';

const PROVIDER: Record<string, string> = {rules: 'Built-in rules (no model cost)', gemini: 'Google Gemini', bedrock: 'Amazon Bedrock'};

export function AssistantTab() {
  const [days, setDays] = useState<PeriodDays>(30);
  const {data, error, reload} = useAdminLoad<AdminAssistant>(token => getAdminAssistant(token, days), days);
  return <div className="admin-stack">
    <div className="work-toolbar admin-toolbar"><PeriodPicker value={days} onChange={setDays}/></div>
    <LoadState data={data} error={error} reload={reload} label="assistant usage">{usage => {
      const total = usage.daily.reduce((sum, day) => sum + day.tokens, 0);
      const questions = usage.daily.reduce((sum, day) => sum + day.messages, 0);
      return <>
        <AdminSection title="Limits" description="Set in the deployment configuration.">
          <dl className="profile-facts admin-facts">
            <div><dt>Engine</dt><dd>{PROVIDER[usage.provider] ?? usage.provider}</dd></div>
            <div><dt>Per person, 24 hours</dt><dd>{usage.metered
              ? `${usage.per_user_daily_messages ?? '∞'} questions · ${usage.per_user_daily_tokens ? formatTokens(usage.per_user_daily_tokens) : '∞'} tokens`
              : 'No limit'}</dd></div>
            <div><dt>Whole deployment, 24 hours</dt><dd>{usage.global_daily_tokens ? `${formatTokens(usage.global_daily_tokens)} tokens` : 'No cap'}</dd></div>
            <div><dt>Burst limit</dt><dd>{usage.metered && usage.messages_per_minute ? `${usage.messages_per_minute} questions a minute` : '—'}</dd></div>
          </dl>
        </AdminSection>
        <AdminSection title="Usage" description={`${formatCount(questions)} questions in the last ${usage.days} days.`}>
          <MiniBars caption="Assistant tokens per day" total={`${formatTokens(total)} total`} unit="tokens" format={formatTokens}
            days={usage.daily.map(day => ({date: day.date, value: day.tokens, detail: `${day.messages} questions`}))}/>
        </AdminSection>
        {usage.people.length === 0
          ? <section className="empty-panel work-empty"><h2>No assistant use</h2><p>Nobody asked the assistant in this period.</p></section>
          : <div className="work-table admin-table admin-assistant">
            <div className="work-head"><span>Person</span><span>Questions</span><span>Tokens in / out</span><span>Total tokens</span><span>Of 24h cap</span><span>Last used</span></div>
            {usage.people.map(person => <div key={person.username} className="work-row">
              <span><strong>{person.username}</strong></span>
              <span>{formatCount(person.messages)}</span>
              <span>{formatTokens(person.input_tokens)} / {formatTokens(person.output_tokens)}</span>
              <span>{formatTokens(person.tokens)}</span>
              <span>{usage.metered ? <span className="admin-progress">
                <span className={`settings-meter-track${person.exhausted ? ' full' : person.percent_of_cap_24h >= 80 ? ' high' : ''}`}><span style={{width: `${person.percent_of_cap_24h}%`}}/></span>
                <small>{person.exhausted ? 'Limit reached' : `${person.percent_of_cap_24h}%`}</small>
              </span> : '—'}</span>
              <span title={formatDateTime(person.last_used)}>{person.last_used ? formatRelative(person.last_used) : '—'}</span>
            </div>)}
          </div>}
      </>;
    }}</LoadState>
  </div>;
}
