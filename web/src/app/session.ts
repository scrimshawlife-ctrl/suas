import type { QueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { isApiError } from '../api/errors';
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
 * The sign-out happens even when `leave` throws; its error is then passed on.
 */
export async function endSnapshotSession(
  queryClient: QueryClient,
  snapshot: SessionSnapshot,
  leave: () => Promise<void>,
): Promise<void> {
  const stillHeld = () => snapshot.token !== null && tokenStore.getToken() === snapshot.token;
  try {
    if (stillHeld()) await leave();
  } finally {
    // `await leave()` yields, so the token may change while leaving; this second compare catches
    // that. The compare and the sign-out after it run in one synchronous step after the await,
    // so nothing can swap the token between them.
    if (stillHeld()) signOutHere(queryClient, snapshot.userId);
    else announceSignOut(snapshot.userId);
  }
}

/**
 * Ends the session as an expiry: on the server (best effort), then here, so the guards and
 * sign-in keep the return path. For a server asking for a fresh sign-in, and for a sign-out in
 * another tab. Other tabs are not told.
 */
export function expireLocalSession(queryClient: QueryClient): void {
  endServerSession();
  forgetSession(queryClient, tokenStore.clear);
}

/**
 * Follows a sign-out announced by another tab: ends this tab's own session on the server and
 * here, as an expiry, so the route guards send it to sign-in and back where it was (M6). A tab
 * that is not signed in, or is known to hold another account, is left alone; an unknown
 * account signs out, the safe side.
 */
export function followSignOutElsewhere(queryClient: QueryClient): () => void {
  return onSignOutElsewhere((userId) => {
    try {
      if (tokenStore.getToken() === null) return;
      const mine = cachedUserId(queryClient);
      if (userId !== null && mine !== null && userId !== mine) return;
      expireLocalSession(queryClient);
    } catch (error) {
      // One failed hand-off must not stop this tab following later sign-outs.
      console.warn('SUAS could not follow a sign-out from another tab.', describeFailure(error));
    }
  });
}

function cachedUserId(queryClient: QueryClient): string | null {
  return queryClient.getQueryData<Me>(queryKeys.me)?.user_id ?? null;
}

/** How long to wait before the one retry of a failed logout. */
export const LOGOUT_RETRY_MS = 1_000;

/**
 * Revokes this tab's session with its own token, sent explicitly because the token is dropped
 * right after; this tab does not wait for it. The web app has no error reporting, so a logout
 * that fails twice is a console warning with the status or error name, never the token.
 */
function endServerSession(): void {
  const token = tokenStore.getToken();
  if (token !== null) void revokeSession(token);
}

async function revokeSession(token: string): Promise<void> {
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, LOGOUT_RETRY_MS));
    try {
      await api.POST('/api/v0/auth/sessions/commands/logout', {
        headers: { Authorization: `Bearer ${token}` },
      });
      return;
    } catch (error) {
      // A 401 means the session is already gone, which is what this call is for.
      if (isApiError(error) && error.status === 401) return;
      failure = error;
    }
  }
  console.warn('SUAS could not end the previous session on the server.', describeFailure(failure));
}

/** Only the status or the error's name: server text and tokens stay out of the console. */
function describeFailure(error: unknown): { status: number } | { error: string } {
  if (isApiError(error)) return { status: error.status };
  return { error: error instanceof Error ? error.name : 'unknown' };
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
