// Report a bug (docs/bug-reports.md): the web's and the desktop app's report dialog. ⇧Q, ⌘K "Report a bug", Help ›
// Report a Bug…, a task's "See it first" on an offer card, and the error screen. The picture is taken before the dialog
// shows (App passes it in); "See what is sent" shows the exact report the server would send.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import {
  canSend,
  clientInfo,
  reportBody,
  statusText,
  type Parts,
} from "./bugreport.ts";
import { CloseButton } from "./surface.tsx";
import { Notice, Segmented, Button, Dialog, Kbd } from "./ui.tsx";
import { Input } from "./components/ui/input.tsx";
import { Textarea } from "./components/ui/textarea.tsx";
import { Checkbox } from "./components/ui/checkbox.tsx";
import { Label } from "./components/ui/label.tsx";
import { useT, useTN } from "./i18n.ts";
import { inOverlay, escUsed } from "./typing.ts";

export type ReportOpen = {
  task: string | null;
  offer?: string | null;
  shot: Promise<string | null> | string | null;
  kind?: "bug" | "idea";
  /** from the error screen: its error goes along */ crash?: string;
};

const desktop = () =>
  !!(window as Window & { dreamshiftApp?: unknown }).dreamshiftApp;

export function BugReport({
  open,
  build,
  onClose,
  onSent,
  onGithub,
}: {
  open: ReportOpen;
  build?: string;
  onClose: () => void;
  onSent: (text: string) => void;
  /** Taken to GitHub: the new task that does it (opened by App). Without it (the crash screen) only Send privately. */
  onGithub?: (task: string) => void;
}) {
  const tr = useT();
  const tn = useTN();
  const uid = useId();
  const [kind, setKind] = useState<"bug" | "idea">(open.kind ?? "bug");
  const [text, setText] = useState("");
  const [contact, setContact] = useState("");
  const [parts, setParts] = useState<Parts>({
    system: true,
    errors: true,
    steps: true,
    screenshot: true,
  });
  const [shot, setShot] = useState<string | null | "taking">(
    typeof open.shot === "string" || open.shot === null ? open.shot : "taking",
  );
  const [summary, setSummary] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [sending, setSending] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const textRef = useRef<HTMLTextAreaElement>(null);
  const client = useMemo(() => clientInfo(window, desktop(), build), [build]);
  // GitHub (the preferred way): the repo and whether the person is signed in to GitHub (agents use that login).
  const [gh, setGh] = useState<{ repo: string; login: string | null } | null>(null);
  useEffect(() => {
    if (!onGithub) return;
    void api
      .bugReports()
      .then((r) => setGh({ repo: r.repo ?? "dreamshiftdev/dreamshift", login: r.github ?? null }))
      .catch(() => setGh({ repo: "dreamshiftdev/dreamshift", login: null }));
  }, [onGithub]);

  useEffect(() => {
    if (open.shot && typeof open.shot !== "string")
      void open.shot.then((s) => setShot(s));
  }, [open.shot]);
  useEffect(() => {
    if (open.offer)
      void api
        .bugOffered(open.offer)
        .then((r) => setSummary(r.report.summary ?? null))
        .catch(() => {});
  }, [open.offer]);

  const body = () =>
    reportBody({
      kind,
      text,
      contact,
      task: open.task,
      parts,
      client,
      screenshot: typeof shot === "string" && shot !== "taking" ? shot : null,
      offer: open.offer,
      ...(open.crash ? { source: "crash" as const } : {}),
    });
  const refresh = () =>
    api
      .bugPreview(body())
      .then((r) => {
        setPreview(JSON.stringify(r.report, null, 2));
        setSending(r.sending);
      })
      .catch((e) =>
        setPreview(tr("Could not build the preview: {error}", { error: (e as Error).message })),
      );
  // The preview follows every change while it is open.
  useEffect(() => {
    if (!showPreview) return;
    const t = setTimeout(refresh, 250);
    return () => clearTimeout(t);
  }, [showPreview, kind, text, contact, parts, shot]); // eslint-disable-line react-hooks/exhaustive-deps

  const ready =
    canSend(text, open.task, open.offer, !!open.crash) &&
    !busy &&
    shot !== "taking";
  const send = async () => {
    if (!ready) {
      if (!text.trim()) textRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      const r = await api.bugSend(body());
      onSent(statusText(r.status));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (inOverlay(e)) return;
      if (e.key === "Escape") {
        escUsed(e);
        onClose();
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        // ⌘↵ the main action (GitHub when it is there), ⌘⇧↵ the other one.
        e.preventDefault();
        e.stopPropagation();
        if (onGithub && !e.shiftKey) void github();
        else void send();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const github = async () => {
    if (!onGithub || !canSend(text, open.task, open.offer, !!open.crash) || busy) {
      if (!text.trim()) textRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      const r = await api.bugGithub({ ...body(), screenshot: undefined });
      onGithub(r.task);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  // The fallback when neither way goes (sending off, offline, no GitHub sign-in): the report as an issue text to copy,
  // or GitHub's new-issue page filled in, opened in the person's own browser. Built from the masked preview.
  const [copied, setCopied] = useState(false);
  const asIssue = async () => (await api.bugPreview(body())).issue;
  const copyReport = async () => {
    setError("");
    try {
      const i = await asIssue();
      await navigator.clipboard.writeText(`${i.title}\n\n${i.body}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const openIssue = async () => {
    setError("");
    // Opened first, filled in after: a window opened after an await is blocked as a popup.
    const w = window.open("about:blank", "_blank");
    try {
      const { url } = await asIssue();
      if (w) w.location.href = url;
      else window.open(url, "_blank", "noopener");
    } catch (e) {
      w?.close();
      setError((e as Error).message);
    }
  };

  const toggle = (k: keyof Parts) => setParts((p) => ({ ...p, [k]: !p[k] }));
  return (
    <Dialog className="bug-dialog" data-no-shot aria-label={kind === "bug" ? tr("Report a bug") : tr("Share an idea")} onClose={onClose}>
        <div className="bug-head">
          <h2>{kind === "bug" ? tr("Report a bug") : tr("Share an idea")}</h2>
          <Segmented tabs label={tr("Kind")} value={kind} onChange={setKind} options={[{ value: "bug", label: tr("Bug") }, { value: "idea", label: tr("Idea") }]} />
          <CloseButton onClose={onClose} />
        </div>
        <p className="dialog-lede">
          {open.task
            ? tr("Goes to the Dreamshift team. Keys, emails, names and addresses are masked; nothing you or the agent wrote in the chat goes along.")
            : tr("Goes to the Dreamshift team. Keys, emails, names and addresses are masked.")}
        </p>
        {(summary ?? open.crash) && (
          <p className="bug-summary">{summary ?? open.crash}</p>
        )}
        <Textarea
          ref={textRef}
          className="bug-text"
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={
            kind === "bug"
              ? open.task || open.offer
                ? tr("What were you doing? (optional)")
                : tr("What happened, and what did you expect?")
              : tr("What would make Dreamshift better for you?")
          }
          maxLength={5000}
          rows={5}
        />
        <div className="fields">
          <Label htmlFor={`${uid}-mail`}>
            {tr("Email for a reply (optional)")}
            <Input
              id={`${uid}-mail`}
              type="email"
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              placeholder="name@example.com" // i18n-ignore
              spellCheck={false}
            />
          </Label>
        </div>
        <div className="bug-parts">
          <div className="bug-part bug-shot">
            <Checkbox id={`${uid}-shot`} checked={parts.screenshot && shot !== null} disabled={shot === null} onCheckedChange={() => toggle("screenshot")} />
            <Label htmlFor={`${uid}-shot`}>{tr("Screenshot")}</Label>
            {shot === "taking" && <span className="hint">{tr("taking…")}</span>}
            {shot === null && <span className="hint">{tr("not available")}</span>}
            {typeof shot === "string" && shot !== "taking" && (
              <img
                src={shot}
                alt={tr("The screenshot that goes along")}
                className={parts.screenshot ? "" : "off"}
              />
            )}
          </div>
          <div className="bug-checks">
            <div className="bug-part">
              <Checkbox id={`${uid}-system`} checked={parts.system} onCheckedChange={() => toggle("system")} />
              <Label htmlFor={`${uid}-system`}>{tr("Versions and system")}</Label>
            </div>
            <div className="bug-part">
              <Checkbox id={`${uid}-errors`} checked={parts.errors} onCheckedChange={() => toggle("errors")} />
              <Label htmlFor={`${uid}-errors`}>{tr("Errors and logs")}</Label>
            </div>
            {open.task && (
              <div className="bug-part">
                <Checkbox id={`${uid}-steps`} checked={parts.steps} onCheckedChange={() => toggle("steps")} />
                <Label htmlFor={`${uid}-steps`}>{tr("This chat’s steps")}</Label>
              </div>
            )}
          </div>
        </div>
        <Button variant="ghost" size="sm" className="bug-see"
          onClick={() => setShowPreview((v) => !v)}
          aria-expanded={showPreview}
        >
          {showPreview ? tr("Hide what is sent") : tr("See what is sent")}
        </Button>
        {showPreview && (
          <pre className="bug-preview">{preview ?? tr("Building…")}</pre>
        )}
        <div className="bug-fallback">
          <Button variant="ghost" size="sm" disabled={!canSend(text, open.task, open.offer, !!open.crash)} onClick={() => void copyReport()} data-testid="bug-copy">
            {copied ? tr("Copied") : tr("Copy report")}
          </Button>
          <Button variant="ghost" size="sm" disabled={!canSend(text, open.task, open.offer, !!open.crash)} onClick={() => void openIssue()} data-testid="bug-open-issue">
            {tr("Open a prefilled GitHub issue in my browser")}
          </Button>
        </div>
        <p className="bug-github">
          {onGithub
            ? tn(
                gh && !gh.login
                  ? "Via GitHub, a new chat writes a public issue in {repo} and shows it to you first; it signs you in to GitHub and changes no code. Via Email, it goes to {mail}, not public, with the screenshot."
                  : "Via GitHub, a new chat writes a public issue in {repo} and shows it to you first; it changes no code. Via Email, it goes to {mail}, not public, with the screenshot.",
                { repo: <code>{gh?.repo ?? "dreamshiftdev/dreamshift"}</code>, mail: <code>support@dreamshift.dev</code> }, // i18n-ignore
              )
            : tn("Via Email, it goes to {mail}, not public.", { mail: <code>support@dreamshift.dev</code> }) /* i18n-ignore */}
        </p>
        {!sending && (
          <p className="hint">
            {desktop()
              ? tr("Sending is off on this computer (TASKDESK_REPORT_URL=off): the report is kept here.")
              : tr("Sending is off on this server (TASKDESK_REPORT_URL=off): the report is kept here.")}
          </p>
        )}
        {error && <Notice tone="danger" inline>{error}</Notice>}
        <div className="dialog-bar">
          <span className="composer-hint">
            <Kbd>⌘</Kbd>
            <Kbd>↵</Kbd> {onGithub ? "GitHub" : tr("email")}
          </span>
          <Button variant="ghost" onClick={onClose}>
            {tr("Cancel")}
          </Button>
          <Button busy={busy}
            variant={onGithub ? "outline" : "primary"}
            disabled={!ready}
            onClick={() => void send()}
            data-testid="bug-send"
            title={onGithub ? tr("To support@dreamshift.dev, not public (⌘⇧↵)") : tr("To support@dreamshift.dev, not public (⌘↵)")}
          >
            {busy ? tr("Sending…") : tr("Report it (via Email)")}
          </Button>
          {onGithub && (
            <Button variant="primary"
              disabled={!canSend(text, open.task, open.offer, !!open.crash) || busy}
              onClick={() => void github()}
              data-testid="bug-github"
              title={tr("A new chat writes a public issue for you to review (⌘↵)")}
            >
              {tr("Report it (via GitHub)")}
            </Button>
          )}
        </div>
    </Dialog>
  );
}
