// Settings › Environments: every machine you have, as a map on top and a list under it (the pure rules: web/envmap.ts,
// cases envmap.cases.json; the phone apps' page: ios DevicesView.swift, android DevicesScreen.kt).
// The map draws the Dreamshift network as one soft area around this device and every device in it (the server, your
// computers and phones); an SSH environment sits outside it with an "SSH" line. Drag to move, the buttons or + − 0 to
// zoom, ⤢ (F) opens it full size over the page (Esc closes). A click on a device (on the map or in the list) shows it in
// the strip under the map with its actions: Use for new tasks, Switch to <server>, Remove (a second click confirms;
// an SSH environment comes back with Undo). Add (P, C, S, A; ⌘K) opens the existing flows: a phone's QR code, a
// computer's invite code (Network.tsx), the browser's or desktop app's Add server (ServerSwitch.tsx), the SSH form.
// Advanced (closed): Shared links and SSH over the Dreamshift network.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent, type ReactNode } from "react";
import { api, type MeshDevice, type PairedMacRow, type Place } from "./api.ts";
import { computerLabel } from "./device.ts";
import { ENV_EVENT, takeEnvironmentsAction } from "./envaction.ts";
import { usePlaces } from "./Places.tsx";
import { actionsFor, envDevices, fitView, GROUPS, layoutMap, placeSaveBody, removeTarget, zoomAt, type EnvAction, type EnvDevice, type EnvKind, type MapLayout, type View } from "./envmap.ts";
import { JoinBox, useMeshJoin, useMeshShares, useMeshSsh } from "./Network.tsx";
import { SetAdvanced } from "./Settings.tsx";
import type { Servers } from "./ServerSwitch.tsx";
import { I } from "./icons.tsx";
import { amAdmin } from "./team.ts";
import { record } from "./undo.ts";
import { agoText } from "./ago.ts";
import { ariaKeys } from "./keys.ts";
import { keyAway, Embedded, Surface } from "./surface.tsx";
import { useConfirm } from "./ConfirmDialog.tsx";
import { isTyping, inOverlay, escUsed } from "./typing.ts";
import { serverText, useT, useTN } from "./i18n.ts";
import { Badge, Button, Card, CloseX, Dot, IconButton, Kbd, Notice, Skeleton, SkeletonRows } from "./ui.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogOverlay, DialogPortal, DialogTitle } from "./components/ui/dialog.tsx";
import { Input } from "./components/ui/input.tsx";
import { Label } from "./components/ui/label.tsx";
import { MESH_COMMAND } from "./serverinfo.ts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";

type Flash = (text: string, opts?: { undo?: boolean }) => void;
type AddKind = "phone" | "computer" | "server" | "ssh";
type EnvUiAction = EnvAction | "rename";

const inElectron = navigator.userAgent.includes("Electron");
const onPhone = /iPhone|Android/.test(navigator.userAgent);
const KIND_ICON: Record<EnvKind, () => ReactNode> = { server: () => <I.server />, computer: () => <I.laptop />, phone: () => <I.phone />, ssh: () => <I.console /> };
/** The one command that sets up a server's Dreamshift network (docs/deploy.md, docs/mesh.md). */
const MESH_SETUP = MESH_COMMAND;
const ADD_KEYS: Record<AddKind, string> = { phone: "P", computer: "C", server: "S", ssh: "A" };

