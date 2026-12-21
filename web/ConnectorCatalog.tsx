// The connector catalog on the Connectors page (docs/connectors-catalog.md, "The Connectors page"): a search over the
// whole catalog (/), one filter row (category chips, Source and Sign-in menus, with their counts), the
// results grouped (popular or the search's results, then the official MCP Registry's), a detail sheet per entry (where
// it comes from and "No guarantee", the same for every source) and one connect form built from the entry's manifest
// (keys, values, account, an OAuth app's id and secret, the level), with "Do it for me" (the server's brief, GET
// /api/connectors/prompt) beside Connect. Data: GET /api/connectors/catalog; Connect: POST /api/connectors/connect.
// The page (Logins.tsx on a shared server, Connectors.tsx on a computer for one person) follows a sign-in and keeps
// the notes under the rows. Pure rules: web/connectorBrowse.ts. Nothing here names a service.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { api, ApiError, type ConnectAnswer } from "./api.ts";
import { takeCatalogPage, useCatalogPage } from "./catalogstore.ts";
import {
  NO_FILTERS,
  appendPage,
  accountName,
  briefOf,
  catalogUrl,
  categoryLabel,
  connectBody,
  emptyForm,
  entryOfPlan,
  facetRows,
  filtersOn,
  formOf,
  groupResults,
  NO_GUARANTEE,
  isAddress,
  kindInfo,
  kindQuery,
  missingOf,
  oneClick,
  sourceInfo,
  starsText,
  startLevel,
  toggleFilter,
  whereItRuns,
  type BriefEntry,
  type CatalogAnswer,
  type CatalogItem,
  type Filters,
  type FormValues,
  type Missing,
} from "./connectorBrowse.ts";
import { I } from "./icons.tsx";
import { Badge, Button, Chip, Count, Dialog, Notice, SearchEmpty, SearchField, Segmented, Shimmer, Skeleton, SkeletonRows } from "./ui.tsx";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";
import { Embedded } from "./surface.tsx";
import { Input } from "./components/ui/input.tsx";
import { Label } from "./components/ui/label.tsx";
import { openPasswords } from "./secretlink.tsx";
import { uiLocale, useT } from "./i18n.ts";
import { isServerMode } from "./mode.ts";

/** How a Connect went, right under its row (a line far above a long list looked like nothing happened). */
export type RowNote = { entry: string; ok: boolean; text: string; agent?: () => void; command?: string };

/** An entry's icon on a white tile (dark marks stay visible in the dark theme); its first letter on grey without one. */
function Logo({ src, title, big = false }: { src: string | null; title: string; big?: boolean }) {
  const [broken, setBroken] = useState(false);
  const letter = title.replace(/^[^A-Za-z0-9]*/, "").charAt(0).toUpperCase() || "?";
  if (!src || broken)
    return (
      <span className={`cc-logo plain ${big ? "big" : ""}`} aria-hidden="true">
        {letter}
      </span>
    );
  return (
    <span className={`cc-logo img ${big ? "big" : ""}`} aria-hidden="true">
      <img src={src} alt="" loading="lazy" draggable={false} onError={() => setBroken(true)} />
    </span>
  );
}

/** The logo of a connected connector by its name (the catalog's icon of its service, catalogstore.ts); a connector
 *  the catalog does not know gets its first letter on grey. */
export function ConnectorLogo({ name, title }: { name: string; title?: string }) {
  const look = useCatalogPage().looks.get(name);
  return <Logo src={look?.icon ?? null} title={look?.title ?? title ?? name} />;
}

/** The icon of each category's chip (the same as the list had before; a category without one shows its name only). */
const CATEGORY_ICON: Record<string, string> = { work: "message", tasks: "check", code: "code", cloud: "server", sales: "people", money: "tag", data: "gauge", design: "pencil", web: "globe", auto: "repeat" };
const LEVELS: { value: FormValues["level"]; label: string; tip: string }[] = [
  { value: "free", label: "Fills at once", tip: "Your agents use it without asking you" }, // i18n-ignore
  { value: "approval", label: "Asks you", tip: "Each chat asks you first, on your phone (face or fingerprint)" }, // i18n-ignore
  { value: "never", label: "Never for agents", tip: "Turned off for agents: no chat gets it" }, // i18n-ignore
];

