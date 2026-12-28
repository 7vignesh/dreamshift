// ⇧M: which connectors (MCP servers) the chats in a folder get. Each session starts its own copy of every local
// connector, so a folder that gets only what it needs saves memory.
import { useEffect, useId, useRef, useState } from 'react';
import { api, type ConnectorSettings, type McpRule } from './api.ts';
import { I } from './icons.tsx';
import { here } from './mode.ts';
import { isMultiplayer } from './team.ts';
import { CloseButton, Surface, keyAway } from './surface.tsx';
import { ConnectorCatalog, type RowNote } from './ConnectorCatalog.tsx';
import type { BriefEntry } from './connectorBrowse.ts';
import { Notice, Chip, Button, IconButton, Kbd, Skeleton, SkeletonRows, Dot } from "./ui.tsx";
import { useGithubLogin } from "./GithubSettings.tsx";
import { Input } from "./components/ui/input.tsx";
import { Checkbox } from "./components/ui/checkbox.tsx";
import { Label } from "./components/ui/label.tsx";
import { inOverlay, isTyping, escUsed } from "./typing.ts";
import { useT, useTN } from './i18n.ts';

function Chips({ all, on, onToggle }: { all: ConnectorSettings['servers']; on: string[]; onToggle: (name: string) => void }) {
  const tr = useT();
  const missing = on.filter((n) => !all.some((s) => s.name === n));
  return (
    <div className="mcp-chips">
      {all.map((s) => (
        <Chip on={on.includes(s.name)}
          key={s.name}
          title={s.local ? tr('{name}: runs on {where}, one process per chat', { name: s.name, where: tr(here()) }) : tr('{name}: remote, no process on {where}', { name: s.name, where: tr(here()) })}
          onClick={() => onToggle(s.name)}>
          {on.includes(s.name) && <I.check />}
          {s.name}
          {s.local && <span className="mcp-local">{tr('local')}</span>}
        </Chip>
      ))}
      {missing.map((n) => (
        <Chip on className="missing" key={n} title={tr('{name} is no longer set up', { name: n })} onClick={() => onToggle(n)}>
          {n} <span className="mcp-local">{tr('gone')}</span>
        </Chip>
      ))}
    </div>
  );
}

const toggle = (list: string[], name: string) => (list.includes(name) ? list.filter((n) => n !== name) : [...list, name]);

/** Server mode: connectors that need a browser sign-in. The Connectors page (⇧M) signs in with one click; else
 * `taskdesk login <name>` runs in a terminal on the server, the browser (on the person's computer or phone) ends on a
 * localhost page that does not load there, and its address finishes the sign-in here. */
function ServerSignIn({ onTerminal }: { onTerminal: (terminalId: string, label: string) => void }) {
  const tr = useT();
  const tn = useTN();
  const [url, setUrl] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const finish = () => {
    if (!url.trim() || busy) return;
    setBusy(true);
    api
      .oauthCallback(url)
      .then((r) => {
        setNote({ ok: r.ok, text: r.message });
        if (r.ok) setUrl('');
      })
      .catch((e) => setNote({ ok: false, text: (e as Error).message }))
      .finally(() => setBusy(false));
  };
  return (
    <div className="mcp-signin">
      <div className="mcp-rule-head">
        <span className="mcp-folder-label">{tr('Sign in to a connector')}</span>
      </div>
      {isMultiplayer() && (
        <p className="acct-note">
          {tn('Easiest: the Connectors page ({key}), then Sign in or Sign in again on the connector. Or in a terminal:', { key: <Kbd>⇧M</Kbd> })}
        </p>
      )}
      <ol className="mcp-steps">
        <li>
          <span className="mcp-step-row">
            <Button
              size="sm"
              className="mcp-open"
              busy={opening}
              onClick={() => {
                // Starting a terminal on the server takes a moment: the button shimmers until it opens; a failure shows.
                setOpening(true);
                api
                  .openTerminal('~')
                  .then((r) => onTerminal(r.terminalId, tr('dreamshift login <name>. Keep it open; ⇧M again to paste the address')))
                  .catch((e) => setNote({ ok: false, text: (e as Error).message }))
                  .finally(() => setOpening(false));
              }}
            >
              <I.terminal /> {tr('Open a terminal on this server')}
            </Button>
            <span>
              {tn("then run {cmd} with the connector's name.", { cmd: <code>taskdesk login &lt;name&gt;</code> })}
            </span>
          </span>
        </li>
        <li>{tr('Open the link it shows on this device and sign in.')}</li>
        <li>
          {tn('The browser ends on a {host} page that does not load. Keep the terminal open, press {key} again and paste that address:', { host: <code>localhost</code>, key: <Kbd>⇧M</Kbd> })}
          <span className="mcp-callback">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  finish();
                }
              }}
              placeholder="http://localhost:…/callback?code=…"
              spellCheck={false}
              aria-label={tr('Address the browser ended on')}
            />
            <Button busy={busy} variant="primary" size="sm" disabled={!url.trim() || busy} onClick={finish}>
              {busy ? tr('Finishing…') : tr('Finish sign-in')}
            </Button>
          </span>
        </li>
      </ol>
      {note && <Notice inline tone={note.ok ? 'neutral' : 'danger'}>{note.text}</Notice>}
    </div>
  );
}

