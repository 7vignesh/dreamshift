// Instant UI: an action changes the task on screen at once; the service gets it in the background.
// The local change stays on top of the service's list until the service shows it (or after 15 s, or when the call fails).
import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, forgetKept, isViewOnly, keptRequest, sendKey, VIEW_ONLY, type ChatEvent, type KeptRequest, type Task, type VoiceMeta } from "./api.ts";
import { chatOf, useChats } from "./eventstore.ts";
import { clip } from "./imagerefs.ts";
import { afterPrevious } from "./sendorder.ts";
import { isMultiplayer, myId } from "./team.ts";
import { isLost, settle, type PendingMsg, type SendState } from "./unsent.ts";
import { AUTO_RESEND_MS, resendNow, stillKept } from "./outbox.ts";

export type TaskPatch = Partial<Pick<Task, "status" | "pending" | "remindAt" | "remindThen" | "busy" | "title" | "workflow" | "archivedAt" | "bot">> & { deleted?: true };
type Local = { patch: TaskPatch; at: number; seq: number };

const KEEP_MS = 15_000;

/** The local change and what an action does on the service (server/index.ts), in one place. */
export const patches = {
  /** Archive; on a Bot's chat (`t`) it is Back to Bots: idle, not archived (server bots.ts backToBots). Only End Bot ends a Bot. */
  archive: (t?: Pick<Task, "bot" | "channel" | "status">): TaskPatch =>
    t?.bot && !t.channel && t.status !== "archived"
      ? { status: "input", pending: null, remindAt: null, remindThen: null }
      : { status: "archived", pending: null, remindAt: null, remindThen: null, archivedAt: Date.now() },
  unarchive: (): TaskPatch => ({ status: "input", pending: "reply", remindAt: null }),
  remind: (t: Task, until: number): TaskPatch => ({ remindAt: until, ...(t.status === "archived" ? { status: "input" } : {}) }),
  unremind: (): TaskPatch => ({ remindAt: null, remindThen: null }),
  stop: (): TaskPatch => ({ busy: false, status: "input", pending: "stopped" }),
  resume: (): TaskPatch => ({ status: "working", pending: null }),
  unschedule: (): TaskPatch => ({ workflow: null }),
  // The server's cut (clip, routes/tasks.ts rename): never half an emoji, not even until it answers.
  rename: (title: string): TaskPatch => ({ title: clip(title, 90) }),
  reply: (mode: "wait" | "continue"): TaskPatch =>
    mode === "continue" ? { status: "working", pending: null, remindAt: null } : { status: "input", pending: "reply", remindAt: null },
  delete: (): TaskPatch => ({ deleted: true }),
};

/** My message as it shows before the service has it. Multiplayer: it carries me as its author (`person`), so the chat
 *  names me from the start; without it the row fell back to the task's owner until the service's copy came. */
export function localMessage(id: string, text: string, mode: "wait" | "continue", voice: VoiceMeta | undefined, person: string | null): Extract<ChatEvent, { kind: "user" }> {
  return { id, at: Date.now(), kind: "user", text, by: "person", mode, local: true, ...(person ? { person } : {}), ...(voice ? { voice } : {}) };
}

/** The service shows the change: the local copy can go. busy is not compared (the service sets it when the turn starts). */
function shows(t: Task | undefined, p: TaskPatch): boolean {
  if (p.deleted) return !t;
  if (!t) return true;
  if (p.status !== undefined && t.status !== p.status) return false;
  if (p.pending !== undefined && t.pending !== p.pending) return false;
  if (p.remindAt !== undefined && (t.remindAt ?? null) !== (p.remindAt ?? null)) return false;
  if (p.title !== undefined && t.title !== p.title) return false;
  if (p.workflow !== undefined && !!t.workflow?.jobs.length !== !!p.workflow?.jobs.length) return false;
  return true;
}

/** IDs of optimistically added tasks the service does not list yet (per-task fetches wait for creation). */
export function pendingAdded(added: readonly Pick<Task, "id">[], server: readonly Pick<Task, "id">[]): ReadonlySet<string> {
  const out = new Set<string>();
  if (!added.length) return out;
  const known = new Set(server.map((t) => t.id));
  for (const t of added) if (!known.has(t.id)) out.add(t.id);
  return out;
}

