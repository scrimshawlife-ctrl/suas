import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '../api/keys';
import { tokenStore } from '../api/token-store';
import { openDraft } from '../features/request/open-draft';
import { installFakeBroadcastChannel, otherTab } from '../test/fake-broadcast-channel';
import { clearLocalSession, expireLocalSession, followSignOutElsewhere } from './session';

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

beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({});
});

afterEach(() => {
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

// Each tab holds its own token in sessionStorage, so another tab's sign-out must reach it.
describe('followSignOutElsewhere', () => {
  function follow(queryClient: QueryClient) {
    const goToLanding = vi.fn();
    const stop = followSignOutElsewhere(queryClient, goToLanding);
    return { goToLanding, stop };
  }

  it('ends its own session on the server, forgets it here and goes to "/", without echoing', () => {
    const queryClient = signedInTab('user-1');
    const { goToLanding, stop } = follow(queryClient);
    const bystander = openTab();
    openTab().channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expect(post).toHaveBeenCalledWith(LOGOUT, { headers: { Authorization: 'Bearer tok-here' } });
    expectSessionGone(queryClient);
    expect(tokenStore.isSignedOut()).toBe(true);
    expect(goToLanding).toHaveBeenCalledOnce();
    expect(bystander.received).toHaveLength(1);
    stop();
  });

  it('signs out when it cannot tell whose session this is', () => {
    const queryClient = signedInTab(null);
    const { goToLanding, stop } = follow(queryClient);
    openTab().channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expectSessionGone(queryClient);
    expect(goToLanding).toHaveBeenCalledOnce();
    stop();
  });

  it("keeps another account's session", () => {
    const queryClient = signedInTab('user-2');
    const { goToLanding, stop } = follow(queryClient);
    openTab().channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    expect(tokenStore.getToken()).toBe('tok-here');
    expect(openDraft.get()).toBe('draft-1');
    expect(post).not.toHaveBeenCalled();
    expect(goToLanding).not.toHaveBeenCalled();
    stop();
  });

  it('still forgets the session here when the server logout fails', async () => {
    post.mockRejectedValue(new Error('offline'));
    const queryClient = signedInTab('user-1');
    const { goToLanding, stop } = follow(queryClient);
    openTab().channel.postMessage({ type: 'signed-out', userId: 'user-1' });
    await Promise.resolve();
    expectSessionGone(queryClient);
    expect(goToLanding).toHaveBeenCalledOnce();
    stop();
  });

  it('leaves a tab that is not signed in where it is', () => {
    const queryClient = new QueryClient();
    const { goToLanding, stop } = follow(queryClient);
    openTab().channel.postMessage({ type: 'signed-out', userId: null });
    expect(post).not.toHaveBeenCalled();
    expect(goToLanding).not.toHaveBeenCalled();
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
