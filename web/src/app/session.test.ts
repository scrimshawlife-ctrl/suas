import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { queryKeys } from '../api/keys';
import { tokenStore } from '../api/token-store';
import { openDraft } from '../features/request/open-draft';
import { installFakeBroadcastChannel, otherTab } from '../test/fake-broadcast-channel';
import { ApiError } from '../api/errors';
import {
  clearLocalSession,
  endSnapshotSession,
  expireLocalSession,
  followSignOutElsewhere,
  LOGOUT_RETRY_MS,
  snapshotSession,
} from './session';

const post = vi.hoisted(() => vi.fn());
vi.mock('../api/client', () => ({ api: { POST: post } }));
installFakeBroadcastChannel();

const LOGOUT = '/api/v0/auth/sessions/commands/logout';

/** A signed-in tab: its own token, an open draft and the cached `me` (when `userId` is known). */
function signedInTab(userId: string | null) {
  tokenStore.setToken('tok-here');
  openDraft.set('draft-1');
  const queryClient = new QueryClient();
  if (userId !== null) queryClient.setQueryData(queryKeys.me, { user_id: userId });
  return queryClient;
}

function expectSessionGone(queryClient: QueryClient) {
  expect(tokenStore.getToken()).toBeNull();
  expect(openDraft.get()).toBeNull();
  expect(queryClient.getQueryData(queryKeys.me)).toBeUndefined();
}

const tabs: ReturnType<typeof otherTab>[] = [];
function openTab() {
  const tab = otherTab();
  tabs.push(tab);
  return tab;
}

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  // Fake timers keep a logout retry from one test firing during the next.
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  post.mockReset();
  post.mockResolvedValue({});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  warn.mockRestore();
  tabs.splice(0).forEach((tab) => tab.channel.close());
  tokenStore.clear();
});

describe('clearLocalSession', () => {
  it('forgets this tab and tells the other tabs whose session ended', () => {
    const queryClient = signedInTab('user-1');
    const tab = openTab();
    clearLocalSession(queryClient);
    expectSessionGone(queryClient);
    expect(tokenStore.isSignedOut()).toBe(true);
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
  });
});

