// The app's addresses: the big screens are pages with their own address in the hash, so a reload keeps them and
// Back (the browser's, the Mac app's ⌘[, Esc) goes back. No router library: one pure parse and one format, tested
// in route.test.ts; App holds the route in state and follows `hashchange`.
//
//   #/settings/<section>     Settings, one section (⌘,)
//   #/welcome                the welcome tour
//   #/todos                  To-dos (G T); #/issues is the same page (an old name)
//   #/inbox[/<thread id>]    the Inbox (G I), one conversation
//   #/inbox/snippets         the Inbox's snippets (⌘K › Manage snippets)
//   #/later                  Later: tasks put away until a time (G R)
//   #/scheduled              Scheduled: tasks that run again on a schedule (G F); the old #/workflows still opens it
//   #/bots                   All Bots (G B)
//   #/bots/new[/<template>]  Hire a Bot (⇧N)
//   #/bots/<task id>         a Bot's settings (⇧G)
//   #/design                 the design system: tokens and shared parts (G D, docs/design-system.md)
//
// Old links (#settings=iphone) still open their section; renamed sections (iphone → phone, github → connector-github)
// keep their old address.

export type Route =
  | { page: "home" }
  | { page: "settings"; section: string }
  | { page: "welcome" }
  | { page: "todos" }
  | { page: "inbox"; thread?: string }
  | { page: "snippets" }
  | { page: "later" }
  | { page: "workflows" }
  | { page: "bots" }
  | { page: "hire"; template?: string }
  | { page: "bot"; id: string }
  | { page: "project"; id: string }
  | { page: "design" };

/** The pages that list tasks or to-dos, drawn in place of the chat. The chat stays selected behind them. */
export const LIST_PAGES = new Set<string>(["todos", "later", "workflows", "inbox", "project"]);

/** Whether the selected chat is on screen: only then may a one-key shortcut act on it. On a page that covers it, or with
 *  New chat open (`creating`), E and X would archive or stop a chat the person cannot see. */
export const chatOnScreen = (page: Route["page"], creating = false): boolean => !creating && !LIST_PAGES.has(page);

const HOME: Route = { page: "home" };
/** Settings sections that got a new id: the old one still opens them (links in docs, chats and older servers). */
const RENAMED: Record<string, string> = {
  iphone: "phone",
  // Settings › GitHub became the GitHub row's detail inside Connectors (2026-12). Its old address goes after 2027-06-30
  // (CLAUDE.md "Renames keep the old name working"; tested in route.test.ts).
  github: "connector-github",
  // Settings › Agent browser › Home IP and › Network exit per site became one page, Residential IP (2026-12). Their old
  // addresses go after 2027-06-30 (tested in route.test.ts).
  "home-ip": "residential-ip",
  "browser-sites": "residential-ip",
};
const section = (s: string) => (Object.hasOwn(RENAMED, s) ? RENAMED[s] : s);
const word = /^[A-Za-z0-9_-]+$/;

export function parseRoute(hash: string): Route {
  const old = /^#settings=([a-z]+)$/.exec(hash);
  if (old) return { page: "settings", section: section(old[1]) };
  if (!hash.startsWith("#/")) return HOME;
  const parts = hash.slice(2).split("/").map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return "\0"; // not a word: the whole address is home
    }
  });
  if (parts.some((p) => p && !word.test(p))) return HOME;
  const [a, b, c] = parts;
  if (a === "settings") return { page: "settings", section: section(b || "general") };
  if (a === "welcome" && !b) return { page: "welcome" };
  if ((a === "todos" || a === "issues") && !b) return { page: "todos" };
  if (a === "inbox" && b === "snippets" && !c) return { page: "snippets" };
  if (a === "inbox" && !c) return b ? { page: "inbox", thread: b } : { page: "inbox" };
  if (a === "later" && !b) return { page: "later" };
  if (a === "projects" && b && parts.length === 2) return { page: "project", id: b };
  if (a === "design" && !b) return { page: "design" };
  // The page was "Workflows" until 2026-12: its old address still opens it (links in chats and docs).
  if ((a === "scheduled" || a === "workflows") && !b) return { page: "workflows" };
  if (a === "bots") {
    if (!b) return { page: "bots" };
    if (b === "new") return c ? { page: "hire", template: c } : { page: "hire" };
    if (!c) return { page: "bot", id: b };
  }
  return HOME;
}

export function routeHash(r: Route): string {
  switch (r.page) {
    case "home":
      return "";
    case "settings":
      return `#/settings/${r.section}`;
    case "welcome":
      return "#/welcome";
    case "todos":
      return "#/todos";
    case "inbox":
      return r.thread ? `#/inbox/${encodeURIComponent(r.thread)}` : "#/inbox";
    case "snippets":
      return "#/inbox/snippets";
    case "later":
      return "#/later";
    case "design":
      return "#/design";
    case "project":
      return `#/projects/${r.id}`;
    case "workflows":
      return "#/scheduled";
    case "bots":
      return "#/bots";
    case "hire":
      return r.template ? `#/bots/new/${r.template}` : "#/bots/new";
    case "bot":
      return `#/bots/${r.id}`;
  }
}

/** A link to one of Dreamshift's own Settings sections (`#/settings/<section>`, what an agent's `ui` open_artifact may
 *  open): its section, else null. Such a link opens Settings beside the chat, never a page in the local browser. */
export function settingsSection(url: string | undefined): string | null {
  if (!url?.startsWith("#/settings")) return null;
  const r = parseRoute(url);
  return r.page === "settings" ? r.section : null;
}

export const sameRoute = (a: Route, b: Route) => routeHash(a) === routeHash(b);

/** The page's title in the window's title bar and history. */
export function routeTitle(r: Route): string | null {
  switch (r.page) {
    case "settings":
      return "Settings";
    case "welcome":
      return "Welcome";
    case "todos":
      return "To-dos";
    case "inbox":
      return "Inbox";
    case "snippets":
      return "Snippets";
    case "later":
      return "Later";
    case "design":
      return "Design system";
    case "project":
      return "Project";
    case "workflows":
      return "Scheduled";
    case "bots":
      return "All Bots";
    case "hire":
      return "Hire a Bot";
    case "bot":
      return "Bot settings";
    default:
      return null;
  }
}