export function EnvironmentsPage({ flash, servers, mesh, places: placesOn, serverMode, hubName, onPairPhone, placement }: {
  flash: Flash;
  servers: Servers;
  /** the Dreamshift network is on (caps.mesh): its devices, Add phone and Add computer with a code */
  mesh: boolean;
  /** places are shown here (developer tools on, an admin or a place to pick): Use for new tasks, SSH environments */
  places: boolean;
  serverMode: boolean;
  hubName: string;
  /** without the network, Add phone opens the phone app's own pairing page */
  onPairPhone?: () => void;
  /** Where new tasks run (ComputerPlacement), after the list */
  placement?: ReactNode;
}) {
  const tr = useT();
  const tn = useTN();
  const admin = amAdmin();
  const { places, reload, setPlaces } = usePlaces();
  const [meshDevices, setMeshDevices] = useState<MeshDevice[]>([]);
  const [macs, setMacs] = useState<PairedMacRow[]>([]);
  // The map and the list wait for all three reads (places, network devices, paired computers), so phones and
  // computers never pop in under a list that looked complete. A failed read counts as answered.
  const [meshRead, setMeshRead] = useState(false);
  const [macsRead, setMacsRead] = useState(false);
  const loadMesh = useCallback(() => api.mesh().then((r) => setMeshDevices(r.devices), () => {}).finally(() => setMeshRead(true)), []);
  const loadMacs = useCallback(
    () =>
      api.mac().then(
        (r) =>
          setMacs(
            r.side === "server"
              ? (r.macs ?? (r.paired ? [{ ...r.paired, primary: true, online: r.online, host: r.host, since: r.since }] : []))
              : [],
          ),
        () => {},
      ).finally(() => setMacsRead(true)),
    [],
  );
  useEffect(() => {
    if (!mesh) return;
    void loadMesh();
    const t = setInterval(loadMesh, 10_000);
    return () => clearInterval(t);
  }, [mesh, loadMesh]);
  useEffect(() => {
    if (!serverMode) return;
    void loadMacs();
    const t = setInterval(loadMacs, 10_000);
    return () => clearInterval(t);
  }, [serverMode, loadMacs]);
  // Fresh states every 30 s: a machine that goes away turns its card dashed.
  useEffect(() => {
    const t = setInterval(() => void reload(true), 30_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const devices = useMemo(() => {
    const basePlaces = (places ?? []).map((p) => ({ ...p, name: serverText(p.name) }));
    const hasMyMac = basePlaces.some((p) => p.id === "my-mac");
    // Paired computers that are not on the Dreamshift network and not already shown as my-mac (e.g. an offline computer
    // or a second paired Mac) still appear under Computers and on the map.
    const extraMacPlaces = macs
      .filter((m) => !meshDevices.some((d) => d.id === m.id) && !(m.primary && hasMyMac))
      .map((m) => ({
        id: `mac:${m.id}`,
        name: computerLabel(m),
        mac: true,
        default: false,
        tasks: 0,
        status: { ok: m.online },
      }));
    return envDevices({
      places: [...basePlaces, ...extraMacPlaces],
      devices: meshDevices,
      servers: servers.available ? servers.list.map((s) => ({ id: s.id, name: s.name, host: s.host, current: s.current })) : [],
      hub: serverMode ? "server" : "me",
      hubName: tr(hubName),
      client: { kind: onPhone ? "phone" : "computer", name: tr(inElectron ? "This computer" : onPhone ? "This phone" : "This browser") },
    });
  }, [places, macs, meshDevices, servers, serverMode, hubName, tr]);
  const ctx = useMemo(() => ({ admin: admin && placesOn, canForget: (id: string) => servers.available && servers.canRemove(id) }), [admin, placesOn, servers]);
  const pairedMacId = useCallback(
    (d: EnvDevice): string | null =>
      d.place?.startsWith("mac:") ? d.place.slice(4) : d.place === "my-mac" ? (macs.find((m) => m.primary)?.id ?? macs[0]?.id ?? null) : null,
    [macs],
  );
  const actionsForUi = useCallback(
    (d: EnvDevice): EnvUiAction[] => {
      const list: EnvUiAction[] = [...actionsFor(d, ctx)];
      const macId = !d.device ? pairedMacId(d) : null;
      if (!d.me && macId && !list.includes("remove")) list.push("remove");
      const canRename = !!d.device || !!pairedMacId(d) || (d.kind === "ssh" && !!d.place && ctx.admin);
      if (canRename) {
        const rmIdx = list.indexOf("remove");
        if (rmIdx >= 0) list.splice(rmIdx, 0, "rename");
        else list.push("rename");
      }
      return list;
    },
    [ctx, pairedMacId],
  );
  const [sel, setSel] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<EnvDevice | null>(null);
  const [confirmUi, ask] = useConfirm();
  const [full, setFull] = useState(false);
  const [error, setError] = useState("");
  const selected = devices.find((d) => d.id === sel) ?? null;
  useEffect(() => {
    if (sel && !devices.some((d) => d.id === sel)) setSel(null);
  }, [devices, sel]);

  // Add: the phone's QR code and the computer's code (the network), the SSH form; Add server is the app's own.
  const joiner = useMeshJoin(flash);
  const [sshForm, setSshForm] = useState(false);
  const can: Record<AddKind, boolean> = { phone: mesh || !!onPairPhone, computer: mesh, server: servers.available, ssh: admin && placesOn };
  const add = useCallback(
    (k: AddKind) => {
      if (!can[k]) return;
      setError("");
      if (k !== "ssh") setSshForm(false);
      if (k === "phone") return mesh ? (setSshForm(false), void joiner.add("phone")) : onPairPhone?.();
      if (k === "computer") return void joiner.add("desktop");
      if (k === "server") return servers.add();
      joiner.close();
      setSshForm(true);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mesh, onPairPhone, servers, joiner.add, admin, placesOn],
  );
  // ⌘K and the page's keys: P C S A to add, F full size.
  useEffect(() => {
    const take = () => {
      const a = takeEnvironmentsAction();
      if (a === "expand") setFull(true);
      else if (a) add(a);
    };
    take();
    window.addEventListener(ENV_EVENT, take);
    return () => window.removeEventListener(ENV_EVENT, take);
  }, [add]);
  useEffect(() => {
    const on = (e: globalThis.KeyboardEvent) => {
      if (keyAway() || e.metaKey || e.ctrlKey || e.altKey || isTyping(e) || inOverlay(e) || full) return;
      const k = e.key.toLowerCase();
      const hit = (Object.keys(ADD_KEYS) as AddKind[]).find((x) => ADD_KEYS[x].toLowerCase() === k);
      if (hit && can[hit]) (e.preventDefault(), add(hit));
      else if (k === "f") (e.preventDefault(), setFull(true));
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });

  // The actions, the same from the strip and from a row's ⋯ menu.
  const makeDefault = (d: EnvDevice) => {
    const p = places?.find((x) => x.id === d.place);
    if (!p) return;
    const was = places?.find((x) => x.default)?.id ?? "mac";
    const name = d.me ? tr("this device") : d.name;
    if (was !== p.id) record(tr("New chats run on {name}", { name }), () => api.defaultPlace(was).then(() => reload()));
    setPlaces((l) => l?.map((x) => ({ ...x, default: x.id === p.id })) ?? l);
    flash(tr("New chats run on {name}.", { name }), { undo: was !== p.id });
    api.defaultPlace(p.id).catch((e) => (setError((e as Error).message), reload()));
  };
  const remove = (d: EnvDevice) => {
    const what = removeTarget(d, ctx);
    const macId = !d.device ? pairedMacId(d) : null;
    if (sel === d.id) setSel(null);
    if (what === "device" && d.device) {
      setMeshDevices((l) => l.filter((x) => x.id !== d.device));
      flash(tr("Removed {name}.", { name: d.name }));
      api.meshRemove(d.device).catch((e) => (setError((e as Error).message), void loadMesh()));
    } else if (macId) {
      setMacs((l) => l.filter((x) => x.id !== macId));
      flash(tr("Removed {name}.", { name: d.name }));
      api.macUnpair(macId).then(() => (void loadMacs(), void reload()), (e) => (setError((e as Error).message), void loadMacs(), void reload()));
    } else if (what === "place" && d.place) {
      const p = places?.find((x) => x.id === d.place) as Place | undefined;
      setPlaces((l) => l?.filter((x) => x.id !== d.place) ?? l);
      const undoPlace = p ? placeSaveBody(p, p.name) : null;
      if (undoPlace) record(tr("Removed {name}", { name: d.name }), () => api.addPlace(undoPlace).then(() => reload()));
      flash(tr("Removed {name}.", { name: d.name }), { undo: !!undoPlace });
      api.removePlace(d.place).catch((e) => (setError((e as Error).message), reload()));
    } else if (what === "server" && d.server) {
      servers.remove(d.server);
      flash(tr("Removed {name}.", { name: d.name }));
    }
  };
  const rename = async (d: EnvDevice, nextName: string) => {
    const clean = nextName.trim();
    if (!clean || clean === d.name) return;
    setError("");
    const prevName = d.name;
    const macId = pairedMacId(d);
    if (d.device) {
      const id = d.device;
      const r = await api.meshRename(id, clean);
      setMeshDevices((l) => l.map((x) => (x.id === id ? { ...x, name: r.name } : x)));
      if (d.place === "my-mac") {
        void loadMacs();
        void reload();
      }
      record(tr("Renamed to {name}.", { name: r.name }), () => api.meshRename(id, prevName).then(() => (void loadMesh(), d.place === "my-mac" ? (void loadMacs(), void reload()) : undefined)));
      flash(tr("Renamed to {name}.", { name: r.name }), { undo: true });
    } else if (macId) {
      const r = await api.macRename(macId, clean);
      if (r.side === "server" && r.macs) setMacs(r.macs);
      else void loadMacs();
      void reload();
      record(tr("Renamed to {name}.", { name: clean }), () => api.macRename(macId, prevName).then(() => (void loadMacs(), void reload())));
      flash(tr("Renamed to {name}.", { name: clean }), { undo: true });
    } else if (d.kind === "ssh" && d.place) {
      const p = places?.find((x) => x.id === d.place);
      const body = p ? placeSaveBody(p, clean) : null;
      if (!p || !body) return;
      await api.addPlace(body);
      void reload();
      const undoBody = placeSaveBody(p, prevName);
      record(tr("Renamed to {name}.", { name: clean }), () => (undoBody ? api.addPlace(undoBody).then(() => reload()) : Promise.resolve()));
      flash(tr("Renamed to {name}.", { name: clean }), { undo: true });
    }
  };
  const act = (d: EnvDevice, a: EnvUiAction) => {
    if (a === "use") makeDefault(d);
    else if (a === "switch" && d.server) servers.switchTo(d.server);
    else if (a === "rename") setRenaming(d);
    else if (a === "remove") void ask({ title: tr("Remove {name}?", { name: d.name }), action: tr("Remove") }).then((yes) => yes && remove(d));
  };
  const subOf = (d: EnvDevice, strip = false): ReactNode => {
    const host = window.location.host;
    if (d.me) {
      // This device: its network name; in the strip also the address this app talks to (it was the Connection block).
      const parts = [d.netName, strip && serverMode ? tr("Connected to {host}", { host }) : null].filter(Boolean);
      return parts.length ? parts.join(" · ") : null;
    }
    if (d.kind === "ssh") return d.ssh;
    if (d.state === "offline" && d.lastSeen) return tr("Last seen {when}", { when: agoText(Date.parse(d.lastSeen), Date.now(), { date: true }) });
    return d.netName ?? d.host;
  };

  const shown = devices.length > 0 && places !== null && (!mesh || meshRead) && (!serverMode || macsRead);
  return (
    <div className="env-page">
      <div className="mpage-head env-head">
        <h2>{tr("Environments")}</h2>
        <span className="mrow-fill" />
        <AddMenu can={can} busy={!!joiner.working} onAdd={add} />
      </div>
      {serverMode && !mesh && (
        // Without the server's own network nobody can join: Add phone and Add computer are not in the Add menu, and
        // phones paired before (over Tailscale, gone since TAS-298) no longer reach the server. Say why and how.
        <Notice tone="warn" inline className="env-no-mesh">
          {tn("This server has no Dreamshift network yet, so phones and other computers cannot join it, and a phone paired before no longer connects. An admin runs {cmd} once on the server (443/tcp and 3478/udp open from outside); then Add phone and Add computer show here.", {
            cmd: <code className="mono">{MESH_SETUP}</code>,
          })}
        </Notice>
      )}
      {joiner.join && <JoinBox join={joiner.join} flash={flash} onClose={joiner.close} />}
      {sshForm && <SshForm onClose={() => setSshForm(false)} onAdded={(p) => (reload(), setSshForm(false), p.status.ok ? flash(tr("Added {name}.", { name: p.name })) : setError(`${p.name}: ${p.status.error}`))} />}
      {(error || joiner.error) && (
        <Notice tone="danger" inline>
          {error || joiner.error}
        </Notice>
      )}
      <div className="mgroup env-map-box">
        {shown ? (
          <EnvMap devices={devices} sel={sel} onSel={setSel} onFull={() => setFull(true)} />
        ) : (
          <SkeletonRows variant="settings" rows={3} label={tr("Checking the environments…")} leading="icon" trailing="value" />
        )}
        <Detail d={selected} actions={selected ? actionsForUi(selected) : []} sub={selected ? subOf(selected, true) : null} onAct={act} />
      </div>
      {confirmUi}
      {renaming && <RenameDeviceDialog device={renaming} onClose={() => setRenaming(null)} onSave={(name) => rename(renaming, name)} />}
      {shown && <DeviceList devices={devices} sel={sel} onSel={(id) => setSel((s) => (s === id ? null : id))} actionsForUi={actionsForUi} onAct={act} subOf={subOf} />}
      {placement}
      <EnvAdvanced flash={flash} mesh={mesh} hubName={devices.find((d) => d.place === "mac")?.name ?? tr(hubName)} />
      {full && (
        <FullMap onClose={() => setFull(false)}>
          <EnvMap devices={devices} sel={sel} onSel={setSel} full />
          <Detail d={selected} actions={selected ? actionsForUi(selected) : []} sub={selected ? subOf(selected, true) : null} onAct={act} />
        </FullMap>
      )}
    </div>
  );
}

/** The black Add button and its menu: each item opens a flow that already exists. */
function AddMenu({ can, busy, onAdd }: { can: Record<AddKind, boolean>; busy?: boolean; onAdd: (k: AddKind) => void }) {
  const tr = useT();
  const items: { k: AddKind; icon: ReactNode; label: string }[] = [
    { k: "phone", icon: <I.phone />, label: tr("Add phone") },
    { k: "computer", icon: <I.laptop />, label: tr("Add computer") },
    { k: "server", icon: <I.server />, label: tr("Add server") },
    { k: "ssh", icon: <I.console />, label: tr("Add SSH environment") },
  ];
  const list = items.filter((it) => can[it.k]);
  if (!list.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="primary" size="sm" busy={busy} className="env-add" tip={tr("Add a phone, computer, server or SSH environment")} aria-haspopup="menu">
          <I.plus /> {tr("Add")} <span className="env-chev"><I.chevronDown /></span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="env-add-menu" aria-label={tr("Add")}>
        {list.map((it) => (
          <span key={it.k} className="contents">
            {it.k === "ssh" && list.length > 1 && <DropdownMenuSeparator />}
            <DropdownMenuItem className="env-add-item" onSelect={() => onAdd(it.k)} aria-keyshortcuts={ariaKeys(ADD_KEYS[it.k])}>
              {it.icon}
              <span>{it.label}</span>
              <Kbd hint>{ADD_KEYS[it.k]}</Kbd>
            </DropdownMenuItem>
          </span>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Add SSH environment: a name and the SSH host, checked on Add (the existing POST /api/places). */
function SshForm({ onClose, onAdded }: { onClose: () => void; onAdded: (p: Place) => void }) {
  const tr = useT();
  const uid = useId();
  const sshExample = "user@gpu.example.com";
  const [name, setName] = useState("");
  const [ssh, setSsh] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    if (!name.trim() || !ssh.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      onAdded(await api.addPlace({ name: name.trim(), ssh: ssh.trim() }));
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <div
      className="mgroup env-add-box"
      onKeyDown={(e) => {
        if (e.key === "Escape") (escUsed(e), onClose());
        else if (e.key === "Enter") (e.preventDefault(), void submit());
      }}
    >
      <div className="mgroup-head">
        <span className="mgroup-text">
          <span className="mgroup-title">{tr("Add SSH environment")}</span>
        </span>
        <span className="mgroup-actions">
          <CloseX label={tr("Close")} tip={tr("Close · Esc")} onClick={onClose} />
        </span>
      </div>
      <div className="mrow">
        <div className="mrow-form models-edit place-add">
          <Label htmlFor={`${uid}-name`}>
            {tr("Name")}
            <Input id={`${uid}-name`} autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="gpu-box" spellCheck={false} />
          </Label>
          <Label htmlFor={`${uid}-ssh`}>
            {tr("SSH host (alias from ~/.ssh/config or user@host)")}
            <Input id={`${uid}-ssh`} value={ssh} onChange={(e) => setSsh(e.target.value)} placeholder={sshExample} spellCheck={false} />
          </Label>
          {error && <Notice tone="danger" inline>{error}</Notice>}
          <div className="mrow-actions">
            <Button variant="ghost" size="sm" onClick={onClose} kbd="esc">
              {tr("Cancel")}
            </Button>
            <Button variant="primary" size="sm" busy={busy} disabled={!busy && (!name.trim() || !ssh.trim())} onClick={() => void submit()} kbd="↵">
              {busy ? tr("Checking…") : tr("Add and check")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function StateBadge({ d }: { d: EnvDevice }) {
  const tr = useT();
  if (d.state === "working")
    return (
      <Badge tone="ok">
        <Dot tone="ok" size="sm" pulse />
        {d.tasks === 1 ? tr("Working · 1 chat") : tr("Working · {n} chats", { n: d.tasks })}
      </Badge>
    );
  if (d.state === "online") return <Badge>{tr("Online")}</Badge>;
  if (d.state === "offline") return <Badge tone="outline" className="env-off">{tr("Offline")}</Badge>;
  return null;
}

const Tile = ({ d }: { d: EnvDevice }) => <span className={`env-tile ${d.me ? "me" : ""} ${d.state === "offline" ? "off" : ""}`}>{KIND_ICON[d.kind]()}</span>;

/** Rename a device (mesh device, paired computer or SSH environment). */
function RenameDeviceDialog({ device, onClose, onSave }: { device: EnvDevice; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const tr = useT();
  const uid = useId();
  const [name, setName] = useState(device.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    const clean = name.trim();
    if (!clean || clean === device.name || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSave(clean);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogPortal>
        <DialogOverlay onClick={(e) => (e.target === e.currentTarget && !busy ? onClose() : undefined)}>
          <DialogContent
            className="max-w-[420px]"
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") (e.preventDefault(), void submit());
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <DialogTitle>{tr("Rename {name}", { name: device.name })}</DialogTitle>
            <DialogDescription className="sr-only">{tr("Choose a new name for this device.")}</DialogDescription>
            <Label htmlFor={`${uid}-rename`}>
              {tr("Name")}
              <Input
                id={`${uid}-rename`}
                autoFocus
                value={name}
                maxLength={80}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setName(e.target.value)}
                spellCheck={false}
              />
            </Label>
            {error && <Notice tone="danger" inline>{error}</Notice>}
            <DialogFooter>
              <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
                {tr("Cancel")}
              </Button>
              <Button variant="primary" size="sm" busy={busy} disabled={!busy && (!name.trim() || name.trim() === device.name)} onClick={() => void submit()}>
                {tr("Rename")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  );
}

/** The buttons of the strip under the map. */
function ActionButtons({ d, actions, onAct }: { d: EnvDevice; actions: EnvUiAction[]; onAct: (d: EnvDevice, a: EnvUiAction) => void }) {
  const tr = useT();
  return (
    <>
      {actions.map((a) =>
        a === "use" ? (
          <Button key={a} size="sm" disabled={d.isDefault} onClick={() => onAct(d, a)} tip={d.isDefault ? tr("New chats run here") : undefined}>
            {d.isDefault ? <I.check /> : <I.arrowRight />} {d.isDefault ? tr("Used for new chats") : tr("Use for new chats")}
          </Button>
        ) : a === "switch" ? (
          <Button key={a} size="sm" onClick={() => onAct(d, a)}>
            <I.swap /> {tr("Switch to {name}", { name: d.name })}
          </Button>
        ) : a === "rename" ? (
          <Button key={a} size="sm" onClick={() => onAct(d, a)}>
            <I.pencil /> {tr("Rename")}
          </Button>
        ) : (
          <Button key={a} size="sm" variant="danger" className="env-remove" onClick={() => onAct(d, a)}>
            <I.trash /> {tr("Remove")}
          </Button>
        ),
      )}
    </>
  );
}

function Detail({ d, actions, sub, onAct }: { d: EnvDevice | null; actions: EnvUiAction[]; sub: ReactNode; onAct: (d: EnvDevice, a: EnvUiAction) => void }) {
  const tr = useT();
  return (
    <div aria-live="polite">
      {d && (
        <div className="env-detail">
          <Tile d={d} />
          <div className="env-dt">
            <div className="env-dname">
              <span className="env-dname-t">{d.name}</span>
              {d.me && <Badge tone="now" size="sm">{tr("This device")}</Badge>}
              <StateBadge d={d} />
            </div>
            {sub && <div className={`env-dsub ${d.me ? "mono" : ""}`}>{sub}</div>}
          </div>
          {actions.length > 0 && (
            <div className="env-acts">
              <ActionButtons d={d} actions={actions} onAct={onAct} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The list under the map: one box, a group per kind; a row selects its device on the map and has the same actions. */
function DeviceList({ devices, sel, onSel, actionsForUi, onAct, subOf }: {
  devices: EnvDevice[];
  sel: string | null;
  onSel: (id: string) => void;
  actionsForUi: (d: EnvDevice) => EnvUiAction[];
  onAct: (d: EnvDevice, a: EnvUiAction) => void;
  subOf: (d: EnvDevice) => ReactNode;
}) {
  const tr = useT();
  const groupLabels: Record<EnvKind, string> = { server: tr("Servers"), computer: tr("Computers"), phone: tr("Phones"), ssh: tr("SSH environments") };
  return (
    <div className="mgroup env-list">
      {GROUPS.map((k) => {
        const rows = devices.filter((d) => d.kind === k);
        if (!rows.length) return null;
        return (
          <div key={k} className="env-group" role="group" aria-label={groupLabels[k]}>
            <div className="mgroup-head env-ghead">{groupLabels[k]}</div>
            {rows.map((d) => {
              const sub = subOf(d);
              const actions = actionsForUi(d);
              return (
                <div
                  key={d.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={sel === d.id}
                  className={`env-row ${d.state} ${d.me ? "me" : ""} ${sel === d.id ? "sel" : ""}`}
                  onClick={() => onSel(d.id)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") (e.preventDefault(), onSel(d.id));
                  }}
                >
                  <Tile d={d} />
                  <div className="env-dt">
                    <div className="env-dname">
                      <span className="env-dname-t">{d.name}</span>
                      {d.me && <Badge tone="now" size="sm">{tr("This device")}</Badge>}
                    </div>
                    {sub && <div className="env-dsub">{sub}</div>}
                  </div>
                  <div className="env-badges">
                    {d.isDefault && (
                      <Badge tone="outline" tip={tr("New chats run here")}>
                        <I.arrowRight /> {tr("New chats")}
                      </Badge>
                    )}
                    <StateBadge d={d} />
                  </div>
                  <span className="env-more" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                    {actions.length > 0 && <RowActions d={d} actions={actions} onAct={onAct} />}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

/** A row's ⋯ menu: the strip's actions; Remove asks first in a dialog. */
function RowActions({ d, actions, onAct }: { d: EnvDevice; actions: EnvUiAction[]; onAct: (d: EnvDevice, a: EnvUiAction) => void }) {
  const tr = useT();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton size="sm" label={tr("More for {label}", { label: d.name })} tip={tr("Actions")}>
          <I.more />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label={tr("More for {label}", { label: d.name })}>
        <DropdownMenuLabel>{d.name}</DropdownMenuLabel>
        {actions.map((a, i) =>
          a === "use" ? (
            <DropdownMenuItem key={a} disabled={d.isDefault} onSelect={() => onAct(d, a)}>
              {d.isDefault ? <I.check /> : <I.arrowRight />}
              {d.isDefault ? tr("Used for new chats") : tr("Use for new chats")}
            </DropdownMenuItem>
          ) : a === "switch" ? (
            <DropdownMenuItem key={a} onSelect={() => onAct(d, a)}>
              <I.swap />
              {tr("Switch to {name}", { name: d.name })}
            </DropdownMenuItem>
          ) : a === "rename" ? (
            <DropdownMenuItem key={a} onSelect={() => onAct(d, a)}>
              <I.pencil />
              {tr("Rename")}
            </DropdownMenuItem>
          ) : (
            <span key={a} className="contents">
              {i > 0 && <DropdownMenuSeparator />}
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => onAct(d, a)}
              >
                <I.trash />
                {tr("Remove")}
              </DropdownMenuItem>
            </span>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The map: the world (web/envmap.ts layoutMap) scaled to the view; drag to move, zoom with the buttons, + − 0 or
 *  ⌘/Ctrl + wheel, arrows pick the next device. `full`: the full-size view (fills its box, fits the whole map). */
function EnvMap({ devices, sel, onSel, onFull, full = false }: { devices: EnvDevice[]; sel: string | null; onSel: (id: string | null) => void; onFull?: () => void; full?: boolean }) {
  const tr = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // ⌘/Ctrl + wheel (a trackpad pinch) zooms the map, not the page: React's wheel listener is passive, so a native one.
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      moved.current = true;
      setV((cur) => zoomAt(cur, e.deltaY < 0 ? 1.1 : 1 / 1.1, { x: e.clientX - r.left, y: e.clientY - r.top }));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => (ro.disconnect(), el.removeEventListener("wheel", wheel));
  }, []);
  const wide = full ? size.w >= 600 && size.w / Math.max(1, size.h) > 0.9 : size.w >= 600;
  const L: MapLayout = useMemo(() => layoutMap(devices, wide), [devices, wide]);
  const home = fitView({ w: size.w, h: size.h }, { w: L.w, h: L.h }, full);
  const [v, setV] = useState<View>({ s: 1, x: 0, y: 0 });
  const moved = useRef(false);
  const fit = useCallback(() => {
    moved.current = false;
    setV({ s: home.s, x: home.x, y: home.y });
  }, [home.s, home.x, home.y]);
  useEffect(() => {
    if (!moved.current) setV({ s: home.s, x: home.x, y: home.y });
  }, [home.s, home.x, home.y]);
  const zoom = (f: number) => {
    moved.current = true;
    setV((cur) => zoomAt(cur, f, { x: size.w / 2, y: (full ? size.h : home.h) / 2 }));
  };
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; on: boolean } | null>(null);
  const [grabbing, setGrabbing] = useState(false);
  const down = (e: RPointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, [role=button]")) return;
    drag.current = { x: e.clientX, y: e.clientY, vx: v.x, vy: v.y, on: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const move = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.on && Math.hypot(dx, dy) < 4) return;
    if (!d.on) (d.on = true, setGrabbing(true));
    moved.current = true;
    setV((cur) => ({ ...cur, x: d.vx + dx, y: d.vy + dy }));
  };
  const up = () => {
    drag.current = null;
    setGrabbing(false);
  };
  const order = devices.filter((d) => L.nodes[d.id]).map((d) => d.id);
  const keys = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input")) return;
    if (e.key === "+" || e.key === "=") zoom(1.2);
    else if (e.key === "-") zoom(1 / 1.2);
    else if (e.key === "0") fit();
    else if (e.key.toLowerCase() === "f" && onFull && !e.ctrlKey && !e.metaKey && !e.altKey) onFull();
    else if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowUp") {
      const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
      const i = sel ? order.indexOf(sel) : -1;
      onSel(order[Math.min(order.length - 1, Math.max(0, i + step))] ?? null);
    } else if (e.key === "Escape" && sel && !full) {
      escUsed(e);
      onSel(null);
    } else return;
    e.preventDefault();
  };
  const byId = new Map(devices.map((d) => [d.id, d]));
  return (
    <div className="env-map-frame">
      <div className="env-tools">
        <span className="env-zoom" role="group" aria-label={tr("Zoom")}>
          <IconButton size="sm" label={tr("Zoom out")} tip={tr("Zoom out · −")} onClick={() => zoom(1 / 1.2)}>
            <I.minus />
          </IconButton>
          <IconButton size="sm" label={tr("Zoom in")} tip={tr("Zoom in · +")} onClick={() => zoom(1.2)}>
            <I.plus />
          </IconButton>
          <IconButton size="sm" label={tr("Fit")} tip={tr("Fit · 0")} onClick={fit}>
            <I.fit />
          </IconButton>
        </span>
        {onFull && (
          <span className="env-zoom solo">
            <IconButton size="sm" label={tr("Show the map full size")} tip={tr("Show the map full size · F")} aria-keyshortcuts="F" onClick={onFull}>
              <I.expand />
            </IconButton>
          </span>
        )}
      </div>
      <div
        ref={ref}
        className={`env-map ${full ? "full" : ""} ${grabbing ? "grabbing" : ""}`}
        style={full ? undefined : { height: home.h || undefined }}
        role="group"
        aria-label={tr("Map of the Dreamshift network")}
        tabIndex={0}
        onKeyDown={keys}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onLostPointerCapture={up}
      >
        {size.w > 0 && (
          <div className="env-stage" style={{ width: L.w, height: L.h, transform: `translate(${v.x}px, ${v.y}px) scale(${v.s})` }}>
            <svg /* design-lint: allow the map draws its network area and lines, not an icon */ className="env-lines" width={L.w} height={L.h} aria-hidden="true">
              <rect className="env-area" x={L.area.x} y={L.area.y} width={L.area.w} height={L.area.h} rx={L.area.r} />
              {L.lines.map((l) => (
                <line key={l.id} className={`env-line ${l.state}`} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />
              ))}
            </svg>
            <span className="env-area-label" style={{ left: L.label.x, top: L.label.y }}>
              <I.shield /> {tr("Dreamshift network")}
            </span>
            {L.pills.map((p) => (
              <span key={p.id} className="env-pill" style={{ left: p.x, top: p.y }}>
                SSH
              </span>
            ))}
            {Object.entries(L.nodes).map(([id, p]) => {
              const d = byId.get(id);
              if (!d) return null;
              const name = d.me ? tr("This device") : d.name;
              const working = d.tasks === 1 ? tr("Working · 1 chat") : tr("Working · {n} chats", { n: d.tasks });
              const sub = d.me ? (d.netName ?? (d.name !== name ? d.name : "")) : d.state === "working" ? working : d.state === "online" ? tr("Online") : tr("Offline");
              const visibleSub = !wide && !d.me && d.state === "working"
                ? (d.tasks === 1 ? tr("1 chat") : tr("{n} chats", { n: d.tasks }))
                : sub;
              return (
                <Card
                  key={id}
                  size="sm"
                  selected={sel === id}
                  className={`env-node ${d.state} ${d.me ? "me" : ""}`}
                  style={{ left: p.x - L.cardW / 2, top: p.y - L.cardH / 2, width: L.cardW, height: L.cardH }}
                  aria-pressed={sel === id}
                  aria-label={[name, sub, d.isDefault && tr("New chats run here")].filter(Boolean).join(", ")}
                  data-tip={d.name}
                  onClick={() => onSel(sel === id ? null : id)}
                >
                  <Tile d={d} />
                  <span className="env-node-text">
                    <b>{name}</b>
                    {sub && (
                      <small className={d.me ? "mono" : d.state === "working" ? "working" : ""}>
                        {d.state === "working" && !d.me && <Dot tone="ok" size="sm" pulse />}
                        <span>{visibleSub}</span>
                      </small>
                    )}
                  </span>
                  {d.isDefault && <span className="env-tag" aria-hidden="true"><I.check /></span>}
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/** The map full size over the settings pane: Esc or ✕ closes it. */
function FullMap({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const tr = useT();
  return (
    <Embedded.Provider value={false}>
      <Surface
        onClose={onClose}
        className="env-full"
        aria-label={tr("Map of the Dreamshift network")}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !inOverlay(e.nativeEvent)) {
            escUsed(e);
            onClose();
          }
        }}
      >
        <div className="env-full-head">
          <h2>{tr("Environments")}</h2>
          <span className="mrow-fill" />
          <IconButton label={tr("Close")} tip={tr("Close · Esc")} onClick={onClose}>
            <I.close />
          </IconButton>
        </div>
        {children}
      </Surface>
    </Embedded.Provider>
  );
}

/** Advanced, closed at first: the ports shared on the network and the desktop app's SSH command. */
function EnvAdvanced({ flash, mesh, hubName }: { flash: Flash; mesh: boolean; hubName: string }) {
  const tr = useT();
  const sh = useMeshShares(flash, true);
  const ssh = useMeshSsh();
  const copySsh = async () => {
    if (!ssh) return;
    await navigator.clipboard.writeText(ssh.command);
    flash(tr("SSH command copied"));
  };
  return (
    <SetAdvanced>
      <div className="mgroup-head env-ghead" data-tip={tr("Local ports shared only on this server's network. They do not work outside the network.")}>
        {tr("Shared links")}
      </div>
      {sh.shares === null && <Skeleton className="sk-inline-val" />}
      {sh.shares?.length === 0 && <div className="mrow set-row muted">{tr("No shared links open.")}</div>}
      {sh.shares?.map((s) => (
        <div key={s.id} className="env-row link" data-tip={s.link}>
          <span className="env-tile"><I.link /></span>
          <div className="env-dt">
            <div className="env-dname"><span className="env-dname-t">{s.label}</span></div>
            <div className="env-dsub">{s.people.length ? tr("Port {port} · {people}", { port: s.port, people: s.people.join(", ") }) : tr("Port {port} · Only you", { port: s.port })}</div>
          </div>
          <span className="env-link-acts">
            <Button size="sm" variant="ghost" onClick={() => sh.open(s)}>
              <I.external /> {tr("Open")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void sh.copy(s)}>
              <I.copy /> {tr("Copy link")}
            </Button>
            <Button size="sm" variant="danger" className="env-remove" busy={sh.stopping === s.id} onClick={() => void sh.stop(s)}>
              <I.stop /> {tr("Stop")}
            </Button>
          </span>
        </div>
      ))}
      {sh.error && <Notice tone="danger" inline>{sh.error}</Notice>}
      {mesh && ssh && (
        <>
          <div className="mgroup-head env-ghead" data-tip={tr("Reaches this server's SSH port through the desktop app while it is open; your SSH key still decides access")}>
            {tr("SSH over the Dreamshift network")}
          </div>
          <div className="env-row link">
            <span className="env-tile"><I.console /></span>
            <div className="env-dt">
              <div className="env-dname"><span className="env-dname-t">{tr("SSH to {name}", { name: hubName })}</span></div>
              <div className="env-dsub"><code className="mono">{ssh.command}</code></div>
            </div>
            <span className="env-link-acts">
              <Button size="sm" variant="ghost" onClick={() => void copySsh()} tip={tr("Copy the SSH command for this computer")}>
                <I.copy /> {tr("Copy")}
              </Button>
            </span>
          </div>
        </>
      )}
    </SetAdvanced>
  );
}