// Each tab holds its own token in sessionStorage, so another tab's sign-out must reach it. The
// token goes as an expiry (M6): the guards then send the tab to sign-in and bring it back.
describe('followSignOutElsewhere', () => {
  it('ends its own session on the server and forgets it here as an expiry, without echoing', () => {
    const queryClient = signedInTab('user-1');
    const stop = followSignOutElsewhere(queryClient);
    const bystander = openTab();
    openTab().channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expect(post).toHaveBeenCalledWith(LOGOUT, { headers: { Authorization: 'Bearer tok-here' } });
    expectSessionGone(queryClient);
    // Not a chosen sign-out here: the guards keep the return path.
    expect(tokenStore.isSignedOut()).toBe(false);
    expect(bystander.received).toHaveLength(1);
    stop();
  });

  it('signs out when it cannot tell whose session this is', () => {
    const queryClient = signedInTab(null);
    const stop = followSignOutElsewhere(queryClient);
    openTab().channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expectSessionGone(queryClient);
    stop();
  });

  it("keeps another account's session", () => {
    const queryClient = signedInTab('user-2');
    const stop = followSignOutElsewhere(queryClient);
    openTab().channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expect(tokenStore.getToken()).toBe('tok-here');
    expect(openDraft.get()).toBe('draft-1');
    expect(post).not.toHaveBeenCalled();
    stop();
  });

  // Any same-origin script can post on the channel, so a message naming someone else (with extra
  // fields, repeated) must never end this tab's session, call logout, or be relayed onward.
  it("ignores a forged sign-out naming another account's userId", async () => {
    const queryClient = signedInTab('user-2');
    const stop = followSignOutElsewhere(queryClient);
    const bystander = openTab();
    const forger = openTab();
    for (let i = 0; i < 3; i += 1) {
      forger.channel.postMessage({ type: 'signed-out', userId: 'user-1', force: true });
    }
    await vi.advanceTimersByTimeAsync(LOGOUT_RETRY_MS * 2);
    expect(post).not.toHaveBeenCalled();
    expect(tokenStore.getToken()).toBe('tok-here');
    expect(tokenStore.isSignedOut()).toBe(false);
    expect(openDraft.get()).toBe('draft-1');
    expect(queryClient.getQueryData(queryKeys.me)).toEqual({ user_id: 'user-2' });
    expect(bystander.received).toHaveLength(3);
    stop();
  });

  it('still forgets the session here when the server logout fails', async () => {
    post.mockRejectedValue(new Error('offline'));
    const queryClient = signedInTab('user-1');
    const stop = followSignOutElsewhere(queryClient);
    openTab().channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    await Promise.resolve();
    expectSessionGone(queryClient);
    stop();
  });

  it('ignores a second sign-out that arrives right after the first: no second logout', () => {
    const queryClient = signedInTab('user-1');
    const stop = followSignOutElsewhere(queryClient);
    const sender = openTab();
    sender.channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    sender.channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expect(post).toHaveBeenCalledOnce();
    stop();
  });

  // A same-origin script can post the message in a loop. Once the token is gone the tab has no
  // session left to end, so a burst costs one logout (and its one retry), not one per message.
  it('sends at most one logout for a burst of sign-out messages, even when the logout fails', async () => {
    post.mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'down'));
    const queryClient = signedInTab('user-1');
    const stop = followSignOutElsewhere(queryClient);
    const sender = openTab();
    for (let i = 0; i < 50; i += 1) {
      sender.channel.postMessage({ type: 'signed-out', userId: i % 2 === 0 ? 'user-1' : null });
    }
    await vi.advanceTimersByTimeAsync(LOGOUT_RETRY_MS * 3);
    expect(post).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
    expectSessionGone(queryClient);
    stop();
  });

  it('keeps following later sign-outs after one hand-off throws', () => {
    const queryClient = signedInTab('user-1');
    vi.spyOn(queryClient, 'clear').mockImplementationOnce(() => {
      throw new Error('clear failed');
    });
    const stop = followSignOutElsewhere(queryClient);
    const sender = openTab();
    sender.channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expect(warn).toHaveBeenCalledOnce();
    expect(tokenStore.getToken()).toBeNull();
    tokenStore.setToken('tok-again');
    openDraft.set('draft-2');
    sender.channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expect(post).toHaveBeenLastCalledWith(LOGOUT, {
      headers: { Authorization: 'Bearer tok-again' },
    });
    expectSessionGone(queryClient);
    stop();
  });

  it('leaves a tab that is not signed in where it is', () => {
    const queryClient = new QueryClient();
    const stop = followSignOutElsewhere(queryClient);
    openTab().channel.postMessage({ type: 'signed-out', userId: null });
    expect(post).not.toHaveBeenCalled();
    stop();
  });
});

// The server asked for a fresh sign-in: the old session ends and sign-in keeps the return path.
describe('expireLocalSession', () => {
  it('ends the old session on the server, then forgets it here as an expiry', () => {
    const queryClient = signedInTab('user-1');
    const tab = openTab();
    expireLocalSession(queryClient);
    expect(post).toHaveBeenCalledWith(LOGOUT, { headers: { Authorization: 'Bearer tok-here' } });
    expectSessionGone(queryClient);
    expect(tokenStore.isSignedOut()).toBe(false);
    expect(tab.received).toEqual([]);
  });

  it('still forgets the session here when the server logout fails', async () => {
    post.mockRejectedValue(new Error('offline'));
    const queryClient = signedInTab('user-1');
    expireLocalSession(queryClient);
    await Promise.resolve();
    expectSessionGone(queryClient);
  });
});

