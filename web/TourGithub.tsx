// The tour's optional GitHub step (first start on a server, after the model; the one GitHub sign-in of the tour): the same device-code sign-in as the setup
// checklist's GitHub item (`POST /api/github/login`, a terminal in the card). Two levels, through Dreamshift's GitHub App
// (`taskdesk github login`, kit/lib/github.mjs): the sign-in alone is enough for bug reports (the app is installed on
// Dreamshift's own repository, so agents open issues there as the person); coding is the optional second level: the
// login only reaches the person's repositories they pick on GitHub (R, "Pick repositories", after the sign-in). Skippable: "Skip for now" marks the item Later on the checklist. A working `gh` login ticks
// the item by itself (the checklist's own check, server/routes/setup.ts); the step checks again every 3 s.
// On the person's own computer (`here`) the sign-in needs the GitHub CLI: the device flow itself is plain HTTP, but the
// kit hands the token to `gh` (its token store and git's credential helper), and the checklist reads the login with
// `gh api user`. So a missing `gh` installs right here, at once, before Sign in turns on (the welcome tour installs
// nothing up front); on a Mac Apple's Command Line Tools (git for agents) are an optional line with their own Install
// (T; G signs in here). On a server its admin installs what it needs.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type InstallItem, type InstallStatus } from './api.ts';
import { InstallList } from './TourInstall.tsx';
import { DEFAULT_APP, installUrl } from '../kit/lib/githubapp.mjs';
import { I } from './icons.tsx';
import { StarTick } from './StarPrompt.tsx';
import type { TermSpec } from './Terminal.tsx';
import { TourSignIn } from './TourSignIn.tsx';
import { TourMore } from './TourChoice.tsx';
import { Button, Shimmer, StatusMark } from './ui.tsx';
import { reserveLoginTab } from './tourSignIn.ts';
import { useT } from './i18n.ts';
import { isTyping } from './typing.ts';

/** GitHub's page to install Dreamshift's GitHub App and pick the repositories (or change them later). A person's own app
 *  (Settings › Connectors › GitHub) has its own page: `GET /api/github/app` `installUrl`. */
export const GITHUB_REPOS_URL = installUrl(DEFAULT_APP);

const there = (i: InstallItem) => i.state === 'present' || i.state === 'done';
/** The tools this step installs on the person's own computer: the GitHub CLI, and on a Mac (optional) Apple's tools. */
const TOOLS: InstallItem['id'][] = ['gh', 'clt'];

/** `onKeys`: true while the terminal has the keys (the tour's own keys rest). `onLogin`: the GitHub login once known.
 *  `here`: agents run on this computer (not a server): a missing GitHub CLI is installed on this step. */
