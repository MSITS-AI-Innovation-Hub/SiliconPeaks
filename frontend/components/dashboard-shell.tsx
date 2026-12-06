'use client';
import {createContext, useContext, useEffect, useRef, useState} from 'react';
import Link from 'next/link';
import {usePathname} from 'next/navigation';
import {BrandLogo} from './brand';
import {ThemeToggle} from './theme';
import {AssistantSidebar, AssistantToggle} from './assistant/assistant-sidebar';
import {useAssistant} from './assistant/assistant-context';
import {useAuth} from './auth';
import {SIDEBAR_KEY, useAccount} from './account-context';
import type {Role} from '../lib/api';
import {ROLE_LABEL} from '../lib/workflow';

const groups: {label: string; links: {href: string; label: string; icon: string; roles: Array<Role | 'all'>}[]}[] = [
  {
    label: 'Work',
    links: [
      {href: '/detector', label: 'New analysis', icon: 'analysis', roles: ['all']},
      {href: '/queue', label: 'Workspace', icon: 'workspace', roles: ['all']},
      {href: '/reports', label: 'Reports', icon: 'reports', roles: ['all']},
    ],
  },
  {
    label: 'Oversight',
    links: [
      {href: '/admin', label: 'Admin console', icon: 'admin', roles: ['administrator']},
      {href: '/settings', label: 'Models', icon: 'models', roles: ['all']},
    ],
  },
  {
    label: 'Settings',
    links: [
      {href: '/account', label: 'Settings', icon: 'profile', roles: ['all']},
    ],
  },
];

const SIDEBAR_PREFERENCE = SIDEBAR_KEY;

const ICONS: Record<string, string> = {
  analysis: 'M12 5v14M5 12h14',
  workspace: 'M4 5h7v7H4zM13 5h7v4h-7zM13 12h7v7h-7zM4 15h7v4H4z',
  reports: 'M7 3.5h7.5L19 8v12.5H7zM14.5 3.5V8H19',
  audit: 'M5 7h14M5 12h14M5 17h9',
  models: 'M12 3.5l7.5 4.25v8.5L12 20.5l-7.5-4.25v-8.5z',
  users: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16.5 11.5a2.4 2.4 0 1 0 0-4.8 2.4 2.4 0 0 0 0 4.8zM4 19c.7-2.5 2.6-3.8 5-3.8s4.3 1.3 5 3.8M14 15.5c.6-.3 1.4-.5 2.3-.5 1.7 0 3.1.8 3.7 2.5',
  admin: 'M12 3.5l7 2.8v5.2c0 4.4-3 7.7-7 9-4-1.3-7-4.6-7-9V6.3zM9 12l2 2 4-4',
  profile: 'M12 12a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM5.5 19.5c.8-2.8 3-4.2 6.5-4.2s5.7 1.4 6.5 4.2',
};

function visible(role: Role | null, allowed: Array<Role | 'all'>) {
  if (allowed.includes('all')) return true;
  if (!role) return false;
  if ((role === 'analyst' || role === 'investigator') && allowed.includes('investigator')) return true;
  return allowed.includes(role);
}

function highlighted(rawPath: string, href: string) {
  // Routes are served with a trailing slash (`/queue/`), so compare without it.
  const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;
  if (href === '/queue') return path === href || path.startsWith('/analyses');
  return path === href || path.startsWith(`${href}/`);
}

function initials(role: Role | null, name?: string | null) {
  const label = name?.trim() || (ROLE_LABEL[role ?? ''] ?? 'User');
  const parts = label.split(/\s+/);
  if (parts.length > 1) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return label.slice(0, 2).toUpperCase();
}

const PageControlsContext = createContext<React.ReactNode>(null);

/** The theme and assistant controls, for pages that place them in their own first row (see `inlineControls`). */
export function usePageControls() {
  return useContext(PageControlsContext);
}

