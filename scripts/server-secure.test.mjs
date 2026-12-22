// The port audit and status of the server's security hardening (scripts/server/secure.mjs), and the root script's
// request handling (scripts/server/secure.sh), without root: only the pure parts and the script's text.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { audit, listenerName, parseSs, parseUfw, statusOf, updatesOn } from './server/secure.mjs';
import { parseSecurity } from '../server/serversecurity.ts';

// On Windows the stubs and folders must reach bash as POSIX paths, and plain 'bash' there is WSL's: Git Bash runs them.
const win = process.platform === 'win32';
const bash = win ? (['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => fs.existsSync(p)) ?? 'bash') : 'bash';
const posix = (p) => {
  if (!win) return p;
  const s = String(p).replace(/\\/g, '/');
  const m = /^([A-Za-z]):\//.exec(s);
  return m ? `/${m[1].toLowerCase()}${s.slice(2)}` : s;
};
const posixPath = (p) => (win ? String(p ?? '').split(';').filter(Boolean).map(posix).join(':') : String(p ?? ''));
// The real one is a Linux tool; the lock it guards is not what these tests are about.
const flock = win ? { flock: 'exit 0' } : {};

const SS = `tcp   LISTEN 0      4096         0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=812,fd=3))
tcp   LISTEN 0      4096            [::]:22            [::]:*    users:(("sshd",pid=812,fd=4))
tcp   LISTEN 0      511        127.0.0.1:5270       0.0.0.0:*    users:(("node",pid=900,fd=20))
tcp   LISTEN 0      4096       100.64.0.12:44123     0.0.0.0:*    users:(("tailscaled",pid=77,fd=9))
tcp   LISTEN 0      4096               *:443              *:*    users:(("headscale",pid=55,fd=7))
udp   UNCONN 0      0                  *:3478             *:*    users:(("headscale",pid=55,fd=8))
udp   UNCONN 0      0      127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=5,fd=13))
udp   UNCONN 0      0     [fe80::1%eth0]:546          [::]:*
tcp   LISTEN 0      128          0.0.0.0:6379       0.0.0.0:*    users:(("redis-server",pid=4,fd=6))`;

const UFW = `Status: active

To                         Action      From
--                         ------      ----
22/tcp                     ALLOW       Anywhere                   # ssh
443/tcp                    ALLOW       Anywhere                   # Dreamshift network (Headscale)
3478/udp                   ALLOW       Anywhere
60000:61000/udp            ALLOW       Anywhere
Anywhere on tailscale0     ALLOW       Anywhere                   # tailnet
22/tcp (v6)                ALLOW       Anywhere (v6)              # ssh
5000/tcp                   DENY        Anywhere
`;

test('parseSs reads protocol, address, port and program; brackets and %interface go', () => {
  const s = parseSs(SS);
  assert.equal(s.length, 9);
  assert.deepEqual(s[0], { proto: 'tcp', addr: '0.0.0.0', port: 22, what: 'sshd' });
  assert.deepEqual(s[1], { proto: 'tcp', addr: '::', port: 22, what: 'sshd' });
  assert.deepEqual(s[6], { proto: 'udp', addr: '127.0.0.53', port: 53, what: 'systemd-resolve' });
  assert.deepEqual(s[7], { proto: 'udp', addr: 'fe80::1', port: 546 });
});

test('parseUfw: active, ALLOW rules from anywhere, ranges, interfaces; DENY ignored', () => {
  const u = parseUfw(UFW);
  assert.equal(u.active, true);
  assert.deepEqual(u.allow, [
    { proto: 'tcp', from: 22, to: 22, iface: null },
    { proto: 'tcp', from: 443, to: 443, iface: null },
    { proto: 'udp', from: 3478, to: 3478, iface: null },
    { proto: 'udp', from: 60000, to: 61000, iface: null },
    { proto: null, from: 1, to: 65535, iface: 'tailscale0' },
    { proto: 'tcp', from: 22, to: 22, iface: null },
  ]);
  assert.equal(parseUfw('Status: inactive').active, false);
});

test('audit: open, blocked and private, one row per port, open first', () => {
  const rows = audit(parseSs(SS), parseUfw(UFW));
  const by = Object.fromEntries(rows.map((r) => [`${r.port}/${r.proto}`, r.exposure]));
  assert.equal(by['22/tcp'], 'open');
  assert.equal(by['443/tcp'], 'open');
  assert.equal(by['3478/udp'], 'open');
  assert.equal(by['6379/tcp'], 'private'); // a system Tailscale's tailscale0 rule (Dreamshift leaves it as it is) is the only one that matches: private network only
  assert.equal(by['5270/tcp'], 'private');
  assert.equal(by['44123/tcp'], 'private');
  assert.equal(by['53/udp'], 'private');
  assert.equal(rows.filter((r) => r.port === 22).length, 1);
  assert.deepEqual(rows.slice(0, 3).map((r) => r.exposure), ['open', 'open', 'open']);
  // Without that rule, redis on all addresses is blocked; with the firewall off it is open.
  const noTail = parseUfw(UFW.replace(/^Anywhere on tailscale0.*$/m, ''));
  assert.equal(audit(parseSs(SS), noTail).find((r) => r.port === 6379).exposure, 'blocked');
  assert.equal(audit(parseSs(SS), { active: false, allow: [] }).find((r) => r.port === 6379).exposure, 'open');
});

test('audit: the tailnet rule listed first does not hide a public rule (ufw lists it first on Tailscale servers)', () => {
  const first = parseUfw(`Status: active\n\nAnywhere on tailscale0     ALLOW       Anywhere                   # tailnet\n443/tcp                    ALLOW       Anywhere\n`);
  const rows = audit(parseSs(SS), first);
  assert.equal(rows.find((r) => r.port === 443).exposure, 'open');
  assert.equal(rows.find((r) => r.port === 6379).exposure, 'private');
  assert.equal(audit([{ proto: 'tcp', addr: '::ffff:127.0.0.1', port: 9 }], first)[0].exposure, 'private');
});

test('status file: what secure.sh writes is what the service reads', () => {
  const read = { sockets: parseSs(SS), ufw: parseUfw(UFW), updates: updatesOn('APT::Periodic::Unattended-Upgrade "1";'), fail2ban: true };
  const st = statusOf({ state: 'done', action: 'apply', message: 'Firewall on', network: 'mesh', ssh: 'public', 'revert-at': '0', hardened: '1' }, read);
  const back = parseSecurity(JSON.stringify(st));
  assert.equal(back.installed, true);
  assert.equal(back.state, 'done');
  assert.equal(back.action, 'apply');
  assert.equal(back.network, 'mesh');
  assert.equal(back.ssh, 'public');
  assert.equal(back.firewall, true);
  assert.equal(back.updates, true);
  assert.equal(back.fail2ban, true);
  assert.equal(back.hardened, true);
  assert.equal(back.revertAt, undefined);
  assert.equal(back.ports.length, st.ports.length);
  assert.equal(updatesOn('APT::Periodic::Unattended-Upgrade "0";'), false);
});

test('secure.sh: only the known words, never follows a link, closes SSH only over the Dreamshift network after the check, with a timer back', () => {
  const sh = fs.readFileSync(new URL('./server/secure.sh', import.meta.url), 'utf8');
  assert.match(sh, /ACTIONS="check apply apply-close-ssh undo confirm"/);
  assert.match(sh, /INTERNAL="revert"/);
  // The request: never through a link (the file or the folder), one short word, no blocking on a fifo; never `revert`.
  assert.match(sh, /\[ ! -L "\$DATA\/security" \]/);
  assert.match(sh, /dd if="\$REQ" iflag=nofollow,nonblock bs=32 count=1/);
  assert.match(sh, /case " \$ACTIONS " in \*" \$ACTION "\*\) ;; \*\) die/);
  // close: private way in first, the backup and the timer before harden.sh --lockdown; the check after it never disarms.
  const close = sh.slice(sh.indexOf('        mesh)'), sh.indexOf('*) msg='));
  const order = ['private_way_in ||', 'backup_firewall', 'arm_revert', 'harden.sh" --lockdown', 'if private_way_in'].map((k) => close.indexOf(k));
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), `order ${order}`);
  assert.ok(close.lastIndexOf('disarm_revert') < close.indexOf('if private_way_in'), 'only a failed lockdown disarms here');
  assert.match(sh, /on-active=10min/);
  assert.match(sh, /reset-failed "\$REVERT_UNIT\.timer"/);
  assert.match(sh, /secure\.sh" revert/);
  // revert: a Dreamshift network login keeps it closed, else public SSH and the firewall backup come back.
  const revert = sh.slice(sh.indexOf('  revert)'), sh.indexOf('  apply | apply-close-ssh)'));
  assert.match(revert, /if private_login; then/);
  assert.match(revert, /open_again/);
  assert.match(sh, /cp -a "\$STATE_DIR\/ufw-backup" \/etc\/ufw\.taskdesk-new/);
  assert.ok(sh.includes("'Accepted [a-z/-]+ for [^ ]+ from (127\\.0\\.0\\.1|::1) '"), 'the mesh journal pattern');
  // No Tailscale path is left: no Tailscale SSH, no system tailscale asked, no tailnet login pattern (TAS-298).
  assert.doesNotMatch(sh, /RunSSH|tailscale ip -4 >|tailscale up|from 100\\\./);
  const meshLogin = /Accepted [a-z/-]+ for [^ ]+ from (127\.0\.0\.1|::1) /;
  assert.ok(meshLogin.test('Accepted publickey for root from 127.0.0.1 port 41234 ssh2'));
  assert.ok(!meshLogin.test('Accepted publickey for root from 203.0.113.9 port 41234 ssh2'));
  // harden.sh supports --lockdown in mesh mode and checks TCP 22 serve + sshd + authorized_keys first.
  const harden = fs.readFileSync(new URL('./server/harden.sh', import.meta.url), 'utf8');
  assert.match(harden, /Lockdown: SSH only over the Dreamshift network/);
  assert.match(harden, /mesh_ssh_served/);
  assert.match(harden, /ufw allow 22\/tcp/);
  // ufw rules for a system Tailscale are never added nor deleted (they stay as someone made them).
  assert.doesNotMatch(harden, /ufw (delete )?allow (in on tailscale0|41641)/);
  assert.doesNotMatch(harden, /RunSSH|Lockdown: SSH only over Tailscale|tailscale up/);
  const unit = fs.readFileSync(new URL('../deploy/taskdesk-security.service', import.meta.url), 'utf8');
  assert.match(unit, /ExecStart=@CHECKOUT@\/scripts\/server\/secure\.sh --from-request @DATA@/);
  const path = fs.readFileSync(new URL('../deploy/taskdesk-security.path', import.meta.url), 'utf8');
  assert.match(path, /PathExists=@DATA@\/security\/request/);
});

