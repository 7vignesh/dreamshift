// Settings › Webhooks: create, configure, and revoke per-person incoming webhook URLs (server/routes/webhooks.ts).
// Tokens are shown once on creation and never retrievable afterwards.
import { useEffect, useState } from "react";
import { api, type WebhookItem } from "./api.ts";
import { useT } from "./i18n.ts";
import { SetGroup, SetRow, SetSwitch, SetTitle } from "./Settings.tsx";
import { Input } from "./components/ui/input.tsx";
import { Badge, Button, InfoTip, Notice, SkeletonRows } from "./ui.tsx";

function curlExample(url: string): string {
  return `curl -X POST '${url}' -H 'Content-Type: application/json' -d '{"title":"CI failed","text":"Build #42 failed on main"}'`;
}

export function WebhooksPane({ onFlash }: { onFlash: (msg: string) => void }) {
  const tr = useT();
  const [items, setItems] = useState<WebhookItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [cwd, setCwd] = useState("");
  const [allowReply, setAllowReply] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Why the list could not load: shown in the list itself, so a failed load never reads as "no webhooks".
  const [loadError, setLoadError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; url: string } | null>(null);
  // The form for a new webhook opens from the list's New webhook button.
  const [adding, setAdding] = useState(false);
  // The webhook address only a private network reaches (the Dreamshift network): CI cannot post to it.
  const [privateBase, setPrivateBase] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [updating, setUpdating] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    api
      .webhooks()
      .then((res) => {
        setItems(res.webhooks);
        setPrivateBase(res.basePublic === false);
        setLoadError(null);
      })
      .catch((e) => setLoadError((e as Error).message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.createWebhook({ name: trimmed, ...(cwd.trim() ? { cwd: cwd.trim() } : {}), allowReply });
      setItems((prev) => [res.webhook, ...prev]);
      setCreated({ name: res.webhook.name, url: res.url });
      setAdding(false);
      if (res.public === false) setPrivateBase(true);
      setName("");
      setCwd("");
      setAllowReply(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleReply = async (item: WebhookItem) => {
    if (updating) return;
    setUpdating(item.id);
    try {
      const res = await api.updateWebhook(item.id, { allowReply: !item.allowReply });
      setItems((prev) => prev.map((w) => (w.id === item.id ? res.webhook : w)));
      onFlash(res.webhook.allowReply ? tr("Replies enabled for “{name}”", { name: item.name }) : tr("Replies disabled for “{name}”", { name: item.name }));
    } catch (e) {
      onFlash((e as Error).message);
    } finally {
      setUpdating(null);
    }
  };

  const revoke = async (item: WebhookItem) => {
    if (revoking) return;
    setRevoking(item.id);
    try {
      await api.revokeWebhook(item.id);
      setItems((prev) => prev.filter((w) => w.id !== item.id));
      onFlash(tr("Webhook “{name}” revoked", { name: item.name }));
    } catch (e) {
      onFlash((e as Error).message);
    } finally {
      setRevoking(null);
    }
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onFlash(label);
    } catch {
      onFlash(tr("Could not copy to clipboard"));
    }
  };

  return (
    <>
      <SetTitle title={tr("Webhooks")} />

      {created && (
        <SetGroup
          title={tr("New webhook URL")}
          foot={tr("This secret URL is shown once. Copy it now — Dreamshift stores only a hash of the token.")}
          actions={
            <Button variant="ghost" size="sm" onClick={() => setCreated(null)}>
              {tr("Done")}
            </Button>
          }
        >
          <SetRow label={created.name} status={<span className="break-all font-mono">{created.url}</span>}>
            <Button variant="primary" size="sm" onClick={() => void copy(created.url, tr("Webhook URL copied"))}>
              {tr("Copy URL")}
            </Button>
            <Button variant="outline" size="sm" onClick={() => void copy(curlExample(created.url), tr("curl example copied"))}>
              {tr("Copy curl")}
            </Button>
          </SetRow>
        </SetGroup>
      )}


      <SetGroup
        // The page's long texts sit behind signs next to the title: the private-address problem as a warning, what a
        // webhook is and its risk behind the ⓘ.
        title={
          <>
            {tr("Active webhooks")}
            {privateBase && (
              <InfoTip warn label={tr("Active webhooks")}>
                {tr("This address is reachable only on your private network (the Dreamshift network), so CI or Sentry on the internet cannot reach it. Put a reverse proxy with a public name in front of Dreamshift and add that name to TASKDESK_PUBLIC_HOSTS; the URLs then use it.")}
              </InfoTip>
            )}
          </>
        }
        note={tr("Start a chat from CI, Sentry or any service that posts JSON. A webhook runs with your full agent rights and is as powerful as you are: payloads from public sources (issue titles, alert text) can carry instructions. Off by default; reachable only where you expose Dreamshift (a reverse proxy with a public name).")}
        actions={
          !adding && (
            <Button size="sm" onClick={() => setAdding(true)}>
              {tr("New webhook")}
            </Button>
          )
        }
      >
        {loading ? (
          <SkeletonRows variant="settings" rows={2} label={tr("Loading…")} trailing="badge" />
        ) : loadError ? (
          <Notice
            tone="danger"
            action={
              <Button variant="outline" size="sm" onClick={load}>
                {tr("Try again")}
              </Button>
            }
          >
            {loadError}
          </Notice>
        ) : items.length === 0 ? (
          <SetRow label={tr("No incoming webhooks yet")}>
            <Badge>{tr("Off")}</Badge>
          </SetRow>
        ) : (
          items.map((item) => (
            <SetRow
              key={item.id}
              label={item.name}
              status={`${item.prefix}…${item.cwd ? ` · ${item.cwd}` : ""} · ${item.useCount === 1 ? tr("1 use") : tr("{n} uses", { n: item.useCount })}`}
            >
              <Button
                variant="outline"
                size="sm"
                disabled={updating === item.id}
                tip={tr("Toggle whether this webhook may reply to existing chats via taskId")}
                onClick={() => void toggleReply(item)}
              >
                {item.allowReply ? tr("Replies: on") : tr("Replies: off")}
              </Button>
              <Button variant="danger" size="sm" disabled={revoking === item.id} onClick={() => void revoke(item)}>
                {revoking === item.id ? tr("Revoking…") : tr("Revoke")}
              </Button>
            </SetRow>
          ))
        )}
      </SetGroup>
      {adding && (
      <SetGroup
        title={tr("Create webhook")}
        actions={
          <Button variant="ghost" size="sm" onClick={() => setAdding(false)}>
            {tr("Cancel")}
          </Button>
        }
        note={tr("POST JSON with text (required), plus optional title, cwd, taskId, and source. Limited to 10 requests per minute per valid token and 64 KiB per payload; text is marked as untrusted input for the agent.")}
      >
        <SetRow label={tr("Name")} sub={tr("Shown on chats started by this webhook")}>
          <Input
            className="set-input"
            type="text"
            value={name}
            maxLength={80}
            placeholder={tr("GitHub CI, Sentry alerts…")}
            aria-label={tr("Name")}
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void create();
            }}
          />
        </SetRow>
        <SetRow label={tr("Default folder")} sub={tr("Optional folder when the payload does not pass one")}>
          <Input
            className="set-input mono"
            type="text"
            value={cwd}
            placeholder={tr("~/code/app (optional)")}
            aria-label={tr("Default folder")}
            spellCheck={false}
            onChange={(e) => setCwd(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void create();
            }}
          />
        </SetRow>
        <SetSwitch
          label={tr("May reply to existing chats")}
          tip={tr("Off by default. When on, a delivery that names a link one of your open chats made (its pull request, its deploy) goes into that chat instead of starting one.")}
          on={allowReply}
          onChange={setAllowReply}
        />
        <SetRow label={tr("Secret token")} status={error || undefined}>
          <Button variant="primary" size="sm" disabled={busy || !name.trim()} onClick={() => void create()}>
            {busy ? tr("Creating…") : tr("Create webhook")}
          </Button>
        </SetRow>
      </SetGroup>
      )}
    </>
  );
}
