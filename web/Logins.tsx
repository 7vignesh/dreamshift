// ⇧M (multiplayer): Connectors, my logins on the server, from any device, listed by state (Direction 1 of
// Settings › Passwords and keys and Secrets): what needs me on top, then every connector that works, by name; each row names its
// access (a sign-in, or the key it uses as a link to Settings › Passwords and keys › Keys with that key's level) and its level, the same
// three as passwords and secrets (Fills at once, Asks you, Never for agents; server/logins.ts `levelOf` says which it can
// have). A Google or Microsoft account whose sign-in stays on the phone is a connector like the others at "Asks you"
// (code name protected, server/vault.ts). A login that broke shows the service's reason; "Sign in again" opens
// the provider's sign-in, which comes back to /oauth/cb/… and then to /?connectorLogin=…; a missing key is added right in
// the row (Add key). Keys themselves live on Settings › Passwords and keys › Keys (docs/secrets.md). Below: the whole
// catalog (ConnectorCatalog.tsx: search with /, filters, Connect with a form or "Do it for me"); remove one (menu).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ConnectAnswer, type ConnectorLevel, type LoginConnector, type LoginGroup, type LoginSecret, type LoginsPage } from './api.ts';
import { ago } from './md.tsx';
import { parseDay } from './calendar.ts';
import { I } from './icons.tsx';
import { CloseButton, Surface, keyAway } from './surface.tsx';
import { RowMenu, rowMenuOpen, type Item } from './RowMenu.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './components/ui/dropdown-menu.tsx';
import type { ReactNode } from 'react';
import { LiveAccesses } from './LiveAccess.tsx';
import { ConnectorCatalog, ConnectorLogo, type RowNote } from './ConnectorCatalog.tsx';
import { accountName, type BriefEntry } from './connectorBrowse.ts';
import { useCatalogPage } from './catalogstore.ts';
import { isTyping, inOverlay } from './typing.ts';
import { Notice, Dot, Badge, Button, IconButton, Kbd, Segmented, SkeletonRows } from "./ui.tsx";
import { Input } from "./components/ui/input.tsx";
import { t, uiLocale, useT } from './i18n.ts';
import { SecretLink, openPasswords, openSecret } from './secretlink.tsx';
import { CopySignInLink } from './CopySignInLink.tsx';

const STATE_TEXT: Record<LoginConnector['state'], string> = { ok: 'OK', error: 'Sign-in broken', expired: 'Sign-in expired', 'needs-login': 'Not signed in' };
const label = (s: Pick<LoginSecret, 'service' | 'name'>) => (s.service === 'taskdesk' ? s.name : `${s.service} / ${s.name}`);
const keyOf = (s: Pick<LoginSecret, 'service' | 'name'>) => `${s.service}/${s.name}`;
const when = (iso?: string) => (iso ? ago(Date.parse(iso)) : '');

/** The groups in their order, each with one line of what it is (the iPhone says the same). */
const GROUPS: { id: LoginGroup; title: string; about: string }[] = [
  { id: 'login', title: 'Browser logins', about: 'You signed in once in the browser; the server renews the login by itself. When one breaks: Sign in again.' }, // i18n-ignore: translated at render
  { id: 'key', title: 'API keys', about: 'Sign in with a key you made at the service. When it expires or was revoked: Replace, with a new one from the service.' }, // i18n-ignore: translated at render
  { id: 'account', title: 'Account sign-in', about: "The connector keeps the account's sign-in on the server. When it runs out, an agent signs in again and sends you the link." }, // i18n-ignore: translated at render
  { id: 'protected', title: 'Sign-in on your phone', about: 'A Google or Microsoft account an older Dreamshift signed in on your phone. It still works for now; sign it in again on the server: it keeps its name and stays at “Asks you”.' }, // i18n-ignore: translated at render
  { id: 'server', title: 'Without sign-in', about: 'Run on the server and need no login.' }, // i18n-ignore: translated at render
];
/** How a connector gets in, in the row (Settings › Connectors lists by state; the access names the way in). */
const ACCESS: Record<LoginGroup, string> = { login: 'Sign-in', key: 'Key', account: 'Account sign-in', protected: 'Sign-in on your phone', server: 'No sign-in' }; // i18n-ignore: translated at render
const LEVEL_TEXT: Record<string, string> = { free: 'Fills at once', approval: 'Asks you', never: 'Never for agents' }; // i18n-ignore: translated at render
/** A connector's levels, named and explained as on Settings › Passwords and keys › Keys. */
const LEVELS: { value: ConnectorLevel; label: string; tip: string }[] = [
  { value: 'free', label: 'Fills at once', tip: 'Your agents use it without asking you' }, // i18n-ignore
  { value: 'approval', label: 'Asks you', tip: 'Each chat asks you first, on your phone (face or fingerprint)' }, // i18n-ignore
  { value: 'never', label: 'Never for agents', tip: 'Turned off for agents: no chat gets it' }, // i18n-ignore
];
/** A level's sign in the row; the dropdown spells it out. */
const LEVEL_ICON: Record<ConnectorLevel, ReactNode> = { free: <I.zap />, approval: <I.fingerprint />, never: <I.eyeOff /> };
/** How a connector gets in, as an icon (the tooltip says it). */
const ACCESS_ICON: Record<LoginGroup, ReactNode> = { login: <I.globe />, key: <I.key />, account: <I.account />, protected: <I.phone />, server: <I.server /> };

