// Dev servers of a task (devservers.ts, docs/devservers.md): the preview pane's Start server and Restart, and the
// agent's own calls (`api`). Owner only, like the terminal: a dev server runs commands in the task's folder.
import type { Router } from './router.ts';
import { json, route } from './router.ts';
import { can } from '../authz.ts';
import { getTask } from '../store.ts';
import { DevError, devServerLogs, listDevServers, startDevServer, stopDevServer } from '../devservers.ts';

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    // /api/tasks/<id>/devservers[/<name>/<action>]
    if (parts[1] !== 'tasks' || parts[3] !== 'devservers') return false;
    const task = getTask(parts[2]);
    if (!task || !can(ctx, task, 'read')) return json(res, 404, { error: 'No such chat' });
    if (!can(ctx, task, 'terminal')) return json(res, 403, { error: 'Only the chat\'s owner can run its dev servers.' });
    const name = parts[4] ? decodeURIComponent(parts[4]) : undefined;
    const action = parts[5];
    try {
      // GET /api/tasks/<id>/devservers: the configured servers of its .taskdesk/launch.json and their state.
      if (parts.length === 4 && method === 'GET') return json(res, 200, await listDevServers(task));
      if (name && parts.length === 6) {
        // POST …/<name>/start | restart: start it (a running one is stopped first); waits until its port answers.
        if (method === 'POST' && (action === 'start' || action === 'restart')) return json(res, 200, await startDevServer(task, name));
        // POST …/<name>/stop
        if (method === 'POST' && action === 'stop') return json(res, 200, await stopDevServer(task, name));
        // GET …/<name>/logs?lines=200: its output (the last lines).
        if (method === 'GET' && action === 'logs') return json(res, 200, { name, log: await devServerLogs(task, name, Number(url.searchParams.get('lines')) || 200) });
      }
      return json(res, 404, { error: 'No such dev server call' });
    } catch (e) {
      if (e instanceof DevError) return json(res, e.code, { error: e.message, ...(e.message.startsWith('unsupported:') ? { unsupported: true } : {}) });
      return json(res, 500, { error: (e as Error).message });
    }
  });
}