export function useOptimisticTasks(server: Task[]) {
  const [local, setLocal] = useState<Record<string, Local>>({});
  // New tasks the service does not list yet (a new task shows at once; its create call runs in the background).
  const [added, setAdded] = useState<Task[]>([]);
  const seq = useRef(0);
  useEffect(() => {
    setAdded((list) => (list.some((t) => server.some((s) => s.id === t.id)) ? list.filter((t) => !server.some((s) => s.id === t.id)) : list));
  }, [server]);

  // Drop local changes the service shows, and old ones.
  useEffect(() => {
    setLocal((all) => {
      const now = Date.now();
      let changed = false;
      const next = { ...all };
      for (const [id, l] of Object.entries(all)) {
        if (now - l.at > KEEP_MS || shows(server.find((t) => t.id === id), l.patch)) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : all;
    });
  }, [server]);
  useEffect(() => {
    const ids = Object.keys(local);
    if (!ids.length) return;
    const t = setTimeout(() => setLocal((all) => Object.fromEntries(Object.entries(all).filter(([, l]) => Date.now() - l.at <= KEEP_MS))), KEEP_MS + 100);
    return () => clearTimeout(t);
  }, [local]);

  const tasks = useMemo(() => {
    const fresh = added.filter((t) => !server.some((s) => s.id === t.id));
    if (!Object.keys(local).length) return fresh.length ? [...fresh, ...server] : server;
    const out: Task[] = [...fresh];
    for (const t of server) {
      const l = local[t.id];
      if (!l) out.push(t);
      else if (!l.patch.deleted) {
        const { deleted: _, ...p } = l.patch;
        out.push({ ...t, ...p, remindAt: "remindAt" in p ? p.remindAt : t.remindAt, updatedAt: Math.max(t.updatedAt, l.at) } as Task);
      }
    }
    return out;
  }, [server, local, added]);

  /** Show the change now, run the call in the background; a failed call takes the change back and throws. */
  const mutate = useCallback(async <T,>(id: string, patch: TaskPatch, call: () => Promise<T>): Promise<T> => {
    if (isViewOnly()) throw new Error(VIEW_ONLY);
    const mine = ++seq.current;
    setLocal((all) => ({ ...all, [id]: { patch: { ...all[id]?.patch, ...patch }, at: Date.now(), seq: mine } }));
    try {
      return await call();
    } catch (e) {
      setLocal((all) => {
        if (all[id]?.seq !== mine) return all;
        const next = { ...all };
        delete next[id];
        return next;
      });
      throw e;
    }
  }, []);

  /** Show a new task now, create it in the background; a failed call takes it out again and throws. */
  const add = useCallback(async (task: Task, call: () => Promise<Task>): Promise<Task> => {
    if (isViewOnly()) throw new Error(VIEW_ONLY);
    setAdded((list) => [task, ...list.filter((t) => t.id !== task.id)]);
    try {
      return await call();
    } catch (e) {
      setAdded((list) => list.filter((t) => t.id !== task.id));
      throw e;
    }
  }, []);

  const pending = useMemo(() => pendingAdded(added, server), [added, server]);

  return { tasks, mutate, add, pending };
}

/** A task the agent is working on or waiting to run: Stop (X) ends it. */
export const canStop = (t: Pick<Task, "busy" | "status">): boolean =>
  t.busy || t.status === "working";

/** A task the agent stopped on (the person's Stop, or an error it could not get past): Resume (X) lets it go on. */
export const canResume = (t: Pick<Task, "busy" | "status" | "pending">): boolean =>
  !t.busy && t.status === "input" && (t.pending === "error" || t.pending === "stopped");

/** Task actions for parts of the UI below App (the chat header, the stop buttons). */
export const TaskActions = createContext<{ stop: (t: Task) => unknown; resume: (t: Task) => unknown; rename: (t: Task, title: string) => unknown }>({
  stop: () => {},
  resume: () => {},
  rename: () => {},
});

// ---- Instant chat: a sent message, an answered card and a ticked to-do show at once ----

/** A change to one event, shown until the service's copy of that event changes (or after KEEP_MS). */
type LocalPatch = { patch: Record<string, unknown>; base: string; at: number; seq: number };
// `key`: the send's Idempotency-Key, made once: Retry sends the same, so a send that did arrive is not done twice.
// `firstAt`: when it was first sent (the outbox sends it again by itself for a day, outbox.ts). `autoAt`: its last
// automatic try. `req`: the request as it went out, for a message kept across a reload (the outbox, below).
type LocalMsg = PendingMsg & { call: (key: string) => Promise<unknown>; key: string; firstAt: number; autoAt?: number; req?: KeptRequest };
type LocalChat = { msgs: LocalMsg[]; patches: Record<string, LocalPatch> };

// ---- The outbox (docs/mesh.md "The outbox", outbox.ts): messages without an answer stay on this device ----

/** One kept message in local storage: enough to show it again and to send the same request with the same key. */
export type StoredMsg = { taskId: string; ev: Extract<ChatEvent, { kind: "user" }>; key: string; req: KeptRequest; firstAt: number; after: number };
const OUTBOX_KEY = "outbox:v1";
const OUTBOX_DAYS = 7;
function readOutbox(): StoredMsg[] {
  try {
    const list = JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? "[]") as StoredMsg[];
    // A message kept longer than a week (its task deleted, or never opened again) goes.
    return Array.isArray(list)
      ? list.filter((m) => m && typeof m.taskId === "string" && typeof m.key === "string" && m.req && m.ev?.kind === "user" && Date.now() - m.firstAt <= OUTBOX_DAYS * 86400000)
      : [];
  } catch {
    return [];
  }
}
/** Writes this window's kept messages; those another window of the app keeps (`owned` are this window's) stay. */
function writeOutbox(mine: StoredMsg[], owned: Set<string>) {
  try {
    const others = readOutbox().filter((m) => !owned.has(m.key));
    const all = [...others, ...mine];
    if (all.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(all));
    else localStorage.removeItem(OUTBOX_KEY);
  } catch {}
}
/** The newest event a chat has (the service's clock): its copy of a message sent now is newer (outbox.ts `after`). */
const newestAt = (evs: ChatEvent[] | undefined) => (evs ?? []).reduce((at, e) => Math.max(at, e.at), -1);
/** The kept messages of this device as local chats: "Not sent", sent again by the same request with the same key. */
export function restoreOutbox(list: StoredMsg[]): Record<string, LocalChat> {
  const out: Record<string, LocalChat> = {};
  for (const m of list) {
    const l = (out[m.taskId] ??= { msgs: [], patches: {} });
    l.msgs.push({
      // Its own id (the key): a new message of this page is local-1, local-2 …, as the old page's were.
      ev: { ...m.ev, id: `local-kept-${m.key}`, local: true },
      seen: new Set(),
      after: m.after,
      state: "failed",
      at: Date.now(),
      call: (key) => api.resend(m.req, key),
      key: m.key,
      firstAt: m.firstAt,
      req: m.req,
    });
  }
  return out;
}
/** What this window keeps: every message not settled yet whose request went out (one still uploading its files has
 *  none yet: its text goes into the draft when the page goes, as before). */
