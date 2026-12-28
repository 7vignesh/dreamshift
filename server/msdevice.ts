// A Microsoft account's sign-in on the server (Settings › Connectors, "Sign in again on the server") for every app,
// none of which shows a terminal for it: the code and Microsoft's page, read from the output of `taskdesk login <name>`
// (kit/lib/login.mjs `deviceLogin`, which runs the ms365 connector's own `--login`; MSAL prints "To sign in, use a web
// browser to open the page https://microsoft.com/devicelogin and enter the code ABCD1234 to authenticate."). Pure;
// tests msdevice.test.ts. Only Microsoft's own sign-in pages count as the address, so a line in the output never
// points the person elsewhere.
import { stripAnsi } from '../web/ansi.ts';
import { urlChar, urlEnd } from '../web/urlfind.ts';

export const MS_DEVICE_PAGE = 'https://microsoft.com/devicelogin';
/** Microsoft's device pages (MSAL names one of them, depending on the account and the cloud). */
const MS_HOSTS = new Set(['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com', 'login.live.com']);

export type MsDevice = { code: string | null; url: string; done: boolean; ok: boolean; error?: string };

/** "open the page <address>": the address ends at a space or at the punctuation of any script (urlChar). */
const PAGE = new RegExp(String.raw`open the page\s+(https?:\/\/${urlChar('<>"\'')}+)`, 'giu');

/** Microsoft's page from the output, when it is one of Microsoft's own; else the usual one. */
function pageOf(text: string): string {
  const m = [...text.matchAll(PAGE)].pop();
  if (!m) return MS_DEVICE_PAGE;
  try {
    // The sentence's mark after it is not part of it (urlEnd, as every link finder).
    const u = new URL(urlEnd(m[1]));
    return u.protocol === 'https:' && MS_HOSTS.has(u.hostname.toLowerCase()) && !u.username && !u.password && !u.port ? u.toString() : MS_DEVICE_PAGE;
  } catch {
    return MS_DEVICE_PAGE;
  }
}

/** Why it failed: the last line the kit printed (its "did not finish" line), short. */
function lastLine(text: string): string | undefined {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[exited with code') && !l.startsWith('$ '));
  const l = lines.pop();
  return l ? l.slice(0, 300) : undefined;
}

export function msDeviceOf(output: string, exitCode: number | null): MsDevice {
  const text = stripAnsi(output).replace(/\r/g, '');
  const codes = [...text.matchAll(/enter the code\s+([A-Z0-9]{6,12})\b/g)];
  const code = codes.length ? codes[codes.length - 1][1] : null;
  const done = exitCode !== null;
  const ok = exitCode === 0;
  const error = done && !ok ? lastLine(text) : undefined;
  return { code, url: pageOf(text), done, ok, ...(error ? { error } : {}) };
}
