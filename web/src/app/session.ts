import type { QueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { queryKeys } from '../api/keys';
import { tokenStore } from '../api/token-store';
import type { Me } from '../api/types';
import { openDraft } from '../features/request/open-draft';
import { announceSignOut, onSignOutElsewhere } from './session-broadcast';

/**
 * Session lifecycle in this tab. Forgetting a session always drops the token, the open draft's
 * id and every cached answer, so the next person in this tab starts clean (R12.1).
 */

/**
 * Forgets the session as a chosen sign-out (the guards then go to "/"), and tells the other
 * open tabs whose session ended. Shared by sign-out and account deletion.
 */
export function clearLocalSession(queryClient: QueryClient): void {
  signOutHere(queryClient, cachedUserId(queryClient));
}

/** The session a command was sent with, so its late answer cannot end a newer session. */
export interface SessionSnapshot {
  token: string | null;
  userId: string | null;
}

export function snapshotSession(queryClient: QueryClient): SessionSnapshot {
  return { token: tokenStore.getToken(), userId: cachedUserId(queryClient) };
}

/**
 * Ends the snapshot's session after the server ended it. If this tab still holds it: `leave`,
 * then a full sign-out here. If a newer session replaced it: only the other tabs are told.
 */
export async function endSnapshotSession(
  queryClient: QueryClient,
  snapshot: SessionSnapshot,
  leave: () => Promise<void>,
): Promise<void> {
  if (snapshot.token === null || tokenStore.getToken() !== snapshot.token) {
    announceSignOut(snapshot.userId);
    return;
  }
  await leave();
  signOutHere(queryClient, snapshot.userId);
}

/**
 * The server asked for a fresh sign-in: ends the old session on the server (best effort), then
 * forgets it as an expiry does, so sign-in keeps the return path. Other tabs are not told.
 */
export function expireLocalSession(queryClient: QueryClient): void {
  endServerSession();
  forgetSession(queryClient, tokenStore.clear);
}

/**
 * Follows a sign-out announced by another tab: ends this tab's own session on the server and
 * here, then goes to "/". A tab that is not signed in, or is known to hold another account,
 * is left alone; an unknown account signs out, the safe side.
 */
export function followSignOutElsewhere(
  queryClient: QueryClient,
  goToLanding: () => void,
): () => void {
  return onSignOutElsewhere((userId) => {
    if (tokenStore.getToken() === null) return;
    const mine = cachedUserId(queryClient);
    if (userId !== null && mine !== null && userId !== mine) return;
    endServerSession();
    forgetSession(queryClient, tokenStore.signOut);
    goToLanding();
  });
}

function cachedUserId(queryClient: QueryClient): string | null {
  return queryClient.getQueryData<Me>(queryKeys.me)?.user_id ?? null;
}

/**
 * Revokes this tab's session with its own token, sent explicitly because the token is dropped
 * right after. Failure is fine: the session may already be gone, and it is forgotten here anyway.
 */
function endServerSession(): void {
  const token = tokenStore.getToken();
  if (token === null) return;
  const logout = async () => {
    try {
      await api.POST('/api/v0/auth/sessions/commands/logout', {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // Unreachable or already ended: nothing more to do.
    }
  };
  void logout();
}

function signOutHere(queryClient: QueryClient, userId: string | null): void {
  forgetSession(queryClient, tokenStore.signOut);
  announceSignOut(userId);
}

function forgetSession(queryClient: QueryClient, dropToken: () => void): void {
  dropToken();
  openDraft.clear();
  queryClient.clear();
}
