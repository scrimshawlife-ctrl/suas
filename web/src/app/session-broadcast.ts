/**
 * Tells this origin's other open tabs that the person signed out or deleted the account here.
 * Each tab keeps its own token in sessionStorage, so each must drop its own. Without
 * BroadcastChannel, every call is a no-op and other tabs keep their token until a 401.
 */
// Trust: only same-origin pages can use this channel, and any script there can post `signed-out`.
// At worst that signs a tab out; it can never sign in or read data. `userId` only skips tabs of
// other accounts and is never treated as authentication.
export const SESSION_CHANNEL = 'suas-session';
const SIGNED_OUT = 'signed-out';

// One channel per tab for both sending and listening: a channel never hears its own messages.
let channel: BroadcastChannel | null | undefined;

function sessionChannel(): BroadcastChannel | null {
  if (channel === undefined) {
    try {
      channel =
        typeof BroadcastChannel === 'function' ? new BroadcastChannel(SESSION_CHANNEL) : null;
    } catch {
      channel = null;
    }
  }
  return channel;
}

/** `userId` names whose session ended, so a tab signed in as someone else keeps its session. */
export function announceSignOut(userId: string | null): void {
  sessionChannel()?.postMessage({ type: SIGNED_OUT, userId });
}

/** Calls `listener` with the user id (null when unknown) when another tab announces a sign-out. */
export function onSignOutElsewhere(listener: (userId: string | null) => void): () => void {
  const current = sessionChannel();
  if (current === null) return () => undefined;
  const handle = (event: MessageEvent<unknown>) => {
    const data = event.data as { type?: unknown; userId?: unknown } | null;
    if (data?.type !== SIGNED_OUT) return;
    listener(typeof data.userId === 'string' ? data.userId : null);
  };
  current.addEventListener('message', handle);
  return () => current.removeEventListener('message', handle);
}
