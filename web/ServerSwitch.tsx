// Several servers, one switch (docs: .claude/rules/multi-server.md). The desktop app keeps the saved servers in
// server.json (preload `servers()`, electron/servers.cjs) and starts again on the one picked; a plain browser keeps
// them in this origin's localStorage and goes to the other origin, the list handed over in the URL fragment
// (serverswitch.ts). The same `Servers` feeds Settings › Environments › Connection (the only list on screen), ⌘K and G S.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button, Dialog } from "./ui.tsx";
import { CloseButton } from "./surface.tsx";
import { Input } from "./components/ui/input.tsx";
import { useT } from "./i18n.ts";
import { useConfirm } from "./ConfirmDialog.tsx";
import { STORE_KEY, browserView, forget, mergeStores, normalizeAddress, readStore, serverSwitchIndex, switchHref, takeHandover, handoverTrust, withHere, type ServerItem, type ServerList, type StoredServer } from "./serverswitch.ts";
import { serverKey } from "./servers.ts";
import { REMOVED_EVENT } from "./connection.ts";

type DesktopServers = {
  servers?: () => Promise<ServerList>;
  switchServer?: (id: string) => Promise<boolean>;
  removeServer?: (id: string) => Promise<boolean>;
  signOut?: () => Promise<boolean>;
  deviceRemoved?: () => Promise<boolean>;
  addServer?: () => Promise<boolean>;
  nameServer?: (name: string) => Promise<boolean>;
  onServersChanged?: (cb: () => void) => () => void;
};
const desktopApp = (): DesktopServers | null => {
  const app = (window as Window & { dreamshiftApp?: DesktopServers }).dreamshiftApp;
  return app?.servers ? app : null;
};

/** The key that switches to the n-th saved server (1–9): the desktop app's menu and the browser alike. */
export const serverKeyLabel = (n: number) => (n >= 1 && n <= 9 ? `⌥⌘${n}` : "");
/** The quick server picker's key (a palette of the saved servers). */
export const SERVER_PICK_KEY = "G S";

export type Servers = ServerList & {
  /** The desktop app (true) or the browser's own list. */
  desktop: boolean;
  /** False in a desktop app window without the app's server calls: no switcher there (never the browser's way). */
  available: boolean;
  switchTo: (id: string) => void;
  remove: (id: string) => void;
  canRemove: (id: string) => boolean;
  /** The account menu's Sign out (desktop app only): this computer leaves the current server for real (the app asks
   *  first; its network node logs out, its saved entry goes), unlike `add`, which keeps the sign-in to come back.
   *  Null where there is nothing to sign out of (the browser, this computer's own service). */
  signOut: (() => void) | null;
  add: () => void;
  /** The browser's "Add server…" dialog is open. */
  adding: boolean;
  closeAdd: () => void;
  addAddress: (address: string) => string | null;
  /** The confirm dialog of these calls (App renders it once). */
  confirmUi: ReactNode;
};

function readLocal(): StoredServer[] {
  try {
    return readStore(localStorage.getItem(STORE_KEY));
  } catch {
    return [];
  }
}
function saveLocal(list: StoredServer[]) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
  } catch {
    // storage blocked: the list lives as long as the page
  }
}

/**
 * The saved servers of this device. `name`: this server's own name (GET /api/setup's hub on a server), kept for it.
 */
