// Saved file names keep the person's words in every script (uploads, messenger files, server browser downloads).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeFileName } from './filenames.ts';

test('letters of every script stay, not only a to z', () => {
  assert.equal(safeFileName('Übersicht März.pdf', 'file'), 'Übersicht März.pdf');
  assert.equal(safeFileName('résumé.docx', 'file'), 'résumé.docx');
  assert.equal(safeFileName('отчёт.pdf', 'file'), 'отчёт.pdf');
  assert.equal(safeFileName('合同.pdf', 'file'), '合同.pdf');
  assert.equal(safeFileName('சிவா.png', 'file'), 'சிவா.png');
});

test('a name from a Mac (decomposed accents) is saved composed', () => {
  assert.equal(safeFileName('Café menu.jpg', 'file'), 'Café menu.jpg');
});

test('folders, slashes, control and invisible direction characters never reach the name', () => {
  assert.equal(safeFileName('../../etc/passwd', 'file'), 'passwd');
  assert.equal(safeFileName('a:b*c?.txt', 'file'), 'a_b_c_.txt');
  assert.equal(safeFileName('invoice‮fdp.exe', 'file'), 'invoice_fdp.exe');
  assert.equal(safeFileName('tab\there.txt', 'file'), 'tab_here.txt');
});

test('the same name on every system: a colon is no drive and a backslash no folder', () => {
  assert.equal(safeFileName('c:report.pdf', 'file'), 'c_report.pdf');
  assert.equal(safeFileName('a\\b.txt', 'file'), 'a_b.txt');
});

test('brackets only where asked for (browser downloads)', () => {
  assert.equal(safeFileName('report (2).pdf', 'file'), 'report _2_.pdf');
  assert.equal(safeFileName('report (2).pdf', 'download', { parens: true }), 'report (2).pdf');
});

test('long names are cut from the front by bytes, so the extension stays and the file system takes them', () => {
  const cjk = `${'合'.repeat(100)}.pdf`;
  const out = safeFileName(cjk, 'file');
  assert.ok(Buffer.byteLength(out) <= 120);
  assert.ok(out.endsWith('.pdf'));
  assert.equal(safeFileName(`${'a'.repeat(200)}.txt`, 'file'), `${'a'.repeat(116)}.txt`);
});

test('nothing left, or only dots: the fallback', () => {
  assert.equal(safeFileName('', 'file'), 'file');
  assert.equal(safeFileName('/', 'download', { parens: true }), 'download');
  assert.equal(safeFileName('..', 'download', { parens: true }), 'download');
  assert.equal(safeFileName('.', 'file'), 'file');
});
