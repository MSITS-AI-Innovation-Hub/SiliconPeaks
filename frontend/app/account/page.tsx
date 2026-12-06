'use client';
import Link from 'next/link';
import {DashboardShell} from '../../components/dashboard-shell';
import {AccountSettings} from '../../components/account/account-settings';
import {useAuth} from '../../components/auth';

export default function Account() {
  const auth = useAuth();
  if (!auth.ready) return <main className="route-gate">Loading…</main>;
  if (!auth.token) return <main className="route-gate"><h1>Sign in</h1><Link className="primary-link" href="/signin/">Continue →</Link></main>;
  return <DashboardShell inlineControls><AccountSettings/></DashboardShell>;
}
