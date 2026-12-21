// Reports errors of this window to the service (server/clienterrors.ts), so they are found without a screenshot.
// Once per message and page load; never the page's content.
import { clip } from './imagerefs.ts';

const sent = new Set<string>();

export function reportError(kind: 'error' | 'rejection' | 'render', err: unknown) {
  const e = err instanceof Error ? err : null;
  const message = clip(e ? e.message : String(err ?? ''), 500);
  if (!message || sent.has(message) || sent.size > 50) return;
  sent.add(message);
  const body = { kind, message, stack: e?.stack ? clip(e.stack, 4000) : undefined, where: location.pathname };
  fetch('/api/client-error', { method: 'POST', headers: { 'x-taskdesk': '1', 'content-type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(() => {});
}

export function watchErrors() {
  window.addEventListener('error', (e) => {
    // A resource that failed to load (img, script) has no error object and no message: not a bug of the app.
    if (e.error || e.message) reportError('error', e.error ?? e.message);
  });
  window.addEventListener('unhandledrejection', (e) => reportError('rejection', e.reason));
}
