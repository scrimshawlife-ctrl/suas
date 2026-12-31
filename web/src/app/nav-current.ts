export type NavCurrent = 'home' | 'chat' | 'none';

const HOME_AREA = [
  '/home',
  '/serve',
  '/request',
  '/requests',
  '/resources',
  '/check-in',
  '/consents',
  '/trusted-contacts',
];

/** One conversation, /chat/:serviceRequestId, as opposed to the conversation list. */
export function isChatConversation(pathname: string): boolean {
  return pathname.startsWith('/chat/');
}

/** Which primary nav item a path belongs to. Notifications and crisis belong to neither. */
export function navCurrent(pathname: string): NavCurrent {
  if (pathname === '/chat' || isChatConversation(pathname)) return 'chat';
  const inHome = HOME_AREA.some((base) => pathname === base || pathname.startsWith(`${base}/`));
  return inHome ? 'home' : 'none';
}
