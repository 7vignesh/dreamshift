import { type Repeat } from './repeat.ts';

// A start can fail (or be undone) long after the next New task has opened.
// `id`: the task id of a start whose answer got lost (or that a reload cut off): Start again sends the same id, so a
// task that did start is not started twice (#2973, #2976; routes/tasks.ts: "the same id again is the same request").
// `files`: its uploaded files (useAttachments' `restore`), so the "[image #n]" in the text still has its file.
// `repeat`: the chosen schedule, so retrying a refused start does not silently run just once.
export type DraftFile = { path: string; image: boolean };
export type Draft = { text: string; project: string | null; folder?: string; files?: DraftFile[]; repeat?: Repeat; error?: string; id?: string };

// pagehide cannot wait for a batch of uploads. Keep the completed files in their original order
// even while another upload is pending. A normal failure can still wait for the whole batch.
export function startFiles(uploads: Promise<DraftFile | null>[]) {
  const done: (DraftFile | null)[] = [];
  const uploaded = () => done.filter((file): file is DraftFile => !!file);
  const settled = Promise.all(uploads.map(async (upload, i) => {
    done[i] = await upload;
  })).then(uploaded);
  return { uploaded, settled };
}

export type PendingStart = {
  project?: string;
  folder?: string;
  repeat?: Repeat;
  files?: ReturnType<typeof startFiles>;
};

/** A start's text back under New task (it failed, was taken back with Z, or the page went while it was on its way), with
 *  what came with it: the project and repeat of the start, the folder picked, the files uploaded, the error and the id
 *  (Start again sends the same id, #2973). */
export function startDraft(text: string, { project, repeat }: PendingStart, more: { folder?: string; files?: DraftFile[]; error?: string; id?: string } = {}): Draft {
  const { folder, files, error, id } = more;
  return { text, project: project ?? null, folder, ...(files?.length ? { files } : {}), ...(repeat ? { repeat } : {}), ...(error ? { error } : {}), ...(id ? { id } : {}) };
}

/** A start still on its way when the page goes: its uploaded files so far, under its id. */
export function interruptedStart(id: string, text: string, start: PendingStart): Draft {
  return startDraft(text, start, { id, folder: start.folder, files: start.files?.uploaded() });
}

// Keep edits in this tab if the browser blocks storage or runs out of space.
const unsaved = new Map<string, string | null>();
export const read = (k: string) => {
  if (unsaved.has(k)) return unsaved.get(k) ?? null;
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
export const write = (k: string, v: string | null) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
    unsaved.delete(k);
  } catch {
    unsaved.set(k, v);
  }
};
// Check the stored shape, not cron validity: even a refused cron must come back so the person can correct it.
function storedRepeat(value: unknown): Repeat | undefined {
  if (!value || typeof value !== 'object') return;
  const { kind, time, weekday, date, cron } = value as Partial<Repeat>;
  if (kind !== 'day' && kind !== 'weekday' && kind !== 'week' && kind !== 'month' && kind !== 'cron') return;
  if (typeof time !== 'string' || typeof cron !== 'string' || typeof weekday !== 'number' ||
      !Number.isInteger(weekday) || weekday < 0 || weekday > 6 || typeof date !== 'number' ||
      !Number.isInteger(date) || date < 1 || date > 28) return;
  return { kind, time, weekday, date, cron };
}

export const saveDraft = (text = '', project: string | null = null, folder?: string, id?: string, repeat?: Repeat) => {
  write('new-draft', text || null);
  write('new-draft:project', text ? project : null);
  write('new-draft:folder', text && folder ? folder : null);
  write('new-draft:id', text && id ? id : null);
  write('new-draft:repeat', text && repeat && repeat.kind !== 'off' ? JSON.stringify(repeat) : null);
};

// Choose once, on opening. A late failure never changes the text, selection or project under the cursor.
export function openDraft(waiting: Draft[], project: string | null = null): Draft {
  const text = read('new-draft');
  if (text) {
    const folder = read('new-draft:folder');
    const id = read('new-draft:id');
    let repeat: Repeat | undefined;
    try {
      repeat = storedRepeat(JSON.parse(read('new-draft:repeat') ?? 'null'));
    } catch {
      // An older or damaged storage entry must not lose the rest of the draft.
    }
    return { text, project: project ?? read('new-draft:project'), ...(folder && { folder }), ...(id ? { id } : {}), ...(repeat ? { repeat } : {}) };
  }
  return waiting.find((d) => !project || d.project === project) ?? { text: '', project };
}

const key = 'new-draft:waiting';

export function readWaiting(): Draft[] {
  try {
    const rows = JSON.parse(read(key) ?? '[]');
    return rows
      .filter((d: Draft) => d && typeof d.text === 'string' && d.text && (d.project === null || typeof d.project === 'string'))
      .map(({ text, project, folder, files, id, repeat }: Draft) => {
        const kept = Array.isArray(files) ? files.filter((f) => f && typeof f.path === 'string').map((f) => ({ path: f.path, image: !!f.image })) : [];
        const schedule = storedRepeat(repeat);
        return { text, project, ...(schedule ? { repeat: schedule } : {}), ...(typeof folder === 'string' && folder && { folder }), ...(kept.length ? { files: kept } : {}), ...(typeof id === 'string' && id ? { id } : {}) };
      });
  } catch {
    return [];
  }
}

export function saveWaiting(drafts: Draft[]) {
  // Only persist the draft, never the service's error.
  write(key, drafts.length ? JSON.stringify(drafts, ['text', 'project', 'folder', 'files', 'path', 'image', 'id', 'repeat', 'kind', 'time', 'weekday', 'date', 'cron']) : null);
}

/** A start the page left before it went through (a reload while it waited for uploads or its answer): its text waits
 *  under New task with its id, once (#2976). Never under the reply box of a task that may never exist. */
export function rescueStart(drafts: Draft[], d: Draft): Draft[] {
  // A repeated pagehide has the same start id. Different starts may have identical prompts.
  if (!d.text.trim() || drafts.some((x) => d.id ? x.id === d.id : !x.id && x.text.trim() === d.text.trim() && x.project === d.project)) return drafts;
  return [...drafts, d];
}

/** Drafts whose task started after all (its answer was lost, it shows in the list now): they wait no more. */
export function notStarted(drafts: Draft[], started: (id: string) => boolean): Draft[] {
  const left = drafts.filter((d) => !d.id || !started(d.id));
  return left.length === drafts.length ? drafts : left;
}

// The error a failed start left on its draft, as shown now. The offline refusal (api.ts VIEW_ONLY) is about the
// connection, not the draft: it shows only while the app is still view only and goes once Dreamshift is reachable again.
export function shownError(error: string | null | undefined, viewOnly: boolean, offlineText: string, folderChecked = false): string | null {
  if (!error) return null;
  if (error === offlineText && !viewOnly) return null;
  // The picker now shows the current branch or "Folder not found" beside the selection.
  if (folderChecked && error === 'This folder does not exist.') return null;
  return error;
}
