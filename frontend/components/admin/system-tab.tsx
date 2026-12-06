'use client';
import {getAccountOverview, type AccountOverview} from '../../lib/account';
import {getModelInfo} from '../../lib/workflow';
import {analysisMethods, type ModelInformationData} from '../model-information';
import {AdminSection, LoadState} from './parts';
import {useAdminLoad} from './use-admin-load';

const AUTH: Record<string, string> = {cognito: 'Amazon Cognito single sign-on', employee: 'DeepTrace accounts', disabled: 'Disabled'};

export function SystemTab() {
  const models = useAdminLoad<ModelInformationData>(getModelInfo);
  const account = useAdminLoad<AccountOverview>(getAccountOverview);
  return <div className="admin-grid">
    <AdminSection title="Configured models" description="What new analyses will run.">
      <LoadState data={models.data} error={models.error} reload={models.reload} label="detector configuration">{info => <>
        <ul className="admin-checklist">
          {analysisMethods(info).map(method => <li key={`${method.task}-${method.model}`}>
            <span className={`workflow-badge admin-health ${method.configured ? 'ok' : 'warn'}`}>{method.configured ? 'Ready' : 'Not configured'}</span>
            <span><strong>{method.task}</strong><small>{method.model}</small></span>
          </li>)}
        </ul>
        <dl className="profile-facts admin-facts">
          <div><dt>Decision threshold</dt><dd>{info.decision_threshold}</dd></div>
          <div><dt>Face decision rule</dt><dd>{info.face_decision_rule ?? 'default'}{info.face_decision_threshold != null && ` (${info.face_decision_threshold})`}</dd></div>
          <div><dt>Calibration</dt><dd>{info.calibration_version ?? 'Uncalibrated'}</dd></div>
        </dl>
      </>}</LoadState>
    </AdminSection>
    <AdminSection title="Deployment" description="Read-only. Change these in the deployment configuration.">
      <LoadState data={account.data} error={account.error} reload={account.reload} label="deployment settings">{overview => {
        const deployment = overview.deployment;
        const limits = overview.limits;
        return <dl className="profile-facts admin-facts">
          <div><dt>Sign-in</dt><dd>{AUTH[deployment?.auth_mode ?? ''] ?? deployment?.auth_mode ?? '—'}</dd></div>
          <div><dt>Environment</dt><dd>{deployment?.deployment_mode ?? '—'}</dd></div>
          <div><dt>Email delivery</dt><dd>{deployment?.email_backend === 'ses' ? 'Amazon SES' : deployment?.email_backend ?? '—'}</dd></div>
          <div><dt>Largest upload</dt><dd>{limits.max_upload_mb} MB</dd></div>
          <div><dt>Video frames sampled</dt><dd>Up to {limits.max_frames}</dd></div>
          <div><dt>Session length</dt><dd>{limits.session_minutes ? `${limits.session_minutes} minutes` : 'Set by Cognito'}</dd></div>
        </dl>;
      }}</LoadState>
    </AdminSection>
  </div>;
}