export function outboxOf(local: Record<string, LocalChat>): StoredMsg[] {
  const out: StoredMsg[] = [];
  for (const [taskId, l] of Object.entries(local))
    for (const m of l.msgs) {
      if (m.state === "sent") continue;
      const req = m.req ?? keptRequest(m.key);
      if (!req) continue;
      const { local: _l, sendState: _s, ...ev } = m.ev as typeof m.ev & { sendState?: unknown };
      out.push({ taskId, ev, key: m.key, req, firstAt: m.firstAt, after: m.after ?? -1 });
    }
  return out;
}

/** Thrown by `send` when the message stays in the chat as "Not sent" (with Retry): the caller keeps no draft of it. */
export class KeptUnsent extends Error {
  kept = true as const;
}

const empty = (l: LocalChat) => !l.msgs.length && !Object.keys(l.patches).length;

/** A chat with my changes on top: changed cards and my messages not in the service's copy yet. */
export function withLocal(evs: ChatEvent[], l: { msgs: PendingMsg[]; patches: Record<string, Pick<LocalPatch, "patch" | "at">> }): ChatEvent[] {
  const patched = Object.keys(l.patches).length
    ? evs.map((e) => {
        const p = l.patches[e.id];
        return p && Date.now() - p.at <= KEEP_MS ? ({ ...e, ...p.patch } as ChatEvent) : e;
      })
    : evs;
  return l.msgs.length
    ? [...patched, ...l.msgs.map((m) => ({ ...m.ev, sendState: m.state, ...(m.state === "failed" && "firstAt" in m && Date.now() - (m.firstAt as number) <= AUTO_RESEND_MS ? { resendsLater: true as const } : {}) }))]
    : patched;
}

