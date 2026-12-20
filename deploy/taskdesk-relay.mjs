#!/usr/bin/env node
// taskdesk-relay: keeps a Claude Code session's stdin and stdout alive while the Dreamshift service restarts.
// Installed by scripts/install-server.sh to /usr/local/libexec/taskdesk-relay.mjs (root:root 0755); the run-as wrapper
// (deploy/taskdesk-as) runs it as the person, inside the task's unit. Plain Node, no dependencies.
//
//   taskdesk-relay.mjs serve <socket> -- <argv...>   runs argv, listens on <socket> (made 0600)
//   taskdesk-relay.mjs attach <socket> <from>        connects (retries up to 15 s), then copies stdin → socket and
//                                                    socket → stdout until the socket ends (exit 0; 75: no relay)
//
// The child's stdout is a stream of lines (Claude Code's stream-json). The relay keeps the newest lines (up to
// RELAY_KEEP bytes) with their offsets, so a client that comes back gets everything after the offset it had read.
// One client at a time: a new attach replaces the old one. A client that goes away is only a detach: the child keeps
// running, its stdin stays open.
//
// Relay → client: the child's stdout lines from <from> on (never start with NUL; a last line without a newline gets
// one), and frames that start with NUL:
//   "\0e <json string>\n"  stderr of the child      "\0x <code>\n"  the child exited (128+n for a signal)
//   "\0g\n"                <from> is not kept (any more): the client must not go on with this session
// Stderr from a time without a client (its last STDERR_KEEP) goes to the next one, after the lines.
// Client → relay: first "\0a <from>\n", then the child's stdin. A line that starts with NUL is a command:
//   "\0eof\n"  end the child's stdin             "\0k <offset>\n"  the client has everything up to offset (frees memory)
//
// Ends: once the child exited and its last lines went to a client (or no client came for LINGER_MS). A child that has
// no client for DETACHED_MS (the service never came back) gets SIGTERM.
import net from 'node:net';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { constants } from 'node:os';

export const KEEP = Number(process.env.RELAY_KEEP ?? 64 * 1024 * 1024);
const LINGER_MS = Number(process.env.RELAY_LINGER_MS ?? 10 * 60_000);
const DETACHED_MS = Number(process.env.RELAY_DETACHED_MS ?? 30 * 60_000);
const CONNECT_MS = Number(process.env.RELAY_CONNECT_MS ?? 15_000);
const STDERR_KEEP = 64 * 1024;

/** The child's stdout as lines with their end offsets; the oldest go once more than `keep` bytes are held. */
export class Spool {
  constructor(keep = KEEP) {
    this.keep = keep;
    this.lines = []; // { end, buf }
    this.size = 0; // bytes held
    this.total = 0; // bytes ever written (offset of the end)
    this.partial = Buffer.alloc(0);
  }
  get base() {
    return this.total - this.size;
  }
  /** Adds stdout data; returns the complete lines it made (to send on). */
  write(chunk) {
    let data = this.partial.length ? Buffer.concat([this.partial, chunk]) : chunk;
    const out = [];
    let at = 0;
    for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10, at)) {
      out.push(this.add(data.subarray(at, i + 1)));
      at = i + 1;
    }
    this.partial = Buffer.from(data.subarray(at));
    return out;
  }
  /** The rest of a last line that came without its newline (the child's stdout ended). It gets one here: the frames
   *  that follow (stderr, the exit code) must start a line of their own. */
  flush() {
    if (!this.partial.length) return [];
    const line = this.add(Buffer.concat([this.partial, Buffer.from('\n')]));
    this.partial = Buffer.alloc(0);
    return [line];
  }
  add(buf) {
    this.total += buf.length;
    const line = { end: this.total, buf: Buffer.from(buf) };
    this.lines.push(line);
    this.size += buf.length;
    this.drop(this.total - this.keep);
    return line;
  }
  /** Frees the lines that end at or before `offset` (never the newest one). */
  drop(offset) {
    while (this.lines.length > 1 && this.lines[0].end <= offset) this.size -= this.lines.shift().buf.length;
  }
  /** The lines after `from`, or null when `from` is not a line end the spool still has. */
  after(from) {
    if (from === this.total) return [];
    if (from < this.base || from > this.total) return null;
    const i = this.lines.findIndex((l) => l.end > from);
    if (i < 0) return null;
    const start = this.lines[i].end - this.lines[i].buf.length;
    if (start !== from) return null;
    return this.lines.slice(i);
  }
}

/** Splits the client's bytes into stdin data and NUL command lines (only at the start of a line). */
export class Commands {
  constructor(onData, onCommand) {
    this.onData = onData;
    this.onCommand = onCommand;
    this.lineStart = true;
    this.cmd = null; // a command line being read
  }
  write(buf) {
    let at = 0;
    while (at < buf.length) {
      if (this.cmd !== null) {
        const nl = buf.indexOf(10, at);
        if (nl < 0) {
          this.cmd += buf.subarray(at).toString('latin1');
          return;
        }
        this.cmd += buf.subarray(at, nl).toString('latin1');
        const c = this.cmd;
        this.cmd = null;
        this.lineStart = true;
        at = nl + 1;
        this.onCommand(c);
        continue;
      }
      if (this.lineStart && buf[at] === 0) {
        this.cmd = '';
        at++;
        continue;
      }
      const nl = buf.indexOf(10, at);
      const end = nl < 0 ? buf.length : nl + 1;
      this.onData(buf.subarray(at, end));
      this.lineStart = nl >= 0;
      at = end;
    }
  }
}

