import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { test } from 'node:test';
import { autoNumber, colIndex, colName, cropCss, delimitedPage, docxPage, documentPage, fontStack, formatNumber, guessSep, hex6, libFile, metaLine, parseDelimited, pdfPage, pptxPage, safeLinks, withMods, xlsxPage } from './docview.ts';
import { parseXml, resolvePart, Zip } from './officezip.ts';

/** A zip of these parts (deflated), enough for the readers. */
function zip(parts: Record<string, string | Buffer>): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const raw = Buffer.isBuffer(text) ? text : Buffer.from(text);
    const data = zlib.deflateRawSync(raw);
    const n = Buffer.from(name);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(20, 4);
    l.writeUInt16LE(8, 8);
    l.writeUInt32LE(crc(raw), 14);
    l.writeUInt32LE(data.length, 18);
    l.writeUInt32LE(raw.length, 22);
    l.writeUInt16LE(n.length, 26);
    locals.push(l, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc(raw), 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

test('zip and xml: parts, entities, prefixes, relative targets', () => {
  const z = new Zip(zip({ 'a/b.xml': '<x:root a="1 &amp; 2"><x:t>Hi &lt;there&gt;</x:t><![CDATA[<raw>]]></x:root>' }));
  assert.deepEqual(z.names(), ['a/b.xml']);
  const t = parseXml(z.text('a/b.xml')!);
  const root = t.children[0]!;
  assert.equal(root.name, 'root');
  assert.equal(root.attrs.a, '1 & 2');
  assert.equal(root.children[0]!.text, 'Hi <there>');
  assert.equal(root.text, '<raw>');
  assert.equal(resolvePart('ppt/slides', '../media/a.png'), 'ppt/media/a.png');
  assert.equal(resolvePart('xl', '/xl/worksheets/sheet1.xml'), 'xl/worksheets/sheet1.xml');
  assert.throws(() => new Zip(Buffer.from('not a zip')), /not a zip/);
});

test('number formats: dates, times, decimals, thousands, percent, currency', () => {
  assert.equal(formatNumber(46023, 'yyyy-mm-dd'), '2026-01-01');
  assert.equal(formatNumber(46023.5, 'dd/mm/yyyy hh:mm'), '2026-01-01 12:00');
  assert.equal(formatNumber(0.25, 'h:mm'), '06:00');
  assert.equal(formatNumber(1234.567, '#,##0.00'), '1,234.57');
  assert.equal(formatNumber(-1234.5, '#,##0.00'), '-1,234.50');
  assert.equal(formatNumber(0.1234, '0.0%'), '12.3%');
  assert.equal(formatNumber(12.5, '#,##0.00 [$€-407]'), '12.50 €');
  assert.equal(formatNumber(12.5, '"$"#,##0.00'), '$12.50');
  assert.equal(formatNumber(-5, '#,##0;(#,##0)'), '(5)');
  // Leading zeros of the format stay (#2829): a zip code, an invoice number.
  assert.equal(formatNumber(2134, '00000'), '02134');
  assert.equal(formatNumber(7, '000'), '007');
  assert.equal(formatNumber(5.5, '000.0'), '005.5');
  assert.equal(formatNumber(-7, '0000'), '-0007');
  assert.equal(formatNumber(123456, '00000'), '123456', 'a longer number is not cut');
  assert.equal(formatNumber(0.5, '0.00'), '0.50', 'one 0 pads nothing');
  assert.equal(formatNumber(0.1 + 0.2, undefined), '0.3');
  assert.equal(formatNumber(1.5, '[h]:mm'), '36:00');
  // Elapsed times count on past a day, whatever the brackets' unit and whatever comes before it (a timesheet's total).
  assert.equal(formatNumber(1.5, '[hh]:mm'), '36:00');
  assert.equal(formatNumber(1.5, '[Red][h]:mm'), '36:00');
  assert.equal(formatNumber(1.5, '[mm]:ss'), '2160:00');
  // Rounded as Excel shows it: the number read to 15 significant digits, a half up (toFixed rounded the binary number,
  // and 1.005 is 1.00499999999999989… there). Optional decimals and the exponent's digits as the format says.
  assert.equal(formatNumber(1.005, '0.00'), '1.01');
  assert.equal(formatNumber(2.675, '#,##0.00'), '2.68');
  assert.equal(formatNumber(-2.675, '"$"#,##0.00'), '-$2.68');
  assert.equal(formatNumber(0.285, '0%'), '29%');
  assert.equal(formatNumber(1.25, '0.0#'), '1.25');
  assert.equal(formatNumber(1.5, '0.0#'), '1.5');
  assert.equal(formatNumber(14900, '0.##E+00'), '1.49E+04');
  assert.equal(formatNumber(15100, '0.##E+00'), '1.51E+04');
  assert.equal(formatNumber(10000, '0.0#E+00'), '1.0E+04');
  assert.equal(formatNumber(9.995, '0.##E+00'), '1E+01');
  assert.equal(formatNumber(0.0125, '0.##E+00'), '1.25E-02');
  assert.equal(formatNumber(12345, '##0.##E+0'), '12.35E+3');
  assert.equal(formatNumber(12345, '0.00E+00'), '1.23E+04');
  assert.equal(formatNumber(0.000123, '0.00E+00'), '1.23E-04');
  assert.equal(formatNumber(9.995, '0.00E+00'), '1.00E+01');
  // Engineering notation (#6129): the exponent is a multiple of the digits before the point.
  assert.equal(formatNumber(12345, '##0.0E+0'), '12.3E+3');
  assert.equal(formatNumber(999.96, '##0.0E+0'), '1.0E+3');
  // Only #s after the point (#2829 follow-up): pad and group like fixed decimals; over 100 decimals no longer throws.
  assert.equal(formatNumber(5.5678, '000.##'), '005.57');
  assert.equal(formatNumber(1234.5, '#,##0.##'), '1,234.5');
  assert.doesNotThrow(() => formatNumber(1.5, `0.${'0'.repeat(120)}`));
  // A ? after the point is a decimal too (1.25 with "0.??" showed 1): shown when not zero, like a #.
  assert.equal(formatNumber(1.25, '0.??'), '1.25');
  assert.equal(formatNumber(1.5, '0.0??'), '1.5');
});

test('Excel preview shows AM and PM for 12-hour clocks', () => {
  assert.equal(formatNumber(0, 'h:mm AM/PM'), '12:00 AM');
  assert.equal(formatNumber(0.25, 'h:mm AM/PM'), '6:00 AM');
  assert.equal(formatNumber(0.5, 'h:mm AM/PM'), '12:00 PM');
  assert.equal(formatNumber(0.75, 'h:mm AM/PM'), '6:00 PM');
  assert.equal(formatNumber((18 * 3600 + 5 * 60 + 9) / 86400, 'h:mm:ss AM/PM'), '6:05:09 PM');
  assert.equal(formatNumber(0.5625, '[$-F400]h:mm:ss\\ AM/PM'), '1:30:00 PM', "Excel's Time format escapes its space");
  assert.equal(formatNumber(46023.75, 'yyyy-mm-dd hh:mm AM/PM'), '2026-01-01 06:00 PM');
  assert.equal(formatNumber(0.75, 'h AM/PM'), '6 PM');
  assert.equal(formatNumber(0.75, 'h:mm "AM/PM"'), '18:00');
  assert.equal(formatNumber(0.75, 'h:mm'), '18:00');
});

test('Excel preview: a clock without hours starts at the minutes (built-in mm:ss and mm:ss.0)', () => {
  const sec = (n: number) => n / 86400;
  assert.equal(formatNumber(sec(65), 'mm:ss'), '01:05');
  assert.equal(formatNumber(sec(65), 'm:ss'), '1:05');
  assert.equal(formatNumber(sec(3599), 'mm:ss'), '59:59');
  assert.equal(formatNumber(sec(65.25), 'mm:ss.0'), '01:05.3');
  assert.equal(formatNumber(sec(65.96), 'mm:ss.0'), '01:06.0', 'tenths round up into the next second');
  assert.equal(formatNumber(sec(83.456), 'mm:ss.00'), '01:23.46');
  assert.equal(formatNumber(sec(9), 'ss'), '09');
  assert.equal(formatNumber(sec(3725.5), 'hh:mm:ss.0'), '01:02:05.5');
  assert.equal(formatNumber(sec(3725), 'h:mm:ss'), '01:02:05', 'a clock with hours is as before');
});

test('number formats: a comma after the last digit shows thousands or millions (a report "in thousands")', () => {
  // Each comma that ends the digits divides by 1,000; one between digits stays the thousands separator.
  assert.equal(formatNumber(1234567, '#,##0,'), '1,235');
  assert.equal(formatNumber(1234567, '#,##0,"K"'), '1,235K');
  assert.equal(formatNumber(1234567, '0.0,,'), '1.2');
  assert.equal(formatNumber(-1234567, '#,##0.0,,;(#,##0.0,,)'), '(1.2)');
  assert.equal(formatNumber(987654321, '#,##0,,'), '988');
  assert.equal(formatNumber(1500, '0,'), '2');
  assert.equal(formatNumber(1234567, '#,##0'), '1,234,567', 'a comma between digits only separates');
  assert.equal(formatNumber(1234567, '#,##0.00'), '1,234,567.00');
});

test('number formats: text around the number stays (1.2K, 3 items, USD 1,234), signs are not written twice', () => {
  assert.equal(formatNumber(1234, '0.0,"K"'), '1.2K');
  assert.equal(formatNumber(1234567, '#,##0,,"M"'), '1M');
  assert.equal(formatNumber(3, '0 "items"'), '3 items');
  assert.equal(formatNumber(-5, '0" pcs"'), '-5 pcs');
  assert.equal(formatNumber(1234, '"USD "#,##0'), 'USD 1,234');
  assert.equal(formatNumber(1234, '"US$ "#,##0'), 'US$ 1,234');
  assert.equal(formatNumber(1234.5, '#,##0.00\\ "kg"'), '1,234.50 kg');
  assert.equal(formatNumber(5, '0\\h'), '5h');
  assert.equal(formatNumber(0.5, '0%" done"'), '50% done');
  assert.equal(formatNumber(1, '"Total: "0'), 'Total: 1');
  // What formatNumber writes itself stays once: the currency sign, a negative section's brackets and minus, %.
  assert.equal(formatNumber(1234.5, '#,##0.00\\ "€"'), '1,234.50 €');
  assert.equal(formatNumber(-1234.5, '"$"#,##0.00;\\("$"#,##0.00\\)'), '($1,234.50)');
  assert.equal(formatNumber(1234.5, '_("$"* #,##0.00_)'), '$1,234.50');
  assert.equal(formatNumber(-1234, '#,##0;[Red]\\-#,##0'), '-1,234');
  assert.equal(formatNumber(1234, '#,##0 ;(#,##0)'), '1,234');
  assert.equal(formatNumber(0.25, '0.0%'), '25.0%');
  // An escaped % is text, as the quoted one is: not scaled, and shown.
  assert.equal(formatNumber(5, '0"%"'), '5%');
  assert.equal(formatNumber(5, '0\\%'), '5%');
  assert.equal(formatNumber(12.5, '0.0\\%'), '12.5%');
});

test('number formats keep quoted and escaped semicolons in the same section', () => {
  const format = '"Gross; "0.0;[Red](0.0" kg; net");"none; n/a"';
  assert.equal(formatNumber(3.5, format), 'Gross; 3.5');
  assert.equal(formatNumber(-3.5, format), '(3.5 kg; net)');
  assert.equal(formatNumber(0, format), 'none; n/a');
  assert.equal(formatNumber(-3.5, '0.0\\;'), '-3.5;');
});

test('number formats: a + in the format shows, as in Excel ("+0.0%" of 0.052 is +5.2%)', () => {
  assert.equal(formatNumber(0.052, '+0.0%;-0.0%;0.0%'), '+5.2%');
  assert.equal(formatNumber(-0.031, '+0.0%;-0.0%;0.0%'), '-3.1%');
  assert.equal(formatNumber(0, '+0.0%;-0.0%;0.0%'), '0.0%');
  assert.equal(formatNumber(0.012, '\\+0.0%;\\-0.0%;0.0%'), '+1.2%', 'as Excel writes it');
  assert.equal(formatNumber(1500, '+#,##0;-#,##0;0'), '+1,500');
  // The currency sign keeps its place after the +.
  assert.equal(formatNumber(1234, '+$#,##0;-$#,##0'), '+$1,234');
  assert.equal(formatNumber(1234, '+"$"#,##0'), '+$1,234');
  assert.equal(formatNumber(5, '+[$€-407]#,##0.00'), '+€5.00');
  assert.equal(formatNumber(12345, '0.00E+00'), '1.23E+04', 'the + of an exponent is not text');
});

test('number formats: decimals past 15 significant digits are zeros, not the binary number (1234567.89 with 10 decimals)', () => {
  assert.equal(formatNumber(1234567.89, '#,##0.0000000000'), '1,234,567.8900000000');
  assert.equal(formatNumber(123456789.123, '0.000000000'), '123456789.123000000');
  assert.equal(formatNumber(1e-5, '0.0000000000000000000000'), '0.0000100000000000000000');
  assert.equal(formatNumber(12345.6789, '0.0000000000'), '12345.6789000000', '15 digits or fewer as before');
});

test('number formats: a number from 1e21 on shows its digits, not "1e+21" (6.02214076E+23 as #,##0)', () => {
  assert.equal(formatNumber(6.02214076e23, '#,##0'), '602,214,076,000,000,000,000,000');
  assert.equal(formatNumber(1.5e22, '0.00'), '15000000000000000000000.00');
  assert.equal(formatNumber(-1e21, '0'), '-1000000000000000000000');
  assert.equal(formatNumber(2.5e21, '0.0#'), '2500000000000000000000.0');
  // Excel rounds to 15 significant digits and shows zeros after them (2^72 is 4722366482869645213696).
  assert.equal(formatNumber(2 ** 72, '0'), '4722366482869650000000');
  assert.equal(formatNumber(9.99e20, '0'), '999000000000000000000', 'below 1e21 as before');
});

test('number formats: a 0 in a tag or a text does not move the currency sign behind the number', () => {
  assert.equal(formatNumber(1500, '[>=1000000]$0.0,,"M";[>=1000]$0.0,"K";$0'), '$1.5K');
  assert.equal(formatNumber(1234, '[Color10]$#,##0;[Red]-$#,##0'), '$1,234');
  assert.equal(formatNumber(1234, '"Q10 "$#,##0'), 'Q10 $1,234');
  assert.equal(formatNumber(1234, '*$#,##0'), '$1,234', 'a sign that fills the cell stands in front too');
  assert.equal(formatNumber(1234, '[Color10]#,##0 [$€-407]'), '1,234 €', 'a sign behind the number stays there');
  assert.equal(formatNumber(1234, '[$₹-4009]General_)'), '₹1234');
});

test('number formats: a space beside the currency sign shows only where the format has one (CHF 1,234.50, 1,234.50€)', () => {
  assert.equal(formatNumber(1234.5, '[$CHF] #,##0.00'), 'CHF 1,234.50');
  assert.equal(formatNumber(1234.5, '#,##0.00€'), '1,234.50€');
  assert.equal(formatNumber(1234.5, '#,##0.00\\ _€'), '1,234.50', '_€ only leaves the width of the sign');
  assert.equal(formatNumber(1234.5, '#,##0.00 [$€-407]'), '1,234.50 €', 'as before');
});

test('number formats: the text beside General shows (12.5 kg, not 12.5)', () => {
  assert.equal(formatNumber(12.5, 'General" kg"'), '12.5 kg');
  assert.equal(formatNumber(12.5, '$General'), '$12.5');
  assert.equal(formatNumber(-3, 'General" kg";(General" kg")'), '(3 kg)');
  assert.equal(formatNumber(12.5, 'General%'), '12.5%');
});

test('number formats: a section without digits shows its own text (Accounting zero is "$ -", not "0 $")', () => {
  const usd = '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)';
  assert.equal(formatNumber(1234.5, usd), '$1,234.50');
  assert.equal(formatNumber(-1234.5, usd), '($1,234.50)');
  assert.equal(formatNumber(0, usd), '$ -');
  assert.equal(formatNumber(0, '_-"£"* #,##0.00_-;\\-"£"* #,##0.00_-;_-"£"* "-"??_-;_-@_-'), '£ -');
  assert.equal(formatNumber(0, '_-* #,##0.00_-;\\-* #,##0.00_-;_-* "-"??_-;_-@_-'), '-');
  assert.equal(formatNumber(0, '#,##0;(#,##0);"-"'), '-');
  assert.equal(formatNumber(0, '0;-0;"none"'), 'none');
  assert.equal(formatNumber(-3, '0;"below zero"'), 'below zero');
  assert.equal(formatNumber(0, '#,##0.00 [$€-407];-#,##0.00 [$€-407];"-" [$€-407]'), '- €');
  assert.equal(formatNumber(42, ';;;'), '');
  assert.equal(formatNumber(0, '0;-0;"-'), '0');
  assert.equal(formatNumber(0, '#,##0;(#,##0)'), '0');
  assert.equal(formatNumber(0, '0.00'), '0.00');
});

test('columns, CSV and links', () => {
  assert.equal(colName(0), 'A');
  assert.equal(colName(27), 'AB');
  assert.equal(colIndex('AB'), 27);
  assert.deepEqual(parseDelimited('a,"b,c"\n"x ""y""",z\r\n', ','), { rows: [['a', 'b,c'], ['x "y"', 'z']], total: 2 });
  assert.equal(guessSep('name;city;amount\nA;B;1,5'), ';');
  assert.equal(guessSep('a\tb\tc'), '\t');
  assert.equal(safeLinks('<a href="javascript:alert(1)">x</a><a href="https://example.com">y</a>'), '<a>x</a><a href="https://example.com">y</a>');
  const page = delimitedPage('l.csv', 'n,v\n<b>,2\n', ',', '');
  assert.ok(page.includes('&lt;b&gt;'));
  assert.ok(!page.includes('<b>,'));
});

function populatedPreviewRows(page: string): string[][] {
  return Array.from(page.matchAll(/<tr>(.*?)<\/tr>/gs), ([, row]) =>
    Array.from(row!.matchAll(/<td\b[^>]*>([^<]+)<\/td>/g), ([, cell]) => cell!),
  ).filter((row) => row.length > 0);
}

test('CSV preview uses consistent columns when field text contains more commas than separators', async () => {
  const csv = 'Name;Address, city\nAda;Main St, Unit 2, Paris\nBob;Broadway, New York';
  assert.equal(guessSep(csv), ';');
  const page = await documentPage('csv', 'addresses.csv', Buffer.from(csv), '');
  assert.deepEqual(populatedPreviewRows(page), [
    ['Name', 'Address, city'],
    ['Ada', 'Main St, Unit 2, Paris'],
    ['Bob', 'Broadway, New York'],
  ]);
});

test('the note over a cut table counts the rows of the file: no row after the last line break, none inside quotes', () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `${i},"a\nb",c`);
  assert.match(delimitedPage('t.csv', lines.join('\n') + '\n', ',', ''), /of 5000 × 3\./);
  assert.match(delimitedPage('t.csv', lines.join('\r\n'), ',', ''), /of 5000 × 3\./);
  const inches = Array.from({ length: 4000 }, (_, i) => `${i},5" pipe,c`).join('\n');
  assert.match(delimitedPage('t.csv', inches, ',', ''), /of 4000 × 3\./, 'a quote inside a cell opens no quoted field');
});

