import { useState } from 'react';
import type { ChatEvent, Link, Task } from './api.ts';
import { isArtifact, viewArtifact } from './Artifact.tsx';
import { collectArtifacts, type ArtifactItem } from './artifacts.ts';
import { perEvent } from './evcache.ts';
import { fileUrlPath } from './filetree.ts';
import { isFilePreview } from './framehost.ts';
import { I } from './icons.tsx';
import { useT } from './i18n.ts';
import { Lightbox } from './Lightbox.tsx';
import { ago } from './md.tsx';
import { appPage, safeHref } from './links.ts';
import { routeLink } from './netlinks.ts';
import { trimLinkEnd } from './panellinks.ts';
import { prQuery } from './prs.ts';
import { Button, Segmented } from './ui.tsx';
import { urlChar } from './urlfind.ts';
import { FullView } from './Widget.tsx';

type Output = (
  | { kind: 'page'; page: Extract<ArtifactItem, { kind: 'page' }> }
  | { kind: 'media' | 'file'; path: string }
  | { kind: 'preview' | 'artifact' | 'link' | 'pr'; url: string }
) & { key: string; label: string; at: number };

export type OutputFilter = 'all' | 'links' | 'media' | 'files';

// A bare address ends at the punctuation of every other script, as in the chat (urlChar in web/urlfind.ts).
const URL_RE = new RegExp(String.raw`\[([^\]]+)\]\(((?:https?:\/\/|taskdesk:\/\/|file:\/\/|\/(?:local-browser|preview|s)\/)(?:\([^()\s]*\)|[^)\s])+)\)|((?:https?:\/\/|taskdesk:\/\/)(?:\(${urlChar(String.raw`()<>"'\x60\]`)}*\)|${urlChar(String.raw`)<>"'\x60\]`)})+)`, 'gu');
const PR_RE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;
const LOCAL_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/;
const foundIn = perEvent((event: ChatEvent): Link[] => {
  const links = event.kind === 'ask' || event.kind === 'done' ? [...event.links] : [];
  const text = event.kind === 'ask' ? event.context : event.kind === 'done' ? event.summary : event.kind === 'assistant' ? event.text : undefined;
  for (const match of (text ?? '').matchAll(URL_RE)) {
    links.push({ label: match[1] ?? '', url: match[2] ?? trimLinkEnd(match[3]) });
  }
  return links;
});

export function collectOutputs(task: Task, events: ChatEvent[], fileAccess: boolean) {
  const outputs = new Map<string, Output>();
  const add = (output: Output) => {
    const current = outputs.get(output.key);
    if (!current) outputs.set(output.key, output);
    else if (!current.label && output.label) outputs.set(output.key, { ...current, label: output.label });
  };
  const addLink = ({ label, url }: Link, at: number, preview = false) => {
    if (url.startsWith('file://')) {
      if (!fileAccess) return;
      const file = fileUrlPath(url, task.cwd);
      if (file) add({ key: `file:${file.path}`, kind: 'file', path: file.path, label: label || file.path.split('/').pop() || file.path, at });
      return;
    }
    const safe = safeHref(url);
    if (!safe || (LOCAL_RE.test(safe) && safe.includes('/media?path='))) return;
    const pr = safe.match(PR_RE);
    if (pr) {
      add({ key: pr[0], kind: 'pr', url: pr[0], label, at });
      return;
    }
    const shared = routeLink(safe, { mesh: false, hosts: [location.hostname] });
    const kind = preview || isFilePreview(safe) || shared.kind === 'share' ? 'preview' : isArtifact(safe) ? 'artifact' : 'link';
    add({ key: safe, kind, url: safe, label, at });
  };

  const visible = events.filter((event) => !event.hidden);
  for (const item of collectArtifacts(visible, task.localBrowserPages ?? [])) {
    if (item.kind === 'page') add({ key: item.key, kind: 'page', page: item, label: item.title, at: item.at });
    if (item.kind === 'local-browser') addLink({ label: item.title, url: item.url }, item.at, true);
  }
  for (const event of visible) {
    for (const link of foundIn(event)) addLink(link, event.at);
    if (event.kind === 'ask' || event.kind === 'done') {
      for (const path of event.media ?? []) {
        add({ key: `media:${path}`, kind: 'media', path, label: path.split('/').pop() || path, at: event.at });
      }
    }
  }
  for (const ref of task.prs ?? []) {
    const pr = prQuery(ref);
    if (pr?.repo) addLink({ label: '', url: `https://github.com/${pr.repo}/pull/${pr.num}` }, task.createdAt);
  }
  return [...outputs.values()].sort((a, b) => b.at - a.at);
}

const icons = { page: I.artifact, preview: I.globe, artifact: I.artifact, link: I.link, pr: I.branch, media: I.play, file: I.copy };

function outputName(output: Output) {
  if (output.label) return output.label;
  if (!('url' in output)) return '';
  const pr = output.url.match(PR_RE);
  return pr ? `${pr[1].split('/')[1]} #${pr[2]}` : output.url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

export function OutputsList({ taskId, outputs, filter, onFilter, expanded, onExpand, onPreview, onOpenFile }: {
  taskId: string;
  outputs: Output[];
  filter: OutputFilter;
  onFilter: (filter: OutputFilter) => void;
  expanded?: boolean;
  onExpand?: () => void;
  onPreview: (link: Link) => void;
  onOpenFile?: (path: string) => void;
}) {
  const tr = useT();
  const [page, setPage] = useState<Extract<ArtifactItem, { kind: 'page' }> | null>(null);
  const [media, setMedia] = useState<{ path: string; from: DOMRect } | null>(null);

  const kindLabel = {
    page: tr('Page'), preview: tr('Local browser'), artifact: tr('Artifact'), link: tr('Link'),
    pr: tr('Pull request'), media: tr('Media'), file: tr('File'),
  };
  const grouped: Record<OutputFilter, Output[]> = { all: outputs, links: [], media: [], files: [] };
  for (const output of outputs) {
    const category = output.kind === 'media' ? 'media' : output.kind === 'file' ? 'files' : 'links';
    grouped[category].push(output);
  }
  const matching = grouped[filter];
  const items = expanded ? matching : matching.slice(0, 4);
  const more = matching.length - items.length;

  const renderItem = (output: Output) => {
    const label = outputName(output);
    const Icon = icons[output.kind];
    const rawTarget = 'url' in output ? output.url : 'path' in output ? output.path : '';
    const target = rawTarget.replace(/^\/local-browser\/[^/]+\//, '').replace(/^https?:\/\//, '');
    const age = ago(output.at);
    const ageLabel = age === tr('now') ? tr('just now') : tr('{t} ago', { t: age });
    const tip = [kindLabel[output.kind], target && target !== label ? target : null].filter(Boolean).join(' · ');
    const body = expanded ? (
      <>
        <span className={`chat-output-icon ${output.kind}`} aria-hidden="true"><Icon /></span>
        <span className="chat-output-copy">
          <strong>{label}</strong>
          <small>{kindLabel[output.kind]} · {ageLabel}</small>
          {target && target !== label && <small className="chat-output-target mono">{target}</small>}
        </span>
        <span className="chat-output-arrow" aria-hidden="true"><I.arrowUpRight /></span>
      </>
    ) : (
      <>
        <span className={`chat-output-icon ${output.kind}`} aria-hidden="true"><Icon /></span>
        <span className="chat-output-title">{label}</span>
        <span className="chat-output-arrow" aria-hidden="true"><I.arrowUpRight /></span>
      </>
    );
    const open = (element: HTMLElement) => {
      if (output.kind === 'page') setPage(output.page);
      else if (output.kind === 'media') setMedia({ path: output.path, from: element.getBoundingClientRect() });
      else if (output.kind === 'file') onOpenFile?.(output.path);
      else if (output.kind === 'preview') onPreview({ label, url: output.url });
      else if (output.kind === 'artifact') viewArtifact({ label, url: output.url });
    };
    const rowClass = expanded ? 'bento-tile bento-nav chat-output-card' : 'chat-output-row';
    return output.kind === 'link' || output.kind === 'pr' ? (
      <a className={rowClass} href={output.url} target={appPage(output.url) ? undefined : '_blank'} rel="noreferrer" data-here title={tip}>{body}</a>
    ) : (
      <button className={rowClass} type="button" onClick={(event) => open(event.currentTarget)} title={tip}>{body}</button>
    );
  };

  return (
    <>
      <Segmented
        tabs
        className="chat-output-filters"
        label={tr('Filter outputs')}
        value={filter}
        onChange={onFilter}
        options={[
          { value: 'all', label: tr('All'), count: grouped.all.length },
          { value: 'links', label: tr('Links'), count: grouped.links.length },
          { value: 'media', label: tr('Media'), count: grouped.media.length },
          { value: 'files', label: tr('Files'), count: grouped.files.length },
        ]}
      />
      {items.length > 0 ? (
        <ul className={expanded ? 'chat-detail-outputs is-expanded' : 'chat-detail-outputs'}>
          {items.map((output) => <li key={output.key}>{renderItem(output)}</li>)}
        </ul>
      ) : <p className="chat-detail-meta" role="status">{tr('No outputs in this category')}</p>}
      {onExpand && more > 0 && (
        <Button variant="ghost" className="chat-outputs-more" onClick={onExpand}>
          {tr('+{n} more', { n: more })}
        </Button>
      )}
      {page && <FullView id={page.versions[page.versions.length - 1].id} taskId={taskId} title={page.title} versions={page.versions} onClose={() => setPage(null)} />}
      {media && <Lightbox paths={[media.path]} start={0} from={media.from} onClose={() => setMedia(null)} />}
    </>
  );
}
