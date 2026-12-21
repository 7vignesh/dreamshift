// Every shortcut of the app as data: the one list for the `?` help, Settings › Keybindings, the agents' API
// (GET/POST /api/keybindings) and the desktop app's menu. Pure data, no React: the server imports it too.
// The engine (keymap.ts) reads it; its notation is there. Rules for a row:
// - `id` is stable and never reused: group prefix + kebab case.
// - `label` is the English source text (a tr key). A row the help had as one action keeps the help's exact text.
// - `keys` lists the default sequences. The FIRST one is the key the engine sends for the person's own key, so it is
//   the one that works in the most places (⌘N before C: it also works while a field has the focus).
// - `fixed`: the action cannot get other keys (a range, a click, typed text); the text shows instead.
// - `where`: a CSS selector that must match for the action to be active (App sets data-page, data-settings,
//   data-creating and data-task on <body>); missing = everywhere.
// Tested in keymap.data.test.ts.

import type { Feature } from './caps.ts';

export type KeyGroup =
  | 'Chats'
  | 'Inbox'
  | 'Scheduled page'
  | 'Project page'
  | 'To-dos page'
  | 'Connectors'
  | 'Bots'
  | 'New chat'
  | 'Reply'
  | 'Cards'
  | 'This chat'
  | 'Dreamshift'
  | 'Settings pages';

/** Display order: the help's order. */
export const KEY_GROUPS: KeyGroup[] = ['Chats', 'Inbox', 'Scheduled page', 'Project page', 'To-dos page', 'Connectors', 'Bots', 'New chat', 'Reply', 'Cards', 'This chat', 'Dreamshift', 'Settings pages'];

/** The help's conditions besides the caps features. `server`: Dreamshift in server mode (Help's `server`);
 *  `not-server`: on a computer's own install; `server-mode`: isServerMode() (mode.ts); `electron-server`: the desktop
 *  app showing a server; `demo`: the demo page (web/demo.html). */
export type KeyWhen = 'server' | 'not-server' | 'multiplayer' | 'bots' | 'whatsapp' | 'inbox' | 'electron-server' | 'server-mode' | 'incognito' | 'demo';

/** A runtime value a label names: `{where}` = mode.ts linkTarget(), `{here}` = mode.ts here() (both tr'd). */
export type KeyParam = 'linkTarget' | 'here';

export type KeyAction = {
  id: string;
  group: KeyGroup;
  label: string;
  keys: string[];
  /** Keys that reach the page only in the desktop app: a browser keeps them for itself (⌘N opens a browser window), so
   *  a browser tab does not show them. */
  desktop?: string[];
  fixed?: string;
  note?: string;
  where?: string;
  inText?: boolean;
  feature?: Feature;
  when?: KeyWhen;
  params?: Record<string, KeyParam>;
};

// Places the keys are bound to (the real class names of those parts).
const INBOX = 'body[data-page="inbox"]';
const THREAD = '.ib-thread'; // an open conversation (Inbox, or opened as a task)
const COMPOSE = '.ib-thread, .mc-panel'; // a reply in a conversation, or New mail
const SNIPPETS = 'body[data-page="snippets"]';
const SCHEDULED = 'body[data-page="workflows"]';
const PROJECT = 'body[data-page="project"]';
const TODOS = '.issues-pg'; // the To-dos page, also beside a task (⇧J)
const DISPLAY = '.is-display'; // Display options on To-dos
const LOGINS = 'body[data-settings="logins"]'; // Connectors with several people
const CONNECTORS = 'body[data-settings="connectors"]'; // Connectors of one person (this computer)
const CREATING = 'body[data-creating]';
const COMPOSER = '.composer'; // a task's reply box
const STACK = '.stack-card'; // the decision stack
const TOAST_NEXT = '.toast-btn[data-hint="next"]'; // the toast's Next task when its key is available
export const STACK_INSTRUCTIONS_KEY = '⌘I';
const PEEK = '.peek'; // the priority task's pop-up
const PANEL_TABS = '.rp-tabs';
const DETAILS = 'aside.panel';
const PREVIEW = 'aside.preview:not([hidden])';
const LIGHTBOX = '.lightbox';
const LINKS = '.links-dialog'; // the link picker after L
const BROWSER = '.browser-pane, .browser-dock';
const BROWSER_FULL = '.browser-pane';
const SETTINGS = 'body[data-page="settings"]';
const ACCOUNTS = 'body[data-settings="accounts"]';
const WIZARD = '.wiz'; // Add a provider
const USAGE = 'body[data-settings="usage"]';
const LOAD = 'body[data-settings="load"]';
const PASSWORDS = 'body[data-settings="passwords"]';
const SECRETS = 'body[data-settings="secrets"]';
const NETWORK = 'body[data-settings="places"]'; // Environments
const COMPUTER = 'body[data-settings="mac"]'; // Your computer (⇧D)