test('the note over a cut table counts the columns of the file, not the empty ones of the grid', () => {
  const tall = Array.from({ length: 3500 }, (_, i) => `${i},b,c`).join('\n');
  assert.match(delimitedPage('t.csv', tall, ',', ''), /Showing the first 3000 rows and 3 columns of 3500 × 3\./);
  const wide = Array.from({ length: 250 }, (_, i) => `c${i}`).join(',');
  assert.match(delimitedPage('w.csv', wide, ',', ''), / and 200 columns of 1 × 250\./);
});

test('CSV and TSV previews read the UTF-16 byte order mark before splitting rows and columns', async () => {
  const csv = Buffer.from('\uFEFFCity;Note\r\nLondon;"£1,200, paid, shipped"\r\n', 'utf16le');
  const tsv = Buffer.from('\uFEFFCity\tNote\r\nLondon\t£1,200, paid, shipped\r\n', 'utf16le').swap16();
  const rows = [['City', 'Note'], ['London', '£1,200, paid, shipped']];
  assert.deepEqual(populatedPreviewRows(await documentPage('csv', 'cities.csv', csv, '')), rows);
  assert.deepEqual(populatedPreviewRows(await documentPage('tsv', 'cities.tsv', tsv, '')), rows);
});

test('a CSV that is not UTF-8 reads as Windows-1252, as Excel on Windows saves it (#4719)', async () => {
  const csv = Buffer.from('Name;Ort;Betrag\r\nMüller;Köln;12,50 \x80\r\n', 'latin1');
  assert.deepEqual(populatedPreviewRows(await documentPage('csv', 'kunden.csv', csv, '')), [['Name', 'Ort', 'Betrag'], ['Müller', 'Köln', '12,50 €']]);
});

