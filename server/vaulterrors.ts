// What a failed read of 1Password means, in words the person and the agent can act on. The same errors come from the
// Mac (server/vaultsdk.ts, Node) and the iPhone (ios/Dreamshift/OnePassword.swift, the same SDK in a WKWebView), so one
// mapping serves both: the phone reports its raw error (POST /api/vault/logins/<id>/fail) and shows the text this
// returns. Pure, tested in vaulterrors.test.ts.
import { clip } from '../web/imagerefs.ts';

/** A 1Password rate limit (service accounts: 1,000 reads a day on family accounts, more on business ones). */
export const limited = (m: unknown) => /too many requests|rate.?limit|\b429\b/i.test(String((m as Error)?.message ?? m ?? ''));

/** 1Password not reachable: no network (a Mac in Power Nap wakes for seconds, before Wi-Fi is back), DNS, a timeout.
 *  The SDK wraps it as "request library compatibility issue ... reqwest library: error sending request", sometimes
 *  inside "authentication error" (the sign-in is the first request). Not a token problem. */
export const OFFLINE = /error sending request|reqwest|retrieving response contents|network connection|internet connection|offline|timed out|could not connect|dns/i;
export const offline = (m: unknown) => OFFLINE.test(String((m as Error)?.message ?? m ?? ''));

/** How long a vault is left alone after a rate limit: every read in that time would only keep the limit going. */
export const PAUSE_MS = 60 * 60_000;

/** HH:MM in the server's time zone (the person's, as on the Mac). */
export const hhmm = (t: number) => new Date(t).toTimeString().slice(0, 5);

export type VaultError = { text: string; limited: boolean; retry: boolean };

/** The readable form of a raw error. `vault`: its name; `until`: when reads come back after a rate limit. */
export function readableVaultError(raw: unknown, opts: { vault?: string; until?: number } = {}): VaultError {
  const m = String((raw as Error)?.message ?? raw ?? '').trim() || 'unknown error';
  const v = opts.vault ? `“${opts.vault}”` : 'this vault';
  const short = clip(m, 160);
  if (limited(m)) return { text: `1Password limits reads of ${v} right now; try again after ${hhmm(opts.until ?? Date.now() + PAUSE_MS)}. (${short})`, limited: true, retry: false };
  // The page with the SDK on the iPhone was gone (iOS ends a hidden web view's process in the background).
  if (/javascript exception|web ?content process|webview|unsupported type|window\.td/i.test(m)) return { text: `The phone's 1Password reader stopped (iOS ended it in the background). Try again. (${short})`, limited: false, retry: true };
  if (OFFLINE.test(m)) return { text: `1Password could not be reached (network). Try again in a moment. (${short})`, limited: false, retry: true };
  if (/not in an active state|not found|does not exist|no such login or card/i.test(m)) return { text: `The item is archived or deleted in 1Password, or it moved to another vault. (${short})`, limited: false, retry: false };
  if (/authenticat|unauthori[sz]ed|invalid.*token|token.*(invalid|expired|revoked|deleted)|service account/i.test(m)) return { text: `1Password refused the token of ${v}: it may be revoked or expired. Run the logins setup for it again. (${short})`, limited: false, retry: false };
  return { text: clip(m, 300), limited: false, retry: true };
}

/** The readable form of a protected connector's failed approval on the phone (VaultOAuth, the provider's token call). */
export function readableConnectorError(raw: unknown): VaultError {
  const m = String((raw as Error)?.message ?? raw ?? '').trim() || 'unknown error';
  const short = clip(m, 160);
  // The phone refused a read approval: the provider handed out writing the account granted earlier (the phone's text
  // says what to do; it names the consent page, so it must not read as an expired sign-in).
  if (/more than read access/i.test(m)) return { text: clip(m, 400), limited: false, retry: false };
  if (/invalid_grant|expired|revoked|consent|reauth|interaction_required/i.test(m)) return { text: `The account's sign-in on the phone no longer works: sign in again on the phone (Settings › Connectors). (${short})`, limited: false, retry: false };
  if (/keychain|not set up on this iphone/i.test(m)) return { text: `The account's sign-in is not on this phone: add it again in Settings › Connectors. (${short})`, limited: false, retry: false };
  if (/network|internet connection|offline|timed out|could not connect/i.test(m)) return { text: `The provider could not be reached (network). Try again in a moment. (${short})`, limited: false, retry: true };
  return { text: clip(m, 300), limited: false, retry: true };
}
