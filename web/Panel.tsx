import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, type ChatEvent, type GitInfo, type LinearIssue, type Link, type Subagent, type Task } from './api.ts';
import { collectOutputs, OutputsList, type OutputFilter } from './Artifacts.tsx';
import { BentoSpendRing } from './BentoCharts.tsx';
import { useT } from './i18n.ts';
import { I } from './icons.tsx';
import { duration, kTok, Md, tildify } from './md.tsx';
import { ModelLabel } from './Models.tsx';
import { contextPct } from './panelorder.ts';
import { placeName, usePlaces } from './Places.tsx';
import { Button, Count, Dialog, Dot, IconButton } from './ui.tsx';
import { cutLine } from './imagerefs.ts';

export { cronText, nextRunText } from './cron.ts';

type Icon = typeof I.server;
type Detail = 'summary' | 'context' | 'subagents' | 'outputs';
type Origin = { rect: { t: number; l: number; r: number; b: number }; radius: number };

const FULL_CLIP = 'inset(0px round 0px)';
const EASE = 'cubic-bezier(0.2, 0.7, 0.2, 1)';
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const clipOf = (r: Origin['rect'], radius: number) =>
  `inset(${Math.max(0, r.t)}px ${Math.max(0, r.r)}px ${Math.max(0, r.b)}px ${Math.max(0, r.l)}px round ${radius}px)`;

function shortFolder(raw: string) {
  const path = tildify(raw).replace(/\/+$/, '');
  if (path.length <= 20) return path;
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 1) return path;
  const last = parts[parts.length - 1];
  const prev = parts[parts.length - 2];
  const two = `…/${prev}/${last}`;
  return two.length <= 22 ? two : `…/${last}`;
}

function TileLabel({ title, icon: Icon, tone }: { title: string; icon: Icon; tone: string }) {
  return (
    <span className="bento-t-label">
      <span className={`bento-ico bento-ico-xs ${tone}`} aria-hidden="true"><Icon /></span>
      {title}
    </span>
  );
}

function TileArrow({ inline }: { inline?: boolean }) {
  return (
    <span className={`bento-go${inline ? ' bento-go-inline' : ''}`} aria-hidden="true">
      <span className="bento-go-c"><I.chevron /></span>
      <span className="bento-go-a"><I.arrowUpRight /></span>
    </span>
  );
}

function AgentMark({ status }: { status: Subagent['status'] }) {
  return (
    <span className={`chat-detail-agent-mark ${status}`} aria-hidden="true">
      {status === 'running' ? <Dot tone="ok" pulse /> : status === 'completed' ? <I.check /> : status === 'failed' ? <I.close /> : <I.stop />}
    </span>
  );
}

function useAgentStatus() {
  const tr = useT();
  return { running: tr('Running'), completed: tr('Completed'), failed: tr('Failed'), stopped: tr('Stopped') };
}

