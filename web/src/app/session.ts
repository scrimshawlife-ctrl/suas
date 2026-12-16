import type { QueryClient } from '@tanstack/react-query';
import { tokenStore } from '../api/token-store';
import { openDraft } from '../features/request/open-draft';

/**
 * Session lifecycle in this tab. Forgetting a session always drops the token, the open draft's
 * id and every cached answer, so the next person in this tab starts clean (R12.1).
 */

/**
 * Forgets the session as a chosen sign-out (the guards then go to "/"). Shared by sign-out and
 * account deletion.
 */
export function clearLocalSession(queryClient: QueryClient): void {
  forgetSession(queryClient, tokenStore.signOut);
}

function forgetSession(queryClient: QueryClient, dropToken: () => void): void {
  dropToken();
  openDraft.clear();
  queryClient.clear();
}