test('a Shift_JIS CSV reads as Japanese for a viewer whose language is Japanese, and as Windows-1252 for others', async () => {
  const csv = Buffer.from('96bc914f2c8fea8f8a0a8e5293632c938c8b9e', 'hex'); // "名前,場所\n山田,東京" as Excel on a Japanese Windows saves it
  assert.deepEqual(populatedPreviewRows(await documentPage('csv', 'list.csv', csv, '', ['ja-JP', 'en'])), [['名前', '場所'], ['山田', '東京']]);
  assert.notDeepEqual(populatedPreviewRows(await documentPage('csv', 'list.csv', csv, '')), [['名前', '場所'], ['山田', '東京']]);
});

test('CSV preview keeps decimal commas in semicolon-separated amounts', async () => {
  const csv = 'Price;Tax;Total\n10,00;1,10;11,10\n20,00;2,20;22,20\n30,00;3,30;33,30\n40,00;4,40;44,40\n';
  assert.equal(guessSep(csv), ';');
  const rows = populatedPreviewRows(await documentPage('csv', 'prices.csv', Buffer.from(csv), ''));
  assert.deepEqual(rows[0], ['Price', 'Tax', 'Total']);
  assert.deepEqual(rows[1], ['10,00', '1,10', '11,10']);
});

test('CSV preview keeps decimal commas in a headerless semicolon file', async () => {
  const csv = '01.02.2026;1,50;2,30;4,10\n02.02.2026;1,60;2,40;4,20\n';
  assert.equal(guessSep(csv), ';');
  assert.equal(guessSep('1,5;2,5;3,5\n1,6;2,6;3,6\n'), ';');
  const rows = populatedPreviewRows(await documentPage('csv', 'amounts.csv', Buffer.from(csv), ''));
  assert.deepEqual(rows[0], ['01.02.2026', '1,50', '2,30', '4,10']);
});

test('CSV preview ignores a partial final record when guessing the separator', async () => {
  const longAmount = `30,${'0'.repeat(4100)}`;
  const csv = `Price;Tax;Total\n10,00;1,10;11,10\n20,00;2,20;22,20\n${longAmount};3,30;33,30`;
  assert.deepEqual(populatedPreviewRows(await documentPage('csv', 'prices.csv', Buffer.from(csv), '')), [
    ['Price', 'Tax', 'Total'],
    ['10,00', '1,10', '11,10'],
    ['20,00', '2,20', '22,20'],
    [longAmount, '3,30', '33,30'],
  ]);
});

test('CSV preview ignores quoted separators when the sample ends inside a cell', async () => {
  const note = 'done, archived, invoiced, confirmed, filed';
  const csv = `id;notes\n42;"${'one, two, '.repeat(500)}"\n43;${note}`;
  const page = await documentPage('csv', 'notes.csv', Buffer.from(csv), '');
  const rows = populatedPreviewRows(page);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], ['id', 'notes']);
  assert.deepEqual(rows[2], ['43', note]);
});

test('CSV preview keeps a semicolon file when a space sits before a quoted comma', async () => {
  const csv = 'Name; "a, b, c, d"; "e, f"\nx;y;z\n';
  assert.equal(guessSep(csv), ';');
  const rows = populatedPreviewRows(await documentPage('csv', 'notes.csv', Buffer.from(csv), ''));
  assert.deepEqual(rows[0], ['Name', 'a, b, c, d', 'e, f']);
  assert.deepEqual(rows[1], ['x', 'y', 'z']);
});

test('viewer libraries: only the files the viewer pages load', () => {
  assert.ok(libFile('pdfjs/build/pdf.min.mjs'));
  assert.ok(libFile('pdfjs/web/pdf_viewer.css'));
  assert.ok(libFile('docx/dist/docx-preview.min.js'));
  assert.ok(libFile('jszip/dist/jszip.min.js'));
  assert.equal(libFile('pdfjs/package.json'), null);
  assert.equal(libFile('pdfjs/build/../package.json'), null);
  assert.equal(libFile('pdfjs/build/pdf.mjs'), null);
  assert.equal(libFile('mammoth/lib/index.js'), null);
  assert.equal(libFile('build/pdf.min.mjs'), null);
});

test('colours with modifiers and theme fonts', () => {
  const mods = (xml: string) => parseXml(xml).children[0]!;
  assert.equal(withMods('#000000', mods('<c><tint val="75000"/></c>')), '#404040');
  assert.equal(withMods('#FFFFFF', mods('<c><lumMod val="50000"/></c>')), '#808080');
  assert.equal(withMods('#4472C4', mods('<c/>')), '#4472C4');
  assert.match(fontStack('Calibri Light'), /^'Calibri Light',Carlito,/);
  assert.ok(!fontStack('x"};body{color:red').includes('"};'));
});

test('xlsx: a lighter or darker theme colour shows as that shade, in fills and text', () => {
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${R}/theme" Target="theme/theme1.xml"/></Relationships>`,
    'xl/theme/theme1.xml': '<a:theme xmlns:a="a"><a:themeElements><a:clrScheme><a:lt1><a:sysClr lastClr="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="156082"/></a:accent1></a:clrScheme></a:themeElements></a:theme>',
    // As Excel writes them: Accent 1 "Lighter 80%", Accent 1 itself, and text in White "Darker 50%".
    'xl/styles.xml': '<styleSheet><fonts><font/><font><color theme="0" tint="-0.499984740745262"/></font></fonts><fills><fill/><fill><patternFill patternType="solid"><fgColor theme="4" tint="0.79998168889431442"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor theme="4"/></patternFill></fill></fills><cellXfs><xf/><xf fillId="1"/><xf fillId="2"/><xf fontId="1"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>1</v></c><c r="B1" s="2"><v>2</v></c><c r="C1" s="3"><v>3</v></c></row></sheetData></worksheet>',
  });
  const html = xlsxPage('s.xlsx', buf, '');
  assert.ok(html.includes('background:#C1E5F5'), 'Lighter 80%');
  assert.ok(html.includes('background:#156082'), 'the colour itself, unchanged');
  assert.ok(html.includes('color:#808080'), 'grey text, not white');
});

test('xlsx: a colour of the palette (a workbook that began as .xls) shows, in fills and text', () => {
  const page = (colors: string) => xlsxPage('s.xlsx', zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    // A yellow fill, red text, and the system's own colours (64, 65), which are none.
    'xl/styles.xml': `<styleSheet><fonts><font/><font><color indexed="10"/></font><font><color indexed="64"/></font></fonts><fills><fill/><fill><patternFill patternType="solid"><fgColor indexed="13"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor indexed="65"/></patternFill></fill></fills><cellXfs><xf/><xf fillId="1"/><xf fontId="1"/><xf fillId="2" fontId="2"/></cellXfs>${colors}</styleSheet>`,
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>1</v></c><c r="B1" s="2"><v>2</v></c><c r="C1" s="3"><v>3</v></c></row></sheetData></worksheet>',
  }), '');
  const styles = (html: string) => [1, 2, 3].map((v) => new RegExp(`<td([^>]*)>${v}<`).exec(html)?.[1]?.match(/style="([^"]*)"/)?.[1]);
  assert.deepEqual(styles(page('')), ['background:#FFFF00;color:#1d1d1f', 'color:#FF0000', undefined]);
  const own = Array.from({ length: 64 }, (_, i) => `<rgbColor rgb="00${i === 13 ? 'FFEB9C' : '123456'}"/>`).join('');
  assert.deepEqual(styles(page(`<colors><indexedColors>${own}</indexedColors></colors>`)), ['background:#FFEB9C;color:#1d1d1f', 'color:#123456', undefined], "the workbook's own palette");
});

test('xlsx: sheets as tabs, shared strings, styles, merges; hidden sheets left out', () => {
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Sales &amp; more" sheetId="1" r:id="rId1"/><sheet name="Secret" sheetId="2" r:id="rId2" state="hidden"/><sheet name="Two" sheetId="3" r:id="rId3"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${R}/worksheet" Target="/xl/worksheets/sheet3.xml"/><Relationship Id="rId4" Type="${R}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId5" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    'xl/sharedStrings.xml': '<sst><si><t>Name</t></si><si><r><t>Ri</t></r><r><t>ch</t></r></si><si><t>&lt;script&gt;</t></si></sst>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="0.0%"/></numFmts><fonts><font/><font><b/></font></fonts><fills><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/></patternFill></fill></fills><cellXfs><xf numFmtId="0"/><xf numFmtId="0" fontId="1" fillId="2"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><cols><col min="2" max="2" width="20" customWidth="1"/></cols><sheetData><row r="1"><c r="A1" t="s" s="1"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" s="2"><v>46023</v></c><c r="B2" s="3"><v>0.5</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" t="s"><v>2</v></c><c r="E2" s="0"><f>SUM(B2:B2)&amp;"x"</f><v>1234.5</v></c></row></sheetData><mergeCells><mergeCell ref="A3:B3"/></mergeCells></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>hidden</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet3.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>second</t></is></c></row></sheetData></worksheet>',
  });
  const html = xlsxPage('s.xlsx', buf, '');
  assert.ok(html.includes('>Sales &amp; more</label>'));
  assert.ok(html.includes('>Two</label>'));
  assert.ok(!html.includes('Secret') && !html.includes('hidden<'));
  assert.ok(html.includes('font-weight:600;background:#DDEBF7'));
  assert.ok(html.includes('>Rich<'));
  assert.ok(html.includes('>2026-01-01<'));
  assert.ok(html.includes('>50.0%<'));
  assert.ok(html.includes('>TRUE<'));
  assert.ok(html.includes('&lt;script&gt;') && html.split('<script>').length === 2, 'only the page\'s own script');
  assert.ok(html.includes('colspan="2"'));
  // Formula bar: the formula on its cell; numbers (not dates) follow the viewer's decimal comma.
  assert.ok(html.includes('data-f="SUM(B2:B2)&amp;&quot;x&quot;"'));
  assert.ok(/class="n loc"[^>]*>1234\.5</.test(html));
  assert.ok(!/class="[^"]*loc[^"]*"[^>]*>2026-01-01</.test(html));
  assert.ok(html.includes('class="fx"'));
  assert.ok(html.indexOf('class="panes"') < html.indexOf('class="tabs"'), 'sheet tabs at the bottom');
  assert.ok(html.includes('width:145px'));
  assert.ok(html.includes('>second<'));
});