function AgentDetails({ agents }: { agents: Subagent[] }) {
  const tr = useT();
  const statusText = useAgentStatus();
  const active = agents.some((agent) => agent.status === 'running');
  const [now, setNow] = useState(Date.now);
  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  const toggle = (id: string) => {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  return (
    <div className="bento-dv">
      {agents.map((agent) => {
        const elapsed = duration(Math.max(0, (agent.endedAt ?? now) - agent.startedAt));
        const summary = agent.summary?.trim() || (agent.status === 'running' && agent.lastTool ? tr('Using {tool}', { tool: agent.lastTool }) : '');
        const facts = [
          elapsed,
          agent.type && agent.type !== 'general-purpose' ? agent.type : null,
          agent.toolUses ? (agent.toolUses === 1 ? tr('1 tool') : tr('{n} tools', { n: agent.toolUses })) : null,
          agent.tokens ? tr('{n} tokens', { n: kTok(agent.tokens) }) : null,
        ].filter(Boolean);
        const badgeTone = agent.status === 'running' || agent.status === 'completed' ? 'ok' : agent.status === 'failed' ? 'off' : '';
        const isOpen = !!summary && openIds.has(agent.id);
        const header = (
          <>
            <span className="chat-detail-agent-top">
              <AgentMark status={agent.status} />
              <strong title={agent.description}>{agent.description}</strong>
              <span className={`bento-badge sm ${badgeTone}`}>
                {agent.status === 'running' && <span className="bento-dot ok pulse" />}
                {statusText[agent.status]}
              </span>
              {summary && (
                <span className="chat-detail-agent-chev" aria-hidden="true">
                  <I.chevron />
                </span>
              )}
            </span>
            {facts.length > 0 && <span className="chat-detail-meta">{facts.join(' · ')}</span>}
          </>
        );
        return (
          <article key={agent.id} className={`bento-tile bento-static chat-detail-agent-card${summary ? ' is-collapsible' : ''}${isOpen ? ' is-open' : ''}`}>
            {summary ? (
              <Button
                variant="ghost"
                className="chat-detail-agent-head"
                aria-expanded={isOpen}
                onClick={() => toggle(agent.id)}
              >
                {header}
              </Button>
            ) : (
              <div className="chat-detail-agent-head is-static">{header}</div>
            )}
            {summary && (
              <div className="chat-detail-agent-body" aria-hidden={!isOpen || undefined} inert={!isOpen || undefined}>
                <div className="chat-detail-agent-body-inner">
                  <Md text={summary} className="chat-detail-agent-summary" />
                </div>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

function useLinear(taskId: string, eventCount: number) {
  const [issues, setIssues] = useState<LinearIssue[]>([]);
  useEffect(() => setIssues([]), [taskId]);
  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .linear(taskId)
        .then((r) => live && setIssues(r.issues))
        .catch(() => {});
    const timer = setTimeout(load, 300);
    const id = setInterval(load, 60_000);
    return () => {
      live = false;
      clearTimeout(timer);
      clearInterval(id);
    };
  }, [taskId, eventCount]);
  return issues;
}

function LinearRows({ issues }: { issues: LinearIssue[] }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  if (!issues.length) return null;
  const shown = open ? issues : issues.slice(0, 4);
  return (
    <section className="bento-tile bento-static bento-span2 plinear" aria-label="Linear">
      <span className="bento-t-label">
        <span className="bento-ico bento-ico-xs blue" aria-hidden="true"><I.link /></span>
        Linear <Count>{issues.length}</Count>
      </span>
      {shown.map((i) => (
        <a key={i.identifier} className="lin-row" href={i.url} target="_blank" rel="noreferrer" title={`${i.identifier} ${i.title}${i.assignee ? ` · ${i.assignee}` : ''}`}>
          <Dot color={i.state.color} />
          <span className="lin-id">{i.identifier}</span>
          <span className="lin-title">{i.title}</span>
          <span className={`lin-state ${i.state.type}`} style={{ color: i.state.color, borderColor: i.state.color }}>
            {i.state.name}
          </span>
        </a>
      ))}
      {issues.length > 4 && (
        <Button variant="ghost" size="sm" className="link-btn pmore" onClick={() => setOpen((v) => !v)}>
          {open ? tr('Show less') : tr('Show {n} more', { n: issues.length - 4 })}
        </Button>
      )}
    </section>
  );
}

function EnvironmentTiles({ task, info }: { task: Task; info: GitInfo | null }) {
  const tr = useT();
  const { places } = usePlaces();
  const device = task.incognito ? tr('Incognito box') : placeName(places, task.place);
  const branch = task.incognito ? null : info?.branch;
  const fullFolder = task.incognito ? null : tildify(task.cwd);
  const displayFolder = task.incognito ? null : shortFolder(task.cwd);
  return (
    <>
      <div className="bento-sec">
        <span>{tr('Environment')}</span>
      </div>
      <section className="bento-tile bento-static chat-env-tile" aria-label={tr('Runs on')}>
        <TileLabel title={tr('Runs on')} icon={I.server} tone="blue" />
        <span className="chat-env-val" title={device}>{device}</span>
      </section>
      <section className="bento-tile bento-static chat-env-tile" aria-label={tr('Model')}>
        <TileLabel title={tr('Model')} icon={I.cpu} tone="purple" />
        <span className="chat-env-val"><ModelLabel task={task} /></span>
      </section>
      {branch && (
        <section className="bento-tile bento-static chat-env-tile" aria-label={tr('Branch')}>
          <TileLabel title={tr('Branch')} icon={I.branch} tone="green" />
          <span className="chat-env-val mono" title={branch}>{branch}</span>
        </section>
      )}
      {fullFolder && displayFolder && (
        <section className={`bento-tile bento-static chat-env-tile${branch ? '' : ' bento-span2'}`} aria-label={tr('Folder')}>
          <TileLabel title={tr('Folder')} icon={I.folder} tone="orange" />
          <span className="chat-env-val mono" title={fullFolder}>{displayFolder}</span>
        </section>
      )}
    </>
  );
}

function contextOf(task: Task, fullContext: boolean) {
  const provider = task.provider ?? 'claude';
  const reported = task.reportedContext?.provider === provider ? task.reportedContext : undefined;
  if (task.incognito || (provider !== 'claude' && !reported)) return null;
  const capacity = reported?.capacity ?? task.contextWindow ?? (fullContext ? 1_000_000 : 400_000);
  const used = reported?.used ?? task.contextUsed;
  return { used, capacity, pct: contextPct(used, capacity) ?? (used === 0 && capacity > 0 ? 0 : null) };
}

function ContextDetail({ context, onCompact, busy, sheet }: {
  context: NonNullable<ReturnType<typeof contextOf>>;
  onCompact?: () => Promise<void>;
  busy: boolean;
  sheet: boolean;
}) {
  const tr = useT();
  const [requesting, setRequesting] = useState(false);
  const requestPending = useRef(false);
  const { used, capacity, pct } = context;
  const remaining = used === undefined ? capacity : Math.max(0, capacity - used);
  return (
    <div className="bento-dv">
      <section className="bento-tile bento-static chat-context-hero" aria-label={tr('Context used')}>
        <span className={`bento-ring chat-context-ring${pct !== null && pct >= 80 ? ' warn' : ''}`}>
          <BentoSpendRing spent={used ?? 0} cap={capacity} size={112} stroke={10} />
          <span className="bento-ring-center">
            <b className="bento-ring-big">{pct === null ? '—' : `${pct}%`}</b>
            <span>{used === undefined ? tr('None') : `${kTok(used)} / ${kTok(capacity)}`}</span>
          </span>
        </span>
      </section>
      <div className="bento-grid">
        <div className="bento-tile bento-static chat-env-tile">
          <TileLabel title={tr('Used')} icon={I.gauge} tone="blue" />
          <span className="bento-big bento-big-sm">{used === undefined ? '—' : kTok(used)}</span>
        </div>
        <div className="bento-tile bento-static chat-env-tile">
          <TileLabel title={tr('Available')} icon={I.check} tone="green" />
          <span className="bento-big bento-big-sm">{kTok(remaining)}</span>
        </div>
      </div>
      {onCompact && (
        <Button
          className="chat-context-compact"
          icon={<I.shrink />}
          kbd={sheet ? undefined : '⇧ C'}
          tip={tr(busy ? 'The agent is working: compact it when it is done' : 'The agent summarizes the conversation and goes on from the summary')}
          busy={requesting}
          disabled={busy}
          onClick={async () => {
            if (requestPending.current) return;
            requestPending.current = true;
            setRequesting(true);
            try {
              await onCompact();
            } finally {
              requestPending.current = false;
              setRequesting(false);
            }
          }}
        >
          {tr('Compact now')}
        </Button>
      )}
    </div>
  );
}

function DetailSheet({ detail, closing, origin, children }: {
  detail: Detail;
  closing: boolean;
  origin: Origin | null;
  children: React.ReactNode;
}) {
  const layerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = layerRef.current;
    if (!el || reducedMotion()) return;
    if (origin) {
      el.animate([{ clipPath: clipOf(origin.rect, origin.radius) }, { clipPath: FULL_CLIP }], {
        duration: 420,
        easing: EASE,
      });
    } else {
      el.animate([{ opacity: 0, transform: 'translateX(20px)' }, { opacity: 1, transform: 'none' }], {
        duration: 280,
        easing: EASE,
      });
    }
    const kids = Array.from(el.querySelectorAll<HTMLElement>('.bento-dv > *'));
    kids.forEach((kid, i) => {
      kid.animate(
        [
          { opacity: 0, transform: 'translateY(14px) scale(0.98)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 360, delay: 75 + i * 40, easing: EASE, fill: 'backwards' },
      );
    });
  }, [detail]);

  useLayoutEffect(() => {
    const el = layerRef.current;
    if (!el || !closing || reducedMotion()) return;
    const kids = Array.from(el.querySelectorAll<HTMLElement>('.bento-dv > *'));
    kids.forEach((kid) => {
      kid.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(6px)' }], {
        duration: 150,
        easing: EASE,
        fill: 'forwards',
      });
    });
    if (origin) {
      el.animate([{ clipPath: FULL_CLIP }, { clipPath: clipOf(origin.rect, origin.radius) }], {
        duration: 320,
        easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
        fill: 'forwards',
      });
    } else {
      el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, fill: 'forwards' });
    }
  }, [closing]);

  return (
    <div ref={layerRef} className="bento-layer bento-detail chat-details-expanded">
      {children}
    </div>
  );
}

export function Panel({ task, events, info, onPreview, onOpenFile, onCompact, onClose, sheet, fullContext = false }: {
  task: Task;
  events: ChatEvent[] | undefined;
  info: GitInfo | null;
  onPreview: (link: Link) => void;
  onOpenFile?: (path: string) => void;
  onCompact?: () => Promise<void>;
  onClose: () => void;
  sheet: boolean;
  fullContext?: boolean;
}) {
  const tr = useT();
  const statusText = useAgentStatus();
  const fileAccess = !!onOpenFile;
  const outputs = useMemo(() => collectOutputs(task, events ?? [], fileAccess), [task, events, fileAccess]);
  const list = task.subagents ?? [];
  const running = list.filter((agent) => agent.status === 'running');
  const failed = list.filter((agent) => agent.status === 'failed');
  const agents = [...running, ...list.filter((agent) => agent.status !== 'running').reverse()];
  const context = contextOf(task, fullContext);
  const linear = useLinear(task.id, events?.length ?? 0);

  useEffect(() => {
    if (!task.brief && task.prompt) api.brief(task.id).catch(() => {});
  }, [task.id, task.brief, task.prompt]);
  const summaryText = task.brief?.trim() || task.prompt?.trim() || task.title;
  const summaryExpandable = summaryText.length > 165;

  const [detail, setDetail] = useState<Detail | null>(null);
  const [outputFilter, setOutputFilter] = useState<OutputFilter>('all');
  const [closing, setClosing] = useState(false);
  const [origin, setOrigin] = useState<Origin | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const originEl = useRef<HTMLElement | null>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const outputsButton = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
  }, []);

  const title: Record<Detail, string> = {
    summary: tr('Summary'),
    context: tr('Context'),
    subagents: tr('Subagents##panel'),
    outputs: tr('Outputs'),
  };

  const measure = (target: HTMLElement | null): Origin | null => {
    const vp = viewport.current;
    const tile = target?.closest<HTMLElement>('.bento-tile') ?? target;
    if (!tile || !vp) return null;
    const a = tile.getBoundingClientRect();
    const b = vp.getBoundingClientRect();
    if (!a.width || !b.width) return null;
    return {
      rect: { t: a.top - b.top, l: a.left - b.left, r: b.right - a.right, b: b.bottom - a.bottom },
      radius: parseFloat(getComputedStyle(tile).borderRadius) || 12,
    };
  };

  const show = (next: Detail, target: HTMLElement) => {
    if (closeTimer.current) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    originEl.current = target;
    setOrigin(measure(target));
    setClosing(false);
    setDetail(next);
    requestAnimationFrame(() => backButton.current?.focus({ preventScroll: true }));
  };

  const back = () => {
    if (!detail || closing) return;
    const focusTarget = originEl.current;
    if (reducedMotion()) {
      setDetail(null);
      setClosing(false);
      requestAnimationFrame(() => focusTarget?.focus({ preventScroll: true }));
      return;
    }
    setClosing(true);
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setDetail(null);
      setClosing(false);
      requestAnimationFrame(() => focusTarget?.focus({ preventScroll: true }));
    }, 310);
  };

  const onEscape = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
    if (detail) {
      event.preventDefault();
      event.stopPropagation();
      back();
    } else if (sheet) {
      event.stopPropagation();
      onClose();
    }
  };

  const hasBack = !!detail && !closing;

  const content = (
    <aside className="panel bento-panel chat-details-panel" aria-label={tr('Chat details')} onKeyDown={onEscape}>
      {sheet && (
        <Button variant="ghost" className="bento-grabber chat-details-grabber" aria-label={tr('Close details')} onClick={onClose} />
      )}
      <header className={`bento-head${hasBack ? ' has-back' : ''}`}>
        <IconButton ref={backButton} size="sm" className="bento-back" label={tr('Back')} aria-hidden={!hasBack} tabIndex={hasBack ? 0 : -1} onClick={back}><I.back /></IconButton>
        <div className="bento-title"><span key={hasBack ? detail : 'overview'}>{hasBack && detail ? title[detail] : tr('Details')}</span></div>
        <IconButton size="sm" label={tr('Close details')} onClick={onClose}><I.close /></IconButton>
      </header>
      <div className="bento-viewport" ref={viewport}>
        <div className={`bento-layer chat-details-overview${hasBack ? ' bento-under' : ''}`} inert={hasBack}>
          <div className="bento-grid chat-details-grid">
            {summaryExpandable ? (
              <Button variant="ghost" className="bento-tile bento-nav bento-span2 chat-detail-brief" aria-label={tr('Summary')} onClick={(event) => show('summary', event.currentTarget)}>
                <span className="bento-tile-top"><TileLabel title={tr('Summary')} icon={I.textT} tone="purple" /></span>
                <TileArrow />
                <p className="is-clamped">{summaryText}</p>
              </Button>
            ) : (
              <section className="bento-tile bento-static bento-span2 chat-detail-brief" aria-label={tr('Summary')}>
                <TileLabel title={tr('Summary')} icon={I.textT} tone="purple" />
                <p>{summaryText}</p>
              </section>
            )}

            {context && (
              <Button variant="ghost" className="bento-tile bento-nav chat-context-tile" onClick={(event) => show('context', event.currentTarget)}>
                <span className="bento-tile-top"><TileLabel title={title.context} icon={I.gauge} tone="blue" /></span>
                <TileArrow />
                <span className={`chat-context-value${context.pct !== null && context.pct >= 80 ? ' warn' : ''}`}>
                  <span className="bento-big">
                    {context.pct === null ? '—' : <>{context.pct}<small>%</small></>}
                  </span>
                  <BentoSpendRing spent={context.used ?? 0} cap={context.capacity} size={42} stroke={4.5} />
                </span>
                <span className="chat-detail-meta chat-tile-foot">
                  {context.used === undefined ? tr('None') : `${kTok(context.used)} / ${kTok(context.capacity)}`}
                </span>
              </Button>
            )}

            {agents.length ? (
              <Button variant="ghost" className={`bento-tile bento-nav chat-agent-tile${context ? '' : ' bento-span2'}`} onClick={(event) => show('subagents', event.currentTarget)}>
                <span className="bento-tile-top"><TileLabel title={title.subagents} icon={I.orchestrator} tone="green" /></span>
                <TileArrow />
                <span className="chat-agent-count">
                  <span className="bento-big">{agents.length}</span>
                  {running.length > 0 ? (
                    <span className="bento-badge sm ok"><span className="bento-dot ok pulse" />{tr('{n} running', { n: running.length })}</span>
                  ) : failed.length > 0 ? (
                    <span className="bento-badge sm off">{failed.length} {tr('Failed').toLowerCase()}</span>
                  ) : (
                    <span className="bento-badge sm">{tr('Done')}</span>
                  )}
                </span>
                <span className="chat-agent-peek chat-tile-foot">
                  {agents.slice(0, 2).map((agent) => (
                    <span key={agent.id} className="chat-agent-peek-item" title={`${agent.description} · ${statusText[agent.status]}`}>
                      <AgentMark status={agent.status} />
                      <span className="chat-agent-peek-name">{agent.description}<span className="sr-only"> · {statusText[agent.status]}</span></span>
                    </span>
                  ))}
                  {agents.length > 2 && <span className="chat-detail-meta">{tr('+{n} more', { n: agents.length - 2 })}</span>}
                </span>
              </Button>
            ) : (
              <section className={`bento-tile bento-static chat-agent-tile${context ? '' : ' bento-span2'}`} aria-label={title.subagents}>
                <TileLabel title={title.subagents} icon={I.orchestrator} tone="green" />
                <span className="chat-agent-count"><span className="bento-big">0</span></span>
                <span className="chat-detail-meta chat-tile-foot">{tr('None')}</span>
              </section>
            )}

            <section className="bento-tile bento-static bento-span2 chat-outputs-tile" aria-label={title.outputs}>
              {outputs.length ? (
                <>
                  <Button ref={outputsButton} variant="ghost" className="chat-detail-open" aria-label={tr('Expand outputs')} onClick={(event) => show('outputs', event.currentTarget)}>
                    <TileLabel title={title.outputs} icon={I.artifact} tone="orange" />
                    <TileArrow inline />
                  </Button>
                  <OutputsList taskId={task.id} outputs={outputs} filter={outputFilter} onFilter={setOutputFilter}
                    onExpand={() => { if (outputsButton.current) show('outputs', outputsButton.current); }}
                    onPreview={onPreview} onOpenFile={onOpenFile} />
                </>
              ) : (
                <>
                  <TileLabel title={title.outputs} icon={I.artifact} tone="orange" />
                  {events ? (
                    <span className="chat-detail-meta">{tr('No outputs yet')}</span>
                  ) : (
                    <span className="chat-detail-meta td-shimmer-text">{tr('Loading outputs…')}</span>
                  )}
                </>
              )}
            </section>

            <LinearRows issues={linear} />

            <EnvironmentTiles task={task} info={info} />
          </div>
        </div>
        {detail && (
          <DetailSheet detail={detail} closing={closing} origin={origin}>
            {detail === 'summary' && (
              <div className="bento-dv">
                <section className="bento-tile bento-static chat-detail-brief" aria-label={title.summary}>
                  <TileLabel title={title.summary} icon={I.textT} tone="purple" />
                  <p>{summaryText}</p>
                </section>
              </div>
            )}
            {detail === 'context' && context && <ContextDetail context={context} onCompact={onCompact} busy={task.busy} sheet={sheet} />}
            {detail === 'subagents' && <AgentDetails agents={agents} />}
            {detail === 'outputs' && (
              <div className="bento-dv">
                <OutputsList taskId={task.id} outputs={outputs} filter={outputFilter} onFilter={setOutputFilter} expanded onPreview={onPreview} onOpenFile={onOpenFile} />
              </div>
            )}
          </DetailSheet>
        )}
      </div>
    </aside>
  );

  return sheet ? (
    <Dialog className="chat-details-sheet bento-sheet" aria-label={tr('Chat details')} onClose={onClose} onKeyDown={onEscape}>
      {content}
    </Dialog>
  ) : content;
}

/** A short name for a job: its prompt up to the first "run." or sentence end. */
export function schedTitle(prompt: string) {
  const t = prompt.trim().split(/\s+run\b|(?<=[.!?])\s/)[0] ?? prompt;
  return cutLine(t, 60);
}
