import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { simpleParser } from 'mailparser';
import type { ChatEvent } from './store.ts';
import { until } from './testuntil.ts';

// The adapter test at the end sends a mail through email.ts, which reads the mailbox's password from the vaults and,
// on a computer, from the kit's own store (the Keychain on a Mac). So this file gets its own data folder, home and kit
// folder and the kit's file store, before anything of Dreamshift is imported: never the person's real ones.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-email-'));
fs.mkdirSync(path.join(dir, 'home'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = path.join(dir, 'home');
process.env.TASKDESK_KIT_HOME = path.join(dir, 'kit');
process.env.TASKDESK_KIT_SECRETS = 'file';

const { commandOf, freshMail, internalAddress, isAutomatic, resultClauses, senderVerified, serversFor, slimSource, splitMail, textPartOf, toEmail, withRest, isAddress } = await import('./email.ts');

const headers = (h: Record<string, string>) => ({ headers: new Map(Object.entries(h)) }) as never;

test('a sender counts only when the provider confirmed the From domain', () => {
  const from = 'ada@example.com';
  const G = ['google.com'];
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.i=@example.com header.s=s1; spf=pass smtp.mailfrom=ada@example.com; dmarc=pass (p=NONE) header.from=example.com'], from, G), true);
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.d=example.com'], from, G), true);
  assert.equal(senderVerified(['mx.google.com; spf=pass smtp.mailfrom=bounce@mail.example.com'], from, G), true, 'a subdomain of the From domain');
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.d=evil.test; spf=pass smtp.mailfrom=x@evil.test; dmarc=fail header.from=example.com'], from, G), false, 'signed, but by another domain');
  assert.equal(senderVerified(['mx.google.com; dkim=none; spf=softfail smtp.mailfrom=example.com; dmarc=fail header.from=example.com'], from, G), false);
  assert.equal(senderVerified(['mx.google.com; dmarc=pass header.from=evil.test'], from, G), false);
  assert.equal(senderVerified([], from, G), false, 'no header: not confirmed');
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.d=notexample.com'], from, G), false, 'a domain that only ends the same');
  for (const h of ['dkim=pass header.d=example.com_x.evil.test', 'dkim=pass header.i=@example.com_x.evil.test', 'spf=pass smtp.mailfrom=ada@example.com/evil.test', 'dmarc=pass header.from=example.com%evil.test', 'dkim=pass header.d="example.com_x.evil.test"'])
    assert.equal(senderVerified([`mx.google.com; ${h}`], from, G), false, `only the whole value counts: ${h}`);
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.d="example.com"'], from, G), true, 'a quoted value');
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.d=evil_x.test header.i=@example.com'], from, G), false, 'a header.d that is no domain does not fall back to header.i');
  assert.equal(senderVerified(['mx.google.com; spf=pass smtp.mailfrom=x@y@mail.example.com'], from, G), true, 'the domain after the last @');
  assert.equal(senderVerified(['mx.evil.test; dmarc=pass header.from=example.com'], from, G), false, 'a header the provider did not add');
  assert.equal(senderVerified(['mx.evil.test; dmarc=pass header.from=example.com', 'mx.google.com; dmarc=fail header.from=example.com'], from, G), false, 'a forged header on top');
  assert.equal(senderVerified(['mx.evil.test; dmarc=pass header.from=example.com', 'mx.google.com; dmarc=pass header.from=example.com'], from, G), true, 'the provider\'s own header further down');
  assert.equal(senderVerified(['mx.google.com; spf=fail (example.com: smtp.mailfrom=ada@example.com) smtp.mailfrom=evil.test; dkim=pass (smtp.mailfrom=example.com) header.d=evil.test'], from, G), false, 'text in comments does not count');
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.d=evil.test; dmarc=pass header.from=evil.test; spf=none header.from=example.com'], from, G), false, 'a property of another clause does not count');
  assert.equal(senderVerified(['mx.google.com; dmarc=pass'], from, G), false, 'dmarc without the domain');
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.d=com'], from, G), false, 'a top-level domain alone');
  assert.equal(senderVerified(['mx.google.com; dmarc=pass header.from=example.com'], from, []), false, 'no trusted provider');
  for (const h of ['spf=pass smtp.mailfrom="x@example.com"@evil.test', 'dmarc=pass header.from="example.com".evil.test', 'dkim=pass header.d="example.com".evil.test', 'dkim=pass header.d="example.com"evil.test'])
    assert.equal(senderVerified([`mx.google.com; ${h}`], from, G), false, `quoted value with trailing text: ${h}`);
  assert.equal(senderVerified(['mx.google.com; spf=pass smtp.mailfrom=x@evil.test'], 'ada@com', G), false, 'a single-label From domain');
  assert.equal(senderVerified(['mx.google.com; dkim=pass header.d=attacker.test'], 'ada@test', G), false, 'a single-label From domain with DKIM');
  
  // forged pass below the provider's own fail
  assert.equal(senderVerified([
    'mx.google.com; dkim=none; spf=fail smtp.mailfrom=example.com; dmarc=fail header.from=example.com', 
    'mx.google.com; dmarc=pass header.from=example.com'
  ], from, G), false, `a forged pass below the provider's own fail`);

  // forged pass under another of the provider's names
  assert.equal(senderVerified([
    'mx.google.com; dkim=none', 
    'google.com; dkim=pass header.d=example.com'
  ], from, G), false, `a forged pass under another of the provider's names`);
  
  // edge case, but keeps forwarded and relayed emails to work even if fail below the top is found
  assert.equal(senderVerified([
    'mx.google.com; dmarc=pass header.from=example.com', 
    'mx.google.com; dmarc=fail header.from=example.com'
  ], from, G), true, `the provider's own pass on top`);

  // iCloud and Fastmail write lines without a word on the sender above their verdict
  const icloud = (dmarc: string) => ['bimi.icloud.com; bimi=none', 'arc.icloud.com; arc=none', `dmarc.icloud.com; dmarc=${dmarc} header.from=example.com`];
  assert.equal(senderVerified(icloud('pass'), from, ['icloud.com']), true, 'the verdict below bimi and arc');
  assert.equal(senderVerified([...icloud('fail'), ...icloud('pass')], from, ['icloud.com']), false, 'a forged pass below that verdict');
});

test('Authentication-Results is read by its RFC 8601 tokens, not by every ";"', () => {
  const from = 'ada@example.com';
  const G = ['google.com'];
  const no = (h: string[], why: string) => assert.equal(senderVerified(h, from, G), false, why);
  // A ";" or a space inside a quoted string (a local part the sender chose) never starts a clause or a property.
  no(['mx.google.com; spf=pass smtp.mailfrom="a;dmarc=pass header.from=example.com b"@evil.test; dmarc=fail header.from=example.com'], 'a ";" in a quoted local part');
  no(['mx.google.com; spf=pass smtp.mailfrom="a; dkim=pass header.d=example.com"@evil.test; dmarc=fail header.from=example.com'], 'a "; " in a quoted local part');
  no(['mx.google.com; spf=pass smtp.mailfrom="a\\";dmarc=pass header.from=example.com b"@evil.test; dmarc=fail header.from=example.com'], 'an escaped quote does not end the quoted string');
  // An escaped ")" (a quoted-pair) does not end a comment, nested comments are dropped whole.
  no(['mx.google.com; spf=pass (domain of "x\\) \; dmarc=pass header.from=example.com y"@evil.test designates 192.0.2.1) smtp.mailfrom=evil.test; dmarc=fail header.from=example.com'], 'an escaped ")" in a comment');
  no(['mx.google.com; spf=pass (a (b) ; dmarc=pass header.from=example.com) smtp.mailfrom=evil.test; dmarc=fail header.from=example.com'], 'a nested comment');
  no(['mx.google.com; spf=pass (a \\( b) ; dmarc=pass header.from=example.com) smtp.mailfrom=evil.test'], 'an escaped "(" does not open a nested comment');
  // "none" (the provider checked nothing) is the provider's verdict: a header below it never decides.
  no(['mx.google.com; none', 'mx.google.com; dkim=pass header.d=example.com'], 'a forged pass below the provider\'s "none"');
  no(['mx.google.com; none'], '"none" alone');
  // What providers really write still counts.
  const yes = (h: string[], why: string) => assert.equal(senderVerified(h, from, G), true, why);
  yes(['mx.google.com; spf=pass (google.com: domain of "a;b"@example.com designates 192.0.2.1 as permitted sender) smtp.mailfrom="a;b"@example.com'], 'a quoted local part of the From domain');
  yes(['mx.google.com;\r\n       dkim=pass header.i=@example.com header.s=s1 header.b=AbC;\r\n       dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=example.com'], 'a folded header');
  yes(['mx.google.com 1; dkim = pass header.d = example.com'], 'an authserv-id with a version, spaces around "="');
  assert.deepEqual(resultClauses('MX.Example.com; spf=pass (a "(b)" \\) c) smtp.mailfrom="x;y z"@Example.com; none'), [['mx.example.com'], ['spf=pass', 'smtp.mailfrom="x;y z"@example.com'], ['none']]);
});

test('a forged Authentication-Results header in a parsed mail does not confirm the sender', async () => {
  const raw = [
    'Authentication-Results: mx.google.com; dkim=none; spf=fail smtp.mailfrom=example.com; dmarc=fail (p=NONE) header.from=example.com',
    'Received: from mail.attacker.test by mx.google.com',
    'Authentication-Results: mx.google.com; dmarc=pass header.from=example.com', // forged entry
    'From: Ada <ada@example.com>',
    'To: agent@example.com',
    'Subject: hi',
    '',
    'hello',
  ].join('\r\n');

  const mail = await simpleParser(Buffer.from(raw));

  // As allowed() in email.ts reads them: mailparser keeps the headers' order, top first.
  const results = ([] as unknown[]).concat(mail.headers.get('authentication-results') ?? []).filter((x): x is string => typeof x === 'string');
  assert.equal(results.length, 2);
  assert.match(results[0], /dmarc=fail/);
  assert.equal(senderVerified(results, 'ada@example.com', ['google.com']), false);
});

test('only a mail written to the agent now counts: its address in To or Cc, a recent Date, a new Message-ID', async () => {
  const now = Date.parse('2026-06-10T12:00:00Z');
  const mail = (h: string) => simpleParser(`From: Ada <ada@example.com>\r\n${h}\r\nSubject: Hi\r\n\r\nYes, go ahead.`);
  const recent = 'Date: Wed, 10 Jun 2026 11:00:00 +0000\r\nMessage-ID: <m1@example.com>';
  assert.equal(freshMail(await mail(`To: Agent <Agent@Example.com>\r\n${recent}`), 'agent@example.com', [], now), true);
  assert.equal(freshMail(await mail(`To: bob@example.com\r\nCc: agent+dreamshift@example.com\r\n${recent}`), 'agent@example.com', [], now), true);
  // Sent to someone else and delivered here again.
  assert.equal(freshMail(await mail(`To: bob@example.com\r\n${recent}`), 'agent@example.com', [], now), false);
  // Months old, or without a date.
  assert.equal(freshMail(await mail('To: agent@example.com\r\nDate: Mon, 02 Feb 2026 09:00:00 +0000\r\nMessage-ID: <m2@example.com>'), 'agent@example.com', [], now), false);
  assert.equal(freshMail(await mail('To: agent@example.com\r\nMessage-ID: <m3@example.com>'), 'agent@example.com', [], now), false);
  // The same mail a second time.
  assert.equal(freshMail(await mail(`To: agent@example.com\r\n${recent}`), 'agent@example.com', ['<m1@example.com>'], now), false);
  assert.equal(freshMail(await mail(`To: agent@example.com\r\n${recent}`), null, [], now), false);
});

test('a mail too big to download runs as its headers and its text alone', async () => {
  const tree = { type: 'multipart/mixed', childNodes: [{ type: 'multipart/alternative', childNodes: [{ part: '1.1', type: 'text/plain' }, { part: '1.2', type: 'text/html' }] }, { part: '2', type: 'text/plain', disposition: 'attachment' }, { part: '3', type: 'application/pdf' }] };
  assert.deepEqual(textPartOf(tree, 25_000_000), { part: '1.1', html: false, big: false });
  assert.equal(textPartOf({ type: 'multipart/mixed', childNodes: [{ part: '1', type: 'image/png' }] }), null);
  // A forwarded mail's text and a named text file are not the person's words; a file over the limit is named.
  const fwd = { type: 'multipart/mixed', childNodes: [{ part: '1', type: 'text/html' }, { part: '2', type: 'message/rfc822', childNodes: [{ part: '2', type: 'text/plain' }] }, { part: '3', type: 'text/plain', parameters: { name: 'log.txt' } }, { part: '4', type: 'application/pdf', size: 36_000_000 }] };
  assert.deepEqual(textPartOf(fwd, 25_000_000), { part: '1', html: true, big: true });
  const head = Buffer.from('From: Ada <ada@example.com>\r\nSubject: Report\r\nAuthentication-Results: mx.example.com;\r\n dmarc=pass header.from=example.com\r\nContent-Type: multipart/mixed; boundary=x\r\nMIME-Version: 1.0\r\n\r\n');
  const mail = await simpleParser(slimSource(head, Buffer.from('Grüße, the scan is attached'), false));
  assert.deepEqual([mail.subject, mail.from?.value[0].address, mail.text?.trim(), mail.attachments.length], ['Report', 'ada@example.com', 'Grüße, the scan is attached', 0]);
  assert.match(String(mail.headers.get('authentication-results')), /dmarc=pass/);
});

test('mail servers on internal networks are refused', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.5', '0.0.0.0', '::1', '0::1', '0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1']) assert.equal(internalAddress(ip), true, ip);
  for (const ip of ['203.0.113.7', '198.51.100.20', '2a00:1450::1']) assert.equal(internalAddress(ip), false, ip);
});

const SENT = 'Shall I book the room for Friday?\n\n1. Yes\n2. No\n\nAnswer with the number.';

test('a quote of the agent\'s own mail is left out, wrapped or not', () => {
  const reply = 'Yes, do it.\n\nOn Mon, 7 Dec 2026 at 22:01, Dreamshift <agent@example.com> wrote:\n> Shall I book the room for\n> Friday?\n>\n> 1. Yes\n> 2. No\n>\n> Answer with the number.\n';
  assert.deepEqual(splitMail(reply, [SENT]), { text: 'Yes, do it.', own: 'Yes, do it.', rest: '' });
  assert.deepEqual(splitMail('2\n\nOn Mon, 7 Dec 2026 at 22:01, Dreamshift Agent\n<agent@example.com> wrote:\n> Shall I book the room for Friday? 1. Yes 2. No Answer with the number.', [SENT]), { text: '2', own: '2', rest: '' });
  assert.equal(splitMail('Ja\n\nAm 07.12.2026 um 22:01 schrieb Dreamshift <agent@example.com>:\n> Frage', ['Frage']).rest, '');
  // Other languages: the header is known by its shape (the address, a date, ":" at the end) right above the quote.
  for (const head of ['Le lun. 7 déc. 2026 à 22:01, Dreamshift <agent@example.com> a écrit :', 'În lun., 7 dec. 2026 la 22:01, Dreamshift <agent@example.com> a\nscris:', '2026年12月7日 22:01、Dreamshift <agent@example.com>：'])
    assert.deepEqual(splitMail(`Sí\n\n${head}\n> Frage`, ['Frage']), { text: 'Sí', own: 'Sí', rest: '' }, head);
  // Thunderbird names the sender without an address: its short date and time at the start are the shape.
  for (const head of ['Le 07/12/2026 à 22:01, Dreamshift a écrit :', 'El 07/12/26 a las 22:01, Dreamshift escribió:', 'W dniu 07.12.2026 o 22:01, Dreamshift pisze:'])
    assert.equal(commandOf(splitMail(`stop\n\n${head}\n> Frage`, ['Frage']).own), '/stop', head);
  // The shape alone is not a quote header: it needs the date and the quote below it.
  assert.equal(splitMail('Ask Ada <ada@example.com>:\n> Which day?').own, 'Ask Ada <ada@example.com>:');
  assert.equal(splitMail('The call moved to 07.12.2026 at 22:01:\n> Which day?').own, 'The call moved to 07.12.2026 at 22:01:');
  // Outlook's original message in another language: its separator by shape (a phrase between dashes), its fields by
  // shape (a short label and ":"), so the agent's own mail below them is left out as in English.
  assert.deepEqual(splitMail('Sí, resérvala.\n\n-----Mensaje original-----\nDe: Dreamshift <agent@example.com>\nEnviado: lunes, 7 de diciembre de 2026 22:01\nPara: Ada\nAsunto: Sala\n\nFrage', ['Frage']), { text: 'Sí, resérvala.', own: 'Sí, resérvala.', rest: '' });
  // Apple Mail's forward in another language: its intro line and the forwarded header fields by their shape.
  for (const [intro, from, subject, date, to] of [['Début du message réexpédié :', 'De:', 'Objet:', 'Date:', 'À:'], ['Inicio del mensaje reenviado:', 'De:', 'Asunto:', 'Fecha:', 'Para:']]) {
    const mail = `Peux-tu régler ça ?\n\n${intro}\n\n${from} Jane Weber <jane@example.com>\n${subject} Facture\n${date} 14 décembre 2026 à 10:15:00 UTC+1\n${to} Ada <ada@example.com>\n\nMerci de payer vendredi.`;
    const r = splitMail(mail);
    assert.equal(r.text, 'Peux-tu régler ça ?', intro);
    assert.match(r.rest, /^.+:\n\n.+\n[\s\S]*Merci de payer vendredi\.$/, intro);
  }
  // Outlook's header of the earlier mail without a separator above it (`outlookHeadAt`, as the Inbox reads it), in any
  // language: the earlier mail starts there, and the agent's own mail in it is left out.
  for (const head of ['From: Dreamshift <agent@example.com>\nSent: Monday, December 7, 2026 10:15 PM\nTo: Ada <ada@example.com>\nSubject: Room', 'De : Dreamshift <agent@example.com>\nEnvoyé : lundi 7 décembre 2026 22:01\nÀ : Ada <ada@example.com>\nObjet : Salle'])
    assert.deepEqual(splitMail(`stop\n\n${head}\n\nFrage`, ['Frage']), { text: 'stop', own: 'stop', rest: '' }, head);
  // Labelled lines the person typed, without the sender's date and time, stay their own words.
  assert.equal(splitMail('Here is who to ask:\n\nFrom: Ada <ada@example.com>\nTo: Bob <bob@example.com>\nTopic: the room').own, 'Here is who to ask:\n\nFrom: Ada <ada@example.com>\nTo: Bob <bob@example.com>\nTopic: the room');
  // Fields the person typed (no address, or no date with a time) stay their own words.
  assert.equal(splitMail('Mon plan :\n\nÉtape: un\nBut: deux\nQuand: vendredi').text, 'Mon plan :\n\nÉtape: un\nBut: deux\nQuand: vendredi');
  assert.equal(splitMail('Contact :\n\nNom: Jane <jane@example.com>\nTél: 0151 2345 6789\nSociété: ACME').text, 'Contact :\n\nNom: Jane <jane@example.com>\nTél: 0151 2345 6789\nSociété: ACME');
  // The line a phone adds, and a sign-off with a name, in Spanish and French as in English and German.
  for (const end of ['Sent from my iPhone', 'Von meinem iPhone gesendet', 'Enviado desde mi iPhone', 'Envoyé de mon iPhone', 'Envoyé depuis mon appareil Galaxy']) {
    assert.deepEqual(splitMail(`stop\n\n${end}`), { text: 'stop', own: 'stop', rest: end }, end);
    assert.equal(commandOf(splitMail(`stop\n\n${end}`).own), '/stop', end);
  }
  // Spanish mail apps that name themselves, as they write it in plain text (Outlook and Windows Mail put a link in it).
  for (const end of ['Enviado desde Outlook para iOS<https://aka.ms/o0ukef>', 'Enviado desde Outlook para Android', 'Enviado desde Correo<https://go.microsoft.com/fwlink/?LinkId=550986> para Windows 10', 'Enviado desde Correo para Windows', 'Enviado desde Yahoo Mail con Android']) {
    assert.deepEqual(splitMail(`stop\n\n${end}`), { text: 'stop', own: 'stop', rest: end }, end);
    assert.equal(commandOf(splitMail(`stop\n\n${end}`).own), '/stop', end);
  }
  // The same in French; Outlook has written three different lines over time.
  for (const end of ['Envoyé à partir de Outlook pour iOS<https://aka.ms/o0ukef>', 'Envoyé à partir de Courrier<https://go.microsoft.com/fwlink/?LinkId=550986> pour Windows 10', 'Envoyé depuis Yahoo Mail pour Android', 'Télécharger Outlook pour Android<https://aka.ms/ghei36>', 'Obtenir Outlook pour iOS']) {
    assert.deepEqual(splitMail(`stop\n\n${end}`), { text: 'stop', own: 'stop', rest: end }, end);
    assert.equal(commandOf(splitMail(`stop\n\n${end}`).own), '/stop', end);
  }
  for (const own of ['Bonjour\n\nEnvoyé à partir de notre bureau', 'Bonjour\n\nTélécharger Outlook pour Android sur mon téléphone']) assert.equal(splitMail(own).own, own);
  for (const own of ['Hola\n\nEnviado desde la oficina de Bob', 'Hola\n\nEnviado desde Correos esta mañana']) assert.equal(splitMail(own).own, own);
  for (const end of ['Thanks', 'Danke', 'Gracias', 'Muchas gracias,', 'Un saludo', 'Merci', 'Merci beaucoup !', 'Cordialement,']) assert.equal(commandOf(`stop\n\n${end}\nAda`), '/stop', end);
  // A sign-off the Inbox folds counts too (web/mailview.ts `isSignoff`): Swiss "Freundliche Grüsse", "Gruss Ada".
  for (const end of ['Freundliche Grüsse\nAda', 'Freundliche Grüße\nAda', 'Gruss\nAda', 'Gruss Ada', 'Danke Ihnen\nAda']) assert.equal(commandOf(`stop\n\n${end}`), '/stop', end);
  // English business sign-offs: "Thanks & Regards", "Yours faithfully", "Respectfully".
  for (const end of ['Thanks & Regards,\nAda', 'Thanks and Regards,\nAda', 'Yours faithfully,\nAda', 'Respectfully,\nAda', 'Thanks & Regards, Ada']) assert.equal(commandOf(`stop\n\n${end}`), '/stop', end);
  // The same words with more after them are the person's own.
  assert.equal(commandOf('stop\nMerci de payer la facture'), null);
  assert.equal(commandOf('stop\nFreundliche Grüsse an alle im Team'), null);
  assert.equal(splitMail('Hola\n\nEnviado el informe a Bob').own, 'Hola\n\nEnviado el informe a Bob');
  assert.equal(commandOf('stop\nPlease look at the invoice from Bob'), null);
  assert.equal(commandOf('Please stop'), null);
  assert.equal(commandOf(''), null);
});

test('toEmail: code goes out as written, links around it are still read', () => {
  const block = '```md\n[docs](https://example.com)\n![logo](https://example.com/a.png)\n\n\n\nend\n```';
  assert.equal(toEmail(`Put this in the README:\n\n${block}\n\nSee [the PR](https://example.com/1).`), `Put this in the README:\n\n${block}\n\nSee the PR (https://example.com/1).`);
  assert.equal(toEmail('Write `[docs](https://example.com)` or `![x](https://example.com/a.png)`'), 'Write `[docs](https://example.com)` or `![x](https://example.com/a.png)`');
  assert.equal(toEmail('[`npm test`](https://example.com/ci) is green'), '`npm test` (https://example.com/ci) is green');
  // The mark of a part set aside, in the message itself, is no such mark.
  assert.equal(toEmail('\u00000\u0000 and `code`'), '0 and `code`');
});

test('toEmail: keeps balanced parentheses whole in link URLs', () => {
  assert.equal(toEmail('[https://example.com/Foo_(bar)](https://example.com/Foo_(bar))'), 'https://example.com/Foo_(bar)');
  assert.equal(toEmail('[Foo](https://example.com/Foo_(bar))'), 'Foo (https://example.com/Foo_(bar))');
  assert.equal(toEmail('[docs](HTTPS://example.com)'), 'docs (HTTPS://example.com)');
  assert.equal(toEmail('[docs](Https://example.com)'), 'docs (Https://example.com)');
});

test('auto-replies, lists and bounces are never answered', () => {
  assert.equal(isAutomatic(headers({ 'auto-submitted': 'auto-replied' }), 'ada@example.com'), true);
  assert.equal(isAutomatic(headers({ 'auto-submitted': 'no' }), 'ada@example.com'), false);
  assert.equal(isAutomatic(headers({ precedence: 'bulk' }), 'ada@example.com'), true);
  assert.equal(isAutomatic(headers({ 'list-id': '<x.example.com>' }), 'ada@example.com'), true);
  assert.equal(isAutomatic(headers({}), 'MAILER-DAEMON@example.com'), true);
  assert.equal(isAutomatic(headers({}), 'noreply@example.com'), true);
  assert.equal(isAutomatic(headers({}), 'ada@example.com'), false);
});

test('servers of the common providers; Outlook says why it cannot', () => {
  assert.deepEqual(serversFor('agent@gmail.com'), { imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 465, secure: true }, authserv: ['google.com'] }); // private-scan: allow made-up address at a public provider domain
  assert.equal(serversFor('agent@icloud.com').smtp.port, 587); // private-scan: allow made-up address at a public provider domain
  assert.equal(serversFor('a@gmx.de').imap.host, 'imap.gmx.net'); // private-scan: allow made-up address at a public provider domain
  assert.throws(() => serversFor('a@outlook.com'), /no longer allow app passwords/); // private-scan: allow made-up address at a public provider domain
  assert.throws(() => serversFor('a@example.org'), /does not know the mail servers of example.org/);
  assert.deepEqual(serversFor('a@example.org', { imapHost: 'imap.example.org', smtpHost: 'smtp.example.org', smtpPort: 587 }), {
    imap: { host: 'imap.example.org', port: 993, secure: true },
    smtp: { host: 'smtp.example.org', port: 587, secure: false },
    authserv: ['example.org'],
  });
  assert.throws(() => serversFor('a@example.org', { imapHost: 'bad host!', smtpHost: 'x' }), /does not know/);
  // A Google Workspace domain on Gmail's servers: Google's own headers count, not gmail.com's.
  assert.deepEqual(serversFor('a@example.org', { imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com' }).authserv, ['google.com']);
  assert.deepEqual(serversFor('a@example.org', { imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com', authserv: 'example.net' }).authserv, ['example.net']);
  // A provider under a two-level suffix: its own domain, never the suffix (every server under co.uk would count).
  assert.deepEqual(serversFor('a@example.co.uk', { imapHost: 'imap.example.co.uk', smtpHost: 'smtp.example.co.uk' }).authserv, ['example.co.uk']); // private-scan: allow made-up address under a reserved example name
  assert.deepEqual(serversFor('a@example.com.au', { imapHost: 'mail.example.com.au', smtpHost: 'mail.example.com.au' }).authserv, ['example.com.au']); // private-scan: allow made-up address under a reserved example name
  const auth = serversFor('a@example.co.uk', { imapHost: 'imap.example.co.uk', smtpHost: 'smtp.example.co.uk' }).authserv; // private-scan: allow made-up address under a reserved example name
  assert.equal(senderVerified(['mx.evil.co.uk; dmarc=pass header.from=example.net'], 'boss@example.net', auth), false, 'a header of another server under co.uk');
  assert.equal(senderVerified(['mx.example.co.uk; dmarc=pass header.from=example.net'], 'boss@example.net', auth), true);
  // A suffix typed as the provider's domain trusts no one.
  assert.equal(senderVerified(['mx.evil.co.uk; dmarc=pass header.from=example.net'], 'boss@example.net', ['co.uk']), false);
  assert.deepEqual(serversFor('a@example.org', { imapHost: 'mail.example.org:143', smtpHost: 'mail.example.org:587' }), {
    imap: { host: 'mail.example.org', port: 143, secure: false },
    smtp: { host: 'mail.example.org', port: 587, secure: false },
    authserv: ['example.org'],
  });
});

test('addresses and mail text', () => {
  assert.equal(isAddress('ada@example.com'), true);
  assert.equal(isAddress('ada at example'), false);
  assert.equal(isAddress('"a"@example.com'), false);
  assert.equal(toEmail('See [the PR](https://example.com/1) and ![x](https://example.com/a.png)\n\n\n\nok'), 'See the PR (https://example.com/1) and https://example.com/a.png\n\nok');
  assert.equal(toEmail('![Mercury](https://upload.wikimedia.org/wiki/Mercury_(planet).png)'), 'https://upload.wikimedia.org/wiki/Mercury_(planet).png');
});

// Email has no buttons, so a card's text is the whole mail: cardAsk and cardDone list its choices, numbered, with one
// hint in the person's language. Only a card whose question the agent's mail right before already asked (repeatsAsk)
// comes without its list: then the adapter puts the numbered choices above the hint, as a mail of its own needs them.
test('a card goes out by email with its choices once', async () => {
  const nodemailer = (await import('nodemailer')).default;
  const { DATA_DIR } = await import('./store.ts');
  const ch = await import('./channels.ts');
  const { emailChannel } = await import('./email.ts');
  type Ask = Extract<ChatEvent, { kind: 'ask' }>;
  const box = path.join(DATA_DIR, 'channels', 'email', 'local');
  fs.mkdirSync(box, { recursive: true });
  fs.writeFileSync(path.join(box, 'config.json'), JSON.stringify({ address: 'agent@example.com', allow: ['ada@example.com'], to: 'ada@example.com', thread: null, uidValidity: null, lastUid: 0 }));
  fs.writeFileSync(path.join(box, 'secret.json'), JSON.stringify({ user: 'agent@example.com', password: 'app-password', imap: { host: 'imap.example.com', port: 993, secure: true }, smtp: { host: 'smtp.example.com', port: 465, secure: true }, authserv: ['example.com'] }));
  const mails: { text: string }[] = [];
  const createTransport = nodemailer.createTransport;
  nodemailer.createTransport = (() => ({ sendMail: async (m: { text: string }) => (mails.push(m), { messageId: `<m${mails.length}@example.com>` }) })) as never;
  // No TLS and no lookup of the (made-up) mail server.
  const plain = process.env.TASKDESK_EMAIL_PLAIN;
  process.env.TASKDESK_EMAIL_PLAIN = '1';
  try {
    const ask: Ask = { id: 'a1', at: 1, kind: 'ask', question: 'Book the big room for Friday?', options: [{ label: 'Yes', description: '10 to 12, for six people' }, { label: '[No](https://example.com/rooms)' }], links: [], commands: [] };
    for (const [ev, lang, before] of [[ask, 'en', null], [ask, 'en', 'One more thing: book the big room for Friday?']] as const) {
      const out = ch.outgoingMd(ev, !!emailChannel.buttons, lang, before)!;
      await ch.say(null, out.text, [], { choices: out.choices, card: out.card, via: emailChannel, strict: true });
    }
    assert.deepEqual(
      mails.map((m) => m.text),
      [
        '❓ **Book the big room for Friday?**\n\n1. Yes – 10 to 12, for six people\n2. No (https://example.com/rooms)\n\n_Answer with a number, or write._',
        '1. Yes\n2. [No](https://example.com/rooms)\n\n_Answer with a number, or write._',
      ],
    );
  } finally {
    nodemailer.createTransport = createTransport;
    if (plain === undefined) delete process.env.TASKDESK_EMAIL_PLAIN;
    else process.env.TASKDESK_EMAIL_PLAIN = plain;
  }
});

test('withRest cuts the rest of a long mail at 8000 characters and says how much is left', () => {
  const out = withRest('hi', 'a'.repeat(8005));
  assert.ok(out.includes(`[End of the rest of the mail]`));
  assert.ok(out.includes(`${'a'.repeat(8000)}\n… (5 more characters)`), JSON.stringify(out.slice(-60)));
});

test('an address taken off the list is no longer the reply address; one still on it stays', async () => {
  const { DATA_DIR } = await import('./store.ts');
  const { setEmailAllow } = await import('./email.ts');
  const box = path.join(DATA_DIR, 'channels', 'email', 'local');
  const cfg = () => JSON.parse(fs.readFileSync(path.join(box, 'config.json'), 'utf8')) as { to: string | null; allow: string[] };
  fs.mkdirSync(box, { recursive: true });
  fs.writeFileSync(path.join(box, 'config.json'), JSON.stringify({ address: 'agent@example.com', allow: ['ada@example.com', 'bob@example.com'], to: 'Bob@Example.com', thread: { id: '<b1@example.com>', refs: [], subject: 'Hi' }, uidValidity: null, lastUid: 0 }));
  setEmailAllow(null, ['ada@example.com', 'BOB@example.com']);
  assert.equal(cfg().to, 'Bob@Example.com', 'still on the list');
  setEmailAllow(null, ['ada@example.com']);
  assert.equal(cfg().to, null);
  assert.deepEqual(cfg().allow, ['ada@example.com']);
});

test('a parsed mail from a mailing list is automatic (mailparser keeps the List-* headers under one key)', async () => {
  const parsed = (line: string) => simpleParser(`From: Ada <ada@example.com>\r\nTo: agent@example.com\r\nSubject: Hi\r\n${line}\r\n\r\nHello`);
  for (const line of ['List-Id: Team <team.example.com>', 'List-Unsubscribe: <mailto:leave@example.com>']) assert.equal(isAutomatic(await parsed(line), 'ada@example.com'), true, line);
  assert.equal(isAutomatic(await parsed('X-Test: 1'), 'ada@example.com'), false);
});

test('a temporary sign-in failure is tried again; a refused password stops the watch', async () => {
  const { DATA_DIR } = await import('./store.ts');
  const { emailStatus, emailUnlink, startEmail } = await import('./email.ts');
  const answers = ['[UNAVAILABLE] Temporary authentication failure', '[AUTHENTICATIONFAILED] Invalid credentials'];
  let logins = 0;
  const imap = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    socket.on('data', (d) => {
      for (const line of d.toString().split('\r\n').filter(Boolean)) {
        const [tag, command] = line.split(' ');
        socket.write(command === 'LOGIN' ? `${tag} NO ${answers[logins++] ?? answers[1]}\r\n` : `${tag} OK done\r\n`);
      }
    });
  });
  await new Promise<void>((r) => imap.listen(0, '127.0.0.1', r));
  const server = { host: '127.0.0.1', port: (imap.address() as net.AddressInfo).port, secure: false };
  const box = path.join(DATA_DIR, 'channels', 'email', 'local');
  fs.mkdirSync(box, { recursive: true });
  fs.writeFileSync(path.join(box, 'config.json'), JSON.stringify({ address: 'agent@example.com', allow: [], to: null, thread: null, uidValidity: null, lastUid: 0 }));
  fs.writeFileSync(path.join(box, 'secret.json'), JSON.stringify({ user: 'agent@example.com', password: 'app-password', imap: server, smtp: server }));
  // The fake mail server has no TLS.
  const plain = process.env.TASKDESK_EMAIL_PLAIN;
  process.env.TASKDESK_EMAIL_PLAIN = '1';
  try {
    startEmail();
    await until('the watch to stop', () => emailStatus(null).state === 'error');
    assert.equal(logins, 2);
    assert.match(emailStatus(null).error ?? '', /refused the password/);
  } finally {
    emailUnlink(null);
    imap.close();
    if (plain === undefined) delete process.env.TASKDESK_EMAIL_PLAIN;
    else process.env.TASKDESK_EMAIL_PLAIN = plain;
  }
});