test('xlsx: a crossed-out cell shows crossed out', () => {
  const fonts = ['<b/>', '<strike/>', '<strike val="0"/>', '<strike val="1"/><u/>', '<u/>'];
  const html = xlsxPage('s.xlsx', zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `<styleSheet><fonts><font/>${fonts.map((f) => `<font>${f}</font>`).join('')}</fonts><cellXfs><xf/>${fonts.map((_, i) => `<xf fontId="${i + 1}"/>`).join('')}</cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${fonts.map((_, i) => `<row r="${i + 1}"><c r="A${i + 1}" s="${i + 1}"><v>${i + 1}</v></c></row>`).join('')}</sheetData></worksheet>`,
  }), '');
  const line = (row: number) => /text-decoration:([^;"]*)/.exec(new RegExp(`<tr><th>${row}</th><td[^>]*>`).exec(html)![0])?.[1];
  assert.deepEqual([1, 2, 3, 4, 5].map(line), [undefined, 'line-through', undefined, 'underline line-through', 'underline']);
});

test('xlsx: a web, mail or phone link in a cell opens in a new tab, any other address stays text', () => {
  const links = ['https://example.com/jobs?a=1&amp;b=2', 'mailto:jobs@example.com', 'tel:+15550100', 'javascript:alert(1)'];
  const html = xlsxPage('jobs.xlsx', zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Jobs" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns:r="${R}"><sheetData>${links.map((_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>Link ${i + 1}</t></is></c></row>`).join('')}</sheetData><hyperlinks>${links.map((_, i) => `<hyperlink ref="A${i + 1}" r:id="rId${i + 1}"/>`).join('')}</hyperlinks></worksheet>`,
    'xl/worksheets/_rels/sheet1.xml.rels': `<Relationships>${links.map((l, i) => `<Relationship Id="rId${i + 1}" Type="${R}/hyperlink" Target="${l}" TargetMode="External"/>`).join('')}</Relationships>`,
  }), '');
  assert.ok(html.includes('<td><a href="https://example.com/jobs?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Link 1</a></td>'));
  assert.ok(html.includes('<td><a href="mailto:jobs@example.com" target="_blank" rel="noopener noreferrer">Link 2</a></td>'));
  assert.ok(html.includes('<td><a href="tel:+15550100" target="_blank" rel="noopener noreferrer">Link 3</a></td>'));
  assert.ok(html.includes('<td>Link 4</td>'));
});

test('xlsx: explicit off values on font bold, italic and underline apply no style', () => {
  const fonts = [
    '<b val="false"/>',
    '<b val="0"/>',
    '<b/>',
    '<b val="1"/>',
    '<b val="true"/>',
    '<i val="false"/>',
    '<i val="0"/>',
    '<i/>',
    '<i val="1"/>',
    '<i val="true"/>',
    '<u val="none"/>',
    '<u val="single"/>',
    '<u val="double"/>',
    '<u/>',
    '<u val="none"/><strike/>',
  ];
  const html = xlsxPage('s.xlsx', zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Styles" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `<styleSheet><fonts><font/>${fonts.map((f) => `<font>${f}</font>`).join('')}</fonts><cellXfs><xf/>${fonts.map((_, i) => `<xf fontId="${i + 1}"/>`).join('')}</cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${fonts.map((_, i) => `<row r="${i + 1}"><c r="A${i + 1}" s="${i + 1}"><v>${i + 1}</v></c></row>`).join('')}</sheetData></worksheet>`,
  }), '');
  const cell = (row: number) => new RegExp(`<tr><th>${row}</th><td[^>]*>`).exec(html)![0];
  const style = (row: number) => /style="([^"]*)"/.exec(cell(row))?.[1];
  assert.deepEqual(
    fonts.map((_, i) => style(i + 1)),
    [
      undefined,
      undefined,
      'font-weight:600',
      'font-weight:600',
      'font-weight:600',
      undefined,
      undefined,
      'font-style:italic',
      'font-style:italic',
      'font-style:italic',
      undefined,
      'text-decoration:underline',
      'text-decoration:underline',
      'text-decoration:underline',
      'text-decoration:line-through',
    ],
  );
});

test('xlsx: a formula without a cached result keeps its cell and extends the grid', () => {
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Formulas" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="70"><c r="AA70"><f>1+2</f><v></v></c></row></sheetData></worksheet>',
  });
  const html = xlsxPage('formulas.xlsx', buf, '');
  assert.ok(html.includes('<th>AA</th>'));
  assert.match(html, /<tr><th>70<\/th>(?:<td><\/td>){26}<td data-f="1\+2"><\/td>/);
});

test('xlsx: a filled-down formula shows in every cell, not only where Excel wrote it out (#7541)', () => {
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    // As Excel saves C3 filled down to C4: the text once, then a cell that only names it.
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="3"><c r="C3"><f t="shared" ref="C3:C4" si="0">A3*$B$1</f><v>3</v></c></row><row r="4"><c r="C4"><f t="shared" si="0"/><v>4</v></c></row></sheetData></worksheet>',
  });
  assert.match(xlsxPage('f.xlsx', buf, ''), /<tr><th>4<\/th><td><\/td><td><\/td><td [^>]*data-f="A4\*\$B\$1">4</);
});

test('xlsx: filled formulas keep the sheet names in a 3-D reference', () => {
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Totals" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData>'
      + '<row r="3"><c r="C3"><f t="shared" ref="C3:D4" si="0">SUM(Q1:Q4!A3)+SUM(A3:B3)</f><v>44</v></c><c r="D3"><f t="shared" si="0"/><v>88</v></c></row>'
      + '<row r="4"><c r="C4"><f t="shared" si="0"/><v>66</v></c><c r="D4"><f t="shared" si="0"/><v>110</v></c></row>'
      + '</sheetData></worksheet>',
  });
  const formulas = [...xlsxPage('quarters.xlsx', buf, '').matchAll(/data-f="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(formulas, [
    'SUM(Q1:Q4!A3)+SUM(A3:B3)',
    'SUM(Q1:Q4!B3)+SUM(B3:C3)',
    'SUM(Q1:Q4!A4)+SUM(A4:B4)',
    'SUM(Q1:Q4!B4)+SUM(B4:C4)',
  ]);
});