export function useServers(name: string): Servers {
  const tr = useT();
  const [confirmUi, ask] = useConfirm();
  const app = desktopApp();
  // Inside the desktop app the page never switches by itself (no localStorage list, no navigation to another origin):
  // without the app's calls (a window that has none, like the private one) there is simply no switcher.
  const inert = !app && navigator.userAgent.includes("Electron");
  const origin = window.location.origin;
  // A handed-over list from a server this origin does not know yet: asked once the page is up (handoverTrust).
  const [offer, setOffer] = useState<StoredServer[] | null>(null);
  const [local, setLocal] = useState<StoredServer[]>(() => {
    if (app || inert) return [];
    // A list handed over by the origin we came from (our own switch): it goes out of the URL in any case, and into our
    // list only when it came from a server we know (else after the person's yes, below; a stranger's link: never).
    const got = takeHandover(window.location.hash);
    let list = readLocal();
    if (got) {
      try {
        history.replaceState(history.state, "", `${window.location.pathname}${window.location.search}${got.hash}`);
      } catch {
        // a sandboxed page: the fragment stays
      }
      const trust = handoverTrust(got, document.referrer, list);
      if (trust === "merge") list = mergeStores(list, got.list);
      else if (trust === "ask") setTimeout(() => setOffer(got.list), 0);
    }
    list = withHere(list, origin);
    saveLocal(list);
    return list;
  });
  useEffect(() => {
    if (!offer) return;
    setOffer(null);
    const hosts = offer.map((s) => s.host).join(", ");
    void ask({ title: tr("Keep these servers in this browser's list?"), body: tr("To switch between them: {hosts}", { hosts }), action: tr("Keep"), danger: false }).then(
      (yes) =>
        yes &&
        setLocal((l) => {
          const next = withHere(mergeStores(l, offer), origin);
          saveLocal(next);
          return next;
        }),
    );
  }, [offer, origin, tr, ask]);
  const [fromApp, setFromApp] = useState<ServerList>({ list: [], current: null });
  const [adding, setAdding] = useState(false);

  const reload = useCallback(() => {
    if (!app?.servers) return;
    app.servers().then(setFromApp, () => {});
  }, [app]);
  useEffect(() => {
    if (!app) return;
    reload();
    return app.onServersChanged?.(reload);
  }, [app, reload]);

  // This server's own name, once it is known.
  useEffect(() => {
    if (!name) return;
    if (app?.nameServer) void app.nameServer(name).then(reload, () => {});
    else if (!app)
      setLocal((l) => {
        const next = withHere(l, origin, name);
        saveLocal(next);
        return next;
      });
  }, [name, app, origin, reload]);

  // Another tab of this origin changed the list.
  useEffect(() => {
    if (app) return;
    const on = (e: StorageEvent) => e.key === STORE_KEY && setLocal(withHere(readLocal(), origin));
    window.addEventListener("storage", on);
    return () => window.removeEventListener("storage", on);
  }, [app, origin]);

  const view = useMemo(() => (app ? fromApp : browserView(local, origin)), [app, fromApp, local, origin]);
  const here = app ? null : serverKey(origin);

  const switchTo = useCallback(
    (id: string) => {
      if (app?.switchServer) return void app.switchServer(id);
      const target = local.find((s) => s.id === id);
      if (!target || target.id === here) return;
      window.location.href = switchHref(target, local, origin);
    },
    [app, local, here],
  );
  const canRemove = useCallback((id: string) => (app ? id !== "local" : id !== here), [app, here]);
  const remove = useCallback(
    (id: string) => {
      if (app?.removeServer) return void app.removeServer(id).then(reload, () => {});
      const s = local.find((x) => x.id === id);
      // The caller asked first (Settings › Environments' Remove).
      if (!s || id === here) return;
      const next = forget(local, origin, id);
      saveLocal(next);
      setLocal(next);
    },
    [app, local, here, origin, reload],
  );
  const current = view.current;
  const signOut = useMemo(() => {
    if (!app || !current || current === "local") return null;
    // An app from before Sign out of its own: Remove of the current server does the same, under its own question.
    return () => void (app.signOut ? app.signOut() : app.removeServer?.(current))?.then(reload, () => {});
  }, [app, current, reload]);
  const add = useCallback(() => {
    if (app?.addServer) return void app.addServer();
    if (!inert) setAdding(true);
  }, [app, inert]);
  const addAddress = useCallback(
    (address: string) => {
      let url: string;
      try {
        url = normalizeAddress(address);
      } catch (e) {
        return tr((e as Error).message);
      }
      const next = withHere(local, url);
      saveLocal(next);
      setLocal(next);
      setAdding(false);
      if (serverKey(url) !== here) window.location.href = switchHref(next.find((s) => s.id === serverKey(url))!, next, origin);
      return null;
    },
    [local, here, tr],
  );

  // ⌥⌘1 – ⌥⌘9 (Ctrl+Alt outside the Mac): the n-th saved server. In the desktop app the menu has these keys.
  const listRef = useRef(view.list);
  listRef.current = view.list;
  useEffect(() => {
    if (app) return;
    const on = (e: KeyboardEvent) => {
      const n = serverSwitchIndex(e);
      if (!n) return;
      const s = listRef.current[n - 1];
      if (!s) return;
      e.preventDefault();
      if (!s.current) switchTo(s.id);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [app, switchTo]);

  const closeAdd = useCallback(() => setAdding(false), []);
  // The Dreamshift network's proxy said this computer was removed from the server (api.ts REMOVED_EVENT): the desktop
  // app checks that itself and signs out of it, instead of a page that only stops loading.
  useEffect(() => {
    if (!app?.deviceRemoved) return;
    const on = () => void app.deviceRemoved?.().catch(() => {});
    window.addEventListener(REMOVED_EVENT, on);
    return () => window.removeEventListener(REMOVED_EVENT, on);
  }, [app]);

  return useMemo(
    () => ({ ...view, desktop: !!app, available: !inert, switchTo, remove, canRemove, signOut, add, adding, closeAdd, addAddress, confirmUi }),
    [view, app, inert, switchTo, remove, canRemove, signOut, add, adding, closeAdd, addAddress, confirmUi],
  );
}

/** The browser's "Add server…": the address of another Dreamshift server; the page then goes there. */
export function AddServerDialog({ servers }: { servers: Servers }) {
  const t = useT();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(servers.addAddress(value));
  };
  return (
    <Dialog className="srv-add" onClose={servers.closeAdd}>
      <form onSubmit={submit}>
        <h2>{t("Add server")}</h2>
        <p className="dialog-lede">{t("The address of another Dreamshift server, as you open it in this browser. This browser keeps it in its list of servers.")}</p>
        <Input autoFocus value={value} onChange={(e) => (setValue(e.target.value), setError(null))} placeholder="https://taskdesk.example.com" aria-label={t("Server address")} spellCheck={false} aria-invalid={!!error || undefined} />
        {error && <p className="srv-add-error" role="alert">{error}</p>}
        <div className="dialog-bar">
          <span style={{ flex: 1 }} />
          <CloseButton onClose={servers.closeAdd} />
          <Button type="submit" variant="primary" disabled={!value.trim()}>
            {t("Add and open")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The palette's server commands (⌘K and the G S picker): switch to each other server, add one. */
export function serverCommands(servers: Servers, t: (k: string, v?: Record<string, string | number>) => string) {
  return [
    ...servers.list
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => !s.current)
      .map(({ s, i }) => ({
        id: `server:${s.id}`,
        label: s.needs ? t(s.needs === 1 ? "Switch to {server} ({n} needs you)" : "Switch to {server} ({n} need you)", { server: s.name, n: s.needs }) : t("Switch to {server}", { server: s.name }),
        group: "Servers",
        keys: serverKeyLabel(i + 1) || undefined,
        hint: s.host && s.host !== s.name ? s.host : undefined,
        run: () => servers.switchTo(s.id),
      })),
    ...(servers.available ? [{ id: "add-server", label: t("Add server…"), group: "Servers", hint: t("Another Dreamshift server; it joins your list"), run: servers.add }] : []),
  ];
}

export type { ServerItem };
