// Settings › Team (admins of a shared server): who is on this server, adding a person, their invite link, their role
// and removing them.
//
// Add person (the button next to the title) opens one row at the top of the list: name, Member or Admin, and Add. People
// join by code over the server's Dreamshift network (TAS-298): a server without the network cannot add anyone yet and
// says so. The service cannot create Linux users (it never gets root), so the click leaves
// a request that a root unit carries out in seconds, without a restart (server/addperson.ts,
// scripts/server/people-request.sh). The new person shows at once, with the step root is at (Creating account, Setting
// up connectors, Making invite link); then "Copy invite link" and the time it is still
// valid (30 minutes), and "New link" once it ran out. "Invited" stands for the role until they joined (first sign-in or
// first device).
//
// Each person's row: their role as a badge and, for the others, a ⋯ menu (New invite link while invited, Make admin /
// Make member, Remove from server…). Remove asks once more inside the row. The server enforces the same rules
// (routes/peopleadmin.ts): an admin's own click, never their own row, never the last admin.
//
// A server for one person (no people.json; the answer has `solo`): the person alone, no Add person, and how an admin
// makes it a team server: the commands the server gives, as copy lines (soloGuide, the same text on the phones).
import { escUsed } from "./typing.ts";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { api, type PeopleAdmin } from "./api.ts";
import { SetGroup, SetRow, SetTitle } from "./Settings.tsx";
import { Avatar } from "./Team.tsx";
import { RowMenu, rowMenuOpen, type Item } from "./RowMenu.tsx";
import { Badge, Button, Notice, Select, SkeletonRows } from "./ui.tsx";
import { Input } from "./components/ui/input.tsx";
import { Shimmer } from "./components/ui/shimmer.tsx";
import { serverText, useT } from "./i18n.ts";
import { Md } from "./md.tsx";

type Person = PeopleAdmin["people"][number];

/** The guide of a server for one person, as markdown: each command a copy line of its own (copyline.ts). The phones
 *  build the same text (PeopleView.swift, SettingsSections.kt). */
export function soloGuide(commands: string[], tr: (s: string) => string): string {
  return [
    tr("Only you use this server. To work on it as a team, an admin runs these once on the server over SSH:"),
    ...commands.map((c) => `\`${c}\``),
    tr("Your chats, settings and Claude accounts stay yours. Your agents then run as a Linux user of their own: the second line copies your repos there. Set up connectors and sign-ins again (Settings › Connectors, or `dreamshift export-to` from your computer) and connect your phone again (Settings › Environments › Add › Add phone). Then add people here."),
  ].join("\n\n");
}
const STEP_LABEL = { account: "Creating account…", gateway: "Setting up connectors…", invite: "Making invite link…" } as const;

