import { AccountSessionSchema, AccountSignedInSchema, type PersonalAccount } from '@meeting/contracts';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

import { ApiRequestError, apiNoContent, apiRequest } from '../api/client.js';

type AccountState =
  | { kind: 'loading' | 'legacy' | 'error' | 'sign-out-pending'; account: null }
  | { kind: 'ready'; account: PersonalAccount | null };

interface AccountAccess {
  state: AccountState;
  signIn(username: string, password: string, inviteCode?: string): Promise<void>;
  signOut(): Promise<void>;
  invalidate(account: PersonalAccount): void;
}

const AccountContext = createContext<AccountAccess>({
  state: { kind: 'legacy', account: null },
  signIn: async () => {},
  signOut: async () => {},
  invalidate: () => {}
});
const signOutMarker = 'babagan.account.sign-out-pending';
const accountChanged = 'babagan.account.changed';

function pendingSignOut(): boolean {
  try { return localStorage.getItem(signOutMarker) === '1'; } catch { return false; }
}
function markSignOut(pending: boolean): void {
  try {
    if (pending) localStorage.setItem(signOutMarker, '1');
    else localStorage.removeItem(signOutMarker);
  } catch { /* The current page can still revoke its account session. */ }
}

export function AccountProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AccountState>({ kind: 'loading', account: null });
  const invalidate = useCallback((account: PersonalAccount) => {
    setState(previous => previous.account === account ? { kind: 'ready', account: null } : previous);
  }, []);

  useEffect(() => {
    let abort = new AbortController();
    const load = () => {
      const signal = abort.signal;
      void apiRequest<{ account: PersonalAccount | null }>('/account/session', AccountSessionSchema, { signal, cache: 'no-store' })
        .then(result => {
          if (!signal.aborted) setState(previous => previous.kind === 'loading' ? { kind: 'ready', account: result.account } : previous);
        }, error => {
          if (!signal.aborted) setState(previous => previous.kind === 'loading'
            ? { kind: error instanceof ApiRequestError && error.status === 404 ? 'legacy' : 'error', account: null } : previous);
        });
    };
    const synced = (event: StorageEvent) => {
      if (event.key === signOutMarker) {
        abort.abort();
        setState({ kind: event.newValue ? 'sign-out-pending' : 'ready', account: null });
      } else if (event.key === accountChanged && !pendingSignOut()) {
        abort.abort();
        abort = new AbortController();
        setState({ kind: 'loading', account: null });
        load();
      }
    };
    window.addEventListener('storage', synced);
    if (pendingSignOut()) {
      const signal = abort.signal;
      setState({ kind: 'sign-out-pending', account: null });
      void apiNoContent('/account/logout', { method: 'POST', signal }).then(() => {
        if (signal.aborted) return;
        markSignOut(false);
        setState({ kind: 'ready', account: null });
      }).catch(() => undefined);
    } else load();
    return () => { abort.abort(); window.removeEventListener('storage', synced); };
  }, []);

  async function signIn(username: string, password: string, inviteCode?: string) {
    const path = inviteCode === undefined ? '/account/login' : '/account/register';
    const { account } = await apiRequest<{ account: PersonalAccount }>(path, AccountSignedInSchema, {
      method: 'POST',
      body: JSON.stringify({ username, password, ...(inviteCode === undefined ? {} : { inviteCode }) })
    });
    setState({ kind: 'ready', account });
    try { localStorage.setItem(accountChanged, crypto.randomUUID()); } catch { /* Personal APIs also check the expected account. */ }
  }

  async function signOut() {
    markSignOut(true);
    setState({ kind: 'sign-out-pending', account: null });
    await apiNoContent('/account/logout', { method: 'POST' });
    markSignOut(false);
    setState({ kind: 'ready', account: null });
  }

  return <AccountContext.Provider value={{ state, signIn, signOut, invalidate }}>{children}</AccountContext.Provider>;
}

export const useAccount = () => useContext(AccountContext);
