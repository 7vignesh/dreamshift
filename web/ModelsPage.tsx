import { ProviderEmailForm } from './ProviderEmail.tsx';
import { useAntigravitySignIn } from './AntigravitySignIn.tsx';
import { useCodexSignIn } from './CodexSignIn.tsx';
// ⇧A on a shared server: Models. The head (Refresh, Add provider · A), then one short card with the general options:
// the preferred model, how Automatic leans, and the priority of usage of the subscriptions (Your order or Most room
// left, with the subscriptions as logo chips in that order, dragged to change it, SubChips.tsx). Below, every vendor in
// one list (Claude accounts, Google, OpenAI, open source; vendors.ts): the ranked vendors first, in the order Automatic
// tries them, then the rest (`vendorOrder`), each a big title and one box of low rows. Each provider and account is a
// ProviderCard, the same card as on a computer (AccountSwitch): its status badge, plan, status line, two usage bars (the
// 5-hour and the weekly limit, each with its reset time under it, all windows in their tooltip; LimitBars) and ⋯ menu (order, cap, sharing, key, edit, remove). Add
// provider opens the wizard (ProviderWizard.tsx), Claude among the others.
import { I } from './icons.tsx';
import { type PointerEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { record } from './undo.ts';
import { ROUTE_MODE_INFO } from './modelpicker.ts';
import { api, logoKey, signsIn, urlEditable, type Fallback, type Model, type ProviderKind, type ProviderStatus, type ProviderStub, type ProviderAccountGrant, type RouteMode, type SessionSource, type SwitchMode, type TeamAccount, type Use } from './api.ts';
import { Skeleton } from './components/ui/skeleton.tsx';
import { OrderChoice, TopLabel, useSubscriptionOrder } from './SubscriptionOrder.tsx';
import { FlatProviderList } from './FlatProviderList.tsx';
import { claudeFlatId, extractAgentOrders, orderFlatItems, type FlatSortable } from './flatorder.ts';
import { roomOf } from './suborder.ts';
import { LimitBars, claudeWins, resetText } from './dialogs.tsx';
import { openSecret } from './secretlink.tsx';
import { ProviderCard } from './ProviderCard.tsx';
import { CapForm, capText } from './CapForm.tsx';
import { ProviderWizard } from './ProviderWizard.tsx';
import { mergeProvider } from './providerwizard.ts';
import { accountLabel, capHit, firstInOrder, statusLoader } from './provideraccount.ts';
import { Logo } from './Logo.tsx';
import { inUseFromStatuses, rowInUse, type InUse } from './inuse.ts';
import { ModelPicker } from './ModelPicker.tsx';
import { AUTO_PICK, isAutoPick, modelName, modelsUseRev, refreshModels, seedModels, setCachedUse, useModels } from './Models.tsx';
import { AddAccount, Sharing, typing, useKeys } from './Team.tsx';
import { amAdmin, moveInOrder, myId, personName, sortByRank } from './team.ts';
import { CloseButton, Embedded, keyAway, Surface } from './surface.tsx';
import { inOverlay } from './typing.ts';
import { rowMenuOpen, type Item } from './RowMenu.tsx';
import { t, uiLocale, useT } from './i18n.ts';
import { NO_PROVIDER, byVendor, providerGroups, providerLimit, providerRank, providerWins } from './vendors.ts';
import { Badge, Button, Dialog, Kbd, Notice, Segmented, Shimmer } from "./ui.tsx";
import { ImportSessions } from './ImportSessions.tsx';
import { rowsOf } from './sessionpick.ts';
import { SetTitle } from './Settings.tsx';
import { Input } from './components/ui/input.tsx';
import { Checkbox } from './components/ui/checkbox.tsx';
import { Label } from './components/ui/label.tsx';
import { Popover, PopoverContent, PopoverTrigger } from './components/ui/popover.tsx';
import { ProviderModelsEditor } from './ProviderModelsEditor.tsx';
import { clipDots } from "../shared/text/clip.ts";


/** claude.ai's usage page: extra usage and, when the plan has them, free limit resets (no API has either). */
const CLAUDE_USAGE_URL = 'https://claude.ai/settings/usage';
/** Opens it in the person's default browser (the desktop app hands window.open to the system). */

export const openClaudeUsage = () => void window.open(CLAUDE_USAGE_URL, '_blank', 'noreferrer');

/** Extra usage in words: "Extra usage: off", "Extra usage: $12.50 of $50.00 used", "Extra usage: on"; empty when not known. */
export function extraText(x: NonNullable<TeamAccount['usage']>['extra'] | undefined): string {
  if (!x) return '';
  if (!x.enabled) return t('Extra usage: off');
  if (x.usedMinor === null) return t('Extra usage: on');
  const money = (n: number) => {
    try {
      return new Intl.NumberFormat(uiLocale(), { style: 'currency', currency: x.currency ?? 'USD' }).format(n / 100);
    } catch {
      return `$${(n / 100).toFixed(2)}`;
    }
  };
  return x.limitMinor !== null ? t('Extra usage: {used} of {limit} used', { used: money(x.usedMinor), limit: money(x.limitMinor) }) : t('Extra usage: {used} used', { used: money(x.usedMinor) });
}

function accountState(a: TeamAccount, inUse: boolean): { text: string; tone: '' | 'now' | 'bad' } | null {
  if (a.expired) return { text: t('Sign-in expired'), tone: 'bad' };
  if (!a.hasToken) return { text: t('No token'), tone: 'bad' };
  if (a.problem) return { text: t('Skipped'), tone: 'bad' };
  if (a.limitedUntil) return { text: t('Limited · {reset}', { reset: resetText(a.limitedUntil) }), tone: 'bad' };
  if (a.capped) return { text: a.capped.until ? t('At its cap · {reset}', { reset: resetText(a.capped.until) }) : t('At its cap'), tone: 'bad' };
  if (inUse) return { text: t('In use'), tone: 'now' };
  return null;
}

function providerState(p: ProviderStatus, limit: { resetsAt: number | null } | null): { text: string; tone: 'ok' | 'bad' } {
  if (!p.ready) return { text: t('Not ready'), tone: 'bad' };
  if (limit) return { text: limit.resetsAt ? t('Limited · {reset}', { reset: resetText(limit.resetsAt) }) : t('Limited'), tone: 'bad' };
  return { text: t('Ready'), tone: 'ok' };
}

/** A provider that cannot run: one short line with a warning sign; the full text (what to do) on hover. Signed out
 *  with a sign-in of its own (Codex, Antigravity): the line is the Sign in again button itself. */
function NotReady({ status, onSignIn }: { status: string; onSignIn?: () => void }) {
  const signedOut = /^not signed in/i.test(status);
  if (signedOut && onSignIn)
    return (
      <Button size="sm" variant="outline" className="pcard-warn pcard-signin" icon={<I.warn />} onClick={onSignIn} tip={status}>
        {t('Sign in again')}
      </Button>
    );
  const head = status.split(':')[0].trim();
  const text = signedOut ? t('Not signed in') : clipDots(head, 40);
  return (
    <span className="pcard-warn" data-tip={status} aria-label={status}>
      <I.warn />
      <span>{text}</span>
    </span>
  );
}

/** A row's second line in the priority list: its state (limited, at its cap, skipped) first, in its colour, then the
 *  plan and the cap. A long state never sits next to the name: there it squeezed the name to one letter. */
function SubLine({ state, parts }: { state?: { text: string; tone?: string }[]; parts: (string | null | undefined | false)[] }) {
  const shown = parts.filter((x): x is string => !!x);
  if (!state?.length && !shown.length) return null;
  const all = [...(state ?? []).map((s) => s.text), ...shown].join(' · ');
  return (
    <span className="acct-line" title={all}>
      {[
        ...(state ?? []).map((s, i) => <span key={i} className={`acct-state ${s.tone ?? ''}`}>{s.text}</span>),
        ...shown.map((x, i) => <span key={`p${i}`}>{x}</span>),
      ].map((el, i) => (i ? [<span key={`d${i}`} className="acct-dot" aria-hidden="true"> · </span>, el] : el))}
    </span>
  );
}

/** Shimmer placeholder matching a ProviderCard inside `.mcards` while its subsection loads. */
function ProviderCardSkeleton({ count = 1, bar = true }: { count?: number; bar?: boolean }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="pcard pcard-skel" aria-hidden="true">
          <span className="pcard-pick static">
            <span className="acct-head">
              <Skeleton shape="circle" className="pcard-skel-logo" />
              <Skeleton className={i % 2 ? 'pcard-skel-name short' : 'pcard-skel-name'} />
              <Skeleton className="pcard-skel-badge" />
            </span>
            <Skeleton className={i % 2 ? 'pcard-skel-sub wide' : 'pcard-skel-sub'} />
            {bar && <Skeleton className="pcard-skel-bar" />}
          </span>
        </div>
      ))}
    </>
  );
}