export function PeoplePage({ flash }: { flash: (text: string) => void }) {
  const tr = useT();
  const [data, setData] = useState<PeopleAdmin | null>(null);
  const [error, setError] = useState("");
  // The add row at the top of the list (Add person opens it).
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [admin, setAdmin] = useState(false);
  const [sending, setSending] = useState(false);
  // The row whose Remove waits for its confirm (inline, in the row: no dialog), and a role change or removal running.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const confirmRef = useRef<HTMLDivElement>(null);
  // Who was being set up at the last look: when root is done with one, say so once.
  const settingUp = useRef<Set<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());
  const fail = (e: unknown) => setError(serverText((e as Error).message));

  // The confirm takes the focus (Cancel, the safe choice; the ⋯ menu leaves it, `movesFocus`): Esc and Enter then act
  // on the confirm. The menu keeps the focus inside it until it is gone (it fades out), so the confirm takes it right after.
  useEffect(() => {
    if (!confirming) return;
    let tries = 0;
    const t = setInterval(() => {
      if (rowMenuOpen() && ++tries < 50) return;
      clearInterval(t);
      confirmRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    }, 20);
    return () => clearInterval(t);
  }, [confirming]);

  const load = useCallback(() => {
    api
      .peopleAdmin()
      .then((r) => {
        setData(r);
        setError("");
        setNow(Date.now());
        const nowSetting = new Set(r.people.filter((p) => p.setup).map((p) => p.id));
        for (const id of settingUp.current) {
          const p = r.people.find((x) => x.id === id);
          if (p && !p.setup) flash(p.invite ? tr("Invite link for {name} ready", { name: p.name }) : tr("{name} added", { name: p.name }));
        }
        settingUp.current = nowSetting;
      })
      .catch(fail);
  }, [flash, tr]);
  useEffect(load, [load]);
  // While root sets someone up: look every second (it takes a few). While an invite link is valid: its time left.
  const busy = !!data?.people.some((p) => p.setup);
  const anyInvite = !!data?.people.some((p) => p.invite);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(load, 1000);
    return () => clearInterval(t);
  }, [busy, load]);
  useEffect(() => {
    if (!anyInvite) return;
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [anyInvite]);

  const st = data?.status;
  const solo = data?.solo ?? null;
  const mesh = !!data?.mesh;
  const installed = !!data && st?.installed !== false;
  const canAdd = installed && mesh && name.trim() !== "" && !sending;
  const closeAdd = () => {
    setAdding(false);
    setName("");
    setAdmin(false);
  };
  const add = async () => {
    setError("");
    setSending(true);
    try {
      await api.addPerson({ name, admin });
      closeAdd();
      load();
    } catch (e) {
      fail(e);
    } finally {
      setSending(false);
    }
  };

  // A person's role: written at once (the admin flag lives in people.json, which the service writes).
  const setRole = async (id: string, admin: boolean) => {
    setError("");
    setActing(true);
    try {
      const r = await api.setPersonAdmin(id, admin);
      const name = data?.people.find((p) => p.id === id)?.name ?? id;
      flash(r.admin ? tr("{name} is an admin now", { name }) : tr("{name} is a member now", { name }));
      load();
    } catch (e) {
      fail(e);
    } finally {
      setActing(false);
    }
  };
  // Remove from server: the service ends the access at once; root finishes the rest (gateway, Linux user) in seconds.
  const remove = async (id: string, name: string) => {
    setError("");
    setActing(true);
    try {
      const r = await api.removePerson(id);
      setConfirming(null);
      if (r.note) setError(serverText(r.note));
      flash(tr("{name} removed", { name }));
      load();
    } catch (e) {
      fail(e);
    } finally {
      setActing(false);
    }
  };
  const newInvite = async (p: Person) => {
    setError("");
    setActing(true);
    try {
      await api.newInvite(p.id);
      flash(tr("Invite link for {name} ready", { name: p.name }));
      load();
    } catch (e) {
      fail(e);
    } finally {
      setActing(false);
    }
  };
  const copy = async (code: string) => {
    await navigator.clipboard.writeText(code);
    flash(tr("Invite link copied"));
  };

  const failed = st?.state === "failed" && st.kind !== "remove" ? st : null;
  const lastRemove = st?.state === "failed" && st.kind === "remove" ? st : null;
  const admins = data?.people.filter((x) => x.admin && !x.setup).length ?? 0;

  // What a person's row shows on the right: the step while root is at it, the invite while they have not joined, else
  // the role; then the ⋯ menu (never on your own row or while being set up).
  const acts = (p: Person) => {
    if (p.setup) return <Shimmer className="small">{tr(STEP_LABEL[p.setup])}</Shimmer>;
    const live = p.invite && p.invite.expires > now ? p.invite : null;
    return (
      <>
        {p.invited && mesh && live && (
          <>
            <Badge tone="outline" size="sm" tip={tr("The invite link is valid for this long")}>{tr("{n} min", { n: Math.max(1, Math.ceil((live.expires - now) / 60_000)) })}</Badge>
            <Button size="sm" onClick={() => void copy(live.code)}>{tr("Copy invite link")}</Button>
          </>
        )}
        {p.invited && mesh && !live && (
          <Button size="sm" onClick={() => void newInvite(p)} disabled={acting}>{tr("New link")}</Button>
        )}
        {p.invited ? <Badge tone="warn" size="sm">{tr("Invited")}</Badge> : <Badge tone={p.admin ? "ok" : "neutral"} size="sm">{p.admin ? tr("Admin") : tr("Member")}</Badge>}
      </>
    );
  };
  const menu = (p: Person): Item[] => [
    ...(p.invited && mesh ? [{ label: tr("New invite link"), run: () => void newInvite(p) }] : []),
    // The same rules as the server (addperson.ts checkRoleChange, checkRemove): never your own row, never the last admin.
    { label: p.admin ? tr("Make member") : tr("Make admin"), disabled: p.admin && admins <= 1, run: () => void setRole(p.id, !p.admin) },
    { label: tr("Remove from server…"), danger: true, disabled: p.admin && admins <= 1, movesFocus: true, run: () => setConfirming(p.id) },
  ];

  return (
    <>
      <SetTitle title={tr("Team")} sub={tr("Everyone who can sign in to this server. Each person has their own chats, keys and connectors.")}>
        {!solo && (
          <Button variant="primary" size="sm" onClick={() => (adding ? closeAdd() : setAdding(true))} disabled={!installed || !mesh} aria-expanded={adding}>
            {tr("Add person")}
          </Button>
        )}
      </SetTitle>
      {error && <Notice tone="danger" inline className="mrow">{error}</Notice>}
      {solo && <Md className="team-solo" text={soloGuide(solo.commands, tr)} />}
      {data && !solo && st?.installed === false && (
        <Notice tone="warn" inline className="mrow">
          {tr("This server cannot add people from the app yet. An admin runs scripts/install-server.sh once, with TASKDESK_MULTIPLAYER=1.")}
        </Notice>
      )}
      {data && !solo && st?.installed !== false && !mesh && (
        <Notice tone="warn" inline className="mrow">
          {tr("Set up the Dreamshift network on this server first: people join it with a code.")}
        </Notice>
      )}
      {failed && (
        <Notice tone="danger" inline className="mrow">
          <strong>{tr("{name} could not be added.", { name: failed.name ?? "" })}</strong>
          <pre className="set-log">{failed.message}</pre>
        </Notice>
      )}
      {lastRemove && (
        <Notice tone="danger" inline className="mrow">
          <strong>{tr("Removing {name} did not finish.", { name: lastRemove.name ?? "" })}</strong>
          <pre className="set-log">{lastRemove.message}</pre>
        </Notice>
      )}
      <SetGroup title={tr("People on this server")}>
        {adding && (
          <div className="mrow set-row person-add" role="group" aria-label={tr("Add person")} onKeyDown={(e) => e.key === "Escape" && (escUsed(e), closeAdd())}>
            <Input className="set-input person-add-name" value={name} onChange={(e) => setName(e.target.value)} disabled={sending} spellCheck={false} maxLength={40} placeholder={tr("Name")} aria-label={tr("Name")} autoFocus onKeyDown={(e) => e.key === "Enter" && canAdd && void add()} />
            <Select value={admin ? "admin" : "member"} options={[{ value: "member", label: tr("Member") }, { value: "admin", label: tr("Admin") }]} onChange={(v) => setAdmin(v === "admin")} ariaLabel={tr("Role")} tip={tr("An admin may add people, manage accounts and see other people's chats")} disabled={sending} />
            <Button variant="primary" size="sm" disabled={!canAdd} busy={sending} onClick={() => void add()}>
              {tr("Add")}
            </Button>
          </div>
        )}
        {data === null && <SkeletonRows variant="settings" rows={2} label={tr("Loading…")} leading="circle" trailing="badge" />}
        {data?.people.map((p) => {
          const self = p.id === data.me;
          return (
            <Fragment key={p.id}>
              <SetRow label={<span className="row-person"><Avatar person={solo ? null : p.id} name={solo ? p.name : undefined} size={20} /> {p.name}</span>}>
                <span className="person-acts">
                  {acts(p)}
                  {self || p.setup ? <span className="person-acts-gap" aria-hidden /> : <RowMenu menu label={p.name} items={menu(p)} />}
                </span>
              </SetRow>
              {confirming === p.id && (
                <div ref={confirmRef} className="mrow set-row person-confirm" role="group" aria-label={tr("Remove {name} from this server", { name: p.name })} onKeyDown={(e) => e.key === "Escape" && (escUsed(e), setConfirming(null))}>
                  <span className="mrow-fill">{tr("{name} can no longer sign in; their chats and files stay on the server.", { name: p.name })}</span>
                  <Button size="sm" variant="ghost" onClick={() => setConfirming(null)} disabled={acting}>
                    {tr("Cancel")}
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => void remove(p.id, p.name)} disabled={acting}>
                    {tr("Remove")}
                  </Button>
                </div>
              )}
            </Fragment>
          );
        })}
      </SetGroup>
    </>
  );
}