export function DashboardShell({children, inlineControls = false}: {
  children: React.ReactNode | ((controls: React.ReactNode) => React.ReactNode);
  /** The page renders `usePageControls()` itself, so the shell does not add a row for them. */
  inlineControls?: boolean;
}) {
  const path = usePathname();
  const auth = useAuth();
  const assistant = useAssistant();
  const {preferences, synced, updatePreferences, profile} = useAccount();
  const roleLabel = ROLE_LABEL[auth.role ?? ''] ?? 'Signed in';
  const [navOpen, setNavOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const navToggle = useRef<HTMLButtonElement>(null);
  const account = useRef<HTMLDivElement>(null);
  const accountToggle = useRef<HTMLButtonElement>(null);
  // Profile lives in the account menu, so the bar carries only the work and oversight pages.
  const links = groups.filter(group => group.label !== 'Settings')
    .flatMap(group => group.links).filter(item => visible(auth.role, item.roles));

  useEffect(() => {
    setNavOpen(false);
    setAccountOpen(false);
  }, [path]);

  useEffect(() => {
    try {
      setNavCollapsed(window.localStorage.getItem(SIDEBAR_PREFERENCE) === 'collapsed');
    } catch {
      // The sidebar still works when the browser blocks local storage.
    }
  }, []);

  useEffect(() => {
    if (synced) setNavCollapsed(preferences.sidebar_collapsed);
  }, [synced, preferences.sidebar_collapsed]);

  useEffect(() => {
    if (navOpen) (sidebar.current?.querySelector<HTMLElement>('[aria-current="page"]') ??
      sidebar.current?.querySelector<HTMLElement>('nav a'))?.focus();
  }, [navOpen]);

  useEffect(() => {
    if (!navOpen && !accountOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (accountOpen) {
        setAccountOpen(false);
        accountToggle.current?.focus();
      } else {
        setNavOpen(false);
        navToggle.current?.focus();
      }
    };
    const onClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!account.current?.contains(target)) setAccountOpen(false);
      if (!controls.current?.contains(target) && !sidebar.current?.contains(target)) setNavOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [navOpen, accountOpen]);

  function toggleSidebar() {
    const collapsed = !navCollapsed;
    setNavCollapsed(collapsed);
    try {
      window.localStorage.setItem(SIDEBAR_PREFERENCE, collapsed ? 'collapsed' : 'expanded');
    } catch {
      // Keep the current preference for this view.
    }
    updatePreferences({sidebar_collapsed: collapsed}).catch(() => { /* kept locally */ });
  }

  const sidebarAction = navCollapsed ? 'Expand sidebar' : 'Collapse sidebar';

  const pageControls = <div className="dash-page-controls" role="group" aria-label="Page controls" ref={controls}>
    <button type="button" className="dash-nav-toggle" ref={navToggle} aria-expanded={navOpen}
      aria-controls="dash-nav" aria-label="Workspace navigation" onClick={() => { setNavOpen(open => !open); setAccountOpen(false); }}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>
      <span>Menu</span>
    </button>
    <ThemeToggle/>
    {auth.token && <AssistantToggle/>}
  </div>;

  // The assistant docks on the right and the page narrows beside it (CSS reads these), instead of covering it.
  const assistantOpen = !!auth.token && assistant.open;
  return <div className="dash-shell" data-nav-collapsed={navCollapsed || undefined}
    data-assistant={assistantOpen ? (assistant.expanded ? 'expanded' : 'open') : undefined}
    style={assistantOpen ? {'--assistant-w': `${assistant.width}px`} as React.CSSProperties : undefined}>
    <aside className={`dash-sidebar${navOpen ? ' open' : ''}`} ref={sidebar}>
      <div className="dash-sidebar-brand">
        <BrandLogo size={24}/>
        <button type="button" className="dash-sidebar-toggle" aria-controls="dash-nav"
          aria-expanded={!navCollapsed} aria-label={sidebarAction} title={sidebarAction} onClick={toggleSidebar}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3.5" y="5" width="17" height="14" rx="2"/>
            <path d="M9 5v14"/>
            <path d={navCollapsed ? 'm13.5 9.5 2.5 2.5-2.5 2.5' : 'M16 9.5 13.5 12l2.5 2.5'}/>
          </svg>
        </button>
      </div>
      <nav id="dash-nav" className="dash-nav" aria-label="Workspace">
        {links.map(item => {
          const active = highlighted(path, item.href);
          return <Link key={item.href} href={item.href} className={active ? 'active' : undefined}
            aria-current={active ? 'page' : undefined} title={navCollapsed ? item.label : undefined} onClick={() => { setNavOpen(false); setAccountOpen(false); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d={ICONS[item.icon]}/></svg><span>{item.label}</span>
          </Link>;
        })}
      </nav>
      <div className="dash-account" ref={account}>
        <button type="button" className={`dash-account-button${highlighted(path, '/account') ? ' active' : ''}`} aria-expanded={accountOpen} aria-controls="dash-account-menu" ref={accountToggle} aria-label={`Settings and sign out: ${roleLabel}`} title={navCollapsed ? roleLabel : undefined} onClick={() => setAccountOpen(open => !open)}>
          <span className="dash-avatar">{initials(auth.role, profile?.display_name)}</span>
          <span className="dash-account-label">{profile?.display_name || roleLabel}</span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>
        </button>
        {accountOpen && <div id="dash-account-menu" className="dash-account-menu">
          <Link href="/account" onClick={() => { setAccountOpen(false); setNavOpen(false); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={ICONS.profile}/></svg>Settings</Link>
          <button type="button" onClick={auth.signOut}>Sign out</button>
        </div>}
      </div>
    </aside>
    <main className="dash-main">
      <div className="dash-content">
        <PageControlsContext.Provider value={pageControls}>
          {typeof children === 'function' ? children(pageControls) : <>{!inlineControls && pageControls}{children}</>}
        </PageControlsContext.Provider>
      </div>
    </main>
    {auth.token && <AssistantSidebar/>}
  </div>;
}
