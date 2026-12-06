'use client';
import {createContext, useContext, useEffect, useRef, useState} from 'react';
import {usePathname, useRouter} from 'next/navigation';
import Link from 'next/link';
import {API_BASE, type AuthConfig, type Role} from '../lib/api';
import {REFRESH, accountScopeRejected, exchangeCode, rejectAccountScope, refreshTokens, roleFromGroups, signInUrl, signOutUrl} from '../lib/cognito';

const TOKEN = 'deeptrace_access_token';
const ROLE = 'deeptrace_role';
const LOCAL_SESSION = 'deeptrace_local_session';
const LOCAL_PAUSED = 'deeptrace_local_login_paused';
const SIGN_IN = '/signin';
const PROTECTED_PATHS=['/detector','/reports','/account','/docs','/dashboard','/analyses','/queue','/audit','/settings','/admin'];
const ROLES: Role[]=['analyst','investigator','administrator'];

function roleFromToken(token:string|null):Role|null {
  if(!token)return null;
  try{
    const encoded=token.split('.')[1];
    const normalized=encoded.replace(/-/g,'+').replace(/_/g,'/');
    const payload=JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length/4)*4,'=')));
    if(ROLES.includes(payload.role))return payload.role;
    // Cognito access tokens carry groups, not a role. Display only: the backend derives the real role.
    return 'cognito:groups' in payload||payload.token_use==='access'?roleFromGroups(payload['cognito:groups']??[]):null;
  }catch{return null;}
}

function localLoginEnabled(config: AuthConfig) {
  return config.enabled && config.local_auto_login === true
    && ['localhost','127.0.0.1','[::1]','::1'].includes(window.location.hostname);
}

function unexpired(token: string|null) {
  if (!token) return false;
  try {
    const part = token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/');
    const payload = JSON.parse(atob(part.padEnd(Math.ceil(part.length/4)*4,'=')));
    return typeof payload.exp === 'number' && payload.exp > Date.now()/1000;
  } catch { return false; }
}

async function localSession() {
  const response = await fetch(`${API_BASE}/v1/auth/local-login`, {method:'POST'});
  const data = await response.json();
  if (!response.ok || typeof data.access_token !== 'string' || !data.access_token || !ROLES.includes(data.role)) {
    throw new Error('Automatic local sign-in failed. Sign in manually or retry.');
  }
  sessionStorage.setItem(TOKEN,data.access_token);
  sessionStorage.setItem(ROLE,data.role);
  sessionStorage.setItem(LOCAL_SESSION,'true');
  return {token:data.access_token as string,role:data.role as Role};
}

async function initialize() {
  const res = await fetch(`${API_BASE}/v1/auth/config`);
  if (!res.ok) throw new Error('Unable to verify sign-in configuration. Please reload.');
  const config: AuthConfig = await res.json();
  let token = sessionStorage.getItem(TOKEN);
  if (localLoginEnabled(config) && !sessionStorage.getItem(LOCAL_PAUSED) && !unexpired(token)) {
    return {config,...await localSession()};
  }
  const savedRole = sessionStorage.getItem(ROLE);
  const role: Role | null = roleFromToken(token) ??
    (ROLES.includes(savedRole as Role)?savedRole as Role:null);
  if(role)sessionStorage.setItem(ROLE,role);
  return {config, token, role};
}

interface AuthState {
  config: AuthConfig;
  token: string | null;
  role: Role | null;
  ready: boolean;
  error: string;
  signIn: (username: string, password: string) => Promise<void>;
  signInWithCognito: () => Promise<void>;
  completeCognito: (code: string, state: string|null) => Promise<void>;
  signOut: () => void;
  expire: () => void;
}

const Context = createContext<AuthState | null>(null);

function isSignInPath(pathname: string) {
  const path = pathname.replace(/\/$/, '');
  return path === '/signin' || path === '/login';
}