test('xlsx: custom number format conditions choose the displayed scale', () => {
  const fmt = '[>=1000000]0.0,,"M";[>=1000]0.0,"K";0';
  const values = [12, 999, 1000, 1200, 1000000, 2500000];
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Totals" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="${fmt.replace(/"/g, '&quot;')}"/></numFmts><cellXfs><xf/><xf numFmtId="164"/></cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${values.map((v, i) => `<row r="${i + 1}"><c r="A${i + 1}" s="1"><v>${v}</v></c></row>`).join('')}</sheetData></worksheet>`,
  });
  const html = xlsxPage('totals.xlsx', buf, '');
  const shown = values.map((_, i) => new RegExp(`<tr><th>${i + 1}</th><td[^>]*>([^<]*)</td>`).exec(html)?.[1]);
  assert.deepEqual(shown, ['12', '999', '1.0K', '1.2K', '1.0M', '2.5M']);
});

test('number formats: a date with a named month or day, or without all its parts, shows as the format writes it', () => {
  const day = 46027.6045; // Monday 5 January 2026, 14:30
  const shown = ['mmm-yy', 'd', 'mmmm', 'dddd', '[$-409]mmm\\ d\\,\\ yyyy;@', 'dd mmm yyyy hh:mm', 'ddd d/m h:mm AM/PM', 'yyyy"年"m"月"'].map((f) => formatNumber(day, f));
  assert.deepEqual(shown, ['Jan-26', '5', 'January', 'Monday', 'Jan 5, 2026', '05 Jan 2026 14:30', 'Mon 5/1 2:30 PM', '2026年1月']);
  // All in numbers it stays year-month-day, the same in every country; so does an era, which is not read here.
  assert.deepEqual(['m/d/yy', 'dd.mm.yyyy hh:mm', 'ggge"年"m"月"d"日"'].map((f) => formatNumber(day, f)), ['2026-01-05', '2026-01-05 14:30', '2026-01-05']);
});

test('number formats: a gap or a fill is no percent sign, date letter or digit (1,234, not 123,400%)', () => {
  assert.equal(formatNumber(1234, '#,##0_%_);\\(#,##0\\)_%'), '1,234');
  assert.equal(formatNumber(-1234, '#,##0_%_);\\(#,##0\\)_%'), '(1,234)');
  assert.equal(formatNumber(1234.5, '_-* #,##0.00\\ _K_M_-'), '1,234.50', 'no month');
  assert.equal(formatNumber(5, '0_0'), '5', 'no second digit');
  assert.equal(formatNumber(1234.5, '*.#,##0'), '1,235', 'dots in front, no decimal point');
});

test('Excel conditional number formats keep the minus sign on fallback sections', () => {
  assert.equal(formatNumber(-5, '[>=1000000]0.0,,"M";[>=1000]0.0,"K";0'), '-5');
  assert.equal(formatNumber(-5, '[>=1000]0.0,"K";0.0'), '-5.0');
  assert.equal(formatNumber(-5, '[=0]"zero";0.0'), '-5.0');
  assert.equal(formatNumber(-5, '[=0]"zero";(0.0)'), '(5.0)');
  assert.equal(formatNumber(-5, '[<0]"neg "0;0'), 'neg 5');
});

test('Excel conditional number formats keep the minus sign unless only negative numbers meet the condition', () => {
  assert.equal(formatNumber(-1500, '[<999950]0.0,"K";[<999950000]0.0,,"M";0.0,,,"B"'), '-1.5K');
  assert.equal(formatNumber(-30, '[<999950]0.0,"K";[<999950000]0.0,,"M";0.0,,,"B"'), '0.0K', 'no minus on a zero');
  assert.equal(formatNumber(-0.2, '[Red][<0.5]0%;[Green]0%'), '-20%');
  assert.equal(formatNumber(-5, '[<=0]0;0'), '-5');
  assert.equal(formatNumber(-5, '[<>0]0;"none"'), '-5');
  assert.equal(formatNumber(-5, '[<0]0;0'), '5', 'as Excel: the section is for negative numbers alone');
  assert.equal(formatNumber(-0.004, '0.00'), '-0.00', 'a format without conditions is as before');
});

test('xlsx: custom text formats label stored strings and cached formula results', () => {
  const formats = ['0;-0;0;"SKU; "@', '0;"Order "@', '"["@"]"', '0;"literal @"0', '0;-0;0;'];
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${R}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    'xl/sharedStrings.xml': '<sst><si><t>0042</t></si></sst>',
    'xl/styles.xml': `<styleSheet><numFmts>${formats.map((fmt, i) => `<numFmt numFmtId="${164 + i}" formatCode="${fmt.replace(/"/g, '&quot;')}"/>`).join('')}</numFmts><cellXfs><xf/>${formats.map((_, i) => `<xf numFmtId="${164 + i}"/>`).join('')}</cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1">
      <c r="A1" t="s" s="1"><v>0</v></c>
      <c r="B1" t="inlineStr" s="2"><is><t>0091</t></is></c>
      <c r="C1" t="str" s="3"><f>TEXT(42,"0000")</f><v>0042</v></c>
      <c r="D1" t="inlineStr" s="4"><is><t>plain</t></is></c>
      <c r="E1" t="inlineStr" s="5"><is><t>hidden</t></is></c>
      <c r="F1" s="2"><v>-42</v></c>
      <c r="G1" s="3"><v>42</v></c>
      <c r="H1" t="e" s="1"><v>#VALUE!</v></c>
    </row></sheetData></worksheet>`,
  });
  const html = xlsxPage('orders.xlsx', buf, '');
  const shown = [...html.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].slice(0, 8).map((m) => m[1]);
  assert.deepEqual(shown, ['SKU; 0042', 'Order 0091', '[0042]', 'plain', '', '-42', '42', '#VALUE!']);
  assert.match(html, /data-f="TEXT\(42,&quot;0000&quot;\)"[^>]*>\[0042\]</);
});

test('xlsx: a Windows line break shows as a line break, without the _x000D_ Excel writes for its return', () => {
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/sharedStrings.xml': '<sst><si><t>Beirut_x000D_\nLebanon</t></si><si><t>_x005F_x000D_</t></si></sst>',
    'xl/worksheets/sheet1.xml':
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="str"><f>A1</f><v>Beirut_x000d_\nLebanon</v></c><c r="C1" t="inlineStr"><is><t>Beirut_x000D_\nLebanon</t></is></c><c r="D1" t="s"><v>1</v></c></row></sheetData></worksheet>',
  });
  const html = xlsxPage('s.xlsx', buf, '');
  assert.ok(html.includes('<td>Beirut\nLebanon</td><td data-f="A1">Beirut\nLebanon</td><td>Beirut\nLebanon</td>'));
  assert.ok(html.includes('<td>_x000D_</td>'), 'typed as text it stays');
});

test('xlsx: hidden rows and columns are left out, as Excel shows the sheet', () => {
  const cell = (r: string, v: string) => `<c r="${r}" t="inlineStr"><is><t>${v}</t></is></c>`;
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    // B hidden (with a width), D hidden without one; row 2 hidden; A4:C4 merged across the hidden B; D6:E6 starts in
    // the hidden D, so it is no merge.
    'xl/worksheets/sheet1.xml': `<worksheet><cols><col min="2" max="2" width="12" hidden="1" customWidth="1"/><col min="4" max="4" hidden="true"/></cols><sheetData><row r="1">${cell('A1', 'a1')}${cell('B1', 'secret col')}${cell('C1', 'c1')}${cell('D1', 'secret too')}${cell('E1', 'e1')}</row><row r="2" hidden="1">${cell('A2', 'secret row')}</row><row r="3">${cell('A3', 'a3')}${cell('C3', 'c3')}</row><row r="4">${cell('A4', 'wide')}</row><row r="6">${cell('D6', 'gone')}${cell('E6', '')}${cell('F6', 'f6')}</row></sheetData><mergeCells><mergeCell ref="A4:C4"/><mergeCell ref="D6:E6"/></mergeCells></worksheet>`,
  });
  const html = xlsxPage('s.xlsx', buf, '');
  assert.ok(!html.includes('secret'), 'no hidden cell');
  assert.ok(!html.includes('gone'));
  const heads = [...html.matchAll(/<thead>.*?<\/thead>/gs)][0]![0];
  assert.ok(heads.includes('<th>A</th><th>C</th><th>E</th><th>F</th>'), 'the letters skip B and D');
  assert.ok(/<tr><th>1<\/th>[^]*?<tr><th>3<\/th>/.test(html) && !html.includes('<tr><th>2</th>'), 'the numbers skip row 2');
  // Columns after a hidden one name their place (data-c), so the formula bar shows C3, not B3.
  assert.ok(html.includes('<tr><th>3</th><td>a3</td><td data-c="2">c3</td>'));
  assert.ok(html.includes('colspan="2"') && !html.includes('colspan="3"'), 'A4:C4 spans the two shown columns');
  assert.ok(html.includes('<td data-c="4"></td><td data-c="5">f6</td>'), 'D6:E6 starts hidden: E6 is a cell of its own');
});

test('xlsx: built-in date ids of East Asian and Thai Excel show dates, not serial numbers; a written-out format wins', () => {
  const ids = [31, 57, 58, 72, 56, 76, 62];
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `<styleSheet><numFmts><numFmt numFmtId="58" formatCode="0.0"/></numFmts><cellXfs><xf numFmtId="0"/>${ids.map((id) => `<xf numFmtId="${id}"/>`).join('')}</cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>46023</v></c><c r="B1" s="2"><v>46023</v></c><c r="C1" s="3"><v>46023</v></c><c r="D1" s="4"><v>46023</v></c><c r="E1" s="5"><v>0.75</v></c><c r="F1" s="6"><v>0.5</v></c><c r="G1" s="7"><v>1234.5</v></c></row></sheetData></worksheet>',
  });
  const html = xlsxPage('s.xlsx', buf, '');
  const cells = [...html.matchAll(/<td[^>]*>([^<]+)<\/td>/g)].map((m) => m[1]);
  // 31 (yyyy"年"m"月"d"日"), 57 (a Japanese era date), 72 (Thai m/d/yy): a date; 58 is written out as 0.0 by the file.
  assert.deepEqual(cells, ['2026-01-01', '2026-01-01', '46023.0', '2026-01-01', '18:00:00', '12:00', '1,234.50']);
});

test('xlsx: an empty section of a number format shows nothing, as in Excel (0;-0;;@ hides zeros)', () => {
  // Microsoft's way to hide zero values: the third section, for zero, is empty.
  assert.equal(formatNumber(5, '0;-0;;@'), '5');
  assert.equal(formatNumber(-5, '0;-0;;@'), '-5');
  assert.equal(formatNumber(0, '0;-0;;@'), '');
  assert.equal(formatNumber(0, '#,##0.00;-#,##0.00;'), '');
  assert.equal(formatNumber(0, '#,##0_);(#,##0);'), '');
  assert.equal(formatNumber(-5, '#,##0_);(#,##0);'), '(5)');
  // Two sections, the second empty: a negative number shows nothing; a zero takes the first.
  assert.equal(formatNumber(-5, '0;'), '');
  assert.equal(formatNumber(0, '0;'), '0');
  assert.equal(formatNumber(0, '0;;'), '');
  // A price list whose zero rows the format hides.
  const buf = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="Prices" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="0;-0;;@"/></numFmts><cellXfs><xf/><xf numFmtId="164"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>12</v></c></row><row r="2"><c r="A2" s="1"><v>0</v></c></row><row r="3"><c r="A3" s="1"><v>7</v></c></row></sheetData></worksheet>',
  });
  const html = xlsxPage('s.xlsx', buf, '');
  const a = (row: number) => new RegExp(`<tr><th>${row}</th><td[^>]*>([^<]*)</td>`).exec(html)?.[1];
  assert.deepEqual([a(1), a(2), a(3)], ['12', '', '7']);
});

test('pptx: slides in order, placeholders placed by the layout, text sizes, pictures, theme colours', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const buf = zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="${R}/slide" Target="slides/slide2.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="${R}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>First &amp; title</a:t></a:r></a:p></p:txBody></p:sp><p:pic><p:blipFill><a:blip r:embed="rId9"/></p:blipFill><p:spPr><a:xfrm><a:off x="6096000" y="0"/><a:ext cx="1219200" cy="685800"/></a:xfrm></p:spPr></p:pic><p:sp><p:spPr><a:xfrm><a:off x="0" y="3429000"/><a:ext cx="6096000" cy="1000000"/></a:xfrm><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr sz="2400" b="1"/><a:t>&lt;b&gt;bold&lt;/b&gt;</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId9" Type="${R}/image" Target="../media/image1.png"/></Relationships>`,
    'ppt/slides/slide2.xml': '<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Shown first</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    'ppt/slideLayouts/slideLayout1.xml': '<p:sldLayout xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="1219200" y="685800"/><a:ext cx="6096000" cy="1371600"/></a:xfrm></p:spPr></p:sp></p:spTree></p:cSld></p:sldLayout>',
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    'ppt/slideMasters/slideMaster1.xml': '<p:sldMaster xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree/></p:cSld><p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle></p:txStyles></p:sldMaster>',
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/theme" Target="../theme/theme1.xml"/></Relationships>`,
    'ppt/theme/theme1.xml': '<a:theme xmlns:a="a"><a:themeElements><a:clrScheme><a:dk1><a:sysClr lastClr="000000"/></a:dk1><a:lt1><a:sysClr lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme></a:themeElements></a:theme>',
    'ppt/media/image1.png': png,
  });
  const html = pptxPage('d.pptx', buf, '');
  assert.ok(html.indexOf('Shown first') < html.indexOf('First &amp; title'), 'the order of sldIdLst');
  assert.ok(html.includes('left:10%;top:10%;width:50%;height:20%'), 'the title takes the layout’s place');
  assert.match(html, /text-align:center">First/, 'the master’s title alignment');
  assert.ok(html.includes('font-size:4.583333333333333cqw'), '44 pt on a 13.33 in slide');
  assert.ok(html.includes('background:#4472C4'), 'theme colour');
  assert.ok(html.includes('&lt;b&gt;bold&lt;/b&gt;') && !html.includes('<b>bold'));
  assert.ok(html.includes(`url(data:image/png;base64,${png.toString('base64')})`) && html.includes('class="pic im0"'));
  assert.ok(html.includes('<div class="num">1 / 2</div></div>') && html.includes('2 / 2'), 'the number on each slide');
  assert.ok(html.includes('id="zoom"') && html.includes('1280*s'), 'zoom: 100 % is the slide at 96 dpi');
});

