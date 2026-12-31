/**
 * R23.8: the web app's CSP and Permissions-Policy, with no imports, so the CloudFront policy
 * (web-stack.ts) and the local CSP e2e gate (web/playwright.csp.config.ts) send the same values.
 */

/**
 * The built app has no inline script or style tag; React sets style props through the CSSOM,
 * which style-src does not govern. Blob images are the licence photo previews; no data: URLs.
 */
export function webContentSecurityPolicy(connectSrc: string): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' blob:",
    // Chat push (SUAS_CHAT_PUSH_MODE=apigw) would need its wss:// origin here before enforcing.
    `connect-src ${connectSrc}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** The licence selfie step uses the camera on this origin; nothing else is allowed. */
export const WEB_PERMISSIONS_POLICY =
  'camera=(self), geolocation=(), microphone=(), payment=(), usb=()';