/**
 * A message I send shows in the chat at once (marked `local` until the service has it); a change I make to a card
 * (answered, a to-do ticked) shows at once too. The service's events replace them as they come. A message whose call
 * did not get through (network, timeout, the service restarting) stays as "Not sent" with Retry; a refusal of the
 * service takes it back. A send whose answer got lost but whose event came counts as sent (unsent.ts `settle`).
 * `keep`: text of messages still not sent when the page goes (a reload): back into the reply box, never lost.
 *
 * The chats live in web/eventstore.ts. `events` holds only the chats of `watch` (the ones the app shows) and of the
 * tasks with local changes, so a live event of another task draws nothing; `eventsOf` reads any chat with my changes.
 */
export function useOptimisticEvents(watch: readonly string[], keep?: (taskId: string, text: string) => void, loadChat?: (taskId: string) => void) {
  // The outbox: messages this device kept without an answer (a reload, the app closed) show again as "Not sent".
  const [local, setLocal] = useState<Record<string, LocalChat>>(() => (typeof localStorage === "undefined" ? {} : restoreOutbox(readOutbox())));
  // Every key this window kept or took over: the window writes only those (another window keeps its own).
  const owned = useRef<Set<string> | null>(null);
  owned.current ??= new Set(Object.values(local).flatMap((l) => l.msgs.map((m) => m.key)));
  const watchKey = [...new Set([...watch, ...Object.keys(local)])].sort().join(" ");
  const ids = useMemo(() => (watchKey ? watchKey.split(" ") : []), [watchKey]);
  const server = useChats(ids);
  const seq = useRef(0);
  // One task's sends go one after the other (like WhatsApp): a text typed while a voice message or files still
  // upload reaches the service after them, so the chat's order is the order things were sent.
  const chains = useRef(new Map<string, Promise<unknown>>());
  const localRef = useRef(local);
  localRef.current = local;
  // When the last full load of each chat finished (App.tsx loadEvents, after every reconnect).
  const [synced, setSynced] = useState<Record<string, number>>({});

  // Drop what the service shows now: echoed messages, sent ones the service settled, events the service changed since,
  // old changes.
  const tidy = useCallback(() => {
    setLocal((all) => {
      let changed = false;
      const next: Record<string, LocalChat> = {};
      const now = Date.now();
      for (const [id, l] of Object.entries(all)) {
        const evs = chatOf(id) ?? [];
        const msgs = settle(l.msgs, evs, now, synced[id] ?? null, !isViewOnly()) as LocalMsg[];
        if (msgs.length !== l.msgs.length) {
          const left = new Set(msgs.map((m) => m.key));
          for (const m of l.msgs) if (!left.has(m.key)) forgetKept(m.key);
        }
        const patches = Object.fromEntries(
          Object.entries(l.patches).filter(([evId, p]) => {
            const ev = evs.find((e) => e.id === evId);
            return !!ev && JSON.stringify(ev) === p.base && now - p.at <= KEEP_MS;
          }),
        );
        if (msgs.length !== l.msgs.length || Object.keys(patches).length !== Object.keys(l.patches).length) changed = true;
        const n = { msgs, patches };
        if (!empty(n)) next[id] = n;
      }
      return changed ? next : all;
    });
  }, [synced]);
  useEffect(tidy, [server, tidy]);
  // Old changes and sent messages go also when no event comes.
  useEffect(() => {
    if (!Object.keys(local).length) return;
    const t = setTimeout(tidy, KEEP_MS + 100);
    return () => clearTimeout(t);
  }, [local, tidy]);
  // A reload with messages still not sent: their text goes back into the reply box.
  useEffect(() => {
    if (!keep) return;
    const away = () => {
      for (const [id, l] of Object.entries(localRef.current))
        for (const m of l.msgs) if (m.state !== "sent" && m.ev.text.trim() && !m.req && !keptRequest(m.key)) keep(id, m.ev.text);
      writeOutbox(outboxOf(localRef.current), owned.current!);
    };
    window.addEventListener("pagehide", away);
    return () => window.removeEventListener("pagehide", away);
  }, [keep]);

  // The outbox follows the chat: kept while not settled, gone once it is (also when the page goes, above).
  useEffect(() => {
    for (const l of Object.values(local)) for (const m of l.msgs) owned.current!.add(m.key);
    writeOutbox(outboxOf(local), owned.current!);
  }, [local]);
  // Another window of the app settled or took back (Edit, Delete) a kept message this window has too: it goes here
  // as well, so this window neither writes it back nor sends it.
  useEffect(() => {
    const changed = (e: StorageEvent) => {
      if (e.key !== OUTBOX_KEY && e.key !== null) return;
      const keys = (v: string | null) => {
        try {
          return new Set((JSON.parse(v ?? "[]") as StoredMsg[]).map((m) => m.key));
        } catch {
          return new Set<string>();
        }
      };
      const before = keys(e.oldValue);
      const now = keys(e.newValue);
      const gone = (m: LocalMsg) => m.state === "failed" && before.has(m.key) && !now.has(m.key);
      if (!Object.values(localRef.current).some((l) => l.msgs.some(gone))) return;
      setLocal((all) => {
        const next: Record<string, LocalChat> = {};
        for (const [id, l] of Object.entries(all)) {
          const n = { ...l, msgs: l.msgs.filter((m) => !gone(m)) };
          if (!empty(n)) next[id] = n;
        }
        return next;
      });
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);
  // When the connection to the service last came back (App.tsx sends the event on every reconnect; the same event
  // without `live` only asks for a fresh read and is no new connection).
  const [onlineSince, setOnlineSince] = useState(0);
  useEffect(() => {
    const on = (e: Event) => (e as CustomEvent<{ live?: boolean } | undefined>).detail?.live && setOnlineSince(Date.now());
    window.addEventListener("taskdesk:connected", on);
    return () => window.removeEventListener("taskdesk:connected", on);
  }, []);
  const asked = useRef(new Map<string, number>());
  // When each kept message (by key) last went out by itself.
  const tried = useRef(new Map<string, number>());

  const events = useMemo(() => {
    if (!Object.keys(local).length) return server;
    const out = { ...server };
    for (const [id, l] of Object.entries(local)) {
      const evs = server[id];
      if (evs) out[id] = withLocal(evs, l);
    }
    return out;
  }, [server, local]);
  /** Any loaded chat with my changes on top (not only the watched ones), read at the moment of the call. */
  const eventsOf = useCallback((taskId: string): ChatEvent[] | undefined => {
    const evs = chatOf(taskId);
    const l = localRef.current[taskId];
    return evs && l ? withLocal(evs, l) : evs;
  }, []);

  /** Show a change to one event now, run the call in the background; a failed call takes it back and throws. */
  const patch = useCallback(async <T,>(taskId: string, evId: string, change: Record<string, unknown>, call: () => Promise<T>): Promise<T> => {
    if (isViewOnly()) throw new Error(VIEW_ONLY);
    const ev = chatOf(taskId)?.find((e) => e.id === evId);
    const mine = ++seq.current;
    if (ev)
      setLocal((all) => {
        const l = all[taskId] ?? { msgs: [], patches: {} };
        const before = l.patches[evId];
        // A second change to the same event before the service answered: both stay until the service's copy changes.
        const p: LocalPatch = { patch: { ...before?.patch, ...change }, base: before?.base ?? JSON.stringify(ev), at: Date.now(), seq: mine };
        return { ...all, [taskId]: { ...l, patches: { ...l.patches, [evId]: p } } };
      });
    try {
      return await call();
    } catch (e) {
      setLocal((all) => {
        const l = all[taskId];
        if (l?.patches[evId]?.seq !== mine) return all;
        const patches = { ...l.patches };
        delete patches[evId];
        return { ...all, [taskId]: { ...l, patches } };
      });
      throw e;
    }
  }, []);

  const setState = (taskId: string, id: string, state: SendState) =>
    setLocal((all) => {
      const l = all[taskId];
      if (!l?.msgs.some((m) => m.ev.id === id)) return all;
      return { ...all, [taskId]: { ...l, msgs: l.msgs.map((m) => (m.ev.id === id ? { ...m, state, at: Date.now() } : m)) } };
    });
  const drop = (taskId: string, id: string) =>
    setLocal((all) => {
      const l = all[taskId];
      if (!l) return all;
      return { ...all, [taskId]: { ...l, msgs: l.msgs.filter((m) => m.ev.id !== id) } };
    });
  // Still in the chat as mine: not yet replaced by the service's copy of it.
  const stillLocal = (taskId: string, id: string) => !!localRef.current[taskId]?.msgs.some((m) => m.ev.id === id);

  /** Run one try of a local message's call, in the task's order; settles its state. */
  // A message that could not go out because the app went view only while it waited behind another send (one that got
  // no answer) stays "Not sent" and goes with the others after the reconnect, instead of going back into the reply
  // box; so does one of the outbox going again by itself (`kept`).
  const attempt = useCallback(async <T,>(taskId: string, id: string, call: (key: string) => Promise<T>, key: string, kept = false): Promise<T> => {
    const queued = kept || chains.current.has(taskId);
    const run = afterPrevious(chains.current.get(taskId), () => call(key));
    chains.current.set(taskId, run);
    void run.then(
      () => chains.current.get(taskId) === run && chains.current.delete(taskId),
      () => chains.current.get(taskId) === run && chains.current.delete(taskId),
    );
    try {
      const r = await run;
      setState(taskId, id, "sent");
      return r;
    } catch (e) {
      // Its event came meanwhile (the answer got lost on the way back, a restart): it was sent.
      await new Promise((ok) => setTimeout(ok, 0));
      if (!stillLocal(taskId, id)) return undefined as T;
      if (isLost(e) || (queued && (e as Error)?.message === VIEW_ONLY)) {
        setState(taskId, id, "failed");
        throw new KeptUnsent((e as Error).message);
      }
      drop(taskId, id);
      throw e;
    }
  }, []);

  /** Show the message (and the card as answered) now, send it in the background. A send that did not get through
   *  stays as "Not sent" (throws KeptUnsent); a refusal takes the message and the answer back and throws. */
  const send = useCallback(
    async <T,>(taskId: string, text: string, mode: "wait" | "continue", askId: string | undefined, call: (key: string) => Promise<T>, voice?: VoiceMeta): Promise<T> => {
      if (isViewOnly()) throw new Error(VIEW_ONLY);
      const id = `local-${++seq.current}`;
      const key = sendKey();
      const withAnswer = askId ? (k: string) => patch(taskId, askId, { answered: true }, () => call(k)) : call;
      const msg: LocalMsg = {
        ev: localMessage(id, text, mode, voice, isMultiplayer() ? myId() : null),
        seen: new Set((chatOf(taskId) ?? []).map((e) => e.id)),
        after: newestAt(chatOf(taskId)),
        state: "sending",
        at: Date.now(),
        call: withAnswer,
        key,
        firstAt: Date.now(),
      };
      setLocal((all) => {
        const l = all[taskId] ?? { msgs: [], patches: {} };
        return { ...all, [taskId]: { ...l, msgs: [...l.msgs, msg] } };
      });
      localRef.current = { ...localRef.current, [taskId]: { ...(localRef.current[taskId] ?? { msgs: [], patches: {} }), msgs: [...(localRef.current[taskId]?.msgs ?? []), msg] } };
      return attempt(taskId, id, withAnswer, key);
    },
    [patch, attempt],
  );

  /** Retry on a "Not sent" message: the same call again, with the same Idempotency-Key. */
  const retry = useCallback(
    async (taskId: string, id: string) => {
      if (isViewOnly()) throw new Error(VIEW_ONLY);
      const m = localRef.current[taskId]?.msgs.find((x) => x.ev.id === id);
      if (!m || m.state !== "failed") return;
      setState(taskId, id, "sending");
      await attempt(taskId, id, m.call, m.key);
    },
    [attempt],
  );

  // The outbox sends a "Not sent" message again by itself once the connection is back and its chat was loaded since
  // (a copy that did arrive has settled it by then): outbox.ts `resendNow`, the rule of every app.
  useEffect(() => {
    if (!onlineSince || isViewOnly()) return;
    const now = Date.now();
    const me = isMultiplayer() ? myId() : undefined;
    for (const [taskId, l] of Object.entries(local)) {
      const failed = l.msgs.filter((m) => m.state === "failed" && (!isMultiplayer() || m.ev.person === undefined || m.ev.person === me));
      if (!failed.length) continue;
      // A chat this window has not loaded (a message kept across a reload): load it, so its copies settle first.
      if (!chatOf(taskId) && loadChat && (asked.current.get(taskId) ?? 0) < onlineSince) {
        asked.current.set(taskId, now);
        loadChat(taskId);
        continue;
      }
      const loadedSince = (synced[taskId] ?? 0) >= onlineSince;
      // A copy in the chat settles a message here too, not only in `tidy` (whose update may not have landed yet).
      const kept = failed.filter((m) => m.after !== undefined);
      const left = new Set(stillKept(kept.map((m) => ({ text: m.ev.text, person: m.ev.person ?? null, after: m.after! })), chatOf(taskId) ?? []).map((i) => kept[i]));
      for (const m of failed) {
        if (m.after !== undefined && !left.has(m)) continue;
        // `m.at` is when it became "Not sent": one that failed on this very connection waits for the next one.
        if (!resendNow({ at: m.firstAt, state: m.state }, { now, online: true, loadedSince, triedSince: Math.max(tried.current.get(m.key) ?? 0, m.at) >= onlineSince })) continue;
        tried.current.set(m.key, now);
        setState(taskId, m.ev.id, "sending");
        void attempt(taskId, m.ev.id, m.call, m.key, true).catch((e) => {
          // Refused by the service (the task is gone, the card closed): the text goes back into the reply box.
          if (!(e instanceof KeptUnsent) && m.ev.text.trim()) keep?.(taskId, m.ev.text);
        });
      }
    }
  }, [local, synced, onlineSince, loadChat, attempt, keep]);

  /** Take a "Not sent" message out of the chat (Edit: its text goes back into the reply box). Returns its text. */
  const discard = useCallback((taskId: string, id: string): string | null => {
    const m = localRef.current[taskId]?.msgs.find((x) => x.ev.id === id);
    if (!m || m.state !== "failed") return null;
    drop(taskId, id);
    forgetKept(m.key);
    return m.ev.text;
  }, []);

  /** A task that went (its create failed): its messages go too. */
  const forget = useCallback((taskId: string) => setLocal((all) => (all[taskId] ? { ...all, [taskId]: { ...all[taskId], msgs: [] } } : all)), []);

  /** A full load of the task's chat finished (App.tsx): sent messages it does not show are settled. */
  const loaded = useCallback((taskId: string) => setSynced((s) => ({ ...s, [taskId]: Date.now() })), []);

  return { events, eventsOf, send, patch, retry, discard, loaded, forget };
}