test('pptx: a numbered list shows its numbers, level by level', () => {
  const p = (text: string, bu = '<a:buAutoNum type="arabicPeriod"/>', lvl = 0) => `<a:p><a:pPr lvl="${lvl}">${bu}</a:pPr>${text ? `<a:r><a:t>${text}</a:t></a:r>` : ''}</a:p>`;
  const box = (ph: string, body: string) => `<p:sp><p:nvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody>${body}</p:txBody></p:sp>`;
  const letter = '<a:buAutoNum type="alphaLcParenR"/>';
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${box('<p:ph idx="1"/>', p('Plan') + p('Design', letter, 1) + p('Review', letter, 1) + p('') + p('Build') + p('Test', letter, 1) + p('A note', '') + p('Again') + p('Fifth', '<a:buAutoNum type="romanUcPeriod" startAt="5"/>') + p('Sixth', '<a:buAutoNum type="romanUcPeriod" startAt="5"/>'))}${box('', p('In a text box') + p('No number', ''))}</p:spTree></p:cSld></p:sld>`,
  }), '');
  const shown = [...html.matchAll(/<p style="[^"]*">([^<]*)<\/p>/g)].map((m) => m[1]!.replace('\u2002', ' ')).filter((x) => x !== '&#8203;');
  assert.deepEqual(shown, ['1. Plan', 'a) Design', 'b) Review', '2. Build', 'a) Test', '• A note', '1. Again', 'V. Fifth', 'VI. Sixth', '1. In a text box', 'No number']);
  assert.deepEqual([autoNumber(28, 'alphaUcPeriod'), autoNumber(1994, 'romanLcParenBoth'), autoNumber(3, 'arabicPlain'), autoNumber(3, 'circleNumDbPlain')], ['AB.', '(mcmxciv)', '3', '3.']);
});

test('pptx: a bullet the author set shows in a plain text box', () => {
  const p = (text: string, bu = '') => `<a:p><a:pPr>${bu}</a:pPr><a:r><a:t>${text}</a:t></a:r></a:p>`;
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody>${p('Agenda') + p('Plan', '<a:buChar char="•"/>')}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  }), '');
  assert.deepEqual([...html.matchAll(/<p style="[^"]*">([^<]*)<\/p>/g)].map((m) => m[1]!.replace('\u2002', ' ')), ['Agenda', '• Plan']);
});

test('pptx: a Wingdings bullet shows as its symbol, not as the letter under it', () => {
  const p = (font: string, char: string, text: string) => `<a:p><a:pPr><a:buFont typeface="${font}"/><a:buChar char="${char}"/></a:pPr><a:r><a:t>${text}</a:t></a:r></a:p>`;
  // PowerPoint writes the letter, LibreOffice the private-use character.
  const list = p('Wingdings', 'ü', 'Done') + p('Wingdings', 'q', 'Open') + p('Wingdings', '\uf0d8', 'Next') + p('Symbol', '\uf0b7', 'Point') + p('Arial', '–', 'Dash');
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody>${list}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  }), '');
  assert.deepEqual([...html.matchAll(/<p style="[^"]*">([^<]*)<\/p>/g)].map((m) => m[1]!.replace('\u2002', ' ')), ['✓ Done', '❑ Open', '➢ Next', '• Point', '– Dash']);
});

test('pptx: crossed-out text shows crossed out', () => {
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="${R}"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr strike="sngStrike"/><a:t>$100</a:t></a:r><a:r><a:rPr strike="noStrike"/><a:t>$80</a:t></a:r><a:r><a:rPr u="sng" strike="dblStrike"/><a:t>both</a:t></a:r><a:r><a:rPr u="sng"/><a:t>under</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  }), '');
  assert.ok(html.includes('<span style="text-decoration:line-through">$100</span>$80<span style="text-decoration:underline line-through">both</span><span style="text-decoration:underline">under</span>'));
});

test('pptx: a web, mail or phone link in a text opens in a new tab, any other address stays text', () => {
  const links = ['https://example.com/jobs?a=1&amp;b=2', 'mailto:jobs@example.com', 'tel:+15550100', 'javascript:alert(1)'];
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="${R}"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:p>${links.map((_, i) => `<a:r><a:rPr><a:hlinkClick r:id="rId${i + 1}"/></a:rPr><a:t>Link ${i + 1}</a:t></a:r>`).join('')}</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships>${links.map((l, i) => `<Relationship Id="rId${i + 1}" Type="${R}/hyperlink" Target="${l}" TargetMode="External"/>`).join('')}</Relationships>`,
  }), '');
  const found = [...html.matchAll(/<a href="([^"]*)" target="_blank" rel="noopener noreferrer"[^>]*>(Link \d)<\/a>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(found, links.slice(0, 3).map((l, i) => [l, `Link ${i + 1}`]));
  assert.ok(html.includes('</a>Link 4</p>'));
});

test('pptx: the slide number, date and footer have no bullet', () => {
  const box = (type: string, text: string) => `<p:sp><p:nvSpPr><p:nvPr><p:ph type="${type}" idx="4"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:p><a:fld type="slidenum"><a:t>${text}</a:t></a:fld></a:p></p:txBody></p:sp>`;
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${box('sldNum', '2') + box('dt', '24 Dec') + box('ftr', 'Review')}</p:spTree></p:cSld></p:sld>`,
  }), '');
  assert.deepEqual([...html.matchAll(/<p style="[^"]*">([^<]*)<\/p>/g)].map((m) => m[1]), ['2', '24 Dec', 'Review']);
});

test('docx: a viewer page that lays the document out in the page, from the libraries under the token', () => {
  const html = docxPage('r<x>.docx', '/preview/T/_dreamshift/', '');
  assert.ok(html.includes('src="/preview/T/_dreamshift/docx/dist/docx-preview.min.js"'));
  assert.ok(html.includes('src="/preview/T/_dreamshift/jszip/dist/jszip.min.js"'));
  assert.ok(html.includes('r&lt;x&gt;.docx') && !html.includes('r<x>.docx'));
  assert.ok(html.includes('id="zoom"') && html.includes('wireZoom('));
});

test('the bar names the kind and size of the file', async () => {
  assert.equal(metaLine('a.pdf', 3277), 'PDF · 3.2 KB');
  assert.equal(metaLine('b.xlsx', 900), 'XLSX · 900 B');
  assert.equal(metaLine('c.pptx', 5 * 1024 * 1024), 'PPTX · 5.0 MB');
  assert.ok(pdfPage('a.pdf', '/L/', '', 3277).includes('<span class="meta" id="meta"> · PDF · 3.2 KB</span>'));
  assert.ok((await documentPage('csv', 'l.csv', Buffer.from('a,b\n1,2\n'), '')).includes(' · CSV · 8 B</span>'));
  assert.ok(!(await documentPage('legacy', "x.$'", Buffer.from(''), '')).includes('<script'), 'replace patterns in a name do nothing');
});

test('a broken or legacy file gets a page that says so', async () => {
  assert.match(await documentPage('xlsx', 'x.xlsx', Buffer.from('nope'), ''), /could not be read: not a zip file/);
  assert.match(await documentPage('legacy', 'old.doc', Buffer.from(''), ''), /can't be previewed here\. Saved as \.docx/);
});

test('a crafted file cannot break out of the markup or hang the service', () => {
  // Colours and fonts from the file reach CSS only as hex digits and plain names.
  assert.equal(hex6('#"><img src=x onerror=alert(1)>'), undefined);
  assert.equal(withMods('#"><img src=x>', parseXml('<a/>').children[0]!), '');
  const font = fontStack('x" onfocus=alert(1) autofocus tabindex=1 x');
  assert.ok(!/["<>=]/.test(font), font);
  const bad = '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;';
  const xlsx = zip({
    'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${R}/theme" Target="theme/theme1.xml"/></Relationships>`,
    'xl/theme/theme1.xml': `<a:theme xmlns:a="a"><a:themeElements><a:clrScheme><a:lt1><a:srgbClr val="${bad}"/></a:lt1></a:clrScheme></a:themeElements></a:theme>`,
    'xl/styles.xml': '<styleSheet><fonts><font/><font><color theme="0"/></font></fonts><fills><fill/></fills><cellXfs><xf/><xf fontId="1"/></cellXfs></styleSheet>',
    // A merge over every column of a huge range, and a column range from far below zero: both must stay cheap.
    'xl/worksheets/sheet1.xml': '<worksheet><cols><col min="-1000000000000" max="1" width="9" customWidth="1"/></cols><sheetData><row r="1"><c r="A1" t="inlineStr" s="1"><is><t>hi</t></is></c></row></sheetData><mergeCells><mergeCell ref="A1:XFD1048576"/><mergeCell ref="B2:ZZZZZZZZ3"/>' + '<mergeCell ref="A5:GR3000"/>'.repeat(300) + '</mergeCells></worksheet>',
  });
  const t0 = Date.now();
  const html = xlsxPage('x.xlsx', xlsx, '');
  assert.ok(Date.now() - t0 < 3000, 'fast');
  assert.ok(!html.includes('<img') && !html.includes('onerror=alert(1)>'));
  const pptx = zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm><a:solidFill><a:srgbClr val="${bad}"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr><a:solidFill><a:srgbClr val="${bad}"/></a:solidFill><a:latin typeface="${bad}"/></a:rPr><a:t>t</a:t></a:r></a:p></p:txBody></p:sp><p:graphicFrame><p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></p:xfrm><a:graphic><a:graphicData><a:tbl><a:tr><a:tc gridSpan="${bad}"><a:txBody><a:p/></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`,
  });
  const deck = pptxPage('d.pptx', pptx, '');
  assert.ok(!deck.includes('<img') && !deck.includes('onerror=alert(1)>'), 'no markup from the file');
});

test('an xlsx of a few hundred bytes cannot keep the service busy', () => {
  // The workbook part an unclosed "<?" over and over (499 bytes zipped): 45 s of the service before.
  let t0 = Date.now();
  xlsxPage('x.xlsx', zip({ 'xl/workbook.xml': '<?'.repeat(75_000) }), '');
  assert.ok(Date.now() - t0 < 3000, `workbook took ${Date.now() - t0} ms`);
  // A number format no spreadsheet app writes, on every cell: it is read per cell (20,000 "[" on 50 cells: 31 s before).
  const book = (fmt: string, cells: number) =>
    zip({
      'xl/workbook.xml': `<workbook xmlns:r="${R}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
      'xl/styles.xml': `<styleSheet><numFmts><numFmt numFmtId="200" formatCode="${fmt.replace(/"/g, '&quot;')}"/><numFmt numFmtId="201" formatCode="#,##0.00"/></numFmts><cellXfs><xf/><xf numFmtId="200"/><xf numFmtId="201"/></cellXfs></styleSheet>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" s="2"><v>1234.5</v></c></row>${Array.from({ length: cells }, (_, i) => `<row r="${i + 2}"><c r="A${i + 2}" s="1"><v>1234.5</v></c></row>`).join('')}</sheetData></worksheet>`,
    });
  t0 = Date.now();
  xlsxPage('x.xlsx', book('['.repeat(20_000), 50), '');
  assert.ok(Date.now() - t0 < 3000, `cells took ${Date.now() - t0} ms`);
  // Excel keeps a format to 255 characters: up to that it applies, a longer one leaves the cell General.
  const fits = xlsxPage('x.xlsx', book('0.00' + '"x"'.repeat(80), 1), '');
  const long = xlsxPage('x.xlsx', book('0.00' + '"x"'.repeat(100), 1), '');
  assert.equal(fits.match(/>1234\.50x{80}<\/td>/g)?.length, 1);
  assert.equal(long.match(/>1234\.5<\/td>/g)?.length, 1);
  assert.equal((fits + long).match(/>1,234\.50<\/td>/g)?.length, 2, 'a real format on the same sheet still applies');
});