/** A working connector's state as one icon with its words in the tooltip (renews itself, key checked, sealed, …). */
function statusOf(c: LoginConnector, secrets: LoginSecret[]): { icon: ReactNode; tip: string; tone?: 'bad' | 'ok' } | null {
  if (c.unsealing) return { icon: <I.clock />, tip: t('Back to “Fills at once” once you approve on your phone or computer') };
  if (c.sealed) return { icon: <I.lock />, tip: t('Its sign-in is sealed to your devices: the server cannot read it alone') };
  switch (groupOf(c)) {
    case 'login':
      return { icon: <I.refresh />, tip: c.refreshedAt ? t('Renews itself · renewed {when}', { when: when(c.refreshedAt) }) : t('Logged in · renews itself') };
    case 'key': {
      const keys = c.keys ?? [];
      if (!keys.length) return null;
      const states = keys.map((k) => {
        const s = secrets.find((x) => keyOf(x) === k);
        const ok = !s ? false : s.check && s.check.ok !== null ? s.check.ok : null;
        const text = !s ? t('Key missing') : ok === null ? t('Not checked yet') : `${ok ? t('Works') : t('FAILED')} · ${t('checked {when}', { when: when(s.check?.at) })}`;
        return { ok, text: keys.length > 1 ? `${keyName(k)}: ${text}` : text };
      });
      const tip = states.map((x) => x.text).join(' · ');
      if (states.some((x) => x.ok === false)) return { icon: <I.warn />, tip, tone: 'bad' };
      if (states.every((x) => x.ok === true)) return { icon: <I.check />, tip, tone: 'ok' };
      return { icon: <I.clock />, tip };
    }
    case 'account':
      return c.expiresAt ? { icon: <I.calendar />, tip: t('signed in until {date}', { date: new Date(c.expiresAt).toLocaleDateString(uiLocale(), { day: 'numeric', month: 'short' }) }) } : null;
    case 'protected':
      return { icon: <I.clock />, tip: subOf(c, secrets) };
    default:
      return c.kind === 'open' ? { icon: <I.info />, tip: t('Works without a sign-in · Sign in is optional (menu)') } : null;
  }
}

/** Why a level is not open to a connector today (one line in its level form). */
const levelOff = (c: LoginConnector, l: ConnectorLevel): string =>
  l === 'free' ? 'Its sign-in stays on your phone, so a chat always asks you there first.' : l === 'approval' ? (c.levelWhy ?? '“Asks you” needs Dreamshift on a shared server: the approval goes to your phone.') : '';