export function AuthProvider({children}: {children: React.ReactNode}) {
  const [config, setConfig] = useState<AuthConfig>({enabled: true});
  const [token, setToken] = useState<string | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<ReturnType<typeof initialize> | null>(null);
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    let active = true;
    pending.current ??= initialize();
    pending.current
      .then((data) => {
        if (active) {
          setConfig(data.config);
          setToken(data.token);
          setRole(data.role);
          setReady(true);
        }
      })
      .catch((e) => {
        if (active) {
          const message = e instanceof TypeError
            ? 'DeepTrace is temporarily unavailable. Try again in a moment.'
            : e.message;
          setError(message);
          setReady(true);
          // Fail closed: an unavailable API must never expose the detector.
          setConfig({enabled: true});
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    const onSignIn = isSignInPath(pathname);
    if (!token && PROTECTED_PATHS.some(path=>pathname===path||pathname.startsWith(`${path}/`))) {
      // With Cognito there is nothing to enter on our sign-in page: go straight to the Hosted UI.
      // After a failed start (error set) fall back to /signin, which shows the error and a retry button.
      if (config.enabled && config.mode === 'cognito' && !error) void signInWithCognito();
      else router.replace(`${SIGN_IN}/`);
    }
    if (config.enabled && token && onSignIn) router.replace('/detector');
  }, [ready, token, role, pathname, router]);

  const storeSession = (accessToken: string, nextRole: Role|null) => {
    sessionStorage.setItem(TOKEN, accessToken);
    if (nextRole) sessionStorage.setItem(ROLE, nextRole);
    setToken(accessToken);
    setRole(nextRole);
  };

  const expire = () => {
    const refresh = config.mode === 'cognito' ? sessionStorage.getItem(REFRESH) : null;
    if (refresh) {
      sessionStorage.removeItem(REFRESH);
      setReady(false);
      void refreshTokens(config, refresh)
        .then(tokens => {
          sessionStorage.setItem(REFRESH, tokens.refresh_token ?? refresh);
          storeSession(tokens.access_token, roleFromToken(tokens.access_token));
          setError('');
        })
        .catch(() => {
          sessionStorage.removeItem(TOKEN);
          sessionStorage.removeItem(ROLE);
          setToken(null);
          setRole(null);
          router.replace(`${SIGN_IN}/`);
        })
        .finally(() => setReady(true));
      return;
    }
    const renew = localLoginEnabled(config) && sessionStorage.getItem(LOCAL_SESSION) === 'true' && !sessionStorage.getItem(LOCAL_PAUSED);
    sessionStorage.removeItem(TOKEN);
    sessionStorage.removeItem(ROLE);
    setToken(null);
    setRole(null);
    if (renew) {
      setReady(false);
      void localSession().then(data => {setToken(data.token);setRole(data.role);setError('');})
        .catch(() => {setError('Automatic local sign-in failed. Sign in manually or retry.');router.replace(`${SIGN_IN}/`);})
        .finally(() => setReady(true));
    } else router.replace(`${SIGN_IN}/`);
  };

  async function signIn(username: string, password: string) {
    try {
      setError('');
      const response = await fetch(`${API_BASE}/v1/auth/login`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({username, password})});
      const data = await response.json();
      if (!response.ok || !data.access_token) throw new Error(data.detail || 'Sign-in failed.');
      sessionStorage.removeItem(LOCAL_SESSION);
      sessionStorage.setItem(LOCAL_PAUSED,'true');
      sessionStorage.setItem(TOKEN, data.access_token);
      sessionStorage.setItem(ROLE, data.role);
      setToken(data.access_token);
      setRole(data.role);
      router.replace('/detector');
    } catch (e) {
      setError(e instanceof TypeError
        ? 'DeepTrace is temporarily unavailable. Try again in a moment.'
        : e instanceof Error ? e.message : 'Sign-in failed.');
    }
  }

  async function signInWithCognito() {
    try {
      setError('');
      window.location.assign(await signInUrl(config));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sign-in could not be started.');
    }
  }

  async function completeCognito(code: string, state: string|null) {
    try {
      setError('');
      const tokens = await exchangeCode(config, code, state);
      if (tokens.refresh_token) sessionStorage.setItem(REFRESH, tokens.refresh_token);
      const nextRole = roleFromToken(tokens.access_token);
      storeSession(tokens.access_token, nextRole);
      router.replace('/detector');
    } catch (e) {
      setError(e instanceof TypeError
        ? 'DeepTrace sign-in is temporarily unavailable. Try again in a moment.'
        : e instanceof Error ? e.message : 'Sign-in failed.');
      router.replace(`${SIGN_IN}/`);
    }
  }

  const signOut = () => {
    const cognito = config.mode === 'cognito';
    sessionStorage.removeItem(REFRESH);
    sessionStorage.setItem(LOCAL_PAUSED,'true');
    sessionStorage.removeItem(LOCAL_SESSION);
    sessionStorage.removeItem(TOKEN);
    sessionStorage.removeItem(ROLE);
    setToken(null);
    setRole(null);
    if (cognito) {
      // End the Hosted UI session too, or the next sign-in would silently reuse it.
      try { window.location.assign(signOutUrl(config)); return; } catch { /* not configured: local sign-out only */ }
    }
    router.replace(`${SIGN_IN}/`);
  };

  return (
    <Context.Provider value={{config, token, role, ready, error, signIn, signInWithCognito, completeCognito, signOut, expire}}>
      {children}
    </Context.Provider>
  );
}

export function useAuth() {
  const value = useContext(Context);
  if (!value) throw new Error('Missing AuthProvider');
  return value;
}

/** Sign-in link: straight to the Cognito Hosted UI when Cognito is configured, else to /signin (also the no-JS fallback). */
export function SignInLink({className, children}: {className?: string; children: React.ReactNode}) {
  const auth = useAuth();
  const cognito = auth.ready && auth.config.enabled && auth.config.mode === 'cognito';
  return <Link className={className} href={`${SIGN_IN}/`} onClick={event => {
    if (!cognito) return;
    event.preventDefault();
    void auth.signInWithCognito();
  }}>{children}</Link>;
}

export function AuthControls() {
  const auth = useAuth();
  const pathname = usePathname();
  if (isSignInPath(pathname)) return null;

  return (
    <div className="auth-controls">
      {auth.token
        ? <button className="text-button" type="button" onClick={auth.signOut}>Sign out</button>
        : <SignInLink className="sign-in-button">Sign In</SignInLink>}
    </div>
  );
}

/** Finishes a Cognito Hosted UI sign-in on the registered redirect page (/auth/callback/). */
export function CognitoCallback() {
  const auth = useAuth();
  const started = useRef(false);
  useEffect(() => {
    if (!auth.ready || started.current) return;
    started.current = true;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const cognito = auth.config.mode === 'cognito';
    if (code && cognito) void auth.completeCognito(code, params.get('state'));
    else if (cognito && params.get('error') === 'invalid_scope' && !accountScopeRejected()) {
      // The app client does not allow the account scope: retry once without it instead of bouncing to sign-in.
      console.warn('Cognito rejected the aws.cognito.signin.user.admin scope; signing in without it. Enable it on the app client.');
      rejectAccountScope();
      void auth.signInWithCognito();
    } else auth.signOut();
  }, [auth]);
  return (
    <main className="signin-main">
      <div className="signin-card">
        <h2>Signing in…</h2>
        {auth.error && <p className="form-error" role="alert">{auth.error}</p>}
      </div>
    </main>
  );
}