test('pptx: a shape without a fill of its own has the one of its style', () => {
  const shapes = [['', '1', 'Default'], ['', '3', ''], ['<a:solidFill><a:srgbClr val="00AA00"/></a:solidFill>', '1', 'Own'], ['<a:noFill/>', '1', 'No fill'], ['<a:gradFill/>', '1', 'Gradient'], ['', '0', 'None'], ['', '1000', 'None either']];
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="${R}"><p:cSld><p:spTree>${shapes.map(([fill, idx, text]) => `<p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm><a:prstGeom prst="rect"/>${fill}</p:spPr><p:style><a:lnRef idx="2"><a:srgbClr val="010101"/></a:lnRef><a:fillRef idx="${idx}"><a:srgbClr val="4472C4"/></a:fillRef><a:fontRef idx="minor"><a:srgbClr val="FFFFFF"/></a:fontRef></p:style><p:txBody><a:p>${text ? `<a:r><a:t>${text}</a:t></a:r>` : ''}</a:p></p:txBody></p:sp>`).join('')}</p:spTree></p:cSld></p:sld>`,
  }), '');
  const boxes = [...html.matchAll(/<div class="sh[^"]*" style="([^"]*)">/g)].map((m) => [/background:([^;]*)/.exec(m[1]!)?.[1], /;color:([^;]*)/.exec(m[1]!)?.[1]]);
  assert.deepEqual(boxes[0], ['#4472C4', '#FFFFFF'], 'white text on the blue of the style');
  assert.deepEqual(boxes.map((b) => b[0]), ['#4472C4', '#4472C4', '#00AA00', undefined, undefined, undefined, undefined]);
});

test('pptx: black and white by name or as a system colour show, in fills and text', () => {
  const colors = ['<a:prstClr val="white"/>', '<a:prstClr val="black"/>', '<a:prstClr val="white"><a:lumMod val="50000"/></a:prstClr>', '<a:sysClr val="window" lastClr="FFFFFF"/>', '<a:sysClr val="windowText" lastClr="000000"/>'];
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="${R}"><p:cSld><p:spTree>${colors.map((c) => `<p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm><a:solidFill>${c}</a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr><a:solidFill>${c}</a:solidFill></a:rPr><a:t>Text</a:t></a:r></a:p></p:txBody></p:sp>`).join('')}</p:spTree></p:cSld></p:sld>`,
  }), '');
  const shown = [...html.matchAll(/<div class="sh[^"]*" style="([^"]*)">.*?<span style="color:([^"]*)">Text/g)].map((m) => [/background:([^;]*)/.exec(m[1]!)?.[1], m[2]]);
  assert.deepEqual(shown, ['#FFFFFF', '#000000', '#808080', '#FFFFFF', '#000000'].map((c) => [c, c]));
});

test('a picture on every slide goes into the page once', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const slide = '<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree/></p:cSld></p:sld>';
  const rels = `<Relationships><Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`;
  const buf = zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="1" r:id="rId1"/><p:sldId id="2" r:id="rId2"/><p:sldId id="3" r:id="rId3"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships>${[1, 2, 3].map((i) => `<Relationship Id="rId${i}" Type="${R}/slide" Target="slides/slide${i}.xml"/>`).join('')}</Relationships>`,
    'ppt/slides/slide1.xml': slide, 'ppt/slides/slide2.xml': slide, 'ppt/slides/slide3.xml': slide,
    'ppt/slides/_rels/slide1.xml.rels': rels, 'ppt/slides/_rels/slide2.xml.rels': rels, 'ppt/slides/_rels/slide3.xml.rels': rels,
    'ppt/slideLayouts/slideLayout1.xml': `<p:sldLayout xmlns:p="p" xmlns:a="a" xmlns:r="${R}"><p:cSld><p:spTree><p:pic><p:blipFill><a:blip r:embed="rId9"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr></p:pic></p:spTree></p:cSld></p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': `<Relationships><Relationship Id="rId9" Type="${R}/image" Target="../media/logo.png"/></Relationships>`,
    'ppt/media/logo.png': png,
  });
  const html = pptxPage('d.pptx', buf, '');
  assert.equal(html.split(png.toString('base64')).length, 2, 'the data once');
  assert.equal(html.split('class="pic im0"').length, 4, 'shown on all three slides');
});

test('pptx: text boxes keep their rotation', () => {
  const label = (x: number, text: string, rotation = '') => `<p:sp><p:spPr><a:xfrm${rotation}><a:off x="${x}" y="3100000"/><a:ext cx="3000000" cy="650000"/></a:xfrm><a:solidFill><a:srgbClr val="D9E8FA"/></a:solidFill></p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:p><a:pPr algn="ctr"/><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
  const html = pptxPage('Rotated text boxes.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${label(2000000, 'Revenue')}${label(6500000, 'Revenue', ' rot="-5400000"')}</p:spTree></p:cSld></p:sld>`,
  }), '');
  const styles = [...html.matchAll(/<div class="sh ctr" style="([^"]*)">/g)].map((m) => m[1]!);
  assert.equal(styles.length, 2);
  assert.doesNotMatch(styles[0]!, /transform:/);
  assert.match(styles[1]!, /;transform:rotate\(-90deg\)/);
});

test('pptx: a text box shows its whole text, and on one line when its lines do not wrap', () => {
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${[' wrap="none"', ' wrap="square"', ''].map((wrap) => `<p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:bodyPr${wrap}/><a:p><a:pPr algn="ctr"/><a:r><a:t>Net price: 1,250 EUR</a:t></a:r></a:p></p:txBody></p:sp>`).join('')}</p:spTree></p:cSld></p:sld>`,
  }), '');
  assert.deepEqual([...html.matchAll(/<div class="(sh[^"]*)"[^>]*><p style="[^"]*align:center/g)].map((m) => m[1]), ['sh nowrap', 'sh', 'sh']);
  assert.match(html, /\.sh\.nowrap p\{white-space:pre\}\.slide \.sh\.nowrap p\[style\*="align:center"\]\{align-self:center\}/);
  assert.doesNotMatch(html, /\.slide \.sh\{[^}]*overflow/, 'text that needs more room than its box is not cut off');
});

test('pptx: a picture keeps its crop when rotated', () => {
  const clipped = '<a:srcRect l="25000" r="25000" b="50000"/>';
  const pictures = [
    ['', ''],
    [clipped, ''],
    [clipped, ' rot="5400000"'],
    ['', ' rot="-2700000"'],
  ].map(([crop, rotation]) => `<p:pic><p:blipFill><a:blip r:embed="rId9"/>${crop}</p:blipFill><p:spPr><a:xfrm${rotation}><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr></p:pic>`);
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="${R}"><p:cSld><p:spTree>${pictures.join('')}</p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships><Relationship Id="rId9" Type="${R}/image" Target="../media/image1.png"/></Relationships>`,
    'ppt/media/image1.png': Buffer.from('png'),
  }), '');
  const styles = [...html.matchAll(/<div class="pic im0" style="([^"]*)"/g)].map((m) => m[1]!);
  assert.equal(styles.length, 4);
  assert.ok(!styles[0]!.includes('background'), 'not cropped: the whole picture');
  // The middle half of the width and the upper half of the height: twice the size, centred, from the top.
  assert.match(styles[1]!, /;background-size:200% 200%;background-position:50% 0%$/);
  assert.equal(styles[2], `${styles[1]};transform:rotate(90deg)`);
  assert.equal(styles[3], `${styles[0]};transform:rotate(-45deg)`);
  const crop = (attrs: string) => cropCss(parseXml(`<a:srcRect ${attrs}/>`).children[0]);
  assert.equal(crop('l="20000"'), 'background-size:125% 100%;background-position:100% 0%');
  assert.equal(crop('t="-25000" b="-75000"'), 'background-size:100% 50%;background-position:0% 25%', 'room around the picture');
  assert.equal(crop(''), '');
  assert.equal(crop('l="60000" r="60000"'), '', 'a crop that leaves nothing');
  assert.equal(crop('l="x;color:red"'), '');
});

test('pptx: a layout can hide the shapes of its master, a slide those of both', () => {
  const shape = (text: string) => `<p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>`;
  const rel = (type: string, target: string) => `<Relationships><Relationship Id="rId1" Type="${R}/${type}" Target="${target}"/></Relationships>`;
  const shown = (onSlide: string, onLayout: string) => {
    const html = pptxPage('d.pptx', zip({
      'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': rel('slide', 'slides/slide1.xml'),
      'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"${onSlide}>${shape('Own')}</p:sld>`,
      'ppt/slides/_rels/slide1.xml.rels': rel('slideLayout', '../slideLayouts/slideLayout1.xml'),
      'ppt/slideLayouts/slideLayout1.xml': `<p:sldLayout xmlns:p="p" xmlns:a="a"${onLayout}>${shape('Layout')}</p:sldLayout>`,
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rel('slideMaster', '../slideMasters/slideMaster1.xml'),
      'ppt/slideMasters/slideMaster1.xml': `<p:sldMaster xmlns:p="p" xmlns:a="a">${shape('Master')}</p:sldMaster>`,
    }), '');
    return ['Master', 'Layout', 'Own'].filter((t) => html.includes(`>${t}</p>`));
  };
  assert.deepEqual(shown('', ''), ['Master', 'Layout', 'Own']);
  assert.deepEqual(shown('', ' showMasterSp="1"'), ['Master', 'Layout', 'Own']);
  assert.deepEqual(shown('', ' showMasterSp="0"'), ['Layout', 'Own']);
  assert.deepEqual(shown(' showMasterSp="0"', ''), ['Own']);
});

test('docx: embedded HTML (altChunk) is not rendered', () => {
  assert.ok(docxPage('a.docx', '/L/', '').includes('renderAltChunks:false'));
});

