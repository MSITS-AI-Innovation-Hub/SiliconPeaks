'use client';
import {createContext, useCallback, useContext, useEffect, useRef, useState} from 'react';

export interface ConfirmOptions {
  title: string;
  message?: React.ReactNode;
  /** Label of the confirming button, e.g. "Delete". */
  confirmLabel?: string;
  /** Red confirming button, for destructive actions. Defaults to true. */
  danger?: boolean;
}

type Ask = (options: ConfirmOptions) => Promise<boolean>;
type Pending = ConfirmOptions & {resolve: (answer: boolean) => void};

const ConfirmContext = createContext<Ask>(async () => false);

/** `const confirm = useConfirm(); if (!await confirm({title: 'Delete case?'})) return;` */
export function useConfirm(): Ask {
  return useContext(ConfirmContext);
}

/** In-app replacement for window.confirm, mounted once in the root layout. */
export function ConfirmProvider({children}: {children: React.ReactNode}) {
  const [pending, setPending] = useState<Pending | null>(null);
  const ask = useCallback<Ask>(options => new Promise(resolve => {
    setPending(current => { current?.resolve(false); return {...options, resolve}; });
  }), []);
  const answer = useCallback((value: boolean) => {
    setPending(current => { current?.resolve(value); return null; });
  }, []);
  return <ConfirmContext.Provider value={ask}>
    {children}
    {pending && <ConfirmDialog options={pending} onAnswer={answer}/>}
  </ConfirmContext.Provider>;
}

function ConfirmDialog({options, onAnswer}: {options: ConfirmOptions; onAnswer: (value: boolean) => void}) {
  const {title, message, confirmLabel = 'Delete', danger = true} = options;
  const panel = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  // Focus Cancel (the safe choice), keep Tab inside the dialog, close on Escape, and restore focus after.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    cancel.current?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); onAnswer(false); return; }
      if (event.key !== 'Tab' || !panel.current) return;
      const buttons = [...panel.current.querySelectorAll<HTMLButtonElement>('button')];
      const first = buttons[0], last = buttons[buttons.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); previous?.focus?.(); };
  }, [onAnswer]);

  return <div className="confirm-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onAnswer(false); }}>
    <div className="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title"
      aria-describedby={message ? 'confirm-message' : undefined} ref={panel}>
      {danger && <span className="confirm-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>
      </span>}
      <div className="confirm-body">
        <h2 id="confirm-title">{title}</h2>
        {message && <p id="confirm-message">{message}</p>}
      </div>
      <div className="confirm-actions">
        <button type="button" className="secondary-button" ref={cancel} onClick={() => onAnswer(false)}>Cancel</button>
        <button type="button" className={`primary-button${danger ? ' confirm-danger' : ''}`} onClick={() => onAnswer(true)}>{confirmLabel}</button>
      </div>
    </div>
  </div>;
}
