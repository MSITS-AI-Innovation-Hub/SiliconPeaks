'use client';
import {useCallback, useEffect, useRef, useState} from 'react';
import {useAuth} from '../auth';

/** Loads admin data for the current token, re-running when `key` changes; `reload` refetches in place. */
export function useAdminLoad<T>(loader: (token: string | null) => Promise<T>, key: unknown = null) {
  const auth = useAuth();
  const expire = useRef(auth.expire);
  expire.current = auth.expire;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  useEffect(() => {
    if (!auth.token) return;
    let active = true;
    setError('');
    loaderRef.current(auth.token).then(value => { if (active) setData(value); }).catch(reason => {
      if (!active) return;
      if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') expire.current();
      else setError(reason instanceof Error ? reason.message : 'Could not load this section.');
    });
    return () => { active = false; };
  }, [auth.token, attempt, key]);

  const reload = useCallback(() => setAttempt(n => n + 1), []);
  return {data, error, reload, setData};
}

/** Runs an admin action, translating an expired session and returning the error message (or '' on success). */
export function useAdminAction() {
  const auth = useAuth();
  return useCallback(async (action: (token: string | null) => Promise<unknown>) => {
    try {
      await action(auth.token);
      return '';
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') { auth.expire(); return 'Your session expired.'; }
      return reason instanceof Error ? reason.message : 'The action failed.';
    }
  }, [auth]);
}