function pptxWithChart(chart: string): Buffer {
  return zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="${R}" xmlns:c="c"><p:cSld><p:spTree><p:graphicFrame><p:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></p:xfrm><a:graphic><a:graphicData><c:chart r:id="rId5"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships><Relationship Id="rId5" Type="${R}/chart" Target="../charts/chart1.xml"/></Relationships>`,
    'ppt/charts/chart1.xml': chart,
  });
}

test('pptx: a chart frame is drawn from its chart part as an SVG', () => {
  const buf = pptxWithChart('<c:chartSpace xmlns:c="c"><c:chart><c:plotArea><c:lineChart><c:ser><c:val><c:numRef><c:numCache><c:ptCount val="3"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt><c:pt idx="2"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>');
  const html = pptxPage('d.pptx', buf, '');
  assert.ok(html.includes('class="sh chart" style="left:0%;top:0%;width:50%;height:50%"'));
  assert.ok(html.includes('<svg class="chart"') && html.includes('<path d="M'), 'the line of the series');
});

test('pptx: a pie starts at the saved clockwise angle', async () => {
  const firstSlice = async (angle: string) => (await documentPage('pptx', 'rotate.pptx', pptxWithChart(`<c:chartSpace xmlns:c="c"><c:chart><c:plotArea><c:pieChart><c:ser><c:val><c:numLit><c:ptCount val="2"/><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>1</c:v></c:pt></c:numLit></c:val></c:ser>${angle}</c:pieChart></c:plotArea><c:autoTitleDeleted val="1"/></c:chart></c:chartSpace>`), '')).match(/<path d="M([\d.]+) ([\d.]+) A([\d.]+)/)!.slice(1).map(Number);
  const [x, y, r] = (await firstSlice('')) as [number, number, number];
  assert.deepEqual(await firstSlice('<c:firstSliceAng val="90"/>'), [Number((x + r).toFixed(2)), Number((y + r).toFixed(2)), r], 'starts at three o\'clock');
});

test('pptx: a chart over dates names its days, not their serial numbers', () => {
  const html = pptxPage('dates.pptx', pptxWithChart('<c:chartSpace xmlns:c="c"><c:date1904 val="0"/><c:chart><c:plotArea><c:lineChart><c:ser><c:cat><c:numRef><c:numCache><c:formatCode>m/d/yyyy</c:formatCode><c:ptCount val="2"/><c:pt idx="0"><c:v>45292</c:v></c:pt><c:pt idx="1"><c:v>45323</c:v></c:pt></c:numCache></c:numRef></c:cat><c:val><c:numRef><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:lineChart><c:dateAx/></c:plotArea></c:chart></c:chartSpace>'), '');
  assert.match(html, />2024-01-01<\/text>.*>2024-02-01<\/text>/s);
  assert.ok(!html.includes('45292'));
});

test('pptx: columns in a line-first combination chart start at a visible zero line', () => {
  const series = (values: number[]) => `<c:ser><c:val><c:numLit><c:ptCount val="${values.length}"/>${values.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numLit></c:val></c:ser>`;
  const axes = '<c:axId val="1"/><c:axId val="2"/>';
  const buf = pptxWithChart(`<c:chartSpace xmlns:c="c"><c:chart><c:plotArea><c:lineChart>${series([96, 98])}${axes}</c:lineChart><c:barChart><c:barDir val="col"/>${series([94, 100])}${axes}</c:barChart></c:plotArea></c:chart></c:chartSpace>`);
  const html = pptxPage('combo.pptx', buf, '');
  const svg = html.match(/<svg class="chart"[^>]*>[\s\S]*?<\/svg>/)?.[0] ?? '';
  assert.match(svg, />0<\/text>/, 'the shared value axis includes zero');
  const baseline = Number(svg.match(/<line [^>]*y1="([\d.]+)"[^>]*stroke="#bfbfbf"/)?.[1]);
  const columns = [...svg.matchAll(/<rect [^>]*y="([\d.]+)"[^>]*height="([\d.]+)"/g)];
  assert.equal(columns.length, 2);
  for (const [, y, height] of columns) assert.ok(Math.abs(Number(y) + Number(height) - baseline) < 0.02);
});

test('pptx: line charts honor the presentation setting for blank cells', () => {
  const points = [10, 20, null, 30, 40].map((v, i) => v === null ? '' : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('');
  for (const [mode, moves, lines] of [['gap', 2, 2], [undefined, 2, 2], ['span', 1, 3], ['zero', 1, 4]] as const) {
    const setting = mode ? `<c:dispBlanksAs val="${mode}"/>` : '';
    const buf = pptxWithChart(`<c:chartSpace xmlns:c="c"><c:chart><c:plotArea><c:lineChart><c:ser><c:val><c:numRef><c:numCache><c:ptCount val="5"/>${points}</c:numCache></c:numRef></c:val></c:ser></c:lineChart></c:plotArea>${setting}</c:chart></c:chartSpace>`);
    const html = pptxPage('blank-cells.pptx', buf, '');
    const path = html.match(/<path d="([^"]+)" fill="none" stroke="[^"]+" stroke-width=/)?.[1];
    assert.ok(path);
    assert.equal((path.match(/M/g) ?? []).length, moves, mode ?? 'default');
    assert.equal((path.match(/L/g) ?? []).length, lines, mode ?? 'default');
    const markers = [...html.matchAll(/<circle cx="[^"]+" cy="([^"]+)"/g)];
    assert.equal(markers.length, mode === 'zero' ? 5 : 4);
    if (mode === 'zero') {
      const baseline = html.match(/<line [^>]*y1="([^"]+)"[^>]*stroke="#bfbfbf"/);
      assert.ok(baseline);
      assert.ok(Math.abs(Number(markers[2]![1]) - Number(baseline[1])) < 0.01, 'blank marker is drawn at zero');
    }
  }
});

test('Excel hour-only clocks omit minutes and honor the hour token width', () => {
  const morning = (6 * 60 + 23) / 1440;
  assert.equal(formatNumber(morning, 'h'), '6');
  assert.equal(formatNumber(morning, 'hh'), '06');
  assert.equal(formatNumber(morning + 0.5, 'h'), '18');
  assert.equal(formatNumber(morning + 0.5, 'hh AM/PM'), '06 PM');
});

test('pptx: a table keeps the column widths and row heights of the slide', () => {
  const table = (grid: string, h: string[]) => `<p:graphicFrame><p:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="500"/></p:xfrm><a:graphic><a:graphicData><a:tbl>${grid}${h.map((x) => `<a:tr${x}><a:tc><a:txBody><a:p><a:r><a:t>No</a:t></a:r></a:p></a:txBody></a:tc><a:tc/></a:tr>`).join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a" xmlns:mc="mc" xmlns:r="${R}"><p:cSld><p:spTree>${table('<a:tblGrid><a:gridCol w="100"/><a:gridCol w="700"/></a:tblGrid>', [' h="100"', ' h="300"'])}${table('<a:tblGrid><a:gridCol w="x"/><a:gridCol w="-5"/></a:tblGrid>', [''])}</p:spTree></p:cSld></p:sld>`,
  }), '');
  const tables = [...html.matchAll(/<table[^>]*>(?:<colgroup>.*?<\/colgroup>)?|<tr[^>]*>/g)].map((m) => m[0]);
  assert.deepEqual(tables, [
    '<table class="grid"><colgroup><col style="width:12.5%"><col style="width:87.5%"></colgroup>', '<tr style="height:25%">', '<tr style="height:75%">',
    '<table>', '<tr>',
  ], 'a grid without usable widths is left to the browser');
});

test('pptx: a table taller than its frame is not cut off', () => {
  const table = (h: number) => `<p:graphicFrame><p:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="200"/></p:xfrm><a:graphic><a:graphicData><a:tbl>${`<a:tr h="${h}"><a:tc/></a:tr>`.repeat(3)}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const html = pptxPage('d.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${table(100) + table(0)}</p:spTree></p:cSld></p:sld>`,
  }), '');
  assert.deepEqual([...html.matchAll(/<div class="sh tbl" style="[^"]*height:([^"]*)">/g)].map((m) => m[1]), ['30%', '20%'], 'the rows set the height when they need more than the frame');
  assert.match(html, /\.slide \.sh\.tbl\{overflow:visible\}/, 'rows that grow with their text show too');
});

test('fontStack keeps a long font name whole at 64 characters', () => {
  const stack = fontStack(`${'a'.repeat(63)}\u{1D400}tail`);
  assert.equal(stack.split(',')[0], 'a'.repeat(63));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(stack), JSON.stringify(stack));
});

test('pptx: a later chart series can extend the category axis', () => {
  const series = (labels: string[], values: number[]) => `<c:ser><c:cat><c:strLit><c:ptCount val="${labels.length}"/>${labels.map((label, i) => `<c:pt idx="${i}"><c:v>${label}</c:v></c:pt>`).join('')}</c:strLit></c:cat><c:val><c:numLit><c:ptCount val="${values.length}"/>${values.map((value, i) => `<c:pt idx="${i}"><c:v>${value}</c:v></c:pt>`).join('')}</c:numLit></c:val></c:ser>`;
  const buf = pptxWithChart(`<c:chartSpace xmlns:c="c"><c:chart><c:plotArea><c:lineChart>${series(['Jan', 'Feb'], [14, 18])}${series(['January', 'February', 'Mar'], [12, 16, 20])}${series(['January', 'February', 'March', 'Apr'], [11, 15, 19, 22])}</c:lineChart></c:plotArea></c:chart></c:chartSpace>`);
  const html = pptxPage('categories.pptx', buf, '');
  const labels = [...html.matchAll(/text-anchor="middle"[^>]*>([^<]+)<\/text>/g)].map((match) => match[1]);
  assert.deepEqual(labels, ['Jan', 'Feb', 'Mar', 'Apr']);
});

test('pptx: a larger first run does not scale later default-sized runs in the same paragraph', () => {
  const html = pptxPage('kpi.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6000000" cy="2000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="4800" b="1"/><a:t>42% </a:t></a:r><a:r><a:t>revenue growth</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  }), '');
  assert.match(html, /<p style="font-size:5cqw">.*<span style="font-size:1\.875cqw">revenue growth<\/span><\/p>/);
});

test('pptx: bold and italic read b="true" and i="true" like b="1", and "0" or "false" as off', () => {
  const run = (attrs: string, text: string) => `<a:r><a:rPr sz="1800" ${attrs}/><a:t>${text}</a:t></a:r>`;
  const html = pptxPage('bool.pptx', zip({
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="${R}"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6000000" cy="2000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p>${run('', 'plain')}${run('b="true" i="true"', 'both')}${run('b="1"', 'one')}${run('b="false" i="0"', 'off')}</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  }), '');
  assert.match(html, /<span style="font-weight:700;font-style:italic">both<\/span>/);
  assert.match(html, /<span style="font-weight:700">one<\/span>/);
  assert.doesNotMatch(html, /<span[^>]*>off<\/span>/);
});