export function Connectors({
  onClose,
  onSaved,
  server = false,
  onTerminal,
  onConnect,
  onGithub,
  onGithubSignIn,
}: {
  onClose: () => void;
  onSaved: (message: string) => void;
  server?: boolean;
  onTerminal?: (terminalId: string, label: string) => void;
  /** The catalog's "Do it for me": a short agent task connects the service (a computer or a server for one person). */
  onConnect?: (e: BriefEntry, failed?: string) => Promise<void>;
  /** The GitHub row's detail page (the GitHub App, the repositories) and GitHub's own sign-in (a device code). */
  onGithub?: () => void;
  onGithubSignIn?: () => void;
}) {
  const tr = useT();
  const github = useGithubLogin(10000);
  const tn = useTN();
  const [note, setNote] = useState<RowNote | null>(null);
  const [catalogV, setCatalogV] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const [data, setData] = useState<ConnectorSettings | null>(null);
  const [rules, setRules] = useState<McpRule[]>([]);
  const [def, setDef] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const allId = useId();
  useEffect(() => {
    api
      .connectors()
      .then((d) => {
        setData(d);
        setRules(d.rules);
        setDef(d.default);
      })
      .catch((e) => setError((e as Error).message));
  }, []);
  // A connector added from the catalog: the folder chips get it too (the rules stay as edited).
  const reloadServers = () => {
    setCatalogV((v) => v + 1);
    api
      .connectors()
      .then((d) => setData((x) => (x ? { ...x, servers: d.servers } : d)))
      .catch(() => {});
  };

  // Instant: closes and says so at once; the save runs in the background, a failure is flashed.
  const save = () => {
    onSaved(tr('Connectors saved. Chats use them from their next turn.'));
    api
      .saveConnectors({ rules: rules.filter((r) => r.folder.trim()), default: def })
      .catch((e) => onSaved(tr('Could not save the connectors: {error}', { error: (e as Error).message })));
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (keyAway() || inOverlay(e)) return;
      // The catalog's detail sheet takes its own keys (ConnectorCatalog.tsx).
      if (document.querySelector('.cc-sheet')) return;
      if (e.key === '/' && onConnect && !isTyping(e)) return void (e.preventDefault(), searchRef.current?.focus());
      if (e.key === 'Escape') (escUsed(e), onClose());
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const all = data?.servers ?? [];
  const local = (names: string[] | null) => (names ? names : all.map((s) => s.name)).filter((n) => all.some((s) => s.name === n && s.local)).length;
  const setRule = (i: number, r: Partial<McpRule>) => setRules((rs) => rs.map((x, j) => (j === i ? { ...x, ...r } : x)));

  return (
      <Surface onClose={onClose} className="mcp-dialog">
        <div className="mpage-head">
          <h2>{onConnect ? tr("Connectors") : tr("Connectors per folder")}</h2>
          <span className="mrow-fill" />
          <Button variant="ghost" size="sm" onClick={() => setRules((rs) => [...rs, { folder: '', servers: [] }])} tip={tr("Give a folder only the connectors it needs; the longest matching folder wins")}>
            <I.plus /> {tr("Add folder")}
          </Button>
        </div>
        {error && <Notice tone="danger" inline>{error}</Notice>}
        {onGithub && (
          // GitHub: one sign-in for git, gh and the github connector, a row like a connector's (its detail: the app, the repositories).
          <>
            <div className="mgroup-head">{tr("Sign-ins")}</div>
            <div className="mgroup">
              <div className="mrow">
                <div className="mrow-main">
                  <Dot tone={github ? "ok" : "muted"} />
                  <span className="mrow-name">GitHub</span>
                  <Button variant="ghost" size="sm" className="secret-link" onClick={onGithub} tip={tr("The GitHub App and the repositories agents may use")}>
                    {tr("Sign-in, repositories")} ›
                  </Button>
                  <span className="mrow-fill" />
                  <span className="mrow-usage">{github === undefined ? <Skeleton className="sk-val" /> : github ? tr("Signed in as {login}", { login: github }) : tr("Not signed in")}</span>
                  {github === null && onGithubSignIn && (
                    <Button size="sm" icon={<I.github />} onClick={onGithubSignIn} tip={tr("A one-time code in a terminal here, typed on github.com")}>
                      {tr("Sign in to GitHub")}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
        {onConnect && (
          <ConnectorCatalog
            approval={false}
            version={catalogV}
            searchRef={searchRef}
            note={note}
            onNote={setNote}
            onAgent={(e, failed) => void onConnect(e, failed)}
            onConnected={reloadServers}
            onSignin={(name, a, popup, entry) => {
              popup?.close();
              // GitHub signs in with its own device code; every other sign-in is the kit's command on this computer.
              if (a.device === "github" && onGithubSignIn) return onGithubSignIn();
              const brief: BriefEntry = { id: entry.id, title: entry.title };
              setNote({
                entry: entry.id,
                ok: true,
                text: a.command ? tr("{name} is added. Sign it in: run this in a terminal on {where}.", { name: entry.title, where: tr(here()) }) : tr("{name} is added; sign it in from its row.", { name: entry.title }),
                ...(a.command ? { command: a.command } : {}),
                agent: () => (setNote(null), void onConnect(brief)),
              });
            }}
          />
        )}
        <div className="mgroup-head">{tr("Per folder")}</div>
        <div className="mgroup">
          {!data && !error && (
            <div className="mrow">
              <SkeletonRows variant="settings" rows={2} label={tr("Loading…")} leading="icon" trailing="button" />
            </div>
          )}
          {rules.map((r, i) => (
            <div className="mrow" key={i}>
              <div className="mrow-main">
                <I.folder />
                <Input
                  bare
                  className="mcp-folder"
                  value={r.folder}
                  placeholder={tr("~/Code/project (and every folder in it)")}
                  autoFocus={!r.folder}
                  onChange={(e) => setRule(i, { folder: e.target.value })}
                />
                <span className="mrow-usage">
                  {tr("{n} on · {local} local", { n: r.servers.length, local: local(r.servers) })}
                </span>
                <IconButton size="sm" label={tr("Remove this folder")} onClick={() => setRules((rs) => rs.filter((_, j) => j !== i))}>
                  <I.close />
                </IconButton>
              </div>
              <Chips all={all} on={r.servers} onToggle={(n) => setRule(i, { servers: toggle(r.servers, n) })} />
            </div>
          ))}
          {/* Not before the connectors are known: "all 0 · 0 local" would read as none at all. */}
          {data && (
            <div className="mrow">
              <div className="mrow-main">
                <span className="set-label">{tr("Every other folder")}</span>
                <span className="mrow-usage">{def ? tr("{n} on · {local} local", { n: def.length, local: local(def) }) : tr("all {n} · {local} local", { n: all.length, local: local(null) })}</span>
                <span className="mcp-all">
                  <Checkbox id={allId} checked={!def} onCheckedChange={(c) => setDef(c === true ? null : all.map((s) => s.name))} />
                  <Label htmlFor={allId}>{tr("All")}</Label>
                </span>
              </div>
              {def && <Chips all={all} on={def} onToggle={(n) => setDef(toggle(def, n))} />}
            </div>
          )}
        </div>
        {server && data && all.length === 0 && (
          <p className="acct-note">
            {tn("No connectors on this server yet. Add them with {add} in a terminal on the server ({search} lists them); they show here after that.", { add: <code>taskdesk add &lt;name&gt;</code>, search: <code>taskdesk search</code> })}
          </p>
        )}
        {server && onTerminal && <ServerSignIn onTerminal={onTerminal} />}
        <div className="dialog-bar">
          <span style={{ flex: 1 }} />
          <Button variant="ghost" onClick={onClose} kbd="esc">
            {tr("Cancel")}
          </Button>
          <Button variant="primary" disabled={!data} onClick={save} kbd="⌘↵">
            {tr("Save")}
          </Button>
        </div>
    </Surface>
  );
}