// The delete command's answer may arrive after the tab's session changed.
describe('endSnapshotSession', () => {
  it('when this tab still holds the snapshot token: leaves, then clears fully and announces the captured user id', async () => {
    const queryClient = signedInTab('user-1');
    const snapshot = snapshotSession(queryClient);
    const tab = openTab();
    const leave = vi.fn(() => {
      // Leaving happens first, while the session still exists, so the guards do not redirect.
      expect(tokenStore.getToken()).toBe('tok-here');
      return Promise.resolve();
    });
    await endSnapshotSession(queryClient, snapshot, leave);
    expect(leave).toHaveBeenCalledOnce();
    expectSessionGone(queryClient);
    expect(tokenStore.isSignedOut()).toBe(true);
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
  });

  it('when a newer session replaced the snapshot: only tells the other tabs', async () => {
    const queryClient = signedInTab('user-1');
    const snapshot = snapshotSession(queryClient);
    tokenStore.setToken('tok-newer');
    const tab = openTab();
    const leave = vi.fn(() => Promise.resolve());
    await endSnapshotSession(queryClient, snapshot, leave);
    expect(leave).not.toHaveBeenCalled();
    expect(tokenStore.getToken()).toBe('tok-newer');
    expect(openDraft.get()).toBe('draft-1');
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
  });

  // `leave` yields, so a new sign-in can land while it runs; the second compare must keep it.
  it('when a newer session arrives while leaving: keeps it and only tells the other tabs', async () => {
    const queryClient = signedInTab('user-1');
    const snapshot = snapshotSession(queryClient);
    const tab = openTab();
    const leave = vi.fn(async () => {
      await Promise.resolve();
      tokenStore.setToken('tok-newer');
    });
    await endSnapshotSession(queryClient, snapshot, leave);
    expect(leave).toHaveBeenCalledOnce();
    expect(tokenStore.getToken()).toBe('tok-newer');
    expect(tokenStore.isSignedOut()).toBe(false);
    expect(openDraft.get()).toBe('draft-1');
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
  });

  // The server already ended the session, so a failed `leave` must not leave its token here.
  it('still signs out here and tells the other tabs when leaving throws, then reports the failure', async () => {
    const queryClient = signedInTab('user-1');
    const snapshot = snapshotSession(queryClient);
    const tab = openTab();
    const leave = vi.fn(() => Promise.reject(new Error('navigation failed')));
    await expect(endSnapshotSession(queryClient, snapshot, leave)).rejects.toThrow(
      'navigation failed',
    );
    expectSessionGone(queryClient);
    expect(tokenStore.isSignedOut()).toBe(true);
    expect(tab.received).toEqual([{ type: 'signed-out', userId: 'user-1' }]);
  });
});

// The web app has no error reporting service, so a lost logout is retried once, then warned.
describe('ending the old session on the server', () => {
  it('retries a failed logout once, then warns with the status and never the token', async () => {
    post.mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'down'));
    expireLocalSession(signedInTab('user-1'));
    await vi.advanceTimersByTimeAsync(LOGOUT_RETRY_MS);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith(LOGOUT, {
      headers: { Authorization: 'Bearer tok-here' },
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]).toEqual([expect.any(String), { status: 503 }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('tok-here');
  });

  it('warns with the error name when the network fails', async () => {
    post.mockRejectedValue(new TypeError('Failed to fetch'));
    expireLocalSession(signedInTab('user-1'));
    await vi.advanceTimersByTimeAsync(LOGOUT_RETRY_MS);
    expect(warn.mock.calls[0]).toEqual([expect.any(String), { error: 'TypeError' }]);
  });

  it('does not retry or warn when the logout succeeds', async () => {
    expireLocalSession(signedInTab('user-1'));
    await vi.advanceTimersByTimeAsync(LOGOUT_RETRY_MS);
    expect(post).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  // After a deletion the server has already ended every session, so a 401 is the goal reached.
  it('takes a 401 as the session already ended: no retry, no warning', async () => {
    post.mockRejectedValue(new ApiError(401, 'UNAUTHENTICATED', 'gone'));
    expireLocalSession(signedInTab('user-1'));
    await vi.advanceTimersByTimeAsync(LOGOUT_RETRY_MS);
    expect(post).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });
});

// Browsers without BroadcastChannel still sign out in the tab itself; only the relay is lost.
it('does nothing across tabs where BroadcastChannel is not supported', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.resetModules();
  const { announceSignOut, onSignOutElsewhere } = await import('./session-broadcast');
  const listener = vi.fn();
  expect(() => announceSignOut('user-1')).not.toThrow();
  const stop = onSignOutElsewhere(listener);
  expect(() => stop()).not.toThrow();
  expect(listener).not.toHaveBeenCalled();
  installFakeBroadcastChannel();
});