/** Wide enough for the filters as a column beside the results (the local browser is often 400 to 700 px wide). */
function useWide(ref: RefObject<HTMLDivElement | null>, min = 720): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setWide(e.contentRect.width >= min));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, min]);
  return wide;
}

/** One list of the catalog (its first page, then more with `next`); `urlFor` null: not read. Reads again when the
 *  address or `version` changes, and every 5 s while the server still indexes the registry. */
function useCatalogList(urlFor: ((cursor?: string | null) => string) | null, version: number, onAnswer: (a: CatalogAnswer) => void) {
  const [page, setPage] = useState<CatalogAnswer | null>(null);
  const [entries, setEntries] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const url = urlFor ? urlFor() : null;
  const take = useRef(onAnswer);
  take.current = onAnswer;
  useEffect(() => {
    const n = ++seq.current;
    if (!url) {
      setPage(null);
      setEntries([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    let poll: ReturnType<typeof setTimeout> | undefined;
    const read = () =>
      api
        .connectorCatalog(url)
        .then((a) => {
          if (n !== seq.current) return;
          setPage(a);
          setEntries(a.entries);
          take.current(a);
          // The registry's first fetch runs on the server: read again until it is there.
          if (a.indexing) poll = setTimeout(read, 5000);
        })
        .catch((e) => n === seq.current && setError((e as Error).message))
        .finally(() => n === seq.current && setLoading(false));
    void read();
    return () => clearTimeout(poll);
  }, [url, version]);
  const loadMore = () => {
    if (!page?.next || more || !urlFor) return;
    const n = seq.current;
    setMore(true);
    api
      .connectorCatalog(urlFor(page.next))
      .then((a) => {
        if (n !== seq.current) return;
        setPage((p) => (p ? { ...p, next: a.next } : a));
        setEntries((l) => appendPage(l, a.entries));
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setMore(false));
  };
  return { page, entries, loading, more, error, loadMore };
}

export function ConnectorCatalog({
  approval,
  version,
  searchRef,
  note,
  onNote,
  onAgent,
  onSignin,
  onConnected,
  openPopup,
}: {
  /** "Asks you" can be picked (a shared server: the approval goes to the person's phone). */
  approval: boolean;
  /** Changes when the person's connectors changed: the catalog reads again (its "connected"). */
  version: number;
  searchRef?: RefObject<HTMLInputElement | null>;
  note: RowNote | null;
  onNote: (n: RowNote | null) => void;
  /** "Do it for me": a Dreamshift chat connects it (the agent brief). */
  onAgent?: (e: BriefEntry, failed?: string) => void;
  /** Connect added it and it signs in now: the page opens the link, starts the device sign-in or shows the command. */
  onSignin: (name: string, a: ConnectAnswer, popup: Window | null, entry: { id: string; title: string }) => void | Promise<void>;
  /** Connect added it (signed in or not): the page reads its connectors again. */
  onConnected: (name: string) => void;
  /** A small window for a sign-in, opened right at the click (browsers block one opened later); null when there is none. */
  openPopup?: () => Window | null;
}) {
  const tr = useT();
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [busy, setBusy] = useState<string | null>(null);
  const [sheet, setSheet] = useState<{ e: CatalogItem; form: boolean; missing?: Missing; error?: string; devices?: boolean } | null>(null);
  const [paste, setPaste] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const wide = useWide(box, 600);
  const fmt = (n: number) => n.toLocaleString(uiLocale());

  // The search waits for a short pause in typing; filters and a changed connector list read at once.
  useEffect(() => {
    const t = setTimeout(() => setQuery(q), q ? 200 : 0);
    return () => clearTimeout(t);
  }, [q]);
  // One list: the server mixes every source by popularity; the official MCP Registry's entries come only with a search
  // (or when that source is picked), after the others.
  // The plain first page is also the connected rows' titles and icons, Settings search's and ⌘K's (catalogstore.ts).
  const plain = !query.trim() && !filtersOn(filters);
  const list = useCatalogList((c) => catalogUrl(query, kindQuery(filters), c), version, (a) => plain && takeCatalogPage(a.entries));
  const page = list.page;
  const facets = page?.facets ?? null;
  const loading = list.loading;
  const error = list.error;

  const agent = (e: CatalogItem, failed?: string) => (onAgent ? () => (onNote(null), setSheet(null), onAgent(briefOf(e), failed)) : undefined);

  /** Connect: the form's values (or none, one click); a missing value opens the form with it marked. */
  const connect = (e: CatalogItem, values: FormValues) => {
    onNote(null);
    // The sign-in window opens right at the click, for every kind that signs in; it closes when none is needed.
    const signs = ["oauth", "cimd", "oauth-app", "account"].includes(e.auth.kind) || e.source === "url";
    const popup = signs && openPopup ? openPopup() : null;
    setBusy(e.id);
    setSheet((s) => (s && s.e.id === e.id ? { ...s, missing: undefined, error: undefined, devices: false } : s));
    api
      .connectConnector(connectBody(e, values))
      .then(async (a) => {
        setSheet(null);
        setPaste(null);
        onConnected(a.name);
        if (a.next === "done") {
          popup?.close();
          return onNote({ entry: e.id, ok: true, text: tr("{name} is connected. Your chats get it from their next turn.", { name: e.title }) });
        }
        if (a.error) {
          popup?.close();
          return onNote({ entry: e.id, ok: false, text: tr("{name} was added, but its sign-in did not start: {why}", { name: e.title, why: a.error }), agent: agent(e, a.error) });
        }
        await onSignin(a.name, a, popup, { id: e.id, title: e.title });
      })
      .catch((err) => {
        popup?.close();
        const data = err instanceof ApiError ? err.data : {};
        const missing = err instanceof ApiError && err.status === 400 ? missingOf(data) : null;
        if (missing) {
          // A pasted address: its form comes from what Connect's plan named.
          const planned = e.source === "url" && !e.auth.keys.length && !e.vars.length ? { ...entryOfPlan(e.id, data), title: e.title } : e;
          // Connected already (a pasted address, or a catalog list read before): its form asks for the name.
          const entry = missing.account.length ? { ...planned, accounts: true, connected: missing.account } : planned;
          return setSheet({ e: entry, form: true, missing });
        }
        const text = (err as Error).message || tr("It did not connect.");
        if (data.devices === true) return setSheet((s) => ({ e, form: true, ...(s?.e.id === e.id ? s : {}), error: text, devices: true }));
        if (sheet?.e.id === e.id) return setSheet((s) => (s ? { ...s, error: text } : s));
        onNote({ entry: e.id, ok: false, text, agent: agent(e, text) });
      })
      .finally(() => setBusy(null));
  };
  const quick = (e: CatalogItem) => (oneClick(e) ? connect(e, emptyForm(e, "free")) : setSheet({ e, form: true }));
  const addAddress = () => {
    const v = (paste ?? "").trim();
    if (!isAddress(v)) return;
    connect(entryOfPlan(v, null), emptyForm(entryOfPlan(v, null), startLevel({ source: "url" }, approval)));
  };

  const setF = (dim: keyof Filters, value: string) => setFilters((f) => toggleFilter(f, dim, value));
  // Categories: one at a time, like the groups of a list ("All" shows every one).
  const setCategory = (id: string | null) => setFilters((f) => ({ ...f, category: id && !f.category.includes(id) ? [id] : [] }));
  const categories = facetRows("category", facets, filters.category);
  const allCount = categories.reduce((n, r) => n + r.n, 0);

  /** Source and Sign-in: a chip that opens a menu of its values with their counts (several may be picked). */
  const filterMenu = (dim: "source" | "kind", title: string) => {
    const rows = facetRows(dim, facets, filters[dim]);
    if (!rows.length) return null;
    const label = (id: string, l: string) => (dim === "kind" ? tr(kindInfo(id).label) : tr(l));
    const picked = filters[dim];
    const one = picked.length === 1 ? rows.find((r) => r.id === picked[0]) : null;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Chip className={`cc-fmenu ${picked.length ? "on" : ""}`} aria-label={title}>
            <span>{one ? label(one.id, one.label) : title}</span>
            {picked.length > 1 && <Count>{picked.length}</Count>}
            <I.chevronDown />
          </Chip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="cc-fmenu-list" aria-label={title}>
          {rows.map((r) => (
            <DropdownMenuCheckboxItem key={r.id} checked={picked.includes(r.id)} onSelect={(ev) => ev.preventDefault()} onCheckedChange={() => setF(dim, r.id)}>
              <span className="cc-fname">{label(r.id, r.label)}</span>
              <Count>{fmt(r.n)}</Count>
            </DropdownMenuCheckboxItem>
          ))}
          {picked.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setFilters((f) => ({ ...f, [dim]: [] }))}>{tr("Clear")}</DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  const row = (e: CatalogItem) => {
    const on = e.connected.length > 0 && !e.accounts;
    return (
      <div className="mrow cc-row" key={e.id}>
        <div className="mrow-main">
          <Button variant="ghost" className="cc-open" onClick={() => setSheet({ e, form: false })} tip={tr("Details")}>
            <Logo src={e.icon} title={e.title} />
            <span className="cc-text">
              <b>{e.title}</b>
              {e.about && <span className="cc-sub">{e.about}</span>}
            </span>
          </Button>
          {typeof e.stars === "number" && <Stars n={e.stars} />}
          {on ? (
            <span className="cc-on" data-tip={e.connected.join(", ")}>
              <Badge tone="ok" size="sm">{tr("Connected")}</Badge>
            </span>
          ) : (
            <Button busy={busy === e.id} variant="outline" size="sm" className="cc-connect" disabled={!!busy} onClick={() => quick(e)} tip={e.connected.length ? tr("Connect another account") : undefined}>
              {busy === e.id ? tr("Connecting…") : e.connected.length ? tr("Add account") : tr("Connect")}
            </Button>
          )}
        </div>
        {note?.entry === e.id && <RowNoteLine note={note} />}
      </div>
    );
  };

  const groups = groupResults(list.entries, !!query);
  const first = loading && !page;
  const searchable = facets ? Object.values(facets.source).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="cc cc-list" ref={box}>
      <div className="cc-head">
        <div className="mgroup-head">{tr("Connect a service")}</div>
        <Button variant="ghost" size="sm" onClick={() => setPaste((p) => (p === null ? "" : null))} aria-expanded={paste !== null} tip={tr("An MCP server's https address, or a connector manifest's")}>
          <I.link /> {tr("Paste an address or a manifest")}
        </Button>
      </div>
      {paste !== null && (
        <div className="cc-paste td-enter">
          <Input
            autoFocus
            value={paste}
            onChange={(ev) => setPaste(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === "Enter") (ev.preventDefault(), addAddress());
              if (ev.key === "Escape") (ev.preventDefault(), ev.stopPropagation(), setPaste(null));
            }}
            placeholder="https://mcp.example.com/mcp"
            spellCheck={false}
            aria-label={tr("Paste an address or a manifest")}
          />
          <Button variant="primary" busy={!!busy && busy === (paste ?? "").trim()} disabled={!isAddress(paste) || !!busy} onClick={addAddress} kbd="↵">
            {tr("Add")}
          </Button>
          {note && note.entry === (paste ?? "").trim() && <RowNoteLine note={note} />}
        </div>
      )}
      <SearchField
        size="sm"
        className="cc-search"
        ref={searchRef}
        value={q}
        onChange={setQ}
        placeholder={searchable ? tr("Search {n} connectors", { n: fmt(searchable) }) : tr("Search connectors")}
        label={tr("Search connectors")}
        shortcut="/"
      />
      {page?.indexing && (
        <Notice inline tone="neutral">
          {tr("The MCP Registry is still loading on this server: the list grows by itself.")}
        </Notice>
      )}
      {page?.warning && <Notice inline tone="warn">{page.warning}</Notice>}
      {error && <Notice inline tone="danger">{error}</Notice>}
      {/* One row: the categories as chips with counts, then Source and Sign-in as menus. Wraps when wide, scrolls
          sideways when narrow. */}
      <div className={`cc-filters ${wide ? "wide" : "narrow"}`} role="toolbar" aria-label={tr("Filters")}>
        {first ? (
          <Skeleton className="cc-filters-sk" />
        ) : (
          <>
            <span className="cc-fcats">
            <Chip className="cc-fchip" on={!filters.category.length} onClick={() => setCategory(null)}>
              <span>{tr("All")}</span>
              <Count>{fmt(allCount)}</Count>
            </Chip>
            {categories.map((r) => {
              const Ico = CATEGORY_ICON[r.id] ? (I[CATEGORY_ICON[r.id] as keyof typeof I] as () => ReactNode) : null;
              return (
                <Chip key={r.id} className="cc-fchip" on={filters.category.includes(r.id)} onClick={() => setCategory(r.id)}>
                  {Ico && <Ico />}
                  <span>{tr(categoryLabel(r.id))}</span>
                  <Count>{fmt(r.n)}</Count>
                </Chip>
              );
            })}
            </span>
            <span className="cc-fmenus">
              {filterMenu("source", tr("Source"))}
              {filterMenu("kind", tr("Sign-in"))}
            </span>
          </>
        )}
      </div>
      <div className="cc-results">
        {first && (
          <div className="mgroup">
            <SkeletonRows variant="settings" rows={5} label={tr("Loading…")} leading="icon" trailing="button" />
          </div>
        )}
        {!first && loading && <Shimmer className="cc-loading">{tr("Loading…")}</Shimmer>}
        {groups.map((g) => (
          <div className={`mgroup cc-group-${g.id}`} key={g.id} aria-label={tr(g.title)}>
            <div className="cc-group">{tr(g.title)}</div>
            {g.entries.map(row)}
          </div>
        ))}
        {!loading && list.page && !list.entries.length && (query ? <SearchEmpty query={query} things={tr("connectors")} onClear={() => setQ("")} /> : <div className="mrow muted">{tr("No connector matches these filters.")}</div>)}
        {list.page?.next && (
          <div className="cc-more">
            <Button size="sm" busy={list.more} onClick={list.loadMore}>
              {tr("Show {n} more", { n: fmt(list.page.total - list.entries.length) })}
            </Button>
          </div>
        )}
      </div>
      {sheet && (
        <CatalogSheet
          key={sheet.e.id}
          e={sheet.e}
          form={sheet.form}
          missing={sheet.missing}
          error={sheet.error}
          devices={sheet.devices}
          approval={approval}
          busy={busy === sheet.e.id}
          onForm={() => setSheet((s) => (s ? { ...s, form: true } : s))}
          onClose={() => setSheet(null)}
          onConnect={(v) => connect(sheet.e, v)}
          onAgent={agent(sheet.e)}
        />
      )}
    </div>
  );
}

/** An entry's GitHub stars, small and neutral. */
function Stars({ n }: { n: number }) {
  const tr = useT();
  return (
    <span className="cc-stars" data-tip={tr("{n} stars on GitHub", { n: n.toLocaleString(uiLocale()) })}>
      <I.star /> {starsText(n, uiLocale())}
    </span>
  );
}

/** Where the entry comes from, and the same "No guarantee" line for every source (sheet and connect form). */
function SourceNote({ note }: { note: string }) {
  const tr = useT();
  return (
    <Notice inline tone="neutral" className="cc-source-note">
      {note && <span>{tr(note)}</span>}
      <span>{tr(NO_GUARANTEE)}</span>
    </Notice>
  );
}

function RowNoteLine({ note }: { note: RowNote }) {
  const tr = useT();
  return (
    <div className={`cc-note ${note.ok ? "ok" : "bad"}`} role="status">
      <span>{note.text}</span>
      {note.command && <code className="cc-cmd">{note.command}</code>}
      {note.command && (
        <Button size="sm" onClick={() => void navigator.clipboard?.writeText(note.command ?? "").catch(() => {})}>
          {tr("Copy")}
        </Button>
      )}
      {note.agent && (
        <Button size="sm" onClick={note.agent} tip={tr("A Dreamshift chat connects it for you")}>
          {tr("Do it for me")}
        </Button>
      )}
    </div>
  );
}

/** A name from a manifest made readable ("REGION_ID" → "Region id"); the raw name stays out of sight. */
const readable = (name: string) => {
  const s = name.replace(/[_-]+/g, " ").trim().toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};
/** A key field's label: its own, else "API key" when it is the only one, else its name made readable. */
const keyLabel = (k: { name: string; label?: string }, count: number, tr: (s: string) => string) => k.label || (count === 1 ? tr("API key") : readable(k.name));

/** One entry: what it is and where it comes from, and its connect form (built from its manifest only). */
function CatalogSheet({
  e,
  form,
  missing,
  error,
  devices,
  approval,
  busy,
  onForm,
  onClose,
  onConnect,
  onAgent,
}: {
  e: CatalogItem;
  form: boolean;
  missing?: Missing;
  error?: string;
  devices?: boolean;
  approval: boolean;
  busy: boolean;
  onForm: () => void;
  onClose: () => void;
  onConnect: (v: FormValues) => void;
  onAgent?: () => void;
}) {
  const tr = useT();
  const spec = formOf(e);
  const [v, setV] = useState<FormValues>(() => emptyForm(e, startLevel(e, approval)));
  const [redirect, setRedirect] = useState<string | null>(null);
  const where = whereItRuns(e);
  const publisher = [e.publisher?.name, e.publisher?.domain].filter(Boolean).join(" · ");
  const src = sourceInfo(e);
  const kind = kindInfo(e.auth.kind);
  // An OAuth app of the person's own names where the sign-in comes back to: the same address the sign-in uses.
  useEffect(() => {
    if (!form || !spec.clientApp) return;
    if (!approval) return setRedirect("http://localhost:53682/callback");
    api
      .loginRedirect(e.name)
      .then((r) => setRedirect(r.redirect))
      .catch(() => setRedirect(""));
  }, [form, spec.clientApp, approval, e.name]);
  const miss = (name: string) => !!missing && (missing.keys.includes(name) || missing.vars.includes(name));
  // Another account of a connected service needs its own name (the server refuses one over a connector that works).
  const [noName, setNoName] = useState(false);
  const submit = () => {
    if (busy) return;
    if (spec.account && !accountName(v.account)) return setNoName(true);
    onConnect(v);
  };
  const enter = (ev: KeyboardEvent) => ev.key === "Enter" && (ev.preventDefault(), submit());
  const field = (id: string, label: string, input: ReactNode, help?: ReactNode, bad?: boolean) => (
    <div className={`cc-field ${bad ? "bad" : ""}`} key={id}>
      <Label htmlFor={id}>{label}</Label>
      {input}
      {help && <span className="cc-help">{help}</span>}
    </div>
  );
  const fid = (s: string) => `cc-${e.name}-${s}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const firstField = spec.keys.length || spec.vars.length || spec.account || spec.email || spec.clientApp;

  return (
    <Embedded.Provider value={false}>
      <Dialog
        className="acct-dialog cc-sheet"
        onClose={onClose}
        aria-label={e.title}
        onKeyDown={(ev) => {
          if (ev.key === "Escape") (ev.preventDefault(), ev.stopPropagation(), onClose());
        }}
      >
        <div className="cc-sheet-head">
          <Logo src={e.icon} title={e.title} big />
          <div className="cc-sheet-title">
            <h2>{e.title}</h2>
            {publisher && <span className="cc-sub">{publisher}</span>}
          </div>
        </div>
        {e.about && <p className="cc-about">{e.about}</p>}
        {/* One idea per row; the publisher is already under the title. */}
        <dl className="cc-kv">
          {!publisher && (
            <>
              <dt>{tr("Publisher")}</dt>
              <dd>{tr("Not stated")}</dd>
            </>
          )}
          <dt>{tr("Source")}</dt>
          <dd>{tr(src.label)}</dd>
          {where && (
            <>
              <dt>{tr("Runs")}</dt>
              <dd>{where.remote ? tr("On {host}", { host: where.text }) : tr(isServerMode() ? "On this server: {what}" : "On this computer: {what}", { what: where.text })}</dd>
            </>
          )}
          <dt>{tr("Sign-in")}</dt>
          <dd>{tr(kind.about)}</dd>
          {typeof e.stars === "number" && (
            <>
              <dt>{tr("Stars")}</dt>
              <dd>{tr("{n} on GitHub", { n: starsText(e.stars, uiLocale()) })}</dd>
            </>
          )}
          <dt>{tr("Category")}</dt>
          <dd>{tr(categoryLabel(e.category))}</dd>
        </dl>
        {form && (
          <div className="cc-form td-enter" aria-label={tr("Connect {name}", { name: e.title })}>
            {spec.account &&
              field(
                fid("account"),
                tr("Account name"),
                <Input id={fid("account")} value={v.account} autoFocus={!!firstField} onChange={(ev) => (setNoName(false), setV({ ...v, account: ev.target.value }))} onKeyDown={enter} placeholder="work" spellCheck={false} autoComplete="off" aria-required aria-invalid={noName} />,
                tr("Connected already as {names}. Give this account a short name of its own, like work or a client's name.", { names: e.connected.join(", ") }),
                noName,
              )}
            {spec.email &&
              field(
                fid("email"),
                tr("Account address"),
                <Input id={fid("email")} type="email" value={v.email} autoFocus={!spec.account} onChange={(ev) => setV({ ...v, email: ev.target.value })} onKeyDown={enter} placeholder="name@example.com" autoComplete="off" />, // i18n-ignore
              )}
            {spec.clientApp && (
              <>
                {field(
                  fid("redirect"),
                  tr("Redirect address for your OAuth app"),
                  redirect === null ? (
                    <Skeleton className="sk-val" />
                  ) : redirect ? (
                    <span className="cc-copyrow">
                      <code className="cc-cmd">{redirect}</code>
                      <Button size="sm" onClick={() => void navigator.clipboard?.writeText(redirect).catch(() => {})}>
                        {tr("Copy")}
                      </Button>
                    </span>
                  ) : (
                    <span className="cc-help">{tr("Shown once the connector is added; Do it for me sets the app up for you.")}</span>
                  ),
                  tr("Make an OAuth app at the service with this redirect address, then paste its client id and secret."),
                )}
                {field(
                  fid("client-id"),
                  tr("Client id"),
                  <Input id={fid("client-id")} value={v.clientId} autoFocus={!spec.account && !spec.email} onChange={(ev) => setV({ ...v, clientId: ev.target.value })} onKeyDown={enter} spellCheck={false} autoComplete="off" />,
                  undefined,
                  !!missing?.clientId,
                )}
                {field(
                  fid("client-secret"),
                  tr("Client secret"),
                  <Input id={fid("client-secret")} type="password" value={v.clientSecret} onChange={(ev) => setV({ ...v, clientSecret: ev.target.value })} onKeyDown={enter} autoComplete="off" />,
                  tr("Leave it empty when the app has none. It goes into your key store and never shows again."),
                )}
              </>
            )}
            {spec.keys.map((k, i) =>
              field(
                fid(`key-${k.name}`),
                keyLabel(k, spec.keys.length, tr),
                <Input
                  id={fid(`key-${k.name}`)}
                  type="password"
                  value={v.keys[k.name] ?? ""}
                  autoFocus={i === 0 && !spec.account && !spec.email && !spec.clientApp}
                  onChange={(ev) => setV({ ...v, keys: { ...v.keys, [k.name]: ev.target.value } })}
                  onKeyDown={enter}
                  placeholder={tr("Paste the key")}
                  autoComplete="off"
                />,
                <>
                  {k.help && <span>{k.help}</span>}
                  {k.url && (
                    <a href={k.url} target="_blank" rel="noopener noreferrer" className="cc-keylink">
                      {tr("Open the key page")} <I.external />
                    </a>
                  )}
                  <span>{tr("It goes into your key store and never shows again.")}</span>
                </>,
                miss(k.name),
              ),
            )}
            {spec.vars.map((x, i) =>
              field(
                fid(`var-${x.name}`),
                `${x.label || readable(x.name)}${x.required ? "" : ` (${tr("optional")})`}`,
                <Input
                  id={fid(`var-${x.name}`)}
                  value={v.vars[x.name] ?? ""}
                  autoFocus={i === 0 && !spec.keys.length && !spec.account && !spec.email && !spec.clientApp}
                  onChange={(ev) => setV({ ...v, vars: { ...v.vars, [x.name]: ev.target.value } })}
                  onKeyDown={enter}
                  placeholder={x.default ?? undefined}
                  spellCheck={false}
                  autoComplete="off"
                />,
                x.help,
                miss(x.name),
              ),
            )}
            <div className="cc-field">
              <span className="cc-flabel">{tr("For agents")}</span>
              <Segmented
                value={v.level}
                onChange={(level) => setV({ ...v, level })}
                label={tr("Level")}
                options={LEVELS.map((l) => ({
                  value: l.value,
                  label: tr(l.label),
                  tip: l.value === "approval" && !approval ? tr("“Asks you” needs Dreamshift on a shared server: the approval goes to your phone.") : tr(l.tip),
                  disabled: l.value === "approval" && !approval,
                }))}
              />
            </div>
            {missing && (
              <Notice inline tone="warn">
                {tr("Still needed: {what}", {
                  what: [
                    ...missing.keys.map((n) => keyLabel(spec.keys.find((k) => k.name === n) ?? { name: n }, spec.keys.length, tr)),
                    ...missing.vars.map((n) => spec.vars.find((x) => x.name === n)?.label || readable(n)),
                    ...(missing.clientId ? [tr("Client id")] : []),
                    ...(missing.account.length ? [tr("Account name")] : []),
                  ].join(", "),
                })}
              </Notice>
            )}
          </div>
        )}
        <SourceNote note={src.note} />
        {error && (
          <div className="cc-error">
            <Notice inline tone="danger">{error}</Notice>
            {devices && (
              <Button size="sm" onClick={openPasswords}>
                <I.phone /> {tr("Set up a device")}
              </Button>
            )}
          </div>
        )}
        <div className="dialog-bar">
          <span style={{ flex: 1 }} />
          <Button variant="ghost" onClick={onClose} kbd="esc">
            {tr("Close")}
          </Button>
          {onAgent && (
            <Button variant="ghost" onClick={onAgent} tip={tr("A Dreamshift chat connects it for you, step by step")}>
              {tr("Do it for me")}
            </Button>
          )}
          {form ? (
            <Button variant="primary" busy={busy} onClick={submit} kbd="↵">
              {busy ? tr("Connecting…") : tr("Connect")}
            </Button>
          ) : (
            <Button variant="primary" onClick={onForm} autoFocus>
              {e.connected.length ? tr("Add account") : tr("Connect")}
            </Button>
          )}
        </div>
      </Dialog>
    </Embedded.Provider>
  );
}