const levelsOf = (c: LoginConnector): ConnectorLevel[] => c.levels ?? ['free', 'never'];
const levelNow = (c: LoginConnector): ConnectorLevel => c.level ?? (groupOf(c) === 'protected' ? 'approval' : 'free');
const groupOf = (c: LoginConnector): LoginGroup => c.group ?? (c.kind === 'login' ? 'login' : c.kind === 'key' ? 'key' : 'server');
const keyName = (id: string) => id.replace(/^taskdesk\//, '');
/** The person's one GitHub connector, signed in with the GitHub App (kit/lib/github.mjs `CONNECTOR_NAME`). */
const GITHUB = 'github';
const isGithub = (c: Pick<LoginConnector, 'name' | 'kind'>) => c.name === GITHUB && c.kind === 'login';
/** A key a connector needs that is not stored yet: Replace stores it under that name. */
const missingSecret = (id: string): LoginSecret => {
  const i = id.indexOf('/');
  return { service: id.slice(0, i), name: id.slice(i + 1) };
};

function connectorSub(c: LoginConnector, secrets: LoginSecret[]): string {
  const base = subOf(c, secrets);
  // At “Asks you” its sign-in is sealed to your devices (server/connseal.ts): the server cannot read it alone.
  return c.sealed && c.state === 'ok' && !c.unsealing ? `${base} · ${t('sealed to your devices')}` : base;
}

function subOf(c: LoginConnector, secrets: LoginSecret[]): string {
  if (c.state === 'error') return c.error ? c.error.replace(/^[^:]*: /, '') : t('The last renewal failed');
  if (c.state === 'expired') return t('The token ran out and cannot renew itself');
  // A Google account signed in for at most N days (kit max-age): the server forgot the sign-in.
  if (c.state === 'needs-login' && c.maxAgeDays && c.expiresAt && Date.parse(c.expiresAt) <= Date.now()) return `${c.email ? `${c.email} · ` : ''}${t('sign-in ended after {n} days', { n: c.maxAgeDays })}`;
  // A phone-held account (until the date in its error, server/vault.ts PHONE_ACCOUNTS_UNTIL): it still works.
  if (groupOf(c) === 'protected') {
    const until = c.error?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    // The day as that calendar day here (parseDay), not midnight UTC, which reads as the day before west of UTC.
    const works = until ? t('works on your phone until {date}', { date: (parseDay(until) ?? new Date(until)).toLocaleDateString(uiLocale(), { day: 'numeric', month: 'short', year: 'numeric' }) }) : '';
    return [c.email, works].filter(Boolean).join(' · ') || t('sign-in on your phone');
  }
  // Sealed to devices of which none is linked now (server/connseal.ts): only a new sign-in helps.
  if (c.state === 'needs-login' && c.error?.startsWith('Sign in again: its sign-in was sealed')) return t('Sealed to devices that are no longer linked: sign in again');
  // Sealed, and its last "Sign in again" failed (server/logins.ts SIGNIN_FAILED): the old seal still works, the error says why.
  if (c.state === 'needs-login' && c.error?.startsWith('Sign in again failed: ')) return c.error;
  if (c.state === 'needs-login') return t('No login on the server yet');
  if (c.unsealing) return t('Back to “Fills at once” once you approve on your phone or computer');
  switch (groupOf(c)) {
    case 'login':
      return c.refreshedAt ? t('Renews itself · renewed {when}', { when: when(c.refreshedAt) }) : t('Logged in · renews itself');
    case 'key':
      return (c.keys ?? []).length
        ? (c.keys ?? [])
            .map((k) => {
              // The row's key link names the key already: one key, only its state; several, each with its name.
              const one = (c.keys ?? []).length === 1;
              const s = secrets.find((x) => keyOf(x) === k);
              if (!s) return one ? t('Key missing') : `${keyName(k)}: ${t('missing')}`;
              const state = s.check && s.check.ok !== null ? `${s.check.ok ? t('works') : t('FAILED')} ${when(s.check.at)}` : '';
              return one ? (state ? state.charAt(0).toUpperCase() + state.slice(1) : t('Not checked yet')) : state ? `${keyName(k)} · ${state}` : keyName(k);
            })
            .join(', ')
        : t('Uses a key');
    case 'account':
      return `${c.email ?? t('Account on the server')}${c.expiresAt ? ` · ${t('signed in until {date}', { date: new Date(c.expiresAt).toLocaleDateString(uiLocale(), { day: 'numeric', month: 'short' }) })}` : ''}`;
    case 'protected':
      // The access already says "Sign-in on your phone"; the account tells two of them apart.
      return c.email ?? t('sign-in on your phone');
    default:
      return c.kind === 'open' ? t('Works without a sign-in · Sign in is optional (menu)') : t('Runs on the server');
  }
}

/** The channel a sign-in window reports back on when it comes home (/?connectorLogin=…, App.tsx), then it closes. */
export const SIGNIN_CHANNEL = 'taskdesk-connector-login';
export const SIGNIN_POPUP = 'connectorPopup';
/** Is this page the sign-in window of `name`? Its mark (name and time) counts 15 minutes; a window closed by hand
 *  leaves one, and a later full-page sign-in must not take it for the window. */
export function popupFor(mark: string | null, name: string, now = Date.now()): boolean {
  try {
    const m = JSON.parse(mark ?? '') as { name?: string; at?: number };
    return m.name === name && typeof m.at === 'number' && now - m.at < 15 * 60_000;
  } catch {
    return false;
  }
}

/**
 * A small window for a sign-in, opened right at the click (browsers block one opened after a wait); the address
 * follows once the server has it. Null in the desktop app (it opens other sites in the default browser) or when blocked: then the
 * sign-in takes the whole page, as before.
 */
function openSignInWindow(): Window | null {
  if ((window as Window & { dreamshiftApp?: unknown }).dreamshiftApp) return null;
  const w = window.open('', 'td-connector-signin', 'popup,width=520,height=720');
  if (!w) return null;
  // No way back to this tab: the provider's page (from the connector's own metadata) must not be able to send it
  // elsewhere. The window reports back on SIGNIN_CHANNEL, not through the opener.
  w.opener = null;
  try {
    w.document.title = t('Signing in…');
    w.document.body.style.font = '14px system-ui, sans-serif';
    w.document.body.style.padding = '24px';
    w.document.body.textContent = t('Opening the sign-in…');
  } catch {
    // another origin already: fine
  }
  return w;
}

type SigninDone = { name?: string; ok?: boolean; error?: string };
/** The desktop app's loopback listener for a sign-in (electron/preload.cjs), when this page runs in it. */
type DesktopOAuth = {
  oauthCallbackStart?: (name: string) => Promise<{ redirect: string } | null>;
  oauthCallbackExpect?: (authorizeUrl: string) => Promise<boolean>;
  oauthCallbackCancel?: () => Promise<void>;
  onOAuthCallbackDone?: (cb: (r: SigninDone) => void) => () => void;
};
const desktopOAuth = () => (window as Window & { dreamshiftApp?: DesktopOAuth }).dreamshiftApp;

function secretSub(s: LoginSecret): string {
  const stored = s.updatedAt ? t('Stored {when}', { when: when(s.updatedAt) }) : t('Stored');
  if (s.checkable === false) return `${stored} · ${t('no check known for this kind of key')}`;
  if (!s.check) return `${stored} · ${t('not checked yet')}`;
  const c = s.check.ok === true ? t('works') : s.check.ok === false ? t('FAILED') : t('not checked');
  return `${stored} · ${t('check {when}', { when: when(s.check.at) })}: ${c}${s.check.detail && s.check.ok !== true ? ` (${s.check.detail})` : ''}`;
}

export function Logins({
  onClose,
  notice,
  onFolders,
  onAgent,
  openLevel,
  onGithub,
  onGithubSignIn,
}: {
  onClose: () => void;
  notice?: { ok: boolean; text: string } | null;
  onFolders?: () => void;
  /** Hands a service to a new Dreamshift task that connects it (a key, an own OAuth app, an account, or a failed try). */
  onAgent?: (e: BriefEntry, failed?: string) => Promise<void>;
  /** ⌘K "Connector level": open the first row's level form once the list is there. */
  openLevel?: boolean;
  /** The GitHub row's detail: its sign-in, the GitHub App it goes through and the repositories (web/GithubSettings.tsx). */
  onGithub?: () => void;
  /** GitHub's own sign-in (a device code in an app terminal), for the GitHub row and the catalog's GitHub. */
  onGithubSignIn?: () => void;
}) {
  const tr = useT();
  // A row's name: its service's title in the catalog (HubSpot, not hubspot), else the connector's name.
  const looks = useCatalogPage().looks;
  const titleOf = (c: Pick<LoginConnector, 'name'>) => looks.get(c.name)?.title ?? c.name;
  const [data, setData] = useState<LoginsPage | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState(notice ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<string | null>(null);
  // Rename: the row whose account name is being changed, and the name typed (linear → linear-work).
  const [renaming, setRenaming] = useState<string | null>(null);
  const [accountDraft, setAccountDraft] = useState('');
  const [value, setValue] = useState('');
  const valueRef = useRef<HTMLInputElement>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [rowNote, setRowNote] = useState<RowNote | null>(null);
  // The catalog reads again when the connectors changed (its "connected"); the entries whose sign-in runs now, by
  // connector name, so the note of its coming back shows under the entry's row.
  const [catalogV, setCatalogV] = useState(0);
  const signingIn = useRef(new Map<string, { id: string; title: string }>());
  // The connector whose level form is open (one at a time, under its row).
  const [leveling, setLeveling] = useState<string | null>(null);
  // The row under the pointer or with the focus: L opens its level form (else the first row's).
  const pointed = useRef<string | null>(null);
  const firstRow = () => document.querySelector<HTMLElement>('.logins-dialog .mrow[data-connector]')?.dataset.connector ?? null;

  const load = useCallback(() => {
    setError('');
    api.logins().then(setData).catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);
  const openedLevel = useRef(false);
  useEffect(() => {
    if (!openLevel || !data || openedLevel.current) return;
    openedLevel.current = true;
    requestAnimationFrame(() => setLeveling(firstRow()));
  }, [openLevel, data]);

  const run = async (id: string, p: () => Promise<void>) => {
    setBusy(id);
    setError('');
    try {
      await p();
    } catch (e) {
      if (!(e as { quiet?: boolean }).quiet) setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  // "Do it for me" on the catalog, or after a Connect that failed here: a Dreamshift chat connects it.
  const agentFor = (e: BriefEntry, failed?: string) => (onAgent ? () => (setRowNote(null), void run(e.id, () => onAgent(e, failed))) : undefined);
  // The catalog's Connect added a connector that signs in now: a device code (Microsoft, GitHub) or the browser sign-in,
  // the one the connect route started (in the desktop app on a server without a public name: its own listener first).
  const followSignin = async (name: string, a: ConnectAnswer, popup: Window | null, entry: { id: string; title: string }) => {
    setCatalogV((v) => v + 1);
    if (a.device === 'microsoft') return (popup?.close(), void deviceSignIn(name));
    if (a.device === 'github') return (popup?.close(), onGithubSignIn?.());
    signingIn.current.set(name, entry);
    await signIn(name, popup, entry.id, a.url ? { url: a.url, loopback: a.loopback } : undefined).catch((err: Error) => {
      popup?.close();
      setRowNote({ entry: entry.id, ok: false, text: err.message });
    });
  };
  const connected = () => {
    setCatalogV((v) => v + 1);
    void api.logins().then(setData).catch(() => {});
  };

  // Twice: the first click asks (the row says so), the second removes.
  const remove = (name: string) => {
    setRemoving(null);
    void run(`remove:${name}`, async () => {
      await api.kitRemove(name);
      setData(await api.logins());
      setCatalogV((v) => v + 1);
      setNote({ ok: true, text: tr('{name} removed.', { name }) });
    });
  };
  const startRename = (c: LoginConnector) => {
    if (!c.canRename) return;
    setReplacing(null);
    setAccountDraft(c.account ?? '');
    setRenaming(c.name);
  };
  const rename = (c: LoginConnector) => {
    const account = accountName(accountDraft);
    if (account === (c.account ?? '')) return setRenaming(null);
    void run(`rename:${c.name}`, async () => {
      const r = await api.kitRename(c.name, account);
      setRenaming(null);
      setData(await api.logins());
      setCatalogV((v) => v + 1);
      setNote({ ok: true, text: tr('{name} is now {to}.', { name: c.name, to: r.name }) });
    });
  };
  const setLevel = (c: LoginConnector, level: ConnectorLevel) => {
    if (level === levelNow(c)) return;
    void run(`level:${c.name}`, async () => {
      const r = await api.setConnectorLevel(c.name, level);
      setData(r);
      setLeveling(null);
      const name = titleOf(c);
      // Sealed: back to “Fills at once” waits for the approval on a device (server/connseal.ts).
      if (r.pending) return setNote({ ok: true, text: tr('Approve on your phone or computer: {name} goes back to “Fills at once” then.', { name }) });
      setNote({ ok: true, text: level === 'never' ? tr('{name} is turned off for agents. Chats get it again once you set another level.', { name }) : tr('{name}: {level}. Chats get it from their next turn.', { name, level: tr(LEVEL_TEXT[level]) }) });
    });
  };
  // A failed sign-in shows in its row (the page's error line is far above a long list: the click looked dead).
  const [rowError, setRowError] = useState<{ name: string; text: string } | null>(null);
  // The sign-in in a small window when there is one (it reports back on SIGNIN_CHANNEL and closes), else the whole
  // page goes there and comes back to /?connectorLogin=<name> (App opens Connectors again for it).
  // In the desktop app on a server's Dreamshift network the browser cannot open the server's name: the app listens on
  // 127.0.0.1 for the provider's answer itself (electron/oauthcallback.cjs) and reports on onOAuthCallbackDone.
  // `started`: the sign-in Connect started already (POST /api/connectors/connect); started again only for the desktop
  // app's own listener.
  const signIn = async (name: string, popup?: Window | null, entry?: string, started?: { url: string; loopback?: boolean }) => {
    const app = desktopOAuth();
    const local = app?.oauthCallbackStart ? await app.oauthCallbackStart(name).catch(() => null) : null;
    let r: { url: string; expiresAt?: string; loopback?: boolean };
    try {
      r = started && !local ? started : await api.loginAgain(name, local?.redirect);
    } catch (e) {
      if (local) void app?.oauthCallbackCancel?.().catch(() => {});
      throw e;
    }
    // The server took its own sign-in address or its public name (or a Google account's own page): no answer comes to
    // the listener. The sign-in ends in the browser; this page reads the connectors again when the window gets focus.
    if (local && !r.loopback) {
      void app?.oauthCallbackCancel?.().catch(() => {});
      popup?.close();
      const text = tr('Sign in in your browser, then come back here: the list updates by itself.');
      if (entry) setRowNote({ entry, ok: true, text });
      else setNote({ ok: true, text: `${name}: ${text}` });
      window.open(r.url, '_blank', 'noopener');
      return;
    }
    if (local && r.loopback) {
      await app?.oauthCallbackExpect?.(r.url);
      popup?.close();
      const text = tr('Sign in in your browser; Dreamshift hears back by itself when you are done.');
      if (entry) setRowNote({ entry, ok: true, text });
      else setNote({ ok: true, text: `${name}: ${text}` });
      window.open(r.url, '_blank', 'noopener');
      return;
    }
    try {
      if (popup && !popup.closed) {
        localStorage.setItem(SIGNIN_POPUP, JSON.stringify({ name, at: Date.now() }));
        localStorage.removeItem('loginsReturn');
        popup.location.href = r.url;
        const text = tr('Sign in in the window that opened; it closes by itself when you are done.');
        if (entry) setRowNote({ entry, ok: true, text });
        else setNote({ ok: true, text: `${name}: ${text}` });
        return;
      }
      localStorage.setItem('loginsReturn', name);
      localStorage.removeItem(SIGNIN_POPUP);
    } catch {
      // storage blocked: it comes back to ⇧M instead
    }
    window.location.assign(r.url);
  };
  // A Microsoft account on the server: the server gets a code (it moves a phone-held one first), the row shows the code
  // and Microsoft's page until the sign-in ends (GET /api/logins/device/<id>, the same on the phones).
  const [codeSignIn, setCodeSignIn] = useState<{ name: string; id: string; code: string | null; url: string } | null>(null);
  const deviceSignIn = (name: string) =>
    run(`login:${name}`, async () => {
      setRowError(null);
      const r = await api.loginDevice(name);
      setCodeSignIn({ name, id: r.terminalId, code: null, url: '' });
      setData(await api.logins());
    });
  useEffect(() => {
    if (!codeSignIn) return;
    const { name, id } = codeSignIn;
    let stop = false;
    // A failed read is tried again (a moment offline); five in a row (the sign-in is gone) end it.
    let misses = 0;
    const tick = async () => {
      const s = await api.loginDeviceState(id).catch(() => null);
      if (stop) return;
      misses = s ? 0 : misses + 1;
      if (s && !s.done) setCodeSignIn((c) => (c?.id === id ? { ...c, code: s.code, url: s.url } : c));
      if (s?.done || misses >= 5) {
        setCodeSignIn((c) => (c?.id === id ? null : c));
        if (s?.ok) setNote({ ok: true, text: tr('{name}: signed in again. Your chats use it from their next turn.', { name }) });
        else setRowError({ name, text: s?.error || tr('the sign-in did not finish') });
        load();
        return;
      }
      timer = setTimeout(tick, 2000);
    };
    let timer = setTimeout(tick, 500);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [codeSignIn?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const loginAgain = (name: string) => {
    const popup = openSignInWindow();
    return run(`login:${name}`, () =>
      signIn(name, popup).then(
        () => setRowError(null),
        (e: Error) => {
          popup?.close();
          setRowError({ name, text: e.message.startsWith(`${name}: `) ? e.message.slice(name.length + 2) : e.message });
          throw Object.assign(new Error(''), { quiet: true });
        },
      ),
    );
  };
  // A sign-in window (or the desktop app's own listener) came home: say how it went, in the row of the service when
  // it was a Connect.
  useEffect(() => {
    const done = (data: SigninDone | null | undefined) => {
      const { name, ok, error: err } = data ?? {};
      if (!name) return;
      const entry = signingIn.current.get(name);
      signingIn.current.delete(name);
      const text = ok ? tr('{name} is connected. Your chats get it from their next turn.', { name: entry?.title ?? name }) : tr('The sign-in did not finish: {why}.', { why: err || tr('no answer') });
      if (entry) setRowNote({ entry: entry.id, ok: !!ok, text, ...(ok ? {} : { agent: agentFor({ id: entry.id, title: entry.title }, text) }) });
      setCatalogV((v) => v + 1);
      if (!ok) setRowError({ name, text: err || tr('The sign-in did not finish.') });
      setNote({ ok: !!ok, text: ok ? tr('{name}: signed in. Your chats use it from their next turn.', { name }) : `${name}: ${err || tr('the sign-in did not finish.')}` });
      load();
    };
    const ch = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(SIGNIN_CHANNEL) : null;
    if (ch) ch.onmessage = (m: MessageEvent<SigninDone>) => done(m.data);
    const off = desktopOAuth()?.onOAuthCallbackDone?.(done);
    return () => {
      ch?.close();
      off?.();
    };
  }, [load]); // eslint-disable-line react-hooks/exhaustive-deps
  // A sign-in that ended in another browser (the server's own sign-in address): the new state shows on coming back.
  useEffect(() => {
    const again = () => load();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [load]); // eslint-disable-line react-hooks/exhaustive-deps
  // A real check, not only "the connector answers": the gateway's MCP handshake (for a browser login it reaches the
  // service with the token), then one request to the service with each key the connector uses, where a check is known.
  const checkConnector = (c: LoginConnector) =>
    run(`check:${c.name}`, async () => {
      const r = await api.checkLogin({ connector: c.name });
      let page = r;
      if (!r.result.ok) {
        setData(page);
        return setNote({ ok: false, text: `${c.name}: ${r.result.error ?? tr('the check failed')}` });
      }
      const keys = (c.keys ?? []).map((k) => page.secrets.find((x) => keyOf(x) === k)).filter((x): x is LoginSecret => !!x);
      const results: string[] = [];
      let ok = true;
      for (const s of keys) {
        // A key without a known check (an OAuth client id, a webhook secret) says nothing; leave it out.
        if (s.checkable === false) continue;
        const k = await api.checkLogin({ service: s.service, name: s.name });
        page = k;
        if (k.result.ok === false) ok = false;
        results.push((k.result.detail || (k.result.ok ? tr('{name} works', { name: s.name }) : tr('{name} not checked', { name: s.name }))).replace(/ accepted it$/, ' accepted the key').replace(/ refused it /, ' refused the key '));
      }
      setData(page);
      const g = groupOf(c);
      const what = results.length
        ? results.join('; ')
        : g === 'login'
          ? tr('the service accepted the sign-in')
          : g === 'account'
            ? tr('it starts; the account itself is only reached when an agent uses it')
            : keys.length
              ? tr('it starts; there is no check for its key')
              : tr('it starts');
      setNote({ ok, text: `${c.name}: ${what}.` });
    });
  const replace = (s: LoginSecret) => {
    if (!value) return;
    void run(`replace:${keyOf(s)}`, () =>
      api.replaceSecret(s.service, s.name, value).then((r) => {
        setData(r);
        setValue('');
        setReplacing(null);
        const c = r.result;
        setNote({ ok: c?.ok !== false, text: c?.ok === true ? tr('{name} replaced and checked: works.', { name: label(s) }) : c?.ok === false ? tr('{name} replaced, but the check failed: {why}', { name: label(s), why: String(c.detail) }) : tr('{name} replaced.', { name: label(s) }) });
      }),
    );
  };

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (keyAway() || inOverlay(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        // The catalog's detail sheet closes itself first (ConnectorCatalog.tsx).
        if (rowMenuOpen() || document.querySelector('.cc-sheet')) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const t = document.activeElement as HTMLElement | null;
        if (replacing) setReplacing(null);
        else if (renaming) setRenaming(null);
        else if (leveling) setLeveling(null);
        else if (removing) setRemoving(null);
        else if (t && t.tagName === 'INPUT') t.blur();
        else onClose();
        return;
      }
      if (isTyping(e) || document.querySelector('.cc-sheet')) return;
      const key = (fn: () => void) => (e.preventDefault(), e.stopImmediatePropagation(), fn());
      if (e.key === 'r') key(load);
      else if (e.key === '/') key(() => searchRef.current?.focus());
      else if (e.key === 'f' && onFolders) key(onFolders);
      else if (e.key === 'l') key(() => setLeveling(leveling ? null : (pointed.current ?? firstRow())));
      else if (e.key === 'n' && data) {
        // N: Rename the row under the pointer (else the first one that can be renamed).
        const name = pointed.current ?? firstRow();
        const c = data.connectors.find((x) => x.name === name && x.canRename) ?? data.connectors.find((x) => x.canRename);
        if (c) key(() => startRename(c));
      } else if (leveling && data && (e.key === '1' || e.key === '2' || e.key === '3')) {
        // 1 2 3 in an open level form: Fills at once, Asks you, Never for agents (a level it cannot have does nothing).
        const c = data.connectors.find((x) => x.name === leveling);
        const l = LEVELS[Number(e.key) - 1].value;
        if (c && levelsOf(c).includes(l)) key(() => setLevel(c, l));
      }
    };
    window.addEventListener('keydown', on, true);
    return () => window.removeEventListener('keydown', on, true);
  }, [replacing, renaming, leveling, removing, onClose, load, onFolders, data]);

  // What the sidebar's "A connector needs you" counts (the server's broken list): on top, out of its own group.
  const brokenSecrets = new Set((data?.broken ?? []).filter((b) => b.kind === 'secret').map((b) => b.id.slice('secret:'.length)));
  const brokenNames = new Set((data?.broken ?? []).filter((b) => b.kind === 'connector').map((b) => b.name));
  const needsRows = (data?.connectors ?? []).filter((c) => brokenNames.has(c.name) || (c.keys ?? []).some((k) => brokenSecrets.has(k)));
  const needsYou = new Set(needsRows.map((c) => c.name));
  // The catalog shows "Connected" only for connectors that work (the server leaves out those that need you): it reads
  // again when a connector comes or goes, or one starts or stops needing you (a sign-in that finished, a key stored).
  const catalogSig = data ? data.connectors.map((c) => `${c.name}${needsYou.has(c.name) ? '!' : ''}`).join(',') : null;
  const lastCatalogSig = useRef<string | null>(null);
  useEffect(() => {
    if (catalogSig === null) return;
    if (lastCatalogSig.current !== null && lastCatalogSig.current !== catalogSig) setCatalogV((v) => v + 1);
    lastCatalogSig.current = catalogSig;
  }, [catalogSig]);
  // A failed key no connector uses needs you on Settings › Passwords and keys › Keys, not here (docs/secrets.md).
  const keyForm = (s: LoginSecret) => (
    <div className="mrow-form team-keyform">
      <Input
        ref={valueRef}
        className="plain"
        type="password"
        value={value}
        autoFocus
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), replace(s))}
        placeholder={tr('New value for {name}', { name: label(s) })}
        autoComplete="off"
        aria-label={tr('New value for {name}', { name: label(s) })}
      />
      <Button variant="ghost" size="sm" onClick={() => setReplacing(null)}>
        {tr('Cancel')}
      </Button>
      <Button variant="primary" size="sm" busy={busy === `replace:${keyOf(s)}`} disabled={!value || !!busy} onClick={() => replace(s)} kbd="↵">
        {busy === `replace:${keyOf(s)}` ? tr('Saving…') : tr('Save')}
      </Button>
    </div>
  );

  // Rename: the connector's account name, the same for every connector; its sign-in, keys and level stay.
  const renameForm = (c: LoginConnector) => {
    const service = c.account && c.name.endsWith(`-${c.account}`) ? c.name.slice(0, -(c.account.length + 1)) : c.name;
    const next = accountName(accountDraft);
    const to = next ? `${service}-${next}` : service;
    return (
      <div className="mrow-form logins-rename">
        <div className="team-keyform">
          <Input className="plain" value={accountDraft} autoFocus maxLength={40} onChange={(e) => setAccountDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), rename(c))}
            placeholder={tr('Account name, like work')} autoComplete="off" aria-label={tr('Account name of {name}', { name: c.name })} />
          <Button variant="ghost" size="sm" onClick={() => setRenaming(null)}>{tr('Cancel')}</Button>
          <Button variant="primary" size="sm" busy={busy === `rename:${c.name}`} disabled={!!busy} onClick={() => rename(c)} kbd="↵">
            {busy === `rename:${c.name}` ? tr('Saving…') : tr('Rename')}
          </Button>
        </div>
        <span className="muted small">{tr('Becomes {name}', { name: to })}</span>
      </div>
    );
  };

  // The row's access column: the way in as an icon; a key opens on Settings › Passwords and keys › Keys.
  const accessCell = (page: LoginsPage, c: LoginConnector) => {
    const g = groupOf(c);
    const keys = c.keys ?? [];
    const about = tr(GROUPS.find((x) => x.id === g)?.about ?? '');
    if (g === 'key' && keys.length) {
      const tip = `${tr('Key')} ${keys.map(keyName).join(', ')} · ${tr('Open in Settings › Passwords and keys › Keys · G K')}`;
      return (
        <IconButton size="sm" className="logins-ico" label={tip} tip={tip} onClick={() => openSecret(keys[0])}>
          <I.key />
        </IconButton>
      );
    }
    const tip = `${tr(ACCESS[g])} · ${about}`;
    return <span className="logins-ico" data-tip={tip} aria-label={tr(ACCESS[g])} role="img">{ACCESS_ICON[g]}</span>;
  };
  // The extras column: something more the connector has (GitHub's repositories, a key at another level than usual).
  const extraCell = (page: LoginsPage, c: LoginConnector) => {
    if (isGithub(c) && onGithub)
      return (
        <IconButton size="sm" className="logins-ico" label={tr('GitHub App and repositories')} tip={tr('The GitHub App and the repositories agents may use')} onClick={onGithub}>
          <I.folder />
        </IconButton>
      );
    const odd = (c.keys ?? []).map((k) => page.secrets.find((x) => keyOf(x) === k)?.level).find((lv) => lv && lv !== 'free');
    if (odd) {
      const tip = tr('Key: {level}', { level: tr(LEVEL_TEXT[odd] ?? odd) });
      return <span className="logins-ico" data-tip={tip} aria-label={tip} role="img">{LEVEL_ICON[odd as ConnectorLevel] ?? <I.info />}</span>;
    }
    return null;
  };

  // One connector's row: its state, the one fix when it is broken, and the menu.
  const connectorRow = (page: LoginsPage, c: LoginConnector) => {
    const keys = c.keys ?? [];
    const g = { id: groupOf(c) };
    const bad = c.state !== 'ok' || page.broken.some((b) => b.id === `connector:${c.name}`) || keys.some((k) => brokenSecrets.has(k));
    const formFor = keys.find((k) => replacing === k);
    const keyLabel = (k: string) => (keys.length > 1 ? tr('Replace {name}', { name: keyName(k) }) : page.secrets.some((x) => keyOf(x) === k) ? tr('Replace key') : tr('Add key'));
    // Never signed in on the server: "Sign in", not "again" (a Google sign-in that ran out was there before).
    const signInLabel = c.kind === 'open' || (c.state === 'needs-login' && !(c.maxAgeDays && c.expiresAt)) ? tr('Sign in') : tr('Sign in again');
    // The one fix, right in the row, only when it is broken; the menu then leaves it out (no second button).
    // GitHub's row: its own sign-in (a device code), and its detail page (the GitHub App, the repositories).
    const gh = isGithub(c) && !!onGithubSignIn;
    // A phone-held account (until 2027-06-30): "Sign in again on the server" moves it there, at "Asks you". Google
    // signs in in the browser (the server moves it first); Microsoft with a code the server gets (`codeLogin`).
    const phone = g.id === 'protected';
    const device = c.codeLogin === true;
    const loginFix = bad && (c.canLogin || gh || device);
    const login = () => (gh ? onGithubSignIn!() : device ? deviceSignIn(c.name) : void loginAgain(c.name));
    const items: Item[] = [
      ...(g.id !== 'protected' ? [{ label: tr('Check'), run: () => void checkConnector(c) }] : []),
      ...(g.id === 'key' ? keys.map((k) => ({ label: keyLabel(k), run: () => (setReplacing(k), setValue('')) })) : []),
      ...(isGithub(c) && onGithub ? [{ label: tr('GitHub App and repositories'), run: onGithub }] : []),
      ...((c.canLogin || gh || device) && !loginFix ? [{ label: gh ? tr('Sign in to GitHub') : signInLabel, run: login }] : []),
      ...(c.canRename ? [{ label: tr('Rename…'), keys: 'N', run: () => startRename(c) }] : []),
      { label: tr('Remove'), danger: true, confirm: true, run: () => remove(c.name) },
    ];
    const fix = bad && (loginFix ? (
      <Button variant="primary" size="sm" icon={gh ? <I.github /> : undefined} busy={busy === `login:${c.name}`} disabled={!!busy || (device && !!codeSignIn)} onClick={login} tip={gh ? tr('A one-time code in a terminal here, typed on github.com') : device && phone ? tr('A one-time code from the server, typed at Microsoft; it keeps its name and stays at “Asks you”') : device ? tr('A one-time code from the server, typed at Microsoft') : phone ? tr('Signs it in on the server; it keeps its name and stays at “Asks you”') : tr("Opens the provider's sign-in; it comes back here")}>
        {busy === `login:${c.name}` ? tr('Opening…') : gh ? tr('Sign in to GitHub') : phone ? tr('Sign in again on the server') : signInLabel}
      </Button>
    ) : g.id === 'key' && keys[0] ? (
      <Button variant="primary" size="sm" disabled={!!busy} onClick={() => (setReplacing(keys[0]), setValue(''))} tip={tr('A new key from the service; it is checked right away')}>
        {keyLabel(keys[0])}
      </Button>
    ) : null);
    // GitHub not signed in: the badge says it and the button fixes it; no second line about a server login.
    const sub = gh && c.state === 'needs-login' ? '' : connectorSub(c, page.secrets) + (c.errorAt ? ` · ${when(c.errorAt)}` : '');
    const level = levelNow(c);
    const open = leveling === c.name;
    const status = bad ? null : statusOf(c, page.secrets);
    return (
      <div className="mrow" key={c.name} data-connector={c.name} onMouseEnter={() => (pointed.current = c.name)} onMouseLeave={() => pointed.current === c.name && (pointed.current = null)} onFocus={() => (pointed.current = c.name)}>
        <div className="mrow-main logins-row">
          <Dot tone={level === 'never' ? 'muted' : bad ? 'bad' : 'ok'} />
          <ConnectorLogo name={c.name} />
          <span className={`logins-who ${bad && sub ? 'two' : ''}`}>
            <span className="logins-namerow">
              <span className="mrow-name" title={c.name}>{titleOf(c)}</span>
              {c.state !== 'ok' && <Badge tone="bad">{phone ? tr('Phone sign-in ends') : tr(STATE_TEXT[c.state])}</Badge>}
            </span>
            {/* Left: who it is (the account's email); a broken row says what broke instead. */}
            {bad && sub ? (
              <span className={`logins-desc ${bad ? 'bad' : ''}`} title={c.error ?? sub}>
                {busy === `check:${c.name}` ? <span className="td-shimmer-text">{tr('Checking…')}</span> : sub}
              </span>
            ) : c.email ? (
              <span className="logins-desc" title={c.email}>{c.email}</span>
            ) : null}
          </span>
          {/* Right: one column each for how it gets in, its state, extras and its level (icons; the tooltip says it). */}
          <span className="logins-cells">
            <span className="logins-cell">{accessCell(page, c)}</span>
            <span className="logins-cell">
              {busy === `check:${c.name}` ? <span className="logins-ico td-shimmer-text" data-tip={tr('Checking…')}><I.refresh /></span> : status && (
                <span className={`logins-ico ${status.tone ?? ''}`} data-tip={status.tip} aria-label={status.tip} role="img">{status.icon}</span>
              )}
            </span>
            <span className="logins-cell">{extraCell(page, c)}</span>
            <DropdownMenu open={open} onOpenChange={(o) => setLeveling(o ? c.name : null)}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm" className={`logins-level ${level === 'never' ? 'off' : ''}`} aria-label={tr('Level: {level}', { level: tr(LEVEL_TEXT[level]) })} tip={`${tr(LEVEL_TEXT[level])} · ${tr('Level: who may use it, as for passwords and secrets · L')}`}>
                  {LEVEL_ICON[level]} <I.chevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                aria-label={tr('Level')}
                className="logins-levelmenu"
                onKeyDown={(e) => {
                  // 1 2 3: Fills at once, Asks you, Never for agents (a level it cannot have does nothing).
                  const i = ['1', '2', '3'].indexOf(e.key);
                  if (i < 0) return;
                  e.preventDefault();
                  if (levelsOf(c).includes(LEVELS[i].value)) setLevel(c, LEVELS[i].value);
                }}
              >
                {LEVELS.map((l, i) => {
                  const can = levelsOf(c).includes(l.value);
                  return (
                    <DropdownMenuItem key={l.value} disabled={!can || busy === `level:${c.name}`} onSelect={() => setLevel(c, l.value)} className="logins-levelitem" aria-checked={l.value === level} role="menuitemradio">
                      {LEVEL_ICON[l.value]}
                      <span className="logins-levelopt">
                        <span>{tr(l.label)}</span>
                        <span className="muted small">{can ? tr(l.tip) : tr(levelOff(c, l.value))}</span>
                      </span>
                      {l.value === level ? <I.check /> : <Kbd hint>{String(i + 1)}</Kbd>}
                    </DropdownMenuItem>
                  );
                })}
                {/* No device for “Asks you” (server/connseal.ts): set one up on Settings › Passwords and keys. */}
                {c.levelWhy && (
                  <DropdownMenuItem onSelect={openPasswords}>
                    <I.phone /> {tr('Set up a device')} ›
                  </DropdownMenuItem>
                )}
                {c.sealed && !c.levelWhy && <div className="muted small logins-levelwhy">{tr('Its sign-in is sealed to your devices; back to “Fills at once” asks you there once.')}</div>}
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
          {!formFor && fix}
          <RowMenu label={c.name} items={items} menu />
        </div>
        {codeSignIn?.name === c.name && (
          <div className="mrow-form logins-code td-enter" role="status">
            {codeSignIn.code ? (
              <>
                <span>{tr('Enter this code at Microsoft:')}</span>
                <CopySignInLink code={codeSignIn.code} />
                <Button size="sm" variant="primary" onClick={() => window.open(codeSignIn.url, '_blank', 'noopener')} tip={codeSignIn.url}>
                  {tr('Open Microsoft')}
                </Button>
                <span className="muted small">{tr('Finish signing in at Microsoft. Dreamshift continues automatically.')}</span>
              </>
            ) : (
              <span className="muted small td-shimmer-text">{tr('Getting a code from Microsoft…')}</span>
            )}
          </div>
        )}
        {rowError?.name === c.name && <Notice tone="danger" inline>{rowError.text.charAt(0).toUpperCase() + rowError.text.slice(1)}</Notice>}
        {formFor && keyForm(page.secrets.find((x) => keyOf(x) === formFor) ?? missingSecret(formFor))}
        {renaming === c.name && renameForm(c)}
      </div>
    );
  };

  return (
    <Surface onClose={() => !busy && onClose()} className="team-dialog logins-dialog">
      <div className="mpage-head">
        <h2>{tr('Connectors')}</h2>
        <span className="mrow-fill" />
        <Button variant="ghost" size="sm" onClick={load} tip={tr('Read again · R')}>
          <I.refresh /> {tr('Refresh')}
        </Button>
        {onFolders && (
          <Button variant="ghost" size="sm" onClick={onFolders} tip={tr('Which connectors the chats in a folder get · F')}>
            {tr('Per folder')}
          </Button>
        )}
      </div>
      {note && <Notice inline tone={note.ok ? 'neutral' : 'danger'}>{note.text}</Notice>}
      {error && <Notice tone="danger" inline>{error}</Notice>}
      {data?.signinAddress?.url && !data.signinAddress.reachedAt && (
        <Notice inline tone="neutral">
          {tr('Sign-ins come back to {url}, and nothing outside the server has reached it yet. If a sign-in ends on a page that does not load, open its port in the firewall in front of the server.', { url: data.signinAddress.url })}
        </Notice>
      )}
      {data?.available && needsRows.length > 0 && (
        <div className="mgroup logins-needs" aria-label={tr('Needs you')}>
          <div className="mgroup-head" data-tip={tr("What does not work now: the sidebar's “A connector needs you” means these")}>
            {tr('Needs you')}
          </div>
          {needsRows.map((c) => connectorRow(data, c))}
        </div>
      )}
      {data && !data.available && (
        <div className="mgroup">
          <div className="mrow muted" data-tip={tr('Connectors are per person on a shared server')}>
            {tr("This Dreamshift uses the computer's own sign-ins.")}
          </div>
        </div>
      )}

      {/* Nothing to list after a failed load: no empty group headings. */}
      {(data ? data.available : !error) && (
        <>
          {!data && !error && (
            <div className="mgroup">
              <div className="mrow">
                <SkeletonRows variant="settings" rows={4} label={tr('Loading…')} leading="icon" trailing="button" />
              </div>
            </div>
          )}
          {data && data.connectors.some((c) => !needsYou.has(c.name)) && (
            <div className="mgroup" aria-label={tr('Connected')}>
              <div className="mgroup-head" data-tip={tr('Every connector that works now, by name; each row says how it gets in')}>
                {tr('Connected')}
              </div>
              {data.connectors
                .filter((c) => !needsYou.has(c.name))
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((c) => connectorRow(data, c))}
            </div>
          )}


          <div className="mgroup">
            <div className="mrow">
              <div className="mrow-main">
                <span className="mrow-name">{tr('Keys and tokens')}</span>
                <span className="mrow-usage logins-desc" title={tr('Every key, also the ones agents use in scripts, is on Settings › Passwords and keys › Keys: its level, what uses it, its check.')}>{tr('Every key, with its level and what uses it')}</span>
                <span className="mrow-fill" />
                <SecretLink label={tr('Open Keys')} />
              </div>
            </div>
          </div>
        </>
      )}
      {/* Add a connector: below what is connected (the list by state first). */}
      {data?.available && (
        <ConnectorCatalog
          approval
          version={catalogV}
          searchRef={searchRef}
          note={rowNote}
          onNote={setRowNote}
          onAgent={onAgent ? (e, failed) => agentFor(e, failed)?.() : undefined}
          onSignin={followSignin}
          onConnected={connected}
          openPopup={openSignInWindow}
        />
      )}
      {/* Protected connectors' accesses that still run, with End now (the phone approved them). */}
      <LiveAccesses kind="account" />
      <div className="dialog-bar">
        <span className="composer-hint">
          <span className="hint-item"><Kbd>/</Kbd> {tr('search')}</span>
          <span className="hint-item"><Kbd>R</Kbd> {tr('refresh')}</span>
          {onFolders && <span className="hint-item"><Kbd>F</Kbd> {tr('per folder')}</span>}
        </span>
        <CloseButton onClose={onClose} />
      </div>
    </Surface>
  );
}