export const KEYMAP: KeyAction[] = [
  // ---------- Tasks ----------
  { id: 'tasks.new', group: 'Chats', label: 'New chat', keys: ['⌘N', 'C'], desktop: ['⌘N'] },
  { id: 'tasks.search', group: 'Chats', label: 'Search', keys: ['/'] },
  { id: 'tasks.todos', group: 'Chats', label: 'To-dos: board and list', keys: ['G T'] },
  { id: 'tasks.new-todo', group: 'Chats', label: 'New to-do', keys: ['⇧T'] },
  { id: 'tasks.todos-beside', group: 'Chats', label: 'To-dos beside the chat (again: hide)', keys: ['⇧J'] },
  { id: 'tasks.inbox', group: 'Chats', label: 'Inbox: mail and chats', keys: ['G M'], when: 'inbox' },
  { id: 'tasks.palette', group: 'Chats', label: 'All commands', keys: ['⌘K'] },
  { id: 'tasks.switch-server', group: 'Chats', label: 'Switch server: your saved servers', keys: ['G S'] },
  { id: 'tasks.server-n', group: 'Chats', label: 'Switch to your first to ninth saved server', keys: [], fixed: '⌥⌘1 – ⌥⌘9' },
  { id: 'tasks.open-n', group: 'Chats', label: 'Open your first to ninth chat or Bot (hold ⌘ to see numbers)', keys: [], fixed: '⌘1 – ⌘9' },
  { id: 'tasks.needs-you', group: 'Chats', label: 'Needs you', keys: ['G I'] },
  { id: 'tasks.working', group: 'Chats', label: 'Working', keys: ['G W'] },
  { id: 'tasks.show-archive', group: 'Chats', label: 'Archive', keys: ['G A'] },
  { id: 'tasks.later', group: 'Chats', label: 'Later', keys: ['G R'] },
  { id: 'tasks.scheduled', group: 'Chats', label: 'Scheduled: chats that repeat', keys: ['G F'] },
  { id: 'tasks.design', group: 'Chats', label: 'Design system: tokens and shared parts', keys: ['G D'] },
  { id: 'tasks.load', group: 'Chats', label: 'Load: is this machine big enough?', keys: ['G L'] },
  { id: 'tasks.passwords', group: 'Chats', label: 'Passwords: website logins of your vaults', keys: ['G P'], feature: 'passwords' },
  { id: 'tasks.keys', group: 'Chats', label: 'Keys (secrets): API keys and tokens for agents, connectors and models', keys: ['G K'] },
  { id: 'tasks.next', group: 'Chats', label: 'Next chat', keys: ['J', '↓'] },
  { id: 'tasks.previous', group: 'Chats', label: 'Previous chat', keys: ['K', '↑'] },

  // ---------- Inbox (EXPERIMENTAL BETA — NOT READY TO USE; shown only when Inbox is enabled in Settings) ----------
  { id: 'inbox.next', group: 'Inbox', label: 'Next conversation', keys: ['J', '↓'], where: INBOX, when: 'inbox' },
  { id: 'inbox.previous', group: 'Inbox', label: 'Previous conversation', keys: ['K', '↑'], where: INBOX, when: 'inbox' },
  { id: 'inbox.search', group: 'Inbox', label: 'Search every conversation and your mailbox (Esc closes)', keys: ['/'], where: INBOX, when: 'inbox' },
  { id: 'inbox.open', group: 'Inbox', label: 'Open the conversation', keys: ['↵'], where: INBOX, when: 'inbox' },
  { id: 'inbox.send', group: 'Inbox', label: 'Send the draft', keys: ['⌘↵'], where: THREAD, inText: true, when: 'inbox' },
  { id: 'inbox.reply', group: 'Inbox', label: 'Reply to the sender (in a mail)', keys: ['R'], where: THREAD, when: 'inbox' },
  { id: 'inbox.reply-all', group: 'Inbox', label: 'Reply all (in a mail)', keys: ['⇧R', '↵'], where: THREAD, when: 'inbox' },
  { id: 'inbox.forward', group: 'Inbox', label: 'Forward (in a mail)', keys: ['F'], where: THREAD, when: 'inbox' },
  { id: 'inbox.unread-back', group: 'Inbox', label: 'Mark unread and back to the list', keys: ['U'], where: THREAD, when: 'inbox' },
  { id: 'inbox.star', group: 'Inbox', label: 'Star or unstar (in a mail)', keys: ['S'], where: THREAD, when: 'inbox' },
  { id: 'inbox.labels', group: 'Inbox', label: 'Labels (in a mail)', keys: ['L'], where: THREAD, when: 'inbox' },
  { id: 'inbox.trash', group: 'Inbox', label: 'Move to trash (in a mail)', keys: ['#'], where: THREAD, when: 'inbox' },
  { id: 'inbox.ask', group: 'Inbox', label: 'Ask this conversation’s agent about it', keys: ['A'], where: INBOX, when: 'inbox' },
  { id: 'inbox.archive', group: 'Inbox', label: 'Archive (with its chat)', keys: ['E'], where: INBOX, when: 'inbox' },
  { id: 'inbox.later', group: 'Inbox', label: 'Later (with its chat)', keys: ['H'], where: INBOX, when: 'inbox' },
  { id: 'inbox.compose', group: 'Inbox', label: 'New mail: ⌘↵ sends, Esc closes and keeps the draft', keys: ['C'], where: INBOX, when: 'inbox' },
  { id: 'inbox.snippet', group: 'Inbox', label: 'Insert a snippet in a reply or new mail; Tab moves to its next field', keys: ['⌘;'], note: 'or type ;name', where: COMPOSE, inText: true, when: 'inbox' },
  { id: 'inbox.snippet-new', group: 'Inbox', label: 'New snippet', keys: ['N', 'C'], note: 'Snippets', where: SNIPPETS, when: 'inbox' },
  { id: 'inbox.snippet-edit', group: 'Inbox', label: 'Edit the snippet', keys: ['↵'], note: 'Snippets', where: SNIPPETS, when: 'inbox' },
  { id: 'inbox.snippet-delete', group: 'Inbox', label: 'Delete the snippet', keys: ['⌫', '⌦'], note: 'Snippets', where: SNIPPETS, when: 'inbox' },
  { id: 'inbox.send-later', group: 'Inbox', label: 'Send later: tomorrow 8:00, Monday 8:00, in 1 hour or a time you type', keys: ['⇧⌘↵'], where: COMPOSE, inText: true, when: 'inbox' },
  { id: 'inbox.remind', group: 'Inbox', label: 'Remind me if no reply: 1 day, 3 days, 1 week or a time', keys: ['⇧⌘H', '⇧H'], note: 'in a reply or New mail', where: COMPOSE, inText: true, when: 'inbox' },
  { id: 'inbox.undo-send', group: 'Inbox', label: 'Undo send: the text goes back into the compose', keys: ['Z'], note: 'after Send', where: INBOX, when: 'inbox' },
  { id: 'inbox.read', group: 'Inbox', label: 'Mark read or unread (in the list)', keys: ['U'], where: INBOX, when: 'inbox' },
  { id: 'inbox.open-source', group: 'Inbox', label: 'Open in Gmail or Slack', keys: ['⇧O'], where: INBOX, when: 'inbox' },
  { id: 'inbox.calendar', group: 'Inbox', label: 'Calendar: show or hide the day’s agenda (in the list)', keys: ['0'], where: INBOX, when: 'inbox' },
  { id: 'inbox.day-before', group: 'Inbox', label: 'Calendar: previous day', keys: ['←'], note: 'calendar open', where: INBOX, when: 'inbox' },
  { id: 'inbox.day-after', group: 'Inbox', label: 'Calendar: next day', keys: ['→'], note: 'calendar open', where: INBOX, when: 'inbox' },
  { id: 'inbox.today', group: 'Inbox', label: 'Calendar: today', keys: ['T'], note: 'calendar open', where: INBOX, when: 'inbox' },

  // ---------- Scheduled page ----------
  { id: 'scheduled.next', group: 'Scheduled page', label: 'Next schedule', keys: ['J', '↓'], where: SCHEDULED },
  { id: 'scheduled.previous', group: 'Scheduled page', label: 'Previous schedule', keys: ['K', '↑'], where: SCHEDULED },
  { id: 'scheduled.open', group: 'Scheduled page', label: 'Open its chat', keys: ['↵'], where: SCHEDULED },
  { id: 'scheduled.run', group: 'Scheduled page', label: 'Run now', keys: ['R'], where: SCHEDULED },
  { id: 'scheduled.pause', group: 'Scheduled page', label: 'Pause or resume', keys: ['P'], where: SCHEDULED },
  { id: 'scheduled.edit', group: 'Scheduled page', label: 'Edit schedule', keys: ['S'], where: SCHEDULED },
  { id: 'scheduled.delete', group: 'Scheduled page', label: 'Delete the schedule', keys: ['⌫', '⌦'], note: 'press twice', where: SCHEDULED },

  // ---------- Project page ----------
  { id: 'project.new-task', group: 'Project page', label: 'New chat in the project', keys: ['C'], where: PROJECT },
  { id: 'project.next', group: 'Project page', label: 'Next chat', keys: ['J', '↓'], where: PROJECT },
  { id: 'project.previous', group: 'Project page', label: 'Previous chat', keys: ['K', '↑'], where: PROJECT },
  { id: 'project.open', group: 'Project page', label: 'Open the chat', keys: ['↵'], where: PROJECT },
  { id: 'project.settings', group: 'Project page', label: 'Project settings: folder, instructions, icon and color', keys: ['S'], where: PROJECT },

  // ---------- To-dos page ----------
  { id: 'todos.new', group: 'To-dos page', label: 'New to-do: ↵ to the list (Mine: to me), ⇧↵ I do it, ⌘↵ an agent does it', keys: ['C'], where: TODOS },
  { id: 'todos.next', group: 'To-dos page', label: 'Next to-do', keys: ['J', '↓'], where: TODOS },
  { id: 'todos.previous', group: 'To-dos page', label: 'Previous to-do', keys: ['K', '↑'], where: TODOS },
  { id: 'todos.open', group: 'To-dos page', label: 'Open the details', keys: ['↵'], where: TODOS },
  { id: 'todos.search', group: 'To-dos page', label: 'Search the to-dos', keys: ['/'], where: TODOS },
  { id: 'todos.status', group: 'To-dos page', label: 'Next status', keys: ['S'], where: TODOS },
  { id: 'todos.priority', group: 'To-dos page', label: 'Next priority', keys: ['P'], where: TODOS },
  { id: 'todos.agent', group: 'To-dos page', label: 'Start with an agent', keys: ['A'], where: TODOS },
  { id: 'todos.mine', group: 'To-dos page', label: 'I do it', keys: ['M'], where: TODOS },
  { id: 'todos.done', group: 'To-dos page', label: 'Done', keys: ['X'], where: TODOS },
  { id: 'todos.who', group: 'To-dos page', label: 'Mine, all or the agents’ to-dos', keys: ['F'], where: TODOS },
  { id: 'todos.display', group: 'To-dos page', label: 'Display options: layout, grouping, ordering, properties', keys: ['D'], where: TODOS },
  { id: 'todos.grouping', group: 'To-dos page', label: 'Next grouping', keys: ['G'], note: 'in Display', where: DISPLAY },
  { id: 'todos.ordering', group: 'To-dos page', label: 'Next ordering', keys: ['O'], note: 'in Display', where: DISPLAY },
  { id: 'todos.reverse', group: 'To-dos page', label: 'Reverse the order', keys: ['R'], note: 'in Display', where: DISPLAY },
  { id: 'todos.defaults', group: 'To-dos page', label: 'Back to the defaults', keys: ['0'], note: 'in Display', where: DISPLAY },
  { id: 'todos.delete', group: 'To-dos page', label: 'Delete the to-do', keys: ['⌫', '⌦'], note: 'Z undoes', where: TODOS },
  { id: 'todos.view', group: 'To-dos page', label: 'List or board', keys: ['V'], where: TODOS },

  // ---------- Connectors (several people) ----------
  { id: 'connectors.reload', group: 'Connectors', label: 'Read again', keys: ['R'], where: LOGINS, when: 'multiplayer' },
  { id: 'connectors.search', group: 'Connectors', label: 'Search the catalog', keys: ['/'], where: LOGINS, when: 'multiplayer' },
  { id: 'connectors.search-own', group: 'Connectors', label: 'Search the catalog', keys: ['/'], where: CONNECTORS },
  { id: 'connectors.folders', group: 'Connectors', label: 'Per folder', keys: ['F'], where: LOGINS, when: 'multiplayer' },
  { id: 'connectors.level', group: 'Connectors', label: 'Level of the row under the pointer (else the first): Fills at once, Asks you, Never for agents', keys: ['L'], where: LOGINS, when: 'multiplayer' },
  { id: 'connectors.rename', group: 'Connectors', label: 'Rename the row under the pointer (else the first): its account name, like work', keys: ['N'], where: LOGINS, when: 'multiplayer' },
  { id: 'connectors.level-fill', group: 'Connectors', label: 'Fills at once', keys: ['1'], note: 'level open', where: LOGINS, when: 'multiplayer' },
  { id: 'connectors.level-ask', group: 'Connectors', label: 'Asks you', keys: ['2'], note: 'level open', where: LOGINS, when: 'multiplayer' },
  { id: 'connectors.level-never', group: 'Connectors', label: 'Never for agents', keys: ['3'], note: 'level open', where: LOGINS, when: 'multiplayer' },

  // ---------- Bots ----------
  { id: 'bots.all', group: 'Bots', label: 'All Bots', keys: ['G B'], when: 'bots' },
  { id: 'bots.hire', group: 'Bots', label: 'Hire a Bot', keys: ['⇧N'], when: 'bots' },
  { id: 'bots.settings', group: 'Bots', label: 'Bot settings: name, job, budget, level', keys: ['⇧G'], note: 'on a Bot', when: 'bots' },
  { id: 'bots.add-work', group: 'Bots', label: 'Add work to its work list', keys: ['⇧E'], note: 'on a Bot', when: 'bots' },

  // ---------- New task ----------
  { id: 'new.start', group: 'New chat', label: 'Start##verb', keys: ['↵'], where: CREATING, inText: true },
  { id: 'new.newline', group: 'New chat', label: 'New line', keys: [], fixed: '⇧↵' },
  { id: 'new.folder', group: 'New chat', label: 'Folder', keys: ['⌘O'], where: CREATING },
  { id: 'new.model', group: 'New chat', label: 'Model', keys: ['⇧⌘M'], where: CREATING },
  { id: 'new.place', group: 'New chat', label: 'Place', keys: ['⇧⌘P'], where: CREATING },
  { id: 'new.repeat', group: 'New chat', label: 'Repeat: every day, weekday, week or month (the first run is now)', keys: ['⇧⌘E'], where: CREATING },
  { id: 'new.focus', group: 'New chat', label: 'Back into the text field', keys: ['R', '↵'], note: 'focus outside the text', where: CREATING },
  { id: 'new.incognito', group: 'New chat', label: 'Incognito: the agent knows nothing of you', keys: ['⇧⌘U'], where: CREATING, feature: 'incognito' },

  // ---------- Reply ----------
  { id: 'reply.open', group: 'Reply', label: 'Write a reply', keys: ['↵', 'R'] },
  { id: 'reply.send', group: 'Reply', label: 'Send', keys: ['↵'], note: 'in reply', where: COMPOSER, inText: true },
  { id: 'reply.quote', group: 'Reply', label: "Reply to the agent's last message (quote it, like WhatsApp)", keys: ['A'] },
  { id: 'reply.quote-selection', group: 'Reply', label: 'Reply quoting only the text selected in a message', keys: ['⌘L'] },
  { id: 'reply.quote-older', group: 'Reply', label: 'Quote an older message', keys: ['⌥↑'], note: 'in reply; esc drops the quote', where: COMPOSER, inText: true },
  { id: 'reply.quote-newer', group: 'Reply', label: 'Quote a newer message', keys: ['⌥↓'], note: 'in reply; esc drops the quote', where: COMPOSER, inText: true },
  { id: 'reply.voice-retry', group: 'Reply', label: 'Transcribe a failed voice message again', keys: ['⌃⌥T'], feature: 'voice' },
  { id: 'reply.voice-cancel', group: 'Reply', label: 'Cancel the transcription of a voice message', keys: ['⌃⌥X'], feature: 'voice' },

  // ---------- Cards ----------
  { id: 'cards.approval-later', group: 'Cards', label: 'Review approval later', keys: ['⌥L'] },
  { id: 'cards.pick', group: 'Cards', label: 'Pick an option, next step or command', keys: [], fixed: '1 – 9' },
  { id: 'cards.accept', group: 'Cards', label: 'Take the recommended option or next step (the ticked ones, if any)', keys: [], fixed: '⌘↵' },
  { id: 'cards.tick', group: 'Cards', label: 'Tick several, then send them', keys: [], fixed: '⇧1 – ⇧9, then ⇧↵' },
  { id: 'cards.explain', group: 'Cards', label: 'Ask the agent to explain an option', keys: [], fixed: '⌥1 – ⌥9' },
  { id: 'cards.next-task', group: 'Cards', label: 'After a decision: open the next chat that needs you', keys: ['→'], note: 'Next chat', where: TOAST_NEXT },
  { id: 'cards.ask-instructions', group: 'Cards', label: 'A card: question or instructions in the reply box', keys: [], fixed: '⌘I' },
  { id: 'cards.ask-skip', group: 'Cards', label: 'A card: skip it (the agent goes on without an answer)', keys: [], fixed: 'S' },
  { id: 'cards.ask-pages', group: 'Cards', label: 'A card with several questions: previous or next question', keys: [], fixed: '← →' },
  { id: 'cards.stack-skip', group: 'Cards', label: 'Decision stack: next card, wrapping to the first', keys: ['→'], where: STACK },
  { id: 'cards.stack-done', group: 'Cards', label: 'Decision stack: skip the card (done without an option; Z opens it again)', keys: ['S'], where: STACK },
  { id: 'cards.stack-back', group: 'Cards', label: 'Decision stack: previous card, wrapping to the last', keys: ['←'], where: STACK },
  { id: 'cards.stack-undo', group: 'Cards', label: 'Decision stack: undo the last action', keys: ['Z'], where: STACK },
  { id: 'cards.stack-ask', group: 'Cards', label: 'Decision stack: question or instructions in the reply box', keys: [STACK_INSTRUCTIONS_KEY], where: STACK },

  // ---------- This task ----------
  { id: 'task.find', group: 'This chat', label: 'Find in this chat: ↵ older match, ⇧↵ newer', keys: ['⌘F'] },
  { id: 'task.newest', group: 'This chat', label: 'Go to the newest message', keys: ['⌘↓'] },
  { id: 'task.export', group: 'This chat', label: 'Export as Markdown', keys: ['M'] },
  { id: 'task.archive', group: 'This chat', label: 'Archive / unarchive', keys: ['E'] },
  { id: 'task.rename', group: 'This chat', label: 'Rename the open chat', keys: ['⌥R'] },
  { id: 'task.undo', group: 'This chat', label: 'Undo archive or reminder', keys: ['Z'] },
  { id: 'task.remind', group: 'This chat', label: 'Remind me later…', keys: ['H'] },
  { id: 'task.stop', group: 'This chat', label: 'Stop the agent, or resume it when it stopped', keys: ['X'] },
  { id: 'task.start-now', group: 'This chat', label: 'Start now on this server (a chat waiting for room)', keys: ['S'] },
  { id: 'task.rewind', group: 'This chat', label: 'Rewind: code, conversation or both', keys: ['⇧R'] },
  { id: 'task.steps', group: 'This chat', label: "Show or hide the agent's steps above the reply box", keys: ['⌃T'] },
  { id: 'task.model', group: 'This chat', label: 'Model of this chat: the model picker', keys: ['⇧⌘M'] },
  { id: 'task.effort', group: 'This chat', label: 'Reasoning of this chat: how hard the model thinks', keys: ['⇧⌘E'] },
  { id: 'task.context', group: 'This chat', label: 'Context window of this chat: 400k or 1M', keys: ['⇧K'] },
  { id: 'task.priority', group: 'This chat', label: 'Priority on or off: pinned at the top, its questions pop up over other chats', keys: ['⇧X'] },
  { id: 'task.handover', group: 'This chat', label: 'Hand over to…: offer the chat to another person; it moves once they accept', keys: ['⇧L'], when: 'multiplayer' },
  { id: 'task.pin', group: 'This chat', label: 'Pin or unpin the chat: pinned chats stay on top of the list', keys: ['I'] },
  { id: 'task.side-chat', group: 'This chat', label: 'New side chat: another chat beside this one, as a tab (the sidebar keeps one row)', keys: ['N'] },
  { id: 'task.side-chat-previous', group: 'This chat', label: 'Previous side chat of this chat', keys: ['⇧←'] },
  { id: 'task.side-chat-next', group: 'This chat', label: 'Next side chat of this chat', keys: ['⇧→'] },
  { id: 'task.priority-open', group: 'This chat', label: 'Open the priority chat that needs you (the pop-up)', keys: ['⌘J'], where: PEEK },
  { id: 'task.priority-later', group: 'This chat', label: 'The priority chat: later', keys: ['⇧⌘J'], where: PEEK },
  { id: 'task.priority-answer', group: 'This chat', label: 'The priority chat: quick answer', keys: ['⌥⌘J'], where: PEEK },
  { id: 'task.compact', group: 'This chat', label: 'Compact the chat: the agent summarizes and goes on from the summary', keys: ['⇧C'] },
  { id: 'task.run-next', group: 'This chat', label: 'Schedule: run the next run now (without its gate)', keys: ['⇧F'] },
  { id: 'task.pause-runs', group: 'This chat', label: 'Schedule: pause or resume the runs', keys: ['⇧Z'] },
  { id: 'task.launcher', group: 'This chat', label: 'Side panel: open a tool (local browser, server browser, changes, files, terminal)', keys: ['+'] },
  { id: 'task.close-tab', group: 'This chat', label: 'Side panel: close the tab on screen', keys: ['-'] },
  { id: 'task.tab-before', group: 'This chat', label: 'Side panel: the tab before', keys: ['←'], note: 'a tab focused', where: PANEL_TABS },
  { id: 'task.tab-after', group: 'This chat', label: 'Side panel: the tab after', keys: ['→'], note: 'a tab focused', where: PANEL_TABS },
  { id: 'task.changes', group: 'This chat', label: "Side panel: Changes (the folder's uncommitted diff)", keys: ['D'] },
  { id: 'task.files', group: 'This chat', label: 'Side panel: Files of the chat folder (markdown rendered, edit saves by itself)', keys: ['F'] },
  { id: 'task.terminal', group: 'This chat', label: 'Terminal', keys: ['T', '⌃`'] },
  { id: 'task.links', group: 'This chat', label: 'Open a link in {where}', keys: ['L'], note: 'then 1 – 9', params: { where: 'linkTarget' } },
  { id: 'task.link-choose', group: 'This chat', label: 'Choose again where the link opens', keys: ['⌥↵'], note: 'after L', where: LINKS, when: 'server-mode' },
  { id: 'task.local-browser', group: 'This chat', label: 'Local browser', keys: ['V'] },
  { id: 'task.local-browser-full', group: 'This chat', label: 'Local browser: full screen (Esc goes back)', keys: ['⇧V'] },
  { id: 'task.pick-element', group: 'This chat', label: 'Pick an element in the local browser (desktop app)', keys: ['P'] },
  { id: 'task.screenshot', group: 'This chat', label: 'Screenshot of the local browser or the server browser (desktop app for the local browser)', keys: ['⇧⌘S'] },
  { id: 'task.dev-restart', group: 'This chat', label: 'Local browser: restart its dev server', keys: ['⌥⇧R'], where: PREVIEW },
  { id: 'task.local-browser-back', group: 'This chat', label: 'Local browser: back', keys: ['⌘←'], where: PREVIEW },
  { id: 'task.local-browser-forward', group: 'This chat', label: 'Local browser: forward', keys: ['⌘→'], where: PREVIEW },
  { id: 'task.local-browser-start', group: 'This chat', label: 'Local browser: back to the page the agent opened', keys: ['⌘↑'], where: PREVIEW },
  { id: 'task.image-previous', group: 'This chat', label: 'Previous image', keys: ['←'], note: 'image full size', where: LIGHTBOX },
  { id: 'task.image-next', group: 'This chat', label: 'Next image', keys: ['→'], note: 'image full size', where: LIGHTBOX },
  { id: 'task.image-zoom-in', group: 'This chat', label: 'Zoom in', keys: ['+', '='], note: 'image full size', where: LIGHTBOX },
  { id: 'task.image-zoom-out', group: 'This chat', label: 'Zoom out', keys: ['-'], note: 'image full size', where: LIGHTBOX },
  { id: 'task.image-fit', group: 'This chat', label: 'Fit', keys: ['0'], note: 'image full size', where: LIGHTBOX },
  { id: 'task.details', group: 'This chat', label: 'Details panel (closes the side panel)', keys: ['⌘\\'] },
  { id: 'task.side-panel', group: 'This chat', label: 'Side panel on or off (Details shows again when it closes)', keys: ['⇧⌘\\'] },
  { id: 'task.sidebar', group: 'This chat', label: 'Hide or show the sidebar', keys: ['⌘B'] },
  { id: 'task.back', group: 'This chat', label: 'Back between chats and pages', keys: ['⌘['] },
  { id: 'task.forward', group: 'This chat', label: 'Forward between chats and pages', keys: ['⌘]'] },
  { id: 'task.section-fold', group: 'This chat', label: 'Details panel: fold a section', keys: ['↵'], note: 'on a section heading', where: DETAILS },
  { id: 'task.section-up', group: 'This chat', label: 'Details panel: move a section up', keys: ['⌥↑'], note: 'on a section heading', where: DETAILS },
  { id: 'task.section-down', group: 'This chat', label: 'Details panel: move a section down', keys: ['⌥↓'], note: 'on a section heading', where: DETAILS },

  // ---------- Dreamshift ----------
  { id: 'taskdesk.help', group: 'Dreamshift', label: 'Keyboard shortcuts (this list)', keys: ['?'] },
  { id: 'taskdesk.leave-demo', group: 'Dreamshift', label: 'Leave the demo', keys: [], fixed: '⇧⌘L', note: 'in the demo', when: 'demo' },
  { id: 'taskdesk.settings', group: 'Dreamshift', label: 'Settings', keys: ['⌘,'] },
  { id: 'taskdesk.settings-beside', group: 'Dreamshift', label: 'Settings beside the chat, or full screen', keys: ['⇧⌘,'] },
  { id: 'taskdesk.clipboard-copy', group: 'Dreamshift', label: 'Copy the text an agent sent to your clipboard', keys: [], fixed: '⌥⇧C', note: 'the Copy offer at the top, in a browser' },
  { id: 'taskdesk.settings-search', group: 'Dreamshift', label: 'Search all settings (in Settings; / too)', keys: ['⌘F', '/'], where: SETTINGS },
  { id: 'taskdesk.mine', group: 'Dreamshift', label: 'Mine / Everyone', keys: ['O'], when: 'multiplayer' },
  { id: 'taskdesk.only-mine', group: 'Dreamshift', label: 'Only my chats', keys: ['⇧O'], when: 'multiplayer' },
  { id: 'taskdesk.providers', group: 'Dreamshift', label: 'AI providers', keys: ['⇧A'] },
  { id: 'taskdesk.connectors', group: 'Dreamshift', label: 'Connectors', keys: ['⇧M'] },
  { id: 'taskdesk.places', group: 'Dreamshift', label: 'Places: {here} or another machine', keys: ['⇧P'], params: { here: 'here' } },
  { id: 'taskdesk.usage', group: 'Dreamshift', label: 'AI cost: what the AI work costs', keys: ['⇧Y'] },
  { id: 'taskdesk.computer', group: 'Dreamshift', label: 'Your computer', keys: ['⇧D'], feature: 'mac' },
  { id: 'taskdesk.computer-closing', group: 'Dreamshift', label: "I'm closing my computer: its chats push their work and go on on this server", keys: ['C'], note: 'in Your computer (⇧D)', where: COMPUTER, feature: 'mac' },
  { id: 'taskdesk.computer-auto', group: 'Dreamshift', label: 'Run on my computer without asking (or ask again)', keys: ['A'], note: 'in Your computer (⇧D)', where: COMPUTER, feature: 'mac' },
  { id: 'taskdesk.computer-use', group: 'Dreamshift', label: 'Use my computer for chats: Off, When the server is busy, Prefer my computer', keys: ['U'], note: 'in Your computer (⇧D)', where: COMPUTER, feature: 'mac' },
  { id: 'taskdesk.computer-fewer', group: 'Dreamshift', label: 'Chats on my computer at once: fewer', keys: ['-'], note: 'in Your computer (⇧D)', where: COMPUTER, feature: 'mac' },
  { id: 'taskdesk.computer-more', group: 'Dreamshift', label: 'Chats on my computer at once: more', keys: ['+', '='], note: 'in Your computer (⇧D)', where: COMPUTER, feature: 'mac' },
  { id: 'taskdesk.computer-no-limit', group: 'Dreamshift', label: 'Chats on my computer at once: no limit', keys: ['0'], note: 'in Your computer (⇧D)', where: COMPUTER, feature: 'mac' },
  { id: 'taskdesk.computer-log', group: 'Dreamshift', label: 'Show or hide what ran on my computer', keys: ['W'], note: 'in Your computer (⇧D)', where: COMPUTER, feature: 'mac' },
  { id: 'taskdesk.computer-import', group: 'Dreamshift', label: 'Import from your computer: connectors, keys, memory and rules', keys: ['I'], note: 'in Your computer (⇧D)', where: COMPUTER, feature: 'mac', when: 'server' },
  { id: 'taskdesk.phone', group: 'Dreamshift', label: 'Connect phone', keys: ['⇧I'], feature: 'iphone' },
  { id: 'taskdesk.whatsapp', group: 'Dreamshift', label: 'WhatsApp: talk to your agent from WhatsApp', keys: ['⇧H'], when: 'whatsapp' },
  { id: 'taskdesk.browser', group: 'Dreamshift', label: 'Server browser', keys: ['⇧B'], feature: 'browser', when: 'server' },
  { id: 'taskdesk.chrome', group: 'Dreamshift', label: 'Dreamshift Chrome', keys: ['⇧B'], feature: 'browser', when: 'not-server' },
  { id: 'taskdesk.browser-dock', group: 'Dreamshift', label: 'Server browser: docked / full screen', keys: ['⇧V'], where: BROWSER_FULL, when: 'server' },
  { id: 'taskdesk.browser-address', group: 'Dreamshift', label: 'Server browser or local browser: the address bar (↑ ↓ suggestions, Tab completes, ⇧⌦ removes one)', keys: ['⌘L'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-new-tab', group: 'Dreamshift', label: 'Server browser: new tab', keys: ['⌘T'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-reopen-tab', group: 'Dreamshift', label: 'Server browser: the last closed tab again', keys: ['⇧⌘T'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-tab-n', group: 'Dreamshift', label: 'Server browser: go to a tab', keys: [], fixed: '⌘1 – ⌘9', when: 'server' },
  { id: 'taskdesk.browser-next-tab', group: 'Dreamshift', label: 'Server browser: the next tab', keys: ['⌃Tab'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-close-tab', group: 'Dreamshift', label: 'Server browser: close the tab', keys: ['⌘W'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-back', group: 'Dreamshift', label: 'Server browser: back', keys: ['⌘['], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-forward', group: 'Dreamshift', label: 'Server browser: forward', keys: ['⌘]'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-steps', group: 'Dreamshift', label: "Server browser: the agent's steps", keys: ['⇧⌘Y'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-downloads', group: 'Dreamshift', label: 'Server browser: downloaded files', keys: ['⇧⌘J'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.browser-pick', group: 'Dreamshift', label: 'Server browser: pick an element', keys: ['⇧⌘C'], where: BROWSER, when: 'server' },
  { id: 'taskdesk.report', group: 'Dreamshift', label: 'Report a bug or share an idea with the Dreamshift team', keys: ['⇧Q'] },
  { id: 'taskdesk.setup', group: 'Dreamshift', label: 'Setup chat (in it: show or hide the checklist)', keys: ['⇧S'] },
  { id: 'taskdesk.update', group: 'Dreamshift', label: 'Update Dreamshift', keys: ['⇧U'], feature: 'update' },
  { id: 'taskdesk.awake', group: 'Dreamshift', label: 'Keep awake', keys: ['⇧W'], feature: 'awake' },
  { id: 'taskdesk.escape', group: 'Dreamshift', label: 'Leave a field, close dialogs', keys: ['esc'], inText: true },

  // ---------- Settings pages ----------
  { id: 'settings.provider-next', group: 'Settings pages', label: 'Next provider', keys: ['J', '↓'], note: 'AI providers', where: ACCOUNTS },
  { id: 'settings.provider-previous', group: 'Settings pages', label: 'Previous provider', keys: ['K', '↑'], note: 'AI providers', where: ACCOUNTS },
  { id: 'settings.usage-days', group: 'Settings pages', label: 'Last 7 / 30 days', keys: ['D'], note: 'AI cost', where: USAGE },
  { id: 'settings.load-days', group: 'Settings pages', label: 'Last 1 / 7 / 30 days', keys: ['D'], note: 'Load', where: LOAD },
  { id: 'settings.load-machine', group: 'Settings pages', label: 'This server or your computer', keys: ['M'], note: 'Load, with a paired computer', where: LOAD, when: 'server' },
  { id: 'settings.usage-month', group: 'Settings pages', label: 'One calendar month', keys: ['M'], note: 'AI cost', where: USAGE },
  { id: 'settings.usage-month-before', group: 'Settings pages', label: 'Month before', keys: ['←'], note: 'AI cost, month', where: USAGE },
  { id: 'settings.usage-month-after', group: 'Settings pages', label: 'Month after', keys: ['→'], note: 'AI cost, month', where: USAGE },
  { id: 'settings.usage-this-month', group: 'Settings pages', label: 'Back to this month', keys: ['T'], note: 'AI cost, month', where: USAGE },
  { id: 'settings.provider-add', group: 'Settings pages', label: 'Add a provider or agent: step by step, then sign in', keys: ['A'], note: 'AI providers', where: ACCOUNTS },
  { id: 'settings.provider-add-account', group: 'Settings pages', label: 'Add an account (Claude, Codex, Antigravity): in ⇧A to the section under the keyboard', keys: ['N'], note: 'AI providers', where: ACCOUNTS },
  { id: 'settings.wizard-search', group: 'Settings pages', label: 'Search providers and agents', keys: ['/'], note: 'Add a provider', where: WIZARD },
  { id: 'settings.wizard-more', group: 'Settings pages', label: 'Show more: every agent (ACP)', keys: ['M'], note: 'Add a provider', where: WIZARD },
  { id: 'settings.wizard-pick', group: 'Settings pages', label: 'Pick a provider; on Sign in: a sign-in method', keys: [], fixed: '1 – 9', note: 'Add a provider' },
  { id: 'settings.wizard-next', group: 'Settings pages', label: 'Next step, start the sign-in, save the key', keys: ['↵'], note: 'Add a provider', where: WIZARD, inText: true },
  { id: 'settings.wizard-docs', group: 'Settings pages', label: "Open the provider's docs", keys: ['D'], note: 'Add a provider, Sign in', where: WIZARD },
  { id: 'settings.wizard-check', group: 'Settings pages', label: 'Check the status again', keys: ['R'], note: 'Add a provider, Sign in', where: WIZARD },
  { id: 'settings.wizard-terminal', group: 'Settings pages', label: 'Show or hide the sign-in terminal', keys: ['T'], note: 'Add a provider, Sign in', where: WIZARD },
  { id: 'settings.vault-new', group: 'Settings pages', label: 'New vault', keys: ['N'], note: 'Passwords', where: PASSWORDS, feature: 'passwords' },
  { id: 'settings.vault-import', group: 'Settings pages', label: 'Import passwords from another password manager', keys: ['I'], note: 'Passwords', where: PASSWORDS, feature: 'passwords' },
  { id: 'settings.vault-rename', group: 'Settings pages', label: 'Rename the vault', keys: ['R'], note: 'Passwords, a vault open', where: PASSWORDS, feature: 'passwords' },
  { id: 'settings.vault-computer', group: 'Settings pages', label: 'Set up this computer for your vaults (or give the linked phone its vaults)', keys: ['C'], note: 'Passwords', where: PASSWORDS, feature: 'passwords' },
  { id: 'settings.live-end', group: 'Settings pages', label: 'End the access under the pointer (else the first)', keys: ['⌫'], note: 'Live accesses', where: `${LOGINS}, ${PASSWORDS}, ${COMPUTER}` },
  { id: 'settings.key-new', group: 'Settings pages', label: 'New key', keys: ['N'], note: 'Keys', where: SECRETS },
  { id: 'settings.key-filter', group: 'Settings pages', label: 'Filter the keys', keys: ['/', 'F'], note: 'Keys', where: SECRETS },
  { id: 'settings.key-replace', group: 'Settings pages', label: 'Replace key', keys: ['R'], note: 'Keys, a key open', where: SECRETS },
  { id: 'settings.key-check', group: 'Settings pages', label: 'Check the key', keys: ['C'], note: 'Keys, a key open', where: SECRETS },
  { id: 'settings.key-reveal', group: 'Settings pages', label: 'Show the value', keys: ['V'], note: 'Keys, a key open', where: SECRETS },
  { id: 'settings.network-desktop', group: 'Settings pages', label: 'An invite link for the desktop app on another computer', keys: ['C'], note: 'Environments', where: NETWORK, feature: 'mesh' },
  { id: 'settings.network-phone', group: 'Settings pages', label: 'An invite link for the phone app', keys: ['P'], note: 'Environments', where: NETWORK, feature: 'mesh' },
];