/** A row of the priority list whose provider is still loading: the same columns as a real row (FlatProviderList's
 *  `pending`), shimmer in place of the name, the plan and the bars. */
function FlatRowSkeleton({ i }: { i: number }) {
  return (
    <div className="pcard pcard-skel-row" aria-hidden="true">
      <span className="pcard-pick static">
        <span className="pcard-lead">
          <span className="mflat-lead" />
        </span>
        <span className="acct-head">
          <Skeleton shape="circle" className="pcard-skel-logo" />
          <Skeleton className={i % 2 ? 'pcard-skel-name short' : 'pcard-skel-name'} />
        </span>
        <span className="acct-sub">
          <Skeleton className={i % 2 ? 'pcard-skel-sub wide' : 'pcard-skel-sub'} />
        </span>
        <span className="acct-bars">
          <Skeleton className="pcard-skel-bar" />
          <Skeleton className="pcard-skel-bar" />
        </span>
      </span>
    </div>
  );
}

/** Shimmer placeholder for a whole vendor section before `/api/providers?fast=1` returns. */
function VendorSectionSkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div className="pcards pcards-skel" aria-hidden="true">
      <div className="acct-section pcards-vendor">
        <span className="pcards-chev">
          <I.chevronDown />
        </span>
        <Skeleton shape="circle" className="pcards-skel-logo" />
        <Skeleton className="pcards-skel-title" />
      </div>
      <div className="mcards">
        <ProviderCardSkeleton count={rows} />
      </div>
    </div>
  );
}

/** `onSignIn`: opens a provider's own sign-in (Codex: ChatGPT, Antigravity: Google) in the app's terminal; it runs as
 * the person on a shared server. */