function serve(sockPath, argv) {
  const spool = new Spool();
  let client = null; // the attached socket, once it sent its attach line
  let exitCode = null;
  let stdoutDone = false;
  let detachedAt = Date.now();
  let lingerTimer = null;
  let stopping = false;
  let exiting = false;
  let missed = ''; // stderr while no client is attached: often why the child failed right at its start

  const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  const send = (buf) => client && !client.destroyed && client.write(buf);
  child.stdout.on('data', (d) => {
    for (const l of spool.write(d)) send(l.buf);
  });
  child.stdout.on('end', () => {
    for (const l of spool.flush()) send(l.buf);
    stdoutDone = true;
    finish();
  });
  const errFrame = (s) => `\0e ${JSON.stringify(s)}\n`;
  child.stderr.on('data', (d) => {
    if (client && !client.destroyed) client.write(errFrame(d.toString()));
    else missed = (missed + d).slice(-STDERR_KEEP);
  });
  child.on('error', (e) => {
    process.stderr.write(`taskdesk-relay: ${e.message}\n`);
    exitCode ??= 127;
    stdoutDone = true;
    finish();
  });
  child.on('exit', (code, signal) => {
    exitCode = code ?? 128 + ((signal && constants.signals[signal]) || 15);
    finish();
  });

  // The end goes to the client once the child exited and its stdout is read; then the relay ends.
  function finish() {
    if (exitCode === null || !stdoutDone) return;
    if (client && !client.destroyed) {
      if (lingerTimer) {
        clearTimeout(lingerTimer);
        lingerTimer = null;
      }
      if (client.writableEnded) return;
      const sock = client;
      sock.end(`\0x ${exitCode}\n`, (err) => {
        if (!err && sock.writableFinished && (sock === client || client === null)) done();
      });
      return;
    }
    if (stopping) return done();
    if (!lingerTimer) lingerTimer = setTimeout(done, LINGER_MS);
  }
  function done() {
    if (exiting) return;
    exiting = true;
    if (lingerTimer) {
      clearTimeout(lingerTimer);
      lingerTimer = null;
    }
    try {
      fs.unlinkSync(sockPath);
    } catch {}
    process.exit(0);
  }

  // A child without a client for too long: the service is not coming back for it.
  setInterval(() => {
    if (!client && exitCode === null && Date.now() - detachedAt > DETACHED_MS) child.kill('SIGTERM');
  }, 30_000).unref();

  try {
    fs.unlinkSync(sockPath);
  } catch {}
  // Half open: a client that ended its stdin ("\0eof") still reads the last lines and the exit code.
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    let attached = false;
    let head = Buffer.alloc(0);
    const cmds = new Commands(
      (d) => {
        if (sock === client && !child.stdin.destroyed) child.stdin.write(d);
      },
      (c) => {
        if (sock !== client) return;
        if (c === 'eof') child.stdin.end();
        else if (c.startsWith('k ')) spool.drop(Number(c.slice(2)));
      },
    );
    sock.on('error', () => {});
    sock.on('data', (d) => {
      if (attached) return cmds.write(d);
      head = Buffer.concat([head, d]);
      const nl = head.indexOf(10);
      if (nl < 0) {
        if (head.length > 100) sock.destroy();
        return;
      }
      const m = /^\0a (\d+)$/.exec(head.subarray(0, nl).toString('latin1'));
      if (!m) return sock.destroy();
      const lines = spool.after(Number(m[1]));
      if (!lines) return sock.end('\0g\n');
      // One client at a time: the newest attach wins.
      if (client && client !== sock) client.destroy();
      if (lingerTimer) {
        clearTimeout(lingerTimer);
        lingerTimer = null;
      }
      client = sock;
      attached = true;
      for (const l of lines) sock.write(l.buf);
      if (missed) sock.write(errFrame(missed));
      missed = '';
      const rest = head.subarray(nl + 1);
      if (rest.length) cmds.write(rest);
      if (exitCode !== null && stdoutDone) finish();
    });
    sock.on('close', () => {
      if (sock === client) {
        client = null;
        detachedAt = Date.now();
        if (!sock.writableFinished) finish();
      }
    });
  });
  server.listen(sockPath, () => fs.chmodSync(sockPath, 0o600));
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {
    if (s === 'SIGTERM') {
      // An explicit stop has no future client. A normal service restart only detaches.
      stopping = true;
      if (!client || client.destroyed) finish();
    }
    child.kill('SIGTERM');
  });
}

function attach(sockPath, from) {
  const until = Date.now() + CONNECT_MS;
  const tryConnect = () => {
    const sock = net.connect({ path: sockPath, allowHalfOpen: true });
    sock.once('error', () => {
      if (Date.now() > until) {
        process.stderr.write('taskdesk-relay: the session is gone\n');
        process.exit(75);
      }
      setTimeout(tryConnect, 100);
    });
    sock.once('connect', () => {
      sock.removeAllListeners('error');
      sock.on('error', () => process.exit(0));
      sock.write(`\0a ${from}\n`);
      // stdin's end only half-closes: a detach when the service went away, the last lines and the exit code still
      // come after an "\0eof".
      process.stdin.pipe(sock);
      sock.pipe(process.stdout);
      sock.on('end', () => process.stdout.end(() => process.exit(0)));
      sock.on('close', () => setTimeout(() => process.exit(0), 100));
    });
  };
  process.stdout.on('error', () => process.exit(0));
  tryConnect();
}

const [cmd, ...rest] = process.argv.slice(2);
const main = import.meta.url === `file://${process.argv[1]}`;
if (main && cmd === 'serve' && rest[1] === '--' && rest.length > 2) serve(rest[0], rest.slice(2));
else if (main && cmd === 'attach' && rest.length === 2 && /^\d+$/.test(rest[1])) attach(rest[0], Number(rest[1]));
else if (main) {
  process.stderr.write('usage: taskdesk-relay.mjs serve <socket> -- <argv...> | attach <socket> <from>\n');
  process.exit(2);
}