// The functions that pick the private way in, run for real in bash with /etc/taskdesk swapped for a temp folder and a
// fake `tailscale` that answers as a running system Tailscale: only the Dreamshift network counts, a system tailscaled
// (one the machine uses for anything else) changes nothing (TAS-298).
test('harden.sh and secure.sh: the Dreamshift network is the only way in, a running system Tailscale changes nothing', async () => {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const fn = (src, name) => {
    const m = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$|^${name}\\(\\) \\{.*\\}$`, 'm').exec(src);
    assert.ok(m, name);
    return m[0];
  };
  const harden = fs.readFileSync(new URL('./server/harden.sh', import.meta.url), 'utf8');
  const secure = fs.readFileSync(new URL('./server/secure.sh', import.meta.url), 'utf8');
  const run = ({ network, env, tsUp }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-harden-'));
    const etc = path.join(dir, 'etc');
    fs.mkdirSync(etc);
    fs.mkdirSync(path.join(dir, 'bin'));
    if (network) fs.writeFileSync(path.join(etc, 'network'), `${network}\n`);
    fs.writeFileSync(path.join(etc, 'env'), env);
    fs.writeFileSync(path.join(dir, 'bin', 'tailscale'), tsUp ? '#!/bin/sh\necho 100.64.0.2\n' : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const body = [
      'have() { command -v "$1" >/dev/null 2>&1; }',
      fn(harden, 'mesh_up'), fn(harden, 'mesh_way_in'), fn(secure, 'network'),
      'if mesh_way_in; then echo harden=mesh; else echo harden=none; fi; echo secure=$(network)',
    ].join('\n').replaceAll('/etc/taskdesk', posix(etc));
    try {
      return execFileSync(bash, ['--norc', '-c', body], { env: { PATH: `${posix(path.join(dir, 'bin'))}:/usr/bin:/bin` }, encoding: 'utf8' }).trim().split('\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const meshEnv = 'TASKDESK_MESH_CONTROL=https://mesh.example.com\n';
  assert.deepEqual(run({ network: 'mesh', env: '', tsUp: true }), ['harden=mesh', 'secure=mesh']);
  assert.deepEqual(run({ network: '', env: meshEnv, tsUp: false }), ['harden=mesh', 'secure=mesh']);
  // The Dreamshift network set up and a system Tailscale up: still the Dreamshift network.
  assert.deepEqual(run({ network: '', env: meshEnv, tsUp: true }), ['harden=mesh', 'secure=mesh']);
  // An old server set up with Tailscale and no Dreamshift network: no private way in, SSH stays public.
  assert.deepEqual(run({ network: 'tailscale', env: '', tsUp: true }), ['harden=none', 'secure=none']);
  assert.deepEqual(run({ network: '', env: '', tsUp: false }), ['harden=none', 'secure=none']);
});

// Without any SSH key harden.sh leaves passwords on (Dreamshift network). The real secure.sh and secure.mjs in a temp
// folder; harden.sh and the system's commands are stand-ins.
test('secure.sh apply: with SSH passwords still on, the app is not told "keys only"', async () => {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-secure-'));
  try {
    for (const f of ['secure.sh', 'secure.mjs', 'lib.sh']) fs.copyFileSync(new URL(`./server/${f}`, import.meta.url), path.join(dir, f));
    const fakes = { 'harden.sh': 'exit 0', id: 'echo 0', sshd: 'echo passwordauthentication yes', ss: 'echo LISTEN', ufw: 'exit 0', tailscale: 'exit 1', ...flock };
    for (const [name, body] of Object.entries(fakes)) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    // The script on stdin ($0 stays its path, which its dirname needs) and cwd its folder, so lib.sh is found.
    execFileSync(bash, ['--norc', '-c', `PATH='${posix(dir)}:/usr/bin:/bin:${posixPath(process.env.PATH)}'; bash -s apply < '${posix(path.join(dir, 'secure.sh'))}'`], { cwd: dir, env: { ...process.env, TASKDESK_SECURITY_DIR: dir }, stdio: 'ignore' });
    const { message } = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.match(message, /SSH still takes passwords/);
    assert.doesNotMatch(message, /keys only/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('secure.sh: reports private SSH when locked-down exists without undefined command, and passes -C lport=22 to sshd -T', async () => {
  const { spawnSync } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-secure-locked-'));
  try {
    for (const f of ['secure.sh', 'secure.mjs', 'lib.sh']) fs.copyFileSync(new URL(`./server/${f}`, import.meta.url), path.join(dir, f));
    const lockedFile = path.join(dir, 'locked-down');
    fs.writeFileSync(lockedFile, '');
    // Real OpenSSH exits 255 when sshd_config.d has `Match LocalPort` unless `-C ...lport=22` is passed.
    const sshdScript = [
      'case " $* " in',
      '  *" -T -C "*lport=22*) echo "passwordauthentication no"; exit 0 ;;',
      '  *) echo "\'Match LocalPort\' in configuration but \'lport\' not in connection test specification." >&2; exit 255 ;;',
      'esac',
    ].join('\n');
    const fakes = {
      'harden.sh': 'exit 0',
      id: 'echo 0',
      sshd: sshdScript,
      ss: 'tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=10,fd=3))\necho "tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:((\\"sshd\\",pid=10,fd=3))"',
      ufw: 'echo "Status: active"',
      tailscale: 'exit 1',
      ...flock,
    };
    fakes.ss = 'echo \'tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=10,fd=3))\'';
    for (const [name, body] of Object.entries(fakes)) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const res = spawnSync(bash, ['--norc', '-c', `PATH='${posix(dir)}:/usr/bin:/bin:${posixPath(process.env.PATH)}'; bash -s apply < '${posix(path.join(dir, 'secure.sh'))}'`], {
      cwd: dir,
      env: { ...process.env, TASKDESK_SECURITY_DIR: dir, TASKDESK_LOCKED_FILE: lockedFile },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stderr, /command not found/);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(st.ssh, 'private');
    assert.match(st.message, /SSH keys only/);
    assert.doesNotMatch(st.message, /SSH still takes passwords/);
    assert.match(st.message, /SSH only over the Dreamshift network|public SSH closed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// On a single-user server the agents run as the service's own Linux user and can write the request file, so root takes
// only check and apply from it; closing public SSH, undo and confirm only with TASKDESK_SECURITY_TRUST_PERSON=1 (several
// people, install-server.sh). By hand (sudo) every word still works. The real secure.sh and secure.mjs, stand-in tools.
test('secure.sh --from-request: the person-only words only where the agents cannot write the request file', async () => {
  const { spawnSync } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-secure-req-'));
  try {
    for (const f of ['secure.sh', 'secure.mjs', 'lib.sh']) fs.copyFileSync(new URL(`./server/${f}`, import.meta.url), path.join(dir, f));
    const ran = path.join(dir, 'harden-ran');
    const fakes = { 'harden.sh': `echo "$*" >> '${posix(ran)}'`, id: 'echo 0', sshd: 'echo passwordauthentication no', ss: 'exit 0', ufw: 'exit 0', tailscale: 'exit 1', systemctl: 'exit 0', 'systemd-run': 'exit 0', journalctl: 'exit 0', ...flock };
    for (const [name, body] of Object.entries(fakes)) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const data = path.join(dir, 'data');
    fs.mkdirSync(path.join(data, 'security'), { recursive: true });
    const req = path.join(data, 'security', 'request');
    const run = (word, { trust, byHand = false } = {}) => {
      fs.rmSync(path.join(dir, 'status.json'), { force: true });
      fs.rmSync(ran, { force: true });
      if (!byHand) fs.writeFileSync(req, `${word}\n`);
      const args = byHand ? word : `-- --from-request '${posix(data)}'`;
      const env = { ...process.env, TASKDESK_SECURITY_DIR: dir, SKIP_SYSTEMD: '1', TASKDESK_LOCKED_FILE: path.join(dir, 'locked-down') };
      delete env.TASKDESK_SECURITY_TRUST_PERSON;
      if (trust !== undefined) env.TASKDESK_SECURITY_TRUST_PERSON = trust;
      const res = spawnSync(bash, ['--norc', '-c', `PATH='${posix(dir)}:/usr/bin:/bin:${posixPath(process.env.PATH)}'; bash -s ${args} < '${posix(path.join(dir, 'secure.sh'))}'`], { cwd: dir, env, encoding: 'utf8' });
      assert.ok(!fs.existsSync(req), 'the request is always removed');
      const st = fs.existsSync(path.join(dir, 'status.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')) : {};
      return { code: res.status, st, harden: fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '' };
    };
    // Single-user (no trust, or anything but 1): refused with the command to run, nothing done.
    for (const word of ['undo', 'confirm', 'apply-close-ssh']) {
      for (const trust of [undefined, '0', '']) {
        const r = run(word, { trust });
        assert.equal(r.code, 1, `${word} ${trust}`);
        assert.equal(r.st.state, 'failed');
        assert.match(r.st.message, new RegExp(`sudo \\S*secure\\.sh ${word}$`));
        assert.equal(r.harden, '', 'harden.sh never ran');
      }
    }
    // check and apply still come from the file on a single-user server.
    assert.equal(run('check').code, 0);
    const apply = run('apply');
    assert.equal(apply.code, 0);
    assert.equal(apply.st.state, 'done');
    assert.equal(apply.harden.trim(), '');
    assert.ok(fs.existsSync(path.join(dir, 'hardened')));
    // Several people: the person-only words come from the file.
    const undo = run('undo', { trust: '1' });
    assert.equal(undo.code, 0);
    assert.match(undo.harden, /--undo-lockdown/);
    assert.equal(run('confirm', { trust: '1' }).st.message, 'Nothing to confirm');
    // By hand as root: every word, trust or not.
    const hand = run('undo', { byHand: true });
    assert.equal(hand.code, 0);
    assert.match(hand.harden, /--undo-lockdown/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the trust setting reaches root: install-server.sh fills it into taskdesk-security.service, 1 only with several people', () => {
  const unit = fs.readFileSync(new URL('../deploy/taskdesk-security.service', import.meta.url), 'utf8');
  assert.match(unit, /^Environment=TASKDESK_SECURITY_TRUST_PERSON=@TRUST_PERSON@$/m);
  const inst = fs.readFileSync(new URL('./install-server.sh', import.meta.url), 'utf8');
  const step = inst.slice(inst.indexOf('step "Security hardening from the app"'), inst.indexOf('for u in taskdesk-security-scan.service'));
  const set = step.indexOf('trust_person=0');
  assert.ok(set > 0 && step.indexOf('[ -f "$DROPIN" ] && trust_person=1') > set, 'single-user unless the several-people drop-in is there');
  assert.ok(step.indexOf('-e "s#@TRUST_PERSON@#$trust_person#g" "$APP/deploy/taskdesk-security.service"') > set);
});

test('harden.sh ssh_already_locked_down: keeps public 22/tcp closed only when ufw already denies incoming, 22 is closed publicly and a private SSH way in works', async () => {
  const { execFileSync } = await import('node:child_process');
  const fsMod = await import('node:fs');
  // LF: a checkout with CRLF line endings (Windows) would put a \r at the end of every line bash reads.
  const harden = fsMod.readFileSync(new URL('./server/harden.sh', import.meta.url), 'utf8').replace(/\r/g, '');
  const fn = (src, name) => {
    const m = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$|^${name}\\(\\) \\{.*\\}$`, 'm').exec(src);
    assert.ok(m, name);
    return m[0];
  };
  const extracted = fn(harden, 'ssh_already_locked_down');
  const check = ({ ufwOut, pubIf = 'ens3', sshd = true, keys = true, meshReady = false }) => {
    const script = [
      'have() { return 0; }',
      `sshd_listening() { return ${sshd ? 0 : 1}; }`,
      `has_ssh_keys() { return ${keys ? 0 : 1}; }`,
      `mesh_way_in() { return ${meshReady ? 0 : 1}; }`,
      `mesh_node_ip4() { ${meshReady ? 'echo 100.64.0.2' : 'return 1'}; }`,
      `mesh_ssh_served() { return ${meshReady ? 0 : 1}; }`,
      `ip() { echo "default via 192.0.2.1 dev ${pubIf} proto static"; }`,
      'ufw() { cat <<\'UFW_EOF\'',
      ufwOut,
      'UFW_EOF',
      '}',
      extracted,
      'if ssh_already_locked_down; then echo yes; else echo no; fi',
    ].join('\n');
    return execFileSync(bash, ['--norc', '-c', script], { encoding: 'utf8' }).trim();
  };

  const closedMeshOnly = [
    'Status: active',
    'Default: deny (incoming), allow (outgoing), deny (routed)',
    '',
    'To                         Action      From',
    '--                         ------      ----',
    '443/tcp                    ALLOW IN    Anywhere                   # Dreamshift network',
    '3478/udp                   ALLOW IN    Anywhere',
    '41642/udp                  ALLOW IN    Anywhere',
  ].join('\n');
  // Closed in ufw + Dreamshift network SSH forward up -> keep closed.
  assert.equal(check({ ufwOut: closedMeshOnly, meshReady: true }), 'yes');
  // Closed in ufw + NO Dreamshift network SSH and NO private ufw rule -> do not lock out (reopen 22/tcp).
  assert.equal(check({ ufwOut: closedMeshOnly, meshReady: false }), 'no');
  // Closed in ufw + private interface rule (e.g. wg0 or tailscale0) -> keep closed even before mesh is checked.
  assert.equal(check({ ufwOut: `${closedMeshOnly}\nAnywhere on wg0            ALLOW IN    Anywhere`, meshReady: false }), 'yes');
  // Closed in ufw + fixed source address rule for 22/tcp -> keep closed.
  assert.equal(check({ ufwOut: `${closedMeshOnly}\n22/tcp                     ALLOW IN    192.0.2.10`, meshReady: false }), 'yes');
  // Public 22/tcp open from Anywhere -> not locked down.
  assert.equal(check({ ufwOut: `${closedMeshOnly}\n22/tcp                     ALLOW IN    Anywhere`, meshReady: true }), 'no');
  // Public 22/tcp open on the public default-route interface -> still public, not locked down.
  assert.equal(check({ ufwOut: `${closedMeshOnly}\n22/tcp on ens3             ALLOW IN    Anywhere`, pubIf: 'ens3', meshReady: true }), 'no');
  // ufw inactive -> not locked down.
  assert.equal(check({ ufwOut: 'Status: inactive', meshReady: true }), 'no');
  // sshd not listening or no authorized_keys -> not locked down.
  assert.equal(check({ ufwOut: closedMeshOnly, meshReady: true, sshd: false }), 'no');
  assert.equal(check({ ufwOut: closedMeshOnly, meshReady: true, keys: false }), 'no');
});

test('the server\'s own Dreamshift network node is named so, not "tailscaled" alone', () => {
  assert.equal(listenerName('tailscaled', 'udp', 41642), 'Dreamshift network (tailscaled)');
  assert.equal(listenerName('tailscaled', 'udp', 41641), 'tailscaled'); // a system Tailscale of the machine stays as it is
  assert.equal(listenerName('sshd', 'tcp', 22), 'sshd');
  const [row] = parseSs('udp   UNCONN 0      0            0.0.0.0:41642      0.0.0.0:*    users:(("tailscaled",pid=812,fd=9))');
  assert.equal(row.what, 'Dreamshift network (tailscaled)');
});

