// Startup migrations of the data in DATA_DIR. Today one: turning a single-user Dreamshift into a multiplayer one
// (people.json exists). It backs up tasks.json and the events once, gives every task without an owner to the
// first admin and copies settings.json to that admin's people/<id>/settings.json. Without people.json nothing
// happens. Safe to run on every start: each step only does what is still missing.
import fs from 'node:fs';
import path from 'node:path';
import { isMultiplayer, listPeople } from './people.ts';
import { DATA_DIR, migrateTasks, type Task, type Undo } from './store.ts';
import { setAside } from './setaside.ts';

const STATE_FILE = () => path.join(DATA_DIR, 'migrations.json');
type State = { multiplayer?: { backup: string; at: number } };

function readState(): State {
  try {
    const v = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v as State;
  } catch (e) {
    // Only a missing file starts empty; a file that does not read is kept aside, not saved over.
    setAside(STATE_FILE(), e);
    return {};
  }
}

function writeState(state: State) {
  const tmp = `${STATE_FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE());
}

/** Copies tasks.json and events/ to backups/<time>/; returns that folder. */
function backup(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(DATA_DIR, 'backups', `before-multiplayer-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  const tasks = path.join(DATA_DIR, 'tasks.json');
  if (fs.existsSync(tasks)) fs.copyFileSync(tasks, path.join(dir, 'tasks.json'));
  const events = path.join(DATA_DIR, 'events');
  if (fs.existsSync(events)) fs.cpSync(events, path.join(dir, 'events'), { recursive: true });
  return dir;
}

export type MigrationResult = { multiplayer: boolean; admin: string | null; backup: string | null; owned: number; settings: boolean };

export async function runMigrations(): Promise<MigrationResult> {
  const result: MigrationResult = { multiplayer: false, admin: null, backup: null, owned: 0, settings: false };
  if (!isMultiplayer()) return result;
  result.multiplayer = true;

  // people.ts only returns valid people: the id is safe as a folder name.
  const admin = listPeople().find((x) => x.admin);
  if (!admin) {
    console.error('migrate: people.json has no admin; tasks keep no owner');
    return result;
  }
  result.admin = admin.id;

  const settingsFrom = path.join(DATA_DIR, 'settings.json');
  const settingsTo = path.join(DATA_DIR, 'people', admin.id, 'settings.json');
  let unowned = 0;
  migrateTasks((t) => {
    if (!t.owner) unowned++;
    return false;
  });
  const copySettings = fs.existsSync(settingsFrom) && !fs.existsSync(settingsTo);
  if (!unowned && !copySettings) return result;

  // The backup is made once, before the first change; later runs only finish what is missing.
  const state = readState();
  if (!state.multiplayer) {
    result.backup = backup();
    state.multiplayer = { backup: path.relative(DATA_DIR, result.backup), at: Date.now() };
    writeState(state);
  }

  result.owned = migrateTasks((t) => {
    if (t.owner) return false;
    t.owner = admin.id;
    return true;
  });
  if (copySettings) {
    fs.mkdirSync(path.dirname(settingsTo), { recursive: true });
    fs.copyFileSync(settingsFrom, settingsTo);
    result.settings = true;
  }
  if (result.owned || result.settings) console.error(`migrate: ${result.owned} tasks now belong to ${admin.id}${result.settings ? ', settings copied' : ''}`);
  return result;
}

type OldUndoFields = { endedJobs?: Undo['jobs'] | null; endedRemindThen?: Undo['remind'] | null; archivedSideReminder?: Undo['sideReminder'] };

/** Tasks written before the Undo record: their three separate fields (`endedJobs`, `endedRemindThen`,
 *  `archivedSideReminder`) move into `undo` once, written at once. Remove after 2027-06-30. */
export function migrateUndoFields(): number {
  return migrateTasks((task) => {
    const t = task as Task & OldUndoFields;
    if (!('endedJobs' in t) && !('endedRemindThen' in t) && !('archivedSideReminder' in t)) return false;
    const undo: Undo = { ...t.undo };
    if (t.endedJobs?.length) undo.jobs = t.endedJobs;
    if (t.endedRemindThen) undo.remind = t.endedRemindThen;
    if (t.archivedSideReminder) undo.sideReminder = t.archivedSideReminder;
    delete t.endedJobs;
    delete t.endedRemindThen;
    delete t.archivedSideReminder;
    if (Object.keys(undo).length) t.undo = undo;
    else delete t.undo;
    return true;
  });
}
