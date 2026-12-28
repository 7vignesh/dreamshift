// The GitHub device sign-in for a reader without a terminal (the phone apps' tour and checklist): the one-time code and
// the page to type it on, read from the output of `taskdesk github login` (kit/lib/github.mjs `login`, which prints
// "Your one-time code: XXXX-XXXX" and "Type it at https://github.com/login/device …"). Pure; tests ghdevice.test.ts.
// Only github.com's own device page counts as the address, so a line in the output never points the phone elsewhere.
import { stripAnsi } from '../web/ansi.ts';

const DEVICE_PAGE = 'https://github.com/login/device';

export type GithubDevice = { code: string | null; url: string; done: boolean; ok: boolean };

export function githubDeviceOf(output: string, exitCode: number | null): GithubDevice {
  const text = stripAnsi(output);
  const codes = [...text.matchAll(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/g)];
  const code = codes.length ? codes[codes.length - 1][1] : null;
  return { code, url: DEVICE_PAGE, done: exitCode !== null, ok: exitCode === 0 };
}