export function ModelsPage({ onClose, onSaved, onSignIn }: { onClose: () => void; onSaved: (message: string) => void; onSignIn?: (label: string, call: () => Promise<{ terminalId: string }>) => void }) {
  const tr = useT();
  const cached = useModels();
  const [accounts, setAccounts] = useState<TeamAccount[] | null>(null);
  const [stubs, setStubs] = useState<ProviderStub[] | null>(() =>
    cached.loaded ? cached.providers.map((p) => ({ id: p.id, kind: p.kind, name: p.name, ...(p.agent ? { agent: p.agent } : {}) })) : null,
  );
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [loadedIds, setLoadedIds] = useState<Set<string>>(() => new Set());
  const [preferred, setPreferred] = useState<InUse | null>();
  const [fastSubs, setFastSubs] = useState<string[] | undefined>(undefined);
  const [fastFallback, setFastFallback] = useState<Fallback | undefined>(undefined);
  const [fastModes, setFastModes] = useState<Record<string, SwitchMode>>({});
  const [metaLoaded, setMetaLoaded] = useState(false);
  const [models, setModels] = useState<Model[]>(() => cached.models);
  const [use, setUse] = useState<Use>(() => cached.use);
  const [error, setError] = useState('');
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [providersLoading, setProvidersLoading] = useState(true);
  const loading = accountsLoading || providersLoading;
  const [checkingIds, setCheckingIds] = useState<string[]>([]);
  const loadSeq = useRef(0);
  const providersRef = useRef(providers);
  providersRef.current = providers;
  const modelsRef = useRef(models);
  modelsRef.current = models;
  const [sharing, setSharing] = useState<string | null>(null);
  const [capFor, setCapFor] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ again?: TeamAccount; upgrade?: TeamAccount } | null>(null);
  const [addKind, setAddKind] = useState<ProviderKind | 'any' | null>(null);
  const [offerImport, setOfferImport] = useState<SessionSource[] | null>(null);
  const importOfferedRef = useRef(false);
  const importKeyRef = useRef<((e: KeyboardEvent) => boolean) | null>(null);
  const importDialogRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const anyDialogOpenRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const maybeOfferImport = (wasFirstClaude: boolean) => {
    if (!wasFirstClaude || importOfferedRef.current) return;
    void api.sessionSources().then((r) => {
      if (!mountedRef.current || importOfferedRef.current || anyDialogOpenRef.current) return;
      const ownScrim = surfaceRef.current?.closest('.scrim') ?? null;
      if (typeof document !== 'undefined' && [...document.querySelectorAll('.scrim')].some((el) => el !== ownScrim)) return;
      if (rowsOf(r.sources).length > 0) {
        importOfferedRef.current = true;
        setOfferImport(r.sources);
      }
    }, () => {});
  };
  useEffect(() => {
    if (!offerImport) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || keyAway(importDialogRef.current) || inOverlay(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!importKeyRef.current?.(e)) setOfferImport(null);
        return;
      }
      const target = e.target as HTMLElement | null;
      if ((e.key === 'Enter' || e.key === ' ') && target?.closest('button, a, [role="button"], [role="radio"]')) return;
      if (importKeyRef.current?.(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [offerImport]);
  // The preferred model's picker: a Popover under its button (Radix keeps it on screen, closes it on Esc or a click outside).
  const [picker, setPicker] = useState(false);
  const uid = useId();
  const [emailFor, setEmailFor] = useState<string | null>(null);
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const [keyValue, setKeyValue] = useState('');
  const [edit, setEdit] = useState<{ id: string; baseUrl: string; key: string; keyless: boolean; models: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<RouteMode>('balanced');
  const admin = amAdmin();
  const me = myId();
  // The agents that take another account (Codex; Antigravity on a shared server): the catalog's `multi` + `account`
  // entries, for a person who may add providers (Add account, U).
  const [accountKinds, setAccountKinds] = useState<ProviderKind[]>([]);
  useEffect(() => {
    let live = true;
    api.providerCatalog().then((c) => live && setAccountKinds(c.canEdit ? c.entries.filter((e) => e.multi && e.account).map((e) => e.kind) : []), () => {});
    return () => void (live = false);
  }, []);

  const loadProviders = useCallback((refresh?: unknown) => {
    const force = refresh === true;
    const seq = ++loadSeq.current;
    const rev = modelsUseRev();
    setProvidersLoading(true);
    if (force) setLoadedIds(new Set());
    const modelsReq = api.models().catch(() => null);
    api
      .providersFast()
      .then(async (fast) => {
        if (seq !== loadSeq.current) return;
        setStubs(fast.providers);
        setPreferred(fast.preferredAccount);
        setFastSubs(fast.subscriptions ?? []);
        setFastFallback(fast.fallback);
        if (fast.switchModes) setFastModes(fast.switchModes);
        if (fast.routeMode) setMode(fast.routeMode);
        if (rev === modelsUseRev()) setUse(fast.use);
        setMetaLoaded(true);

        const validIds = new Set(fast.providers.map((p) => p.id));
        setProviders((prev) => prev.filter((p) => validIds.has(p.id)));

        // Load each vendor's providers together so every subsection transitions from skeleton to real cards as one unit.
        const claudeStub = fast.providers.find((p) => p.id === 'claude');
        const vendorGroups = byVendor(fast.providers.filter((p) => p.id !== 'claude'));
        // An agent with several accounts comes folded from the whole list (provideraccount.ts statusLoader).
        const statuses = statusLoader((id) => api.providerStatus(id, force), () => api.providers(force).then((r) => r.providers));
        const collected = new Map<string, ProviderStatus>();

        const claudeTask = claudeStub
          ? api
              .providerStatus(claudeStub.id, force)
              .then((st) => {
                if (seq !== loadSeq.current) return;
                collected.set(st.id, st);
                setProviders((prev) => [...prev.filter((x) => x.id !== st.id), st]);
                setLoadedIds((prev) => new Set(prev).add(st.id));
              })
              .catch(() => {})
          : Promise.resolve();

        const vendorTasks = vendorGroups.map(({ providers: groupStubs }) =>
          statuses(groupStubs)
            .then((statuses) => {
              if (seq !== loadSeq.current) return;
              const ids = new Set(statuses.map((s) => s.id));
              for (const s of statuses) collected.set(s.id, s);
              setProviders((prev) => [...prev.filter((x) => !ids.has(x.id)), ...statuses]);
              setLoadedIds((prev) => {
                const next = new Set(prev);
                for (const s of statuses) next.add(s.id);
                return next;
              });
              setCheckingIds((prev) => prev.filter((id) => !ids.has(id)));
            })
            .catch((e) => {
              if (seq !== loadSeq.current) return;
              setError((e as Error).message);
            }),
        );

        await Promise.all([claudeTask, ...vendorTasks]);
        if (seq !== loadSeq.current) return;

        const orderedProviders = fast.providers.map((p) => collected.get(p.id)).filter((p): p is ProviderStatus => !!p);
        providersRef.current = orderedProviders;
        setCheckingIds([]);
        let fetchedModels = await modelsReq;
        if (seq !== loadSeq.current) return;
        const needAgyModels = orderedProviders.some((p) => p.kind === 'antigravity' && p.ready && !(fetchedModels ?? []).some((m) => m.provider === p.id && m.id));
        if (needAgyModels) {
          fetchedModels = await api.models().catch(() => fetchedModels);
          if (seq !== loadSeq.current) return;
        }
        if (fetchedModels) {
          modelsRef.current = fetchedModels;
          setModels(fetchedModels);
        }
        seedModels(fetchedModels ?? modelsRef.current, orderedProviders, fast.use, rev);
      })
      .catch(() => {
        return Promise.all([api.providers(force), api.models()])
          .then(([r, m]) => {
            if (seq !== loadSeq.current) return;
            setStubs(r.providers.map((p) => ({ id: p.id, kind: p.kind, name: p.name, ...(p.agent ? { agent: p.agent } : {}) })));
            providersRef.current = r.providers;
            setProviders(r.providers);
            setLoadedIds(new Set(r.providers.map((p) => p.id)));
            setCheckingIds([]);
            setPreferred(r.preferredAccount);
            setFastSubs(r.subscriptions ?? []);
            setFastFallback(r.fallback);
            if (r.switchModes) setFastModes(r.switchModes);
            modelsRef.current = m;
            setModels(m);
            if (rev === modelsUseRev()) setUse(r.use);
            setMetaLoaded(true);
            seedModels(m, r.providers, r.use, rev);
          })
          .catch((e) => {
            if (seq !== loadSeq.current) return;
            setCheckingIds([]);
            setError((e as Error).message);
          });
      })
      .finally(() => {
        if (seq === loadSeq.current) setProvidersLoading(false);
      });
  }, []);
  const load = useCallback(
    (refresh?: unknown) => {
      setAccountsLoading(true);
      api
        .teamAccounts(refresh === true)
        .then((a) => (setAccounts(a), setError('')))
        .catch((e) => setError((e as Error).message))
        .finally(() => setAccountsLoading(false));
      loadProviders(refresh === true);
    },
    [loadProviders],
  );
  useEffect(load, [load]);
  const pickMode = (m: RouteMode) => {
    if (m === mode) return;
    const was = mode;
    setMode(m);
    record(tr('Automatic: {mode}', { mode: tr(ROUTE_MODE_INFO[m].label) }), () => {
      setMode(was);
      return api.saveSettings({ routeMode: was });
    });
    api.saveSettings({ routeMode: m }).then(() => onSaved(tr('Automatic: {mode}.', { mode: tr(ROUTE_MODE_INFO[m].label) })), (e) => (setMode(was), fail(e)));
  };
  const usable = sortByRank((accounts ?? []).filter((a) => a.mayUse));
  const notShared = (accounts ?? []).filter((a) => !a.mayUse);
  const otherStubs = (stubs ?? providers).filter((p) => p.id !== 'claude');
  const providerById = new Map(providers.map((p) => [p.id, p]));
  // Room left on the account new tasks use (the one in use, else the first with room), for "Most room left".
  const claudeNow = usable.find((a) => a.active) ?? usable.find((a) => !a.limitedUntil && !a.problem) ?? null;
  const claudeRoom = claudeNow?.usage ? roomOf([claudeNow.usage.fiveHour, claudeNow.usage.sevenDay].filter((w): w is NonNullable<typeof w> => !!w)) : null;
  const claudeLoading = accountsLoading;
  const fail = (e: unknown) => setError((e as Error).message);
  const order = useSubscriptionOrder({ providers, claudeReady: usable.length > 0, rev: providers, claudeRoom, initialSubs: fastSubs, initialFallback: fastFallback, onSaved, onError: fail });

  // Build one flat hybrid list across all usable Claude accounts, all accounts of multi-account providers (Codex,
  // Antigravity), and all single providers (Grok, OpenRouter, local models).
  type FlatRow = FlatSortable &
    (
      | { rowKind: 'claude'; account: TeamAccount }
      | { rowKind: 'provider'; parent: ProviderStatus; account: ProviderStatus; isMulti: boolean; isFirstInParent: boolean }
    );
  const multiAgentHeads = new Map<string, string>();
  const rawFlat: FlatRow[] = [];
  usable.forEach((a, i) => {
    const u = a.usage ? roomOf([a.usage.fiveHour, a.usage.sevenDay].filter((w): w is NonNullable<typeof w> => !!w)) : null;
    rawFlat.push({
      rowKind: 'claude',
      id: claudeFlatId(a.id),
      baseId: 'claude',
      defaultRank: i,
      ready: !!a.hasToken && !a.expired && !a.problem,
      room: u,
      account: a,
    });
  });
  const loadedOthers = otherStubs
    .map((s) => providerById.get(s.id))
    .filter((p): p is ProviderStatus => !!p)
    .sort((a, b) => providerRank(a) - providerRank(b) || a.name.localeCompare(b.name));
  loadedOthers.forEach((p, pi) => {
    const baseRank = (providerRank(p) + 1) * 1000 + pi * 100;
    const accts = p.accounts && p.accounts.length > 1 ? p.accounts : [p];
    const isMulti = accts.length > 1;
    const baseId = p.kind === 'codex' || p.kind === 'antigravity' ? p.kind : p.id;
    accts.forEach((a, ai) => {
      if (isMulti) multiAgentHeads.set(a.id, p.id);
      rawFlat.push({
        rowKind: 'provider',
        id: a.id,
        baseId,
        defaultRank: baseRank + ai,
        ready: a.ready,
        room: roomOf(a.usage),
        parent: p,
        account: a,
        isMulti,
        isFirstInParent: ai === 0,
      });
    });
  });
  const orderedFlat = orderFlatItems(rawFlat, order.fb.order, order.fb.by);
  const flatIds = orderedFlat.map((x) => x.id);
  const flatById = new Map(orderedFlat.map((x) => [x.id, x]));

  // "In use": the one account across every agent that new tasks take (inuse.ts, the server's rule), worked out once
  // every status is in; while one is still loading the last answer stays.
  const lastInUse = useRef<InUse | null | undefined>(undefined);
  const allIn = metaLoaded && !claudeLoading && (stubs ?? []).every((x) => loadedIds.has(x.id));
  const curUse = use ?? cached.use;
  if (allIn) {
    const subOrder = flatIds.length ? flatIds : (fastSubs ?? order.ready);
    lastInUse.current = inUseFromStatuses(providers, curUse && !isAutoPick(curUse) ? curUse : null, subOrder, order.fb.by, claudeRoom, Date.now(), preferred, { ...fastModes, ...(order.fb.modes ?? {}) });
  }
  const inUseNow = lastInUse.current ?? null;
  const claudeInUse = (a: TeamAccount) => rowInUse(inUseNow, { claude: true, active: !!a.active }, !!a.active);
  // A temporary pick leaves both saved orders intact.
  const useForNew = (agent: string, account: string, name: string) => {
    record(tr('New chats use {name}', { name }), async () => {
      if (preferred) await api.useForNew(preferred.agent, preferred.account);
      else if (curUse && !isAutoPick(curUse)) await api.use(curUse.provider, curUse.model);
      else await api.use('auto', 'auto');
      providersChanged();
    });
    api.useForNew(agent, account)
      .then((r) => (onSaved(`${tr('New chats use {name}.', { name })}${r.resumed ? ` ${r.resumed > 1 ? tr('{n} waiting chats go on.', { n: r.resumed }) : tr('{n} waiting chat goes on.', { n: r.resumed })}` : ''}`), load(), providersChanged()))
      .catch((e) => (fail(e), providersChanged()));
  };
  const useClaudeAccount = (a: TeamAccount) => {
    useForNew('claude', a.id, a.name);
  };
  const useAgentAccount = (p: ProviderStatus, a: ProviderStatus) => {
    useForNew(p.id, a.id, accountLabel(a));
  };
  const subsPending = !metaLoaded || claudeLoading || (providersLoading && otherStubs.some((s) => !loadedIds.has(s.id)));
  const ordered = !subsPending && orderedFlat.length > 1;
  // Rows still to come while the page loads: each provider (or each account of a multi-account agent) whose status is
  // not in yet, and the Claude accounts before their list arrives. They show as shimmer rows at the end of the list, so
  // the list never looks complete while more will still appear.
  const pendingRows = !providersLoading && !claudeLoading
    ? 0
    : (accounts === null && (stubs ?? []).some((s) => s.id === 'claude') ? 1 : 0) +
      (providersLoading ? otherStubs.filter((s) => !providerById.has(s.id)).reduce((n, s) => n + Math.max(1, s.accountIds?.length ?? 1), 0) : 0);
  const showOrderSkeleton = subsPending && ((fastSubs ?? []).length > 1 || otherStubs.length > 0);
  const current = use ?? cached.use;
  const providersChanged = () => (loadProviders(), void refreshModels());
  // Save the flat global order and keep Claude's accountOrder + each multi-account provider's accountOrder in sync.
  const saveFlatOrder = (nextIds: string[]) => {
    if (nextIds.join() === flatIds.join()) return;
    order.reorderFlat(nextIds);
    const { claudeOrder, providerOrders } = extractAgentOrders(nextIds, multiAgentHeads);
    if (claudeOrder.length > 1 && claudeOrder.join() !== usable.map((a) => a.id).join()) {
      setAccounts((all) => all && all.map((a) => (claudeOrder.includes(a.id) ? { ...a, rank: claudeOrder.indexOf(a.id) } : a)));
      api.accountOrder(claudeOrder).catch(fail);
    }
    for (const [headId, acctIds] of providerOrders) {
      const p = providerById.get(headId);
      const cur = (p?.accounts ?? []).map((a) => a.id);
      if (acctIds.length > 1 && acctIds.join() !== cur.join()) {
        setProviders((l) => l.map((x) => (x.id === headId && x.accounts ? { ...x, accounts: acctIds.map((id) => x.accounts!.find((a) => a.id === id)).filter((a): a is ProviderStatus => !!a), accountIds: acctIds } : x)));
        api.providerAccountOrder(headId, acctIds).catch(fail);
      }
    }
  };
  const moveFlat = (id: string, delta: number) => saveFlatOrder(moveInOrder(flatIds, id, delta));
  const removeAccount = (a: TeamAccount) => {
    // Instant: the row goes at once; a failure reloads the list with the error.
    setAccounts((l) => l?.filter((x) => x.id !== a.id) ?? l);
    api.accountRemove(a.id).then(() => onSaved(tr('{name} removed.', { name: a.name })), fail).finally(() => load());
  };
  const removeProvider = (p: ProviderStatus) => {
    setProviders((l) => l.filter((x) => x.id !== p.id));
    setStubs((l) => l?.filter((x) => x.id !== p.id) ?? l);
    api.removeProvider(p.id).then(() => onSaved(tr('{name} removed.', { name: p.name })), fail).finally(providersChanged);
  };
  const pickDefault = (p: { provider: string; model: string }) => {
    setPicker(false);
    setUse(p);
    setCachedUse(p);
    api
      .use(p.provider, p.model)
      .then((r) => (void refreshModels(), onSaved(`${tr('New chats run on {model}.', { model: modelName(models, providers, p) })}${r.resumed ? ` ${r.resumed > 1 ? tr('{n} waiting chats go on.', { n: r.resumed }) : tr('{n} waiting chat goes on.', { n: r.resumed })}` : ''}`)))
      .catch((e) => (void refreshModels(), fail(e)));
  };
  const saveKey = (p: ProviderStatus) => {
    if (!keyValue.trim() || busy) return;
    setBusy(true);
    api
      .setProviderKey(p.id, keyValue.trim())
      .then((st) => (setKeyFor(null), setKeyValue(''), st.ready ? onSaved(tr('{name}: key saved.', { name: st.name })) : setError(`${st.name}: ${st.status}`), providersChanged()))
      .catch(fail)
      .finally(() => setBusy(false));
  };
  const saveEdit = () => {
    if (!edit || busy) return;
    const p = providers.find((x) => x.id === edit.id);
    setBusy(true);
    api
      .updateProvider(edit.id, {
        ...(p && urlEditable(p) ? { baseUrl: edit.baseUrl.trim() } : {}),
        // The key name only when it changed: the default one comes from the address and is not saved.
        ...(p?.kind === 'anthropic' ? { keyless: edit.keyless, ...(edit.keyless || edit.key.trim() === (p.key ?? '') ? {} : { key: edit.key.trim() }) } : {}),
        models: edit.models,
      })
      .then(() => (setEdit(null), providersChanged()))
      .catch(fail)
      .finally(() => setBusy(false));
  };

  const googleLogin = useAntigravitySignIn((provider) => {
    onSaved(tr('{name} connected.', { name: provider.email ?? provider.name }));
    providersChanged();
  });
  const codexLogin = useCodexSignIn(
    (provider) => {
      onSaved(tr('{name} connected.', { name: provider.email ?? provider.name }));
      providersChanged();
    },
    onSignIn
      ? (p) => onSignIn(p.signIn ? tr('{name}: sign in with {with}', { name: p.name, with: p.signIn }) : tr('{name}: sign in', { name: p.name }), () => api.providerLogin(p.id, 'device'))
      : undefined,
  );
  anyDialogOpenRef.current = !!(adding || addKind || emailFor || offerImport || googleLogin.dialog || codexLogin.dialog);
  useKeys((e) => {
    if (adding || addKind || emailFor || offerImport || googleLogin.dialog || codexLogin.dialog) return false;
    // An open ⋯ menu takes its own Esc (RowMenu); the page stays.
    if (e.key === 'Escape' && rowMenuOpen()) return false;
    if (e.key === 'Escape') return (typing() ? (document.activeElement as HTMLElement).blur() : onClose(), true);
    if (typing()) return false;
    // A adds a provider; N adds an account (Claude, Codex, Antigravity alike, like "Add a Claude account" in ⇧A): both
    // open the wizard, which asks which.
    if (e.key === 'a' || e.key === 'n') return (setAddKind('any'), true);
    if (e.key === 'm') return (setPicker(true), true);
    if (e.key === 'o') return (order.toggle(), true);
    if (e.key === 'r') return (load(true), true);
    return false;
  });

  const saveCap = (a: TeamAccount, cap: { fiveHour: number | null; sevenDay: number | null }) => {
    setCapFor(null);
    api
      .accountCap(a.id, cap)
      .then((r) => {
        load();
        onSaved(r.cap ? tr('{name}: chats stop using it at {cap}', { name: a.name, cap: capText(r.cap) }) : tr('{name}: no usage cap', { name: a.name }));
      }, fail);
  };

  // A Codex or Antigravity account's cap: an admin, or the person whose sign-in it is (one of its grants is theirs).
  const managesAccount = (a: ProviderStatus) => admin || (!a.sharedFrom && !!a.accountGrants?.some((g) => g.owner === me));
  const saveProviderCap = (a: ProviderStatus, cap: { fiveHour: number | null; sevenDay: number | null }) => {
    setCapFor(null);
    const name = accountLabel(a);
    const before = { fiveHour: a.cap?.fiveHour ?? null, sevenDay: a.cap?.sevenDay ?? null };
    record(tr('Changed the usage cap of {name}', { name }), () => api.providerCap(a.id, before).then(() => providersChanged()));
    api.providerCap(a.id, cap).then((r) => {
      providersChanged();
      onSaved(r.cap ? tr('{name}: chats stop using it at {cap}', { name, cap: capText(r.cap) }) : tr('{name}: no usage cap', { name }));
    }, fail);
  };

  const modeToggle = (id: string, fallbackId?: string) => {
    const m = order.modeOf(id, fallbackId);
    const ask = m === 'ask';
    return (
      <Button
        size="sm"
        variant={ask ? 'outline' : 'ghost'}
        className={`mflat-mode ${ask ? 'ask' : 'auto'}`}
        aria-pressed={ask}
        tip={ask ? tr('Asks first before it is used. Click to let Dreamshift switch to it automatically.') : tr('Dreamshift switches to it automatically. Click to ask first instead.')}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => (e.stopPropagation(), order.setMode(id, ask ? 'auto' : 'ask'))}
      >
        {ask ? tr('Ask first') : tr('Auto')}
      </Button>
    );
  };
  const rowLead = (index: number, onHandleDown?: (e: PointerEvent<HTMLElement>) => void) => (
    <span className="mflat-lead">
      {!order.auto && orderedFlat.length > 1 && onHandleDown ? (
        <span
          className="mflat-grip"
          data-tip={tr('Drag to reorder · ⌥↑ ⌥↓')}
          onPointerDown={onHandleDown}
          onClick={(e) => e.stopPropagation()}
        >
          <I.grip />
        </span>
      ) : (
        <span className="mflat-grip-space" aria-hidden="true" />
      )}
      <span className="mflat-rank">{index + 1}</span>
    </span>
  );

  const mineWithConnectors = new Set((accounts ?? []).filter((x) => x.connectors && x.owner === me && x.email).map((x) => x.email.toLowerCase()));
  const accountRow = (a: TeamAccount, pos: number, onHandleDown?: (e: PointerEvent<HTMLElement>) => void) => {
    const flatId = claudeFlatId(a.id);
    const canManage = admin || a.owner === me;
    const inUseRow = claudeInUse(a);
    const st = accountState(a, inUseRow);
    const extra = extraText(a.usage?.extra);
    // Subscription accounts are identified strictly by email (fallback to product label only if email is missing).
    const displayName = a.email || 'Claude';
    const items: Item[] = [
      ...(pos >= 0 && !order.auto && orderedFlat.length > 1
        ? [
            { label: tr('Move up'), icon: '↑', disabled: pos === 0, run: () => moveFlat(flatId, -1) },
            { label: tr('Move down'), icon: '↓', disabled: pos === orderedFlat.length - 1, run: () => moveFlat(flatId, 1) },
          ]
        : []),
      ...(pos >= 0 && !inUseRow && a.hasToken && !a.expired && !a.capped && !a.limitedUntil && !a.problem ? [{ label: tr('Use for new chats'), run: () => useClaudeAccount(a) }] : []),
      ...(canManage && a.problem ? [{ label: tr('Check again'), run: () => api.accountCheck(a.id).then(() => load(), fail) }] : []),
      // A full login (claude.ai connectors) is signed in again only by its owner.
      ...(canManage && (!a.connectors || a.owner === me) ? [{ label: tr('Sign in again'), run: () => setAdding({ again: a }) }] : []),
      // An account here without the connectors: a full sign-in brings the person's claude.ai connectors (claudelogin.ts).
      ...(!a.connectors && a.mayUse && a.email && !mineWithConnectors.has(a.email.toLowerCase()) ? [{ label: tr('Bring my claude.ai connectors'), run: () => setAdding({ upgrade: a }) }] : []),
      ...(canManage ? [{ label: a.cap ? tr('Usage cap ({cap})', { cap: capText(a.cap) }) : tr('Usage cap'), run: () => setCapFor((s) => (s === a.id ? null : a.id)) }] : []),
      // A full login brings its owner's claude.ai connectors: it is never shared (server/claudelogin.ts).
      ...(admin && !a.connectors ? [{ label: tr('Sharing'), run: () => setSharing((s) => (s === a.id ? null : a.id)) }] : []),
      ...(canManage && a.hasToken ? [{ label: extra ? tr('Get more usage… ({extra})', { extra }) : tr('Get more usage…'), run: openClaudeUsage }] : []),
      ...(canManage ? [{ label: tr('Remove'), danger: true, confirm: true, run: () => removeAccount(a) }] : []),
    ];
    const canPickClaude = pos >= 0 && !inUseRow && a.hasToken && !a.expired && !a.capped && !a.limitedUntil && !a.problem;
    const canReSignIn = canManage && (!a.connectors || a.owner === me);
    const needsReSignIn = a.expired || !a.hasToken || !!a.refreshRefused || !!a.expiringSoon;
    const reSignTip = a.refreshRefused || (a.expiringSoon ? tr('Sign-in expires soon') : a.problem ?? undefined);
    const reSignBtn = canReSignIn && needsReSignIn ? (
      <Button size="sm" variant="outline" className="pcard-warn pcard-signin" icon={<I.warn />} onClick={() => setAdding({ again: a })} tip={reSignTip}>
        {a.expiringSoon && !a.expired && a.hasToken && !a.refreshRefused ? tr('Sign-in expires soon') : tr('Sign in again')}
      </Button>
    ) : null;
    // Keep interactive buttons outside `<button className="pcard-pick">` whenever the card itself is clickable, and keep `a.problem` visible.
    const reSignInChildren = canPickClaude || !!a.problem;
    const claudeNote = !reSignInChildren && reSignBtn ? reSignBtn : a.problem ?? (a.mayUse && !a.usage && a.hasToken ? tr('not checked yet') : undefined);
    return (
      <ProviderCard
        key={a.id}
        off={!a.mayUse}
        current={inUseRow}
        onPick={canPickClaude ? () => useClaudeAccount(a) : undefined}
        leading={pos >= 0 ? rowLead(pos, onHandleDown) : undefined}
        logo={<Logo kind="claude" size={16} />}
        name={displayName}
        badges={st?.tone === 'now' ? <Badge tone="now">{st.text}</Badge> : undefined}
        sub={<SubLine state={st && st.tone !== 'now' ? [st] : undefined} parts={[a.plan, a.org, a.connectors && tr('claude.ai connectors'), a.cap && tr('Usage cap ({cap})', { cap: capText(a.cap) })]} />}
        note={claudeNote}
        noteBad={!!a.problem || (!reSignInChildren && !!reSignBtn)}
        bars={a.mayUse && !a.problem && a.usage ? <LimitBars checkedAt={a.usage.at} wins={claudeWins(a.usage)} noFiveHour={a.usage.noFiveHour} /> : undefined}
        trailing={pos >= 0 ? modeToggle(flatId, 'claude') : undefined}
        items={items}
      >
        {reSignInChildren && reSignBtn}
        {capFor === a.id && <CapForm a={a} onCancel={() => setCapFor(null)} onSave={(cap) => saveCap(a, cap)} />}
        {admin && sharing === a.id && <Sharing a={a} onClose={() => setSharing(null)} onSaved={() => load()} onError={setError} onChange={(c) => setAccounts((l) => l?.map((x) => (x.id === a.id ? { ...x, ...c } : x)) ?? l)} />}
      </ProviderCard>
    );
  };

  const signIn = (p: ProviderStatus) => p.kind === 'antigravity' ? googleLogin.start(p) : p.kind === 'codex' ? codexLogin.start(p) : onSignIn?.(p.signIn ? tr('{name}: sign in with {with}', { name: p.name, with: p.signIn }) : tr('{name}: sign in', { name: p.name }), () => api.providerLogin(p.id));

  const eligible = (g: ProviderAccountGrant) => g.owner === me || g.sharedWith.includes('*') || g.sharedWith.includes(me ?? '');
  const preferAccount = (p: ProviderStatus, grant: ProviderAccountGrant) => {
    const granted = p.accountGrants?.filter(eligible).map((g) => g.id) ?? [];
    const others = (p.accountOrder ?? []).filter((id) => id !== grant.id && granted.includes(id));
    api.providerAccountOrder(p.id, [grant.id, ...others]).then(loadProviders, fail);
  };
  /** Changes one status in the list: a provider, or one account inside its agent's `accounts`. */
  const patchStatus = (id: string, f: (st: ProviderStatus) => ProviderStatus) =>
    setProviders((list) => list.map((x) => (x.id === id ? f(x) : x.accounts?.some((a) => a.id === id) ? { ...x, accounts: x.accounts.map((a) => (a.id === id ? f(a) : a)) } : x)));
  // Shared server: one person's grant of an account first; the agent's order keeps the other accounts and grants.
  const preferGrant = (p: ProviderStatus, grant: ProviderAccountGrant) => {
    const ids = (p.accounts ?? []).map((a) => a.id);
    const known = [...ids, ...(p.accounts ?? []).flatMap((a) => (a.accountGrants ?? []).filter(eligible).map((g) => g.id))];
    api.providerAccountOrder(p.id, firstInOrder(p.accountOrder ?? [], ids, grant.id, known)).then(loadProviders, fail);
  };
  const removeAccountOf = (p: ProviderStatus, a: ProviderStatus) => {
    setProviders((l) => l.map((x) => (x.id === p.id && x.accounts ? { ...x, accounts: x.accounts.filter((y) => y.id !== a.id), accountIds: x.accountIds?.filter((id) => id !== a.id) } : x)));
    api.removeProvider(a.id).then(() => onSaved(tr('{name} removed.', { name: accountLabel(a) })), fail).finally(providersChanged);
  };
  /** Who may use an account (admin): one Sharing form per grant of it. */
  const grantForms = (a: ProviderStatus): ReactNode =>
    admin && sharing === a.id
      ? a.accountGrants?.map((g) => (
          <div className="team-grant" key={g.id}>
            {(a.accountGrants?.length ?? 0) > 1 && (
              <div className="team-grant-head">
                <span className="team-grant-label">
                  {g.email || personName(g.source)} · {g.owner === 'company' ? tr('Company') : personName(g.owner)}
                </span>
              </div>
            )}
            <Sharing a={{ ...g, id: a.id }} onClose={() => setSharing(null)} onSaved={loadProviders} onError={setError}
              onChange={(change) => patchStatus(a.id, (item) => ({ ...item, accountGrants: item.accountGrants?.map((grant) => grant.id === g.id ? { ...grant, ...change } : grant) }))}
              saveGrant={(change) => api.providerAccountSharing(a.id, g.id, change)} />
          </div>
        ))
      : null;
  const addAccountItem = (p: ProviderStatus): Item[] => (accountKinds.includes(p.kind) ? [{ label: tr('Add account'), run: () => setAddKind(p.kind) }] : []);

  /** Render one provider or multi-account row in the unified flat hybrid list. */
  const flatProviderRow = (
    p: ProviderStatus,
    a: ProviderStatus,
    isMulti: boolean,
    isFirstInParent: boolean,
    pos: number,
    onHandleDown: (e: PointerEvent<HTMLElement>) => void,
  ) => {
    const canSignIn = !!(onSignIn && a.loginCommand && signsIn(a));
    const editing = edit?.id === p.id;
    const groups = a.ready ? providerGroups(a.usage) : [];
    const limit = a.ready ? providerLimit(a) : null;
    const capped = a.ready ? capHit(a) : null;
    const inUseCard = rowInUse(inUseNow, { id: a.id }, use?.provider === a.id);
    const st = inUseCard && a.ready && !limit && !capped ? { text: tr('In use'), tone: 'now' as const } : capped ? { text: tr('At cap'), tone: 'warn' as const } : providerState(a, limit);
    // Subscription accounts (Codex, Antigravity) are identified strictly by email; never show legacy custom/numbered names.
    const isSubKind = a.kind === 'codex' || a.kind === 'antigravity';
    const displayName = isSubKind ? accountLabel(a) : a.name;
    const baseFallback = isSubKind ? p.kind : p.id;
    const showStatusBadge = a.ready && (inUseCard || !!limit || !!capped || st.tone !== 'ok');
    const items: Item[] = [
      ...(!order.auto && orderedFlat.length > 1
        ? [
            { label: tr('Move up'), icon: '↑', disabled: pos === 0, run: () => moveFlat(a.id, -1) },
            { label: tr('Move down'), icon: '↓', disabled: pos === orderedFlat.length - 1, run: () => moveFlat(a.id, 1) },
          ]
        : []),
      ...addAccountItem(p),
      ...(a.ready && !limit && !capped && !inUseCard ? [{ label: tr('Use for new chats'), run: () => useAgentAccount(p, a) }] : []),
      ...(admin && a.accountGrants?.length ? [{ label: tr('Sharing'), run: () => setSharing((id) => (id === a.id ? null : a.id)) }] : []),
      ...(a.email
        ? [{ label: tr('Account: {email}', { email: a.email }), run: () => (a.emailReported || a.sharedFrom ? void navigator.clipboard?.writeText(a.email!).then(() => onSaved(tr('Copied'))) : setEmailFor(a.id)) }]
        : !a.emailReported && !a.sharedFrom ? [{ label: tr('Account email'), run: () => setEmailFor(a.id) }] : []),
      ...((a.accountGrants?.length ?? 0) > 1
        ? (a.accountGrants ?? []).filter((g) => eligible(g) && p.accountOrder?.[0] !== g.id).map((g) => ({ label: tr('Use {name} first', { name: g.email || personName(g.source) }), run: () => (isMulti ? preferGrant(p, g) : preferAccount(p, g)) }))
        : []),
      ...(managesAccount(a) && a.ready && (limit || capped) ? [{ label: tr('Check again'), run: () => api.providerCheck(a.id).then(() => providersChanged(), fail) }] : []),
      ...(managesAccount(a) && isSubKind ? [{ label: a.cap && capText(a.cap) ? tr('Usage cap ({cap})', { cap: capText(a.cap) }) : tr('Usage cap'), run: () => setCapFor((s) => (s === a.id ? null : a.id)) }] : []),
      ...(p.key && p.kind !== 'claude' ? [{ label: tr('Key {name}', { name: p.key }), run: () => openSecret(`taskdesk/${p.key}`) }] : []),
      ...(canSignIn ? [{ label: a.ready ? tr('Sign in again') : a.signIn ? tr('Sign in with {with}', { with: a.signIn }) : tr('Sign in'), run: () => signIn(a) }] : []),
      ...(admin ? [{ label: tr('Edit'), run: () => setEdit({ id: p.id, baseUrl: p.baseUrl ?? '', key: p.key ?? '', keyless: !!p.keyless, models: [...p.models] }) }] : []),
      ...(p.key ? [{ label: p.ready ? tr('Replace key') : tr('Enter key'), run: () => (setKeyFor(p.id), setKeyValue('')) }] : []),
      ...(admin ? [{ label: tr('Remove'), danger: true, confirm: true, run: () => (isMulti ? removeAccountOf(p, a) : removeProvider(p)) }] : []),
    ];
    // Only while a form is open: an empty fragment still made the card draw its (padded) form area, a taller row.
    const agentForms = isFirstInParent && (keyFor === p.id || editing) ? (
      <>
        {keyFor === p.id && (
          <div className="mrow-form team-keyform">
            <Input
              className="plain"
              type="password"
              autoFocus
              value={keyValue}
              onChange={(e) => setKeyValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.preventDefault(), saveKey(p));
                if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), setKeyFor(null));
              }}
              placeholder={tr('Your {name} key', { name: p.name })}
              autoComplete="off"
              aria-label={tr('Your key for {name}', { name: p.name })}
            />
            <Button variant="ghost" size="sm" onClick={() => setKeyFor(null)}>
              {tr('Cancel')}
            </Button>
            <Button variant="primary" size="sm" disabled={!keyValue.trim() || busy} onClick={() => saveKey(p)}>
              {tr('Save')}
            </Button>
          </div>
        )}
        {editing && (
          <div className="mrow-form models-edit">
            {urlEditable(p) && (
              <Label htmlFor={`${uid}-url`}>
                {tr('Address')}
                <Input id={`${uid}-url`} value={edit.baseUrl} onChange={(e) => setEdit({ ...edit, baseUrl: e.target.value })} placeholder="https://…" spellCheck={false} />
              </Label>
            )}
            {p.kind === 'anthropic' && !edit.keyless && (
              <Label htmlFor={`${uid}-key`}>
                {tr('Key name')}
                <Input id={`${uid}-key`} value={edit.key} onChange={(e) => setEdit({ ...edit, key: e.target.value.toUpperCase() })} placeholder="MY_GATEWAY_KEY" /* i18n-ignore */ spellCheck={false} />
              </Label>
            )}
            {p.kind === 'anthropic' && (
              <span className="models-check">
                <Checkbox id={`${uid}-keyless`} checked={edit.keyless} onCheckedChange={(c) => setEdit({ ...edit, keyless: c === true })} />
                <Label htmlFor={`${uid}-keyless`}>{tr('No key (keyless server)')}</Label>
              </span>
            )}
            <ProviderModelsEditor
              id={`${uid}-models`}
              selected={edit.models}
              catalog={models.filter((m) => m.provider === p.id)}
              loading={providersLoading}
              onChange={(next) => setEdit({ ...edit, models: next })}
            />
            <div className="mrow-actions">
              <Button variant="ghost" size="sm" onClick={() => setEdit(null)}>
                {tr('Cancel')}
              </Button>
              <Button variant="primary" size="sm" disabled={busy} onClick={saveEdit}>
                {tr('Save')}
              </Button>
            </div>
          </div>
        )}
      </>
    ) : null;
    const checking = !a.ready && checkingIds.includes(a.id);
    const subParts = [
      a.plan || (!isSubKind && a.key ? tr('API key') : null),
      a.cap && capText(a.cap) ? tr('Usage cap ({cap})', { cap: capText(a.cap) }) : null,
    ];
    // Limited, at its cap: on the second line (SubLine); "In use" stays a badge next to the name.
    const rowStates = [
      ...(showStatusBadge && st.tone !== 'now' ? [st] : []),
      ...(groups.length > 1 ? groups.filter((g) => g.limited).map((g) => ({ text: `${g.group} · ${g.limitedUntil ? tr('Limited · {reset}', { reset: resetText(g.limitedUntil) }) : tr('Limited')}`, tone: 'bad' })) : []),
    ];
    const canPickProvider = a.ready && !limit && !capped && !inUseCard;
    const refusedBtn = a.ready && a.refreshRefused && canSignIn && !a.sharedFrom ? (
      <Button size="sm" variant="outline" className="pcard-warn pcard-signin" icon={<I.warn />} onClick={() => signIn(a)} tip={a.refreshRefused}>
        {tr('Sign in again')}
      </Button>
    ) : null;
    return (
      <ProviderCard
        key={a.id}
        current={inUseCard}
        onPick={canPickProvider ? () => useAgentAccount(p, a) : undefined}
        leading={rowLead(pos, onHandleDown)}
        logo={<Logo kind={logoKey(a)} size={16} />}
        name={displayName}
        badges={
          checking ? (
            <Badge><Shimmer>{tr('Checking…')}</Shimmer></Badge>
          ) : inUseCard ? (
            <Badge tone="now">{tr('In use')}</Badge>
          ) : undefined
        }
        sub={<SubLine state={checking ? undefined : rowStates} parts={subParts} />}
        note={
          checking ? (
            <Shimmer>{tr('Sign-in complete. Checking your connection…')}</Shimmer>
          ) : !a.ready ? (
            <NotReady status={a.status} onSignIn={canSignIn ? () => signIn(a) : undefined} />
          ) : !canPickProvider && refusedBtn ? (
            refusedBtn
          ) : undefined
        }
        noteBad={(!a.ready || (!canPickProvider && !!refusedBtn)) && !checking}
        bars={a.ready ? <LimitBars checkedAt={a.checkedAt} wins={providerWins(a.usage)} /> : undefined}
        trailing={modeToggle(a.id, baseFallback)}
        items={items}
      >
        {canPickProvider && refusedBtn}
        {capFor === a.id && <CapForm a={a} onCancel={() => setCapFor(null)} onSave={(cap) => saveProviderCap(a, cap)} />}
        {grantForms(a)}
        {emailFor === a.id && <ProviderEmailForm provider={a} onClose={() => setEmailFor(null)} onSaved={providersChanged} />}
        {agentForms}
      </ProviderCard>
    );
  };

  return (
    <Surface ref={surfaceRef} onClose={onClose} className="acct-dialog models-page pcards-page">
      {/* The head like T3 Code's provider settings: title and what the page does on the left, Refresh and the one
          primary action, Add provider (A), on the right; it wraps under the text on a narrow window. */}
      <SetTitle title={tr('AI providers')}>
        <span className="pcards-head-acts">
          <Button variant="ghost" size="sm" busy={loading || providersLoading} icon={<I.refresh />} onClick={() => load(true)} tip={tr('Check the usage again · R')}>
            {tr('Refresh')}
          </Button>
          <Button variant="primary" size="sm" icon={<I.plus />} kbd="A" onClick={() => setAddKind('any')} tip={tr('Add an AI provider or agent · A')}>
            {tr('Add provider')}
          </Button>
        </span>
      </SetTitle>

      <div className="mtop">
        <div className="mtop-line">
          <TopLabel label={tr('Preferred AI model')} info={tr('The model new chats start on. Automatic picks one for each chat by how hard it looks. A model you pick in a chat wins there.')} />
          <span className="mtop-ctl">
            {!metaLoaded && !current ? (
              <Skeleton shape="block" className="mtop-skel-ctl" />
            ) : (
              <Popover open={picker} onOpenChange={setPicker}>
                <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" className="models-select" tip={tr('Change the preferred model · M')}>
                  {current && (() => {
                    const prov = providers.find((p) => p.id === current.provider);
                    const kind = prov ? logoKey(prov) : cached.providerKind(current.provider);
                    return kind ? <Logo kind={kind} size={14} /> : null;
                  })()}
                  {current ? (models.length || providers.length ? modelName(models, providers, current) : cached.label(current)) : tr('Model')} <span className="muted"><I.chevronDown /></span>
                </Button>
                </PopoverTrigger>
                <PopoverContent className="mpicker" collisionPadding={8}>
                  <ModelPicker className="pick" auto loading={providersLoading} models={models} providers={providers.filter((p) => p.ready || p.id === 'claude')} current={current ?? AUTO_PICK} onClose={() => setPicker(false)} onPick={pickDefault} />
                </PopoverContent>
              </Popover>
            )}
          </span>
        </div>
        {isAutoPick(current) && (
          <div className="mtop-line">
            <TopLabel label={tr('Automatic choice prefers')} info={tr('How often Automatic takes the strong model. Economy saves usage, Quality runs every chat on the strong model.')} />
            <span className="mtop-ctl">
              {!metaLoaded ? (
                <Skeleton shape="block" className="mtop-skel-seg" />
              ) : (
                <Segmented as="span" label={tr('Automatic choice prefers')} value={mode} onChange={pickMode} options={(Object.keys(ROUTE_MODE_INFO) as RouteMode[]).map((m) => ({ value: m, label: tr(ROUTE_MODE_INFO[m].label), tip: tr(ROUTE_MODE_INFO[m].tip) }))} />
              )}
            </span>
          </div>
        )}
      </div>

      {error && <Notice tone="danger" inline>{error}</Notice>}

      {subsPending && !orderedFlat.length && !error && (
        <div className="mlist" role="status" aria-busy="true" aria-label={tr('Loading')}>
          <div className="mcards">
            <ProviderCardSkeleton count={Math.max(3, otherStubs.length + 1)} />
          </div>
        </div>
      )}
      {(orderedFlat.length > 0 || notShared.length > 0) && (metaLoaded || accounts !== null || providers.length > 0) && (
        <div className="mlist">
          {orderedFlat.length > 0 && (
            <div className="pcards mflat-section">
              <div className="mflat-head">
                <TopLabel
                  label={tr('Priority of usage')}
                  info={order.auto ? tr('Subscriptions and API keys are equals. Automatic walks down this list, and when one runs out the next one that switches automatically takes over: the one with the most usage left (your order breaks ties). It stops at one that asks first; after you approve it, it goes on in this order.') : tr('Subscriptions and API keys are equals. Automatic walks down this list, and when one runs out the next one that switches automatically takes over. It stops at one that asks first; after you approve it, it goes on in this order. Subscriptions switch automatically by default, API keys ask first.')}
                />
                {(ordered || showOrderSkeleton) && (
                  showOrderSkeleton ? (
                    <Skeleton shape="block" className="mtop-skel-order" />
                  ) : (
                    <span className="mflat-head-ctl td-enter">
                      <OrderChoice value={order.fb.by} onChange={order.pick} />
                    </span>
                  )
                )}
              </div>
              <div className="mcards td-enter">
                <FlatProviderList
                  ids={flatIds}
                  auto={order.auto}
                  label={tr('Your providers')}
                  onOrder={saveFlatOrder}
                  pending={pendingRows}
                  pendingLabel={tr('Loading…')}
                  renderPending={(i) => <FlatRowSkeleton i={i} />}
                  renderRow={({ id, index, onHandleDown }) => {
                    const item = flatById.get(id);
                    if (!item) return null;
                    return item.rowKind === 'claude'
                      ? accountRow(item.account, index, onHandleDown)
                      : flatProviderRow(item.parent, item.account, item.isMulti, item.isFirstInParent, index, onHandleDown);
                  }}
                />
              </div>
            </div>
          )}
          {notShared.length > 0 && (
            <div className="pcards">
              <div className="mflat-subhead">{tr('Not shared with you')}</div>
              <div className="mcards td-enter">
                {notShared.map((a) => accountRow(a, -1))}
              </div>
            </div>
          )}
        </div>
      )}
      {!subsPending && accounts && metaLoaded && !orderedFlat.length && !notShared.length && (
        <div className="pcard pcard-empty">
          <span className="acct-note">{tr(NO_PROVIDER)}</span>
          <Button variant="primary" size="sm" icon={<I.plus />} kbd="A" onClick={() => setAddKind('any')}>
            {tr('Add provider')}
          </Button>
        </div>
      )}
      {adding && (
        <AddAccount
          dialog
          again={adding.again}
          upgrade={adding.upgrade}
          onCancel={() => setAdding(null)}
          onDone={(m) => {
            const wasFirst = !adding.again && !adding.upgrade && accounts !== null && !accounts.some((a) => a.mayUse);
            setAdding(null);
            onSaved(m);
            load();
            maybeOfferImport(wasFirst);
          }}
        />
      )}


      {/* The wizard opens as its own dialog over the page, also inside Settings (not at the page's end). */}
      {googleLogin.dialog}
      {codexLogin.dialog}
      {offerImport && (
        <Embedded.Provider value={false}>
          <Dialog ref={importDialogRef} className="acct-dialog" onClose={() => setOfferImport(null)}>
            <h2>{tr('Bring in chats')}</h2>
            <ImportSessions
              initialSources={offerImport}
              bindKeys={(fn) => (importKeyRef.current = fn)}
            />
            <div className="dialog-bar">
              <Button variant="ghost" size="sm" onClick={() => setOfferImport(null)}>
                {tr('Close')}
              </Button>
            </div>
          </Dialog>
        </Embedded.Provider>
      )}
      {addKind && (
        <Embedded.Provider value={false}>
          <ProviderWizard
            initialKind={addKind === 'any' ? undefined : addKind}
            existing={providers.flatMap((p) => p.accounts ?? [p])}
            onClose={(result) => {
              const connectedClaude = !!(result?.connected && result.provider?.kind === 'claude');
              const wasFirstClaude = connectedClaude && accounts !== null && !accounts.some((a) => a.mayUse);
              setAddKind(null);
              if (result?.provider) {
                const updated = result.provider;
                if (result.connected) onSaved(result.message ?? tr('{name} connected.', { name: updated.email ?? updated.name }));
                setProviders((l) => mergeProvider(l, updated));
                if (result.checking && !updated.ready) {
                  setCheckingIds((ids) => (ids.includes(updated.id) ? ids : [...ids, updated.id]));
                }
              }
              if (connectedClaude) {
                load();
                void refreshModels();
              } else providersChanged();
              maybeOfferImport(wasFirstClaude);
            }}
          />
        </Embedded.Provider>
      )}

      <div className="dialog-bar">
        <span className="composer-hint">
          <span className="hint-item"><Kbd>A</Kbd> {tr('add')}</span>
          <span className="hint-item"><Kbd>N</Kbd> {tr('add account')}</span>
          <span className="hint-item"><Kbd>M</Kbd> {tr('default')}</span>
          <span className="hint-item"><Kbd>O</Kbd> {tr('next subscription')}</span>
          <span className="hint-item"><Kbd>J</Kbd><Kbd>K</Kbd> {tr('provider')}</span>
        </span>
        <span className="mrow-fill" />
        <CloseButton onClose={onClose} />
      </div>
    </Surface>
  );
}