export function ConnectGithub({ onKeys, onLogin, here = false }: { onKeys: (on: boolean) => void; onLogin: (login: string | null) => void; here?: boolean }) {
  const tr = useT();
  // The tools missing when the step opened (kept, so their ticks stay in view once installed); null: still checking.
  const [tools, setTools] = useState<InstallItem['id'][] | null>(here ? null : []);
  const [ghReady, setGhReady] = useState(!here);
  useEffect(() => {
    if (!here) return;
    api
      .installStatus()
      .then((s) => {
        const missing = s.items.filter((i) => TOOLS.includes(i.id) && !there(i)).map((i) => i.id);
        setTools(missing);
        setGhReady(!missing.includes('gh'));
      })
      // An older service without the install list: sign in as before.
      .catch(() => {
        setTools([]);
        setGhReady(true);
      });
  }, [here]);
  const onTools = useCallback((s: InstallStatus) => setGhReady(s.items.every((i) => i.id !== 'gh' || there(i))), []);
  const toolList = tools?.length ? (
    <div className="tg-tools">
      {tools.includes('gh') && !ghReady && <p className="tm-note">{tr('The sign-in needs the GitHub CLI on this computer. Dreamshift installs it for you.')}</p>}
      <InstallList only={tools} onStatus={onTools} autoStart quiet extraKey="t" />
    </div>
  ) : null;
  const [reposUrl, setReposUrl] = useState(GITHUB_REPOS_URL);
  useEffect(() => void api.githubApp().then((a) => setReposUrl(a.installUrl)).catch(() => {}), []);
  const openRepos = () => window.open(reposUrl, '_blank', 'noopener');
  const [login, setLogin] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [term, setTerm] = useState<TermSpec | null>(null);
  const [tab, setTab] = useState<Window | null>(null);
  const [showTerminal, setShowTerminal] = useState(false);
  const cancel = useRef<(() => void) | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [star, setStar] = useState(true);

  useEffect(() => onKeys(showTerminal && !!term && !login), [showTerminal, term, login, onKeys]);
  useEffect(() => onLogin(login), [login, onLogin]);

  // The checklist's GitHub item: done (and its detail, the login) once `gh` is signed in.
  const lookSeq = useRef(0);
  const lookInFlight = useRef(false);
  const look = useCallback((force = false) => {
    if (!force && lookInFlight.current) return;
    const seq = ++lookSeq.current;
    lookInFlight.current = true;
    void api.setupItems()
      .then((c) => {
        if (seq !== lookSeq.current) return;
        const gh = c.items.find((i) => i.id === 'github');
        setLogin(gh?.state === 'done' ? gh.detail || tr('Signed in') : null);
        setChecked(true);
      })
      .catch(() => {
        if (seq === lookSeq.current) setChecked(true);
      })
      .finally(() => {
        if (seq === lookSeq.current) lookInFlight.current = false;
      });
  }, [tr]);
  useEffect(() => {
    look(true);
    if (login) return;
    const t = setInterval(() => look(false), 3000);
    return () => clearInterval(t);
  }, [look, login]);

  // R picks the repositories once signed in (GitHub's own page: all or only some repositories); before the sign-in the
  // step only says that agents reach the repositories picked then.
  useEffect(() => {
    if (!login) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'r' || e.metaKey || e.ctrlKey || e.altKey || isTyping(e)) return;
      e.preventDefault();
      openRepos();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [login, reposUrl, term]);

  // G signs in, like the button (the tour's own keys still go to Back, Skip and Continue).
  useEffect(() => {
    if (term || login || !checked || !ghReady) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'g' || e.metaKey || e.ctrlKey || e.altKey || isTyping(e)) return;
      e.preventDefault();
      signIn();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  const signIn = (terminal = false) => {
    setNote(null);
    const nextTab = terminal ? null : reserveLoginTab();
    setTab(nextTab);
    setShowTerminal(terminal);
    setTerm({ id: '', label: tr('GitHub: sign in') });
    api.githubLogin(star, false)
      .then((r) => setTerm({ id: r.terminalId, label: tr('GitHub: sign in') }))
      .catch((e) => {
        nextTab?.close();
        setTerm(null);
        setNote((e as Error).message);
      });
  };

  const reset = () => {
    cancel.current?.();
    tab?.close();
    setTab(null);
    setTerm(null);
    setShowTerminal(false);
  };

  if (!checked || !tools) return <Shimmer>{tr('Checking…')}</Shimmer>;
  if (login)
    return (
      <>
      <ul className="tour-checks">
        <li className="tour-check ok">
          <span className="tour-check-mark">
            <StatusMark state="ok" size={20} />
          </span>
          <span className="tour-check-text">
            <b>{tr('Bug reports')}</b>
            <span>{tr('Signed in as {login}: agents open issues for you.', { login })}</span>
          </span>
        </li>
        <li className="tour-check warn">
          <span className="tour-check-mark">
            <StatusMark state="done" size={20} />
          </span>
          <span className="tour-check-text">
            <b>{tr('Coding · optional')}</b>
            <span>{tr('Agents work only in the repositories you pick. Change them any time on GitHub.')}</span>
          </span>
          <Button className="tour-check-act" kbd="R" onClick={openRepos} tip={tr('Pick the repositories agents may code in (R)')}>
            {tr('Pick repositories')}
          </Button>
        </li>
      </ul>
      {toolList}
      </>
    );
  return (
    <div className="tm-step">
      {/* The GitHub CLI first (Sign in waits for it); once it is there, Apple's optional tools stay below. */}
      {!ghReady && toolList}
      {!term ? (
        <div className="tm-actions">
          <Button variant="primary" kbd="G" icon={<I.github />} disabled={!ghReady} onClick={() => signIn()} tip={ghReady ? tr('Sign in to GitHub (G)') : tr('Install the GitHub CLI first')}>
            {tr('Sign in to GitHub')}
          </Button>
        </div>
      ) : (
        <TourSignIn provider="github" spec={term} tab={tab} terminal={showTerminal} cancel={cancel} onConnected={() => look(true)} onRetry={reset} />
      )}
      {!term && (
        <p className="tour-note gh-repos-note">{tr('Agents reach only the repositories you pick after signing in.')}</p>
      )}
      {!term && <StarTick card on={star} onChange={setStar} />}
      <TourMore summary={tr('Other ways to sign in')}>
        <Button size="sm" disabled={showTerminal || !ghReady} onClick={() => (term ? setShowTerminal(true) : signIn(true))}>
          {tr('Use a terminal')}
        </Button>
      </TourMore>
      {note && <p className="tm-note">{note}</p>}
      {ghReady && toolList}
    </div>
  );
}
