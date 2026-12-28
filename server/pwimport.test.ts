// Imports from other password managers (pwimport.ts): one small synthetic export per format, detection, CSV edge
// cases, ZIP archives built here, and what is skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { FORMATS, detectFormat, parseCsv, parseImport, parseXml, readZip, type ImportFormat } from './pwimport.ts';

// ---------- a tiny ZIP writer (deflate, or stored with `store`) ----------

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files: Record<string, string | Buffer>, store = false, comment: Buffer = Buffer.alloc(0)): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const data = store ? body : zlib.deflateRawSync(body);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(crc32(body), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(crc32(body), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, cd, end, comment]);
}

const buf = (s: string) => Buffer.from(s, 'utf8');
const lines = (...l: string[]) => buf(l.join('\n') + '\n');

/** Detects the format by itself and reads the file. */
function read(name: string, data: Buffer, expected: ImportFormat) {
  assert.equal(detectFormat(name, data), expected, `detect ${name}`);
  const r = parseImport(name, data);
  assert.equal(r.format, expected);
  return r;
}

// ---------- CSV ----------

test('parseCsv: quotes, "" escapes, CRLF, newlines inside quotes, BOM', () => {
  assert.deepEqual(parseCsv('﻿a,b,c\r\n1,"x, y","say ""hi"""\r\n2,"line1\r\nline2",\r\n'), [
    ['a', 'b', 'c'],
    ['1', 'x, y', 'say "hi"'],
    ['2', 'line1\r\nline2', ''],
  ]);
  assert.deepEqual(parseCsv('a,b\nc,d'), [['a', 'b'], ['c', 'd']], 'no line end at the end');
  assert.deepEqual(parseCsv('a,b\n\nc,d\n'), [['a', 'b'], [''], ['c', 'd']], 'an empty line is an empty row');
  assert.deepEqual(parseCsv(''), []);
  assert.deepEqual(parseCsv('"",""'), [['', '']]);
});

test('Chrome CSV: title, url, notes; a row without anything useful is skipped; blank lines are ignored', () => {
  const r = read('Chrome Passwords.csv', lines(
    'name,url,username,password,note',
    'example.com,https://example.com/login,alice@example.com,hunter2-fake,',
    ',https://nouser.example.org/,,,',
    '',
    'Mail,https://mail.example.net/,bob,"pa,ss""word",my note',
  ), 'chrome-csv');
  assert.equal(r.items.length, 2);
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.items[0], { kind: 'login', title: 'example.com', urls: ['https://example.com/login'], username: 'alice@example.com', password: 'hunter2-fake' });
  assert.equal(r.items[1].password, 'pa,ss"word');
  assert.equal(r.items[1].notes, 'my note');
});

test('Chrome CSV: a login saved in an Android app keeps its app (android://<hash>@<package>/ is androidapp://<package>) (#4726)', () => {
  const r = read('Chrome Passwords.csv', lines('name,url,username,password,note', 'Instagram,android://Q2VydA+/hash==@com.instagram.android/,alice_ig,fake-pw,'), 'chrome-csv');
  assert.deepEqual(r.items[0].urls, ['androidapp://com.instagram.android']);
});

test('Firefox CSV: title from the host, guid as the source id', () => {
  const r = read('logins.csv', lines(
    '"url","username","password","httpRealm","formActionOrigin","guid","timeCreated","timeLastUsed","timePasswordChanged"',
    '"https://www.example.com","alice","fake-pw-1",,"https://www.example.com","{aaaa-bbbb}","1700000000000","1700000000000","1700000000000"',
  ), 'firefox-csv');
  assert.deepEqual(r.items, [{ kind: 'login', title: 'www.example.com', urls: ['https://www.example.com'], username: 'alice', password: 'fake-pw-1', sourceId: '{aaaa-bbbb}' }]);
});

test('Apple Passwords CSV: OTPAuth and notes', () => {
  const r = read('Passwords.csv', lines(
    'Title,URL,Username,Password,Notes,OTPAuth',
    'example.com (alice),https://example.com/,alice,fake-pw-2,Recovery codes in the safe,otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example',
  ), 'apple-csv');
  assert.equal(r.items[0].title, 'example.com (alice)');
  assert.equal(r.items[0].totp, 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example');
  assert.equal(r.items[0].notes, 'Recovery codes in the safe');
});

test('1Password CSV: archived rows are skipped and counted', () => {
  const r = read('1PasswordExport.csv', lines(
    'Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes',
    'Example,https://example.com,alice,fake-pw-3,,false,false,work,',
    'Old,https://old.example.com,alice,fake-pw-4,,false,true,,',
    'Wifi note,,,,,false,false,,The wifi password is on the router',
  ), 'onepassword-csv');
  assert.equal(r.items.length, 2);
  assert.equal(r.skipped, 1);
  assert.equal(r.items[1].kind, 'note');
  assert.equal(r.items[1].title, 'Wifi note');
  assert.match(r.warnings.join(' '), /1 item left out: archived/);
});

test('LastPass CSV: secure notes ("http://sn") and groups as folders', () => {
  const r = read('lastpass_export.csv', lines(
    'url,username,password,totp,extra,name,grouping,fav',
    'https://example.com/,alice@example.com,fake-pw-5,JBSWY3DPEHPK3PXP,,Example,Work\\Tools,0',
    'http://sn,,,,"NoteType:Server\nHostname:10.0.0.1",Server note,Notes,0',
  ), 'lastpass-csv');
  assert.equal(r.items[0].folder, 'Work\\Tools');
  assert.equal(r.items[0].totp, 'JBSWY3DPEHPK3PXP');
  assert.equal(r.items[1].kind, 'note');
  assert.deepEqual(r.items[1].urls, []);
  assert.equal(r.items[1].notes, 'NoteType:Server\nHostname:10.0.0.1');
});

test('Bitwarden CSV: several URIs, notes, other types skipped', () => {
  const r = read('bitwarden_export.csv', lines(
    'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp',
    'Work,1,login,Example,,,0,"https://example.com,https://app.example.com,androidapp://com.example",alice,fake-pw-6,otpauth://totp/x?secret=ABC',
    ',,note,Secret note,just text,,0,,,,',
    ',,identity,Me,,,0,,,,',
  ), 'bitwarden-csv');
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items[0].urls, ['https://example.com', 'https://app.example.com', 'androidapp://com.example'], 'Android apps stay (the phone fills them)');
  assert.equal(r.items[0].folder, 'Work');
  assert.equal(r.items[1].kind, 'note');
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.warnings, ['1 item left out: the Bitwarden type "identity" is not imported.']);
});

test('Dashlane CSV: otpSecret, and older exports with otpUrl', () => {
  const r = read('credentials.csv', lines(
    'username,username2,username3,title,password,note,url,category,otpSecret',
    'alice@example.com,,,Example,fake-pw-7,,https://example.com,Shopping,JBSWY3DPEHPK3PXP',
  ), 'dashlane-csv');
  assert.deepEqual(r.items[0], { kind: 'login', title: 'Example', urls: ['https://example.com'], username: 'alice@example.com', password: 'fake-pw-7', totp: 'JBSWY3DPEHPK3PXP', folder: 'Shopping' });
  const old = read('credentials.csv', lines('username,username2,username3,title,password,note,url,category,otpUrl', ',bob,,Shop,fake-pw-8,,shop.example.com,,'), 'dashlane-csv');
  assert.equal(old.items[0].username, 'bob');
  assert.deepEqual(old.items[0].urls, ['shop.example.com']);
});

test('Dashlane: the export zip as it is, credentials.csv read from it', () => {
  const csv = lines('username,username2,username3,title,password,note,url,category,otpSecret', 'alice@example.com,,,Example,fake-pw-7,,https://example.com,,');
  const r = read('dashlane-export.zip', zip({ 'credentials.csv': csv, 'securenotes.csv': 'title,note\n', 'payments.csv': 'type,name\n' }), 'dashlane-csv');
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].password, 'fake-pw-7');
  assert.throws(() => parseImport('x.zip', zip({ 'other.txt': 'hi' }), 'dashlane-csv'), /no credentials\.csv/);
});

test('KeePassXC CSV: groups below the root as the folder, the recycle bin skipped', () => {
  const r = read('db.csv', lines(
    '"Group","Title","Username","Password","URL","Notes","TOTP","Icon","Last Modified","Created"',
    '"Root/Work/Servers","Box","admin","fake-pw-9","https://box.example.com","","otpauth://totp/Box?secret=ABC","0","2026-01-01T00:00:00Z","2026-01-01T00:00:00Z"',
    '"Root","Top","alice","fake-pw-10","","","","0","",""',
    '"Root/Recycle Bin","Gone","alice","fake-pw-11","","","","0","",""',
  ), 'keepassxc-csv');
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].folder, 'Work/Servers');
  assert.equal(r.items[0].totp, 'otpauth://totp/Box?secret=ABC');
  assert.equal(r.items[1].folder, undefined);
  assert.deepEqual(r.items[1].urls, [], 'a password without a url is kept');
  assert.equal(r.skipped, 1);
});

test('Proton Pass CSV: email as the username, notes, aliases and cards skipped', () => {
  const r = read('Proton Pass_export.csv', lines(
    'type,name,url,email,username,password,note,totp,createTime,modifyTime,vault',
    'login,Example,https://example.com,alice@example.com,,fake-pw-12,,,1700000000,1700000000,Personal',
    'note,Note,,,,,hello,,1700000000,1700000000,Personal',
    'alias,Alias,,alias@example.com,,,,,1700000000,1700000000,Personal',
    'creditCard,Visa,,,,,,,1700000000,1700000000,Personal',
  ), 'protonpass-csv');
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].username, 'alice@example.com');
  assert.equal(r.items[0].folder, 'Personal');
  assert.equal(r.items[1].kind, 'note');
  assert.equal(r.skipped, 2);
});

test('NordPass CSV: logins with additional URLs, cards, folder rows', () => {
  const head = 'name,url,additional_urls,username,password,note,cardholdername,cardnumber,cvc,expirydate,zipcode,folder,full_name,phone_number,email,address1,address2,city,country,state,type';
  const r = read('nordpass.csv', lines(
    head,
    'Example,https://example.com,"[""https://app.example.com""]",alice,fake-pw-13,,,,,,,Work,,,,,,,,,password',
    'Work,,,,,,,,,,,,,,,,,,,,folder',
    'Visa,,,,,,Alice Example,4111 1111 1111 1111,123,07/29,10115,,,,,,,,,,credit_card',
    'Me,,,,,,,,,,,,Alice Example,,,,,,,,identity',
  ), 'nordpass-csv');
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items[0].urls, ['https://example.com', 'https://app.example.com']);
  assert.equal(r.items[0].folder, 'Work');
  assert.deepEqual(r.items[1], { kind: 'card', title: 'Visa', urls: [], card: { name: 'Alice Example', number: '4111111111111111', expMonth: '07', expYear: '2029', cvc: '123', zip: '10115' } });
  assert.equal(r.skipped, 1, 'the identity; the folder row is no item');
});

test('Keeper CSV: with a header, and without one (the fixed column order)', () => {
  const withHead = read('keeper.csv', lines(
    'Folder,Title,Login,Password,Website Address,Notes,Shared Folder,Custom Fields',
    'Work,Example,alice,fake-pw-14,https://example.com,,,',
  ), 'keeper-csv');
  assert.equal(withHead.items[0].username, 'alice');
  assert.equal(withHead.items[0].folder, 'Work');
  const headless = read('keeper.csv', lines(
    'Work,Example,alice,fake-pw-15,https://example.com,a note,,TFC:Keeper,otpauth://totp/Example?secret=ABC',
    ',Bank,bob,fake-pw-16,,,,',
  ), 'keeper-csv');
  assert.equal(headless.items.length, 2);
  assert.deepEqual(headless.items[0], { kind: 'login', title: 'Example', urls: ['https://example.com'], username: 'alice', password: 'fake-pw-15', totp: 'otpauth://totp/Example?secret=ABC', notes: 'a note', folder: 'Work' });
  assert.equal(headless.items[1].title, 'Bank');
});

test('RoboForm CSV', () => {
  const r = read('RoboForm Export.csv', lines(
    'Name,Url,MatchUrl,Login,Pwd,Note,Folder,RfFieldsV2',
    'Example,https://example.com/,https://example.com/,alice,fake-pw-17,,/Work,',
  ), 'roboform-csv');
  assert.deepEqual(r.items[0], { kind: 'login', title: 'Example', urls: ['https://example.com/'], username: 'alice', password: 'fake-pw-17', folder: 'Work' });
});

test('generic CSV: recognisable columns in any order', () => {
  const r = read('export.csv', lines('Website,E-Mail,Passwd,Comment', 'example.com,alice@example.com,fake-pw-18,hi'), 'generic-csv');
  assert.deepEqual(r.items[0], { kind: 'login', title: 'example.com', urls: ['example.com'], username: 'alice@example.com', password: 'fake-pw-18', notes: 'hi' });
});

test('CSV parsers handle missing optional columns and explicit bad headers without TypeError', () => {
  const robo = read('robo.csv', lines('Name,Url,Login,Pwd', 'Example,https://example.com,alice,fake-pw-19'), 'roboform-csv');
  assert.equal(robo.items.length, 1);
  assert.equal(robo.items[0].username, 'alice');
  assert.equal(robo.items[0].folder, undefined);

  const nord = read('nord.csv', lines('name,url,additional_urls,username,password,note', 'Example,https://example.com,,alice,fake-pw-20,hi'), 'nordpass-csv');
  assert.equal(nord.items.length, 1);
  assert.equal(nord.items[0].username, 'alice');

  assert.throws(() => parseImport('bad.csv', lines('foo,bar', '1,2'), 'generic-csv'), /password column/i);
  for (const f of ['lastpass-csv', 'keepassxc-csv', 'protonpass-csv'] as const) {
    assert.doesNotThrow(() => parseImport('bad.csv', lines('foo,bar', '1,2'), f));
  }
});

// ---------- JSON ----------

test('Bitwarden JSON: logins, notes, cards, folders; identities skipped', () => {
  const data = buf(JSON.stringify({
    encrypted: false,
    folders: [{ id: 'f1', name: 'Work' }],
    items: [
      { id: 'i1', folderId: 'f1', type: 1, name: 'Example', notes: null, login: { uris: [{ match: null, uri: 'https://example.com' }], username: 'alice', password: 'fake-pw-19', totp: 'otpauth://totp/x?secret=ABC' } },
      { id: 'i2', folderId: null, type: 2, name: 'Note', notes: 'text', secureNote: { type: 0 } },
      { id: 'i3', folderId: null, type: 3, name: 'Visa', card: { cardholderName: 'Alice Example', brand: 'Visa', number: '4111111111111111', expMonth: '7', expYear: '2029', code: '123' } },
      { id: 'i4', type: 4, name: 'Me', identity: {} },
      { id: 'i5', type: 1, name: 'Empty', login: { uris: [], username: null, password: null } },
    ],
  }));
  const r = read('bitwarden_export.json', data, 'bitwarden-json');
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.items[0], { kind: 'login', title: 'Example', urls: ['https://example.com'], username: 'alice', password: 'fake-pw-19', totp: 'otpauth://totp/x?secret=ABC', folder: 'Work', sourceId: 'i1' });
  assert.equal(r.items[1].kind, 'note');
  assert.deepEqual(r.items[2].card, { name: 'Alice Example', number: '4111111111111111', expMonth: '07', expYear: '2029', cvc: '123' });
  assert.equal(r.skipped, 2);
});

test('an encrypted Bitwarden export throws a readable error', () => {
  const data = buf(JSON.stringify({ encrypted: true, passwordProtected: true, salt: 'x', kdfType: 0, data: '2.abc' }));
  assert.equal(detectFormat('bitwarden_encrypted_export.json', data), 'bitwarden-json');
  assert.throws(() => parseImport('bitwarden_encrypted_export.json', data), { message: 'This Bitwarden export is encrypted: export it again as unencrypted JSON.' });
});

test('Enpass JSON: fields by type, folders, cards; trashed items skipped', () => {
  const data = buf(JSON.stringify({
    folders: [{ uuid: 'fo1', title: 'Work' }],
    items: [
      { uuid: 'e1', title: 'Example', category: 'login', note: '', folders: ['fo1'], trashed: 0, archived: 0, fields: [
        { type: 'username', label: 'Username', value: 'alice', deleted: 0 },
        { type: 'email', label: 'E-mail', value: 'alice@example.com', deleted: 0 },
        { type: 'password', label: 'Password', value: 'fake-pw-20', deleted: 0 },
        { type: 'url', label: 'Website', value: 'https://example.com', deleted: 0 },
        { type: 'totp', label: 'TOTP', value: 'JBSWY3DPEHPK3PXP', deleted: 0 },
      ] },
      { uuid: 'e2', title: 'Visa', category: 'creditcard', note: '', trashed: 0, fields: [
        { type: 'ccName', label: 'Cardholder', value: 'Alice Example', deleted: 0 },
        { type: 'ccNumber', label: 'Number', value: '5555 5555 5555 4444', deleted: 0 },
        { type: 'ccCvc', label: 'CVC', value: '321', deleted: 0 },
        { type: 'ccExpiry', label: 'Expiry date', value: '12/28', deleted: 0 },
      ] },
      { uuid: 'e3', title: 'Old', category: 'login', trashed: 1, fields: [{ type: 'password', label: 'Password', value: 'x', deleted: 0 }] },
    ],
  }));
  const r = read('enpass.json', data, 'enpass-json');
  assert.deepEqual(r.items[0], { kind: 'login', title: 'Example', urls: ['https://example.com'], username: 'alice', password: 'fake-pw-20', totp: 'JBSWY3DPEHPK3PXP', notes: 'E-mail: alice@example.com', folder: 'Work', sourceId: 'e1' });
  assert.deepEqual(r.items[1].card, { name: 'Alice Example', number: '5555555555554444', expMonth: '12', expYear: '2028', cvc: '321' });
  assert.equal(r.skipped, 1);
});

const protonExport = {
  version: '1.20.0', userId: 'u1', encrypted: false,
  vaults: {
    share1: {
      name: 'Personal', description: '', items: [
        { itemId: 'p1', shareId: 'share1', state: 1, data: { metadata: { name: 'Example', note: '', itemUuid: 'x' }, extraFields: [], type: 'login', content: { itemEmail: 'alice@example.com', itemUsername: '', password: 'fake-pw-21', urls: ['https://example.com', 'https://example.com'], totpUri: 'otpauth://totp/Example?secret=ABC', passkeys: [] } } },
        { itemId: 'p2', shareId: 'share1', state: 1, data: { metadata: { name: 'Note', note: 'hello' }, type: 'note', content: {} } },
        { itemId: 'p3', shareId: 'share1', state: 1, data: { metadata: { name: 'Visa', note: '' }, type: 'creditCard', content: { cardholderName: 'Alice Example', cardType: 0, number: '4111111111111111', verificationNumber: '999', expirationDate: '2027-03', pin: '' } } },
        { itemId: 'p4', shareId: 'share1', state: 2, data: { metadata: { name: 'Trashed', note: '' }, type: 'login', content: { password: 'x', urls: [] } } },
        { itemId: 'p5', shareId: 'share1', state: 1, data: { metadata: { name: 'Alias', note: '' }, type: 'alias', content: {} } },
      ],
    },
  },
};

function checkProton(r: ReturnType<typeof parseImport>) {
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.items[0], { kind: 'login', title: 'Example', urls: ['https://example.com'], username: 'alice@example.com', password: 'fake-pw-21', totp: 'otpauth://totp/Example?secret=ABC', folder: 'Personal', sourceId: 'p1' });
  assert.equal(r.items[1].kind, 'note');
  assert.deepEqual(r.items[2].card, { name: 'Alice Example', number: '4111111111111111', expMonth: '03', expYear: '2027', cvc: '999' });
  assert.equal(r.skipped, 2);
}

test('Proton Pass JSON, plain and inside its zip', () => {
  checkProton(read('Proton Pass_export.json', buf(JSON.stringify(protonExport)), 'protonpass-json'));
  checkProton(read('Proton Pass_export.zip', zip({ 'Proton Pass/data.json': JSON.stringify(protonExport) }), 'protonpass-json'));
});

// ---------- 1PUX ----------

test('1Password 1PUX: logins, passwords, notes, cards, TOTP; archived items skipped', () => {
  const exportData = {
    accounts: [{
      attrs: { accountName: 'Alice', name: 'Alice', email: 'alice@example.com', uuid: 'acc1', domain: 'https://my.1password.com/' },
      vaults: [{
        attrs: { uuid: 'v1', name: 'Private', type: 'P' },
        items: [
          {
            uuid: 'it1', favIndex: 0, createdAt: 1700000000, updatedAt: 1700000000, state: 'active', categoryUuid: '001',
            details: {
              loginFields: [
                { value: 'alice@example.com', id: '', name: 'email', fieldType: 'E', designation: 'username' },
                { value: 'fake-pw-22', id: '', name: 'password', fieldType: 'P', designation: 'password' },
              ],
              notesPlain: 'a note',
              sections: [{ title: '', name: 'add more', fields: [{ title: 'one-time password', id: 'TOTP_1', value: { totp: 'otpauth://totp/Example?secret=ABC' } }] }],
              passwordHistory: [],
            },
            overview: { subtitle: 'alice@example.com', urls: [{ label: 'website', url: 'https://example.com' }, { label: '', url: 'https://app.example.com' }], title: 'Example', url: 'https://example.com', tags: [] },
          },
          { uuid: 'it2', state: 'active', categoryUuid: '005', details: { loginFields: [], notesPlain: '', sections: [], password: 'fake-pw-23' }, overview: { title: 'Router', urls: [] } },
          { uuid: 'it3', state: 'active', categoryUuid: '003', details: { loginFields: [], notesPlain: 'secret text', sections: [] }, overview: { title: 'Note' } },
          {
            uuid: 'it4', state: 'active', categoryUuid: '002',
            details: {
              loginFields: [], notesPlain: '',
              sections: [
                { title: '', name: '', fields: [
                  { title: 'cardholder name', id: 'cardholder', value: { string: 'Alice Example' } },
                  { title: 'type', id: 'type', value: { creditCardType: 'visa' } },
                  { title: 'number', id: 'ccnum', value: { creditCardNumber: '4111 1111 1111 1111' } },
                  { title: 'verification number', id: 'cvv', value: { concealed: '456' } },
                  { title: 'expiry date', id: 'expiry', value: { monthYear: 202811 } },
                ] },
                { title: 'contact information', name: 'contactInfo', fields: [{ title: 'billing address', id: 'address', value: { address: { street: '1 Main St', city: 'Springfield', zip: '12345', country: 'us' } } }] },
              ],
            },
            overview: { title: 'Visa' },
          },
          { uuid: 'it5', state: 'archived', categoryUuid: '001', details: { loginFields: [{ value: 'x', designation: 'password', fieldType: 'P' }] }, overview: { title: 'Old' } },
        ],
      }],
    }],
  };
  const data = zip({ 'export.attributes': '{"version":3}', 'export.data': JSON.stringify(exportData), 'files/': '' });
  const r = read('1PasswordExport-ABC.1pux', data, 'onepassword-1pux');
  assert.equal(r.items.length, 4);
  assert.deepEqual(r.items[0], { kind: 'login', title: 'Example', urls: ['https://example.com', 'https://app.example.com'], username: 'alice@example.com', password: 'fake-pw-22', totp: 'otpauth://totp/Example?secret=ABC', notes: 'a note', folder: 'Private', sourceId: 'it1' });
  assert.equal(r.items[1].password, 'fake-pw-23');
  assert.equal(r.items[2].kind, 'note');
  assert.deepEqual(r.items[3], { kind: 'card', title: 'Visa', urls: [], card: { name: 'Alice Example', number: '4111111111111111', expMonth: '11', expYear: '2028', cvc: '456', zip: '12345' }, notes: 'type: visa', folder: 'Private', sourceId: 'it4' });
  assert.equal(r.skipped, 1);
  assert.match(r.warnings[0], /archived/);
});

test('1Password 1PUX: an API Credential keeps its key', () => {
  const item = (uuid: string, fields: object[]) => ({ uuid, state: 'active', categoryUuid: '112', overview: { title: uuid }, details: { loginFields: [], notesPlain: '', sections: [{ title: '', fields }] } });
  const credential = { title: 'credential', id: 'credential', value: { concealed: 'fake-api-key' } };
  const items = [item('With user', [{ title: 'username', id: 'username', value: { string: 'apiuser' } }, credential]), item('Key only', [credential])];
  const r = read('x.1pux', zip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ attrs: { name: 'Private' }, items }] }] }) }), 'onepassword-1pux');
  assert.deepEqual(r.items.map((i) => [i.kind, i.title, i.username, i.password]), [['login', 'With user', 'apiuser', 'fake-api-key'], ['login', 'Key only', undefined, 'fake-api-key']]);
  assert.equal(r.skipped, 0);
});

test('1Password 1PUX: the secrets of Wireless Router, Email Account and SSH Key items are not dropped', () => {
  // Field ids and value shapes as in 1Password's own 1PUX export (Bitwarden's sample files wireless-router.ts, email-account.ts, ssh-key.ts).
  const item = (uuid: string, categoryUuid: string, fields: object[]) => ({ uuid, state: 'active', categoryUuid, overview: { title: uuid }, details: { loginFields: [], notesPlain: '', sections: [{ title: '', fields }] } });
  const f = (id: string, value: object) => ({ title: id, id, value });
  const items = [
    item('Router', '109', [f('password', { concealed: 'base-pw' }), f('wireless_password', { concealed: 'wifi-pw' }), f('disk_password', { concealed: 'disk-pw' })]),
    item('Mail', '111', [f('pop_username', { string: 'me@example.com' }), f('pop_password', { concealed: 'pop-pw' }), f('smtp_password', { concealed: 'smtp-pw' })]),
    item('Key', '114', [f('private_key', { sshKey: { privateKey: 'fake-ssh-key-line-1\nline-2\n', metadata: {} } })]),
  ];
  const r = read('x.1pux', zip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ attrs: { name: 'Private' }, items }] }] }) }), 'onepassword-1pux');
  const kept = (title: string) => JSON.stringify(r.items.find((i) => i.title === title));
  for (const [title, secret] of [['Router', 'base-pw'], ['Router', 'wifi-pw'], ['Router', 'disk-pw'], ['Mail', 'pop-pw'], ['Mail', 'smtp-pw'], ['Key', 'fake-ssh-key-line-1']]) {
    assert.ok(kept(title)?.includes(secret), `${title} lost ${secret}: ${kept(title)}`);
  }
});

test('1Password 1PUX: a second 2FA code of an item is kept in the notes', () => {
  const code = (title: string, totp: string) => ({ title, id: `TOTP_${title}`, value: { totp } });
  const work = 'otpauth://totp/Work?secret=ABC';
  const home = 'otpauth://totp/Home?secret=DEF';
  const item = { uuid: 'it1', state: 'active', categoryUuid: '001', overview: { title: 'Example' }, details: { loginFields: [], notesPlain: 'a note', sections: [{ title: '', fields: [code('Work', work), code('Home', home)] }] } };
  const r = read('x.1pux', zip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ attrs: { name: 'Private' }, items: [item] }] }] }) }), 'onepassword-1pux');
  assert.deepEqual(r.items.map((i) => [i.totp, i.notes]), [[work, `a note\nHome: ${home}`]]);
});

test('CSV: a file Excel saved again on Windows keeps its ü, ß and €', () => {
  const csv = 'name,url,username,password\r\nBank,https://bank.example,jürgen,Müller-ß€1\r\n';
  // "CSV (Comma delimited)" is Windows-1252, "Unicode Text" UTF-16 with a byte order mark.
  const windows = Buffer.from(csv.replace('€', '\x80'), 'latin1');
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csv, 'utf16le')]);
  for (const data of [Buffer.from(csv), windows, utf16]) {
    assert.equal(detectFormat('passwords.csv', data), 'chrome-csv');
    const [item] = parseImport('passwords.csv', data).items;
    assert.deepEqual([item.username, item.password], ['jürgen', 'Müller-ß€1']);
  }
});

// ---------- KeePass XML ----------

test('KeePass XML: nested groups as folders, entities, TOTP, the recycle bin and history skipped', () => {
  const xml = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<!-- KeePass export -->
<KeePassFile>
  <Meta><Generator>KeePass</Generator><RecycleBinUUID>cmVjeWNsZQ==</RecycleBinUUID></Meta>
  <Root>
    <Group>
      <UUID>cm9vdA==</UUID><Name>Database</Name>
      <Entry>
        <UUID>ZW50cnkx</UUID>
        <String><Key>Title</Key><Value>Top &amp; level</Value></String>
        <String><Key>UserName</Key><Value>alice</Value></String>
        <String><Key>Password</Key><Value ProtectInMemory="True">fake&lt;pw&gt;24</Value></String>
        <String><Key>URL</Key><Value>https://example.com/?a=1&amp;b=2</Value></String>
        <String><Key>Notes</Key><Value><![CDATA[line1
line2 <raw>]]></Value></String>
        <String><Key>TimeOtp-Secret-Base32</Key><Value>JBSWY3DPEHPK3PXP</Value></String>
        <History><Entry><String><Key>Title</Key><Value>Old version</Value></String><String><Key>Password</Key><Value>old</Value></String></Entry></History>
      </Entry>
      <Group>
        <UUID>d29yaw==</UUID><Name>Work</Name>
        <Group>
          <UUID>c2VydmVycw==</UUID><Name>Servers</Name>
          <Entry>
            <UUID>ZW50cnky</UUID>
            <String><Key>Title</Key><Value>Box</Value></String>
            <String><Key>UserName</Key><Value>admin</Value></String>
            <String><Key>Password</Key><Value>fake-pw-25</Value></String>
            <String><Key>URL</Key><Value/></String>
            <String><Key>otp</Key><Value>otpauth://totp/Box?secret=ABC&amp;period=30</Value></String>
          </Entry>
        </Group>
      </Group>
      <Group>
        <UUID>cmVjeWNsZQ==</UUID><Name>Papierkorb</Name>
        <Entry><String><Key>Title</Key><Value>Deleted</Value></String><String><Key>Password</Key><Value>x</Value></String></Entry>
      </Group>
    </Group>
  </Root>
</KeePassFile>`;
  const r = read('Database.xml', buf(xml), 'keepass-xml');
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items[0], { kind: 'login', title: 'Top & level', urls: ['https://example.com/?a=1&b=2'], username: 'alice', password: 'fake<pw>24', totp: 'JBSWY3DPEHPK3PXP', notes: 'line1\nline2 <raw>', sourceId: 'ZW50cnkx' });
  assert.equal(r.items[1].folder, 'Work/Servers');
  assert.equal(r.items[1].totp, 'otpauth://totp/Box?secret=ABC&period=30');
  assert.equal(r.skipped, 1, 'the recycle bin entry (found by its UUID, any name)');
});

test('KeePass XML: unknown and Object.prototype entity names stay literal', () => {
  const xml = `<KeePassFile><Root><Group><Name>DB</Name><Entry>
    <String><Key>Title</Key><Value>Safe &amp; &constructor;</Value></String>
    <String><Key>Password</Key><Value>pw&Constructor;1</Value></String>
  </Entry></Group></Root></KeePassFile>`;
  const r = parseImport('Database.xml', buf(xml), 'keepass-xml');
  assert.equal(r.items[0].title, 'Safe & &constructor;');
  assert.equal(r.items[0].password, 'pw&Constructor;1');
});

// ---------- detection, zips, limits, errors ----------

test('Bitwarden JSON, KeePass XML, Proton Pass JSON, NordPass CSV, Enpass JSON: other fields, hidden or plain, are kept in the notes', () => {
  // Shapes as each app exports them (Bitwarden's importer sample files for KeePass, Proton Pass, NordPass and Enpass).
  const notes = (r: ReturnType<typeof read>) => r.items.map((i) => i.notes ?? '');
  const bitwarden = { encrypted: false, folders: [], items: [{ id: 'b1', type: 1, name: 'Bank', notes: null,
    fields: [{ name: 'Telephone PIN', value: 'pin-4711', type: 1, linkedId: null }, { name: 'Branch', value: 'Main St', type: 0, linkedId: null }],
    login: { uris: [], username: 'me', password: 'pw' } }] };
  assert.deepEqual(notes(read('bitwarden_export.json', buf(JSON.stringify(bitwarden)), 'bitwarden-json')), ['Telephone PIN: pin-4711\nBranch: Main St']);
  const keepass = `<?xml version="1.0"?><KeePassFile><Root><Group><UUID>a</UUID><Name>Root</Name><Entry><UUID>k1</UUID>
<String><Key>Title</Key><Value>Safe</Value></String><String><Key>Notes</Key><Value>Regular notes</Value></String>
<String><Key>Password</Key><Value ProtectInMemory="True">pw</Value></String>
<String><Key>SAFE UN-LOCKING instructions</Key><Value ProtectInMemory="True">Secret instructions here</Value></String>
</Entry></Group></Root></KeePassFile>`;
  assert.deepEqual(notes(read('db.xml', buf(keepass), 'keepass-xml')), ['Regular notes\nSAFE UN-LOCKING instructions: Secret instructions here']);
  const proton = { encrypted: false, vaults: { v: { name: 'Personal', items: [
    { itemId: 'p1', state: 1, data: { type: 'login', metadata: { name: 'Site', note: '' }, extraFields: [{ fieldName: 'hidden field', type: 'hidden', data: { content: 'hidden field content' } }], content: { itemUsername: 'u', password: 'p', urls: [] } } },
    { itemId: 'p2', state: 1, data: { type: 'creditCard', metadata: { name: 'Card', note: '' }, extraFields: [], content: { number: '1234222233334444', pin: '1234' } } }] } } };
  assert.deepEqual(notes(read('data.json', buf(JSON.stringify(proton)), 'protonpass-json')), ['hidden field: hidden field content', 'PIN: 1234']);
  const nordpass = 'name,url,additional_urls,username,password,note,cardholdername,cardnumber,cvc,expirydate,zipcode,folder,full_name,phone_number,email,address1,address2,city,country,state,type,custom_fields\n' +
    'Site,https://example.com,,me,pw,,,,,,,,,,,,,,,,password,"[{""label"":""textLabel"",""type"":""text"",""value"":""text value""},{""label"":""hiddenLabel"",""type"":""hidden"",""value"":""hidden value""}]"\n';
  assert.deepEqual(notes(read('nordpass.csv', buf(nordpass), 'nordpass-csv')), ['textLabel: text value\nhiddenLabel: hidden value']);
  const f = (label: string, type: string, value: string, sensitive = 0) => ({ deleted: 0, label, type, value, sensitive });
  const enpass = { folders: [], items: [
    { category: 'login', title: 'Amazon', note: 'n', uuid: 'e1', fields: [f('E-mail', 'email', 'e@example.com'), f('Password', 'password', 'pw', 1), f('Security answer', 'text', 'SECURITY_ANSWER', 1)] },
    { category: 'creditcard', title: 'Card', note: '', uuid: 'e2', fields: [f('Number', 'ccNumber', '4111111111111111'), f('CVC', 'ccCvc', '123', 1), f('PIN', 'ccPin', '9874', 1)] }] };
  assert.deepEqual(notes(read('enpass.json', buf(JSON.stringify(enpass)), 'enpass-json')), ['n\nSecurity answer: SECURITY_ANSWER', 'PIN: 9874']);
});

test('what an import cannot bring along is a warning: passkeys, attached files, documents, other Dashlane files, cut notes', () => {
  const warn = (r: ReturnType<typeof read>) => r.warnings.join('\n');
  const login = (more: object) => ({ id: 'b', type: 1, name: 'Shop', login: { username: 'u', password: 'p', ...more } });
  assert.match(warn(read('b.json', buf(JSON.stringify({ encrypted: false, items: [login({ fido2Credentials: [{}] })] })), 'bitwarden-json')), /^1 item came in without its passkey/);
  const proton = { encrypted: false, vaults: { v: { name: 'P', items: [{ state: 1, data: { type: 'login', metadata: { name: 'x', note: '' }, extraFields: [], content: { itemUsername: 'u', password: 'p', passkeys: [{}] } } }] } } };
  assert.match(warn(read('data.json', buf(JSON.stringify(proton)), 'protonpass-json')), /without its passkey/);
  const keepass = '<KeePassFile><Root><Group><Name>R</Name><Entry><String><Key>UserName</Key><Value>u</Value></String><String><Key>Password</Key><Value>p</Value></String><String><Key>Branch</Key><Value>Main St</Value></String><Binary><Key>scan.pdf</Key><Value Ref="0"/></Binary></Entry></Group></Root></KeePassFile>';
  const kp = read('db.xml', buf(keepass), 'keepass-xml');
  assert.equal(kp.items[0].notes, 'Branch: Main St');
  assert.match(warn(kp), /^1 item came in without its attached files/);
  const kpx = keepass.replace('<Binary><Key>scan.pdf</Key><Value Ref="0"/></Binary>', '<String><Key>URL</Key><Value>ftp://nas.home</Value></String><String><Key>KPEX_PASSKEY_PRIVATE_KEY_PEM</Key><Value>pem</Value></String>');
  const kpr = read('db.xml', buf(kpx), 'keepass-xml');
  assert.equal(kpr.items[0].notes, 'Branch: Main St\nWebsite: ftp://nas.home');
  assert.match(warn(kpr), /without its passkey/);
  const doc = { accounts: [{ vaults: [{ attrs: { name: 'V' }, items: [{ uuid: 'd', categoryUuid: '006', details: { notesPlain: 'n', documentAttributes: { fileName: 'a.pdf' } }, overview: { title: 'Scan' } }] }] }] };
  assert.match(warn(read('x.1pux', zip({ 'export.data': JSON.stringify(doc) }), 'onepassword-1pux')), /^1 item left out: 1Password documents/);
  const dash = zip({ 'credentials.csv': 'username,title,password,url\nu,Shop,p,https://shop.example.com\n', 'securenotes.csv': 'title,note\nWifi,code\n' });
  assert.match(warn(read('dashlane.zip', dash, 'dashlane-csv')), /^1 item left out: Dashlane's securenotes\.csv is not imported/);
  const long = read('b.json', buf(JSON.stringify({ encrypted: false, items: [{ ...login({}), notes: 'x'.repeat(10_001) }] })), 'bitwarden-json');
  assert.match(warn(long), /without the end of its notes/);
});

test('Proton Pass JSON: a 2FA code stored as an extra field is kept', () => {
  const code = (fieldName: string, secret: string) => ({ fieldName, type: 'totp', data: { totpUri: `otpauth://totp/x?secret=${secret}` } });
  const item = (type: string, content: object, extraFields: object[]) => ({ state: 1, data: { type, metadata: { name: 'x', note: '' }, extraFields, content } });
  const login = (totpUri: string) => ({ itemUsername: 'u', password: 'p', urls: [], totpUri });
  const r = read('data.json', buf(JSON.stringify({ encrypted: false, vaults: { v: { name: 'Personal', items: [
    item('login', login(''), [code('2FA', 'AAAA'), code('Backup', 'BBBB')]),
    item('login', login('otpauth://totp/x?secret=MAIN'), [code('2FA', 'AAAA')]),
    item('note', {}, [code('2FA', 'AAAA')]),
  ] } } })), 'protonpass-json');
  assert.deepEqual(r.items.map((i) => [i.kind, i.totp, i.notes]), [
    ['login', 'otpauth://totp/x?secret=AAAA', 'Backup: otpauth://totp/x?secret=BBBB'],
    ['login', 'otpauth://totp/x?secret=MAIN', '2FA: otpauth://totp/x?secret=AAAA'],
    ['note', undefined, '2FA: otpauth://totp/x?secret=AAAA'],
  ]);
});

test('detectFormat: by content, whatever the file is called; unknown files give null', () => {
  assert.equal(detectFormat('whatever.txt', lines('name,url,username,password', 'a,https://a.example,b,c')), 'chrome-csv');
  assert.equal(detectFormat('x', buf('﻿Title,URL,Username,Password,Notes,OTPAuth\n')), 'apple-csv');
  assert.equal(detectFormat('X.CSV', buf('URL,USERNAME,PASSWORD,HTTPREALM,FORMACTIONORIGIN,GUID\n')), 'firefox-csv', 'case-insensitive');
  assert.equal(detectFormat('a.csv', buf('foo,bar,baz\n1,2,3\n')), null);
  assert.equal(detectFormat('a.json', buf('{"hello":1}')), null);
  assert.equal(detectFormat('a.json', buf('{not json')), null);
  assert.equal(detectFormat('a.xml', buf('<html></html>')), null);
  assert.equal(detectFormat('a.zip', zip({ 'readme.txt': 'hi' })), null);
  assert.equal(detectFormat('a.1pux', buf('not a zip')), null);
  assert.throws(() => parseImport('a.csv', buf('foo,bar\n1,2\n')), /does not know this file's format/);
});

test('readZip: stored and deflated entries, folders left out, a damaged archive refused', () => {
  const files = readZip(zip({ 'a.txt': 'hello', 'dir/': '', 'dir/b.txt': 'x'.repeat(5000) }));
  assert.deepEqual([...files.keys()], ['a.txt', 'dir/b.txt']);
  assert.equal(files.get('dir/b.txt')!.toString(), 'x'.repeat(5000));
  assert.equal(readZip(zip({ 'c.txt': 'stored' }, true)).get('c.txt')!.toString(), 'stored');
  assert.throws(() => readZip(buf('PK nothing here')), /not a ZIP/);
  const bad = zip({ 'a.txt': 'hello' });
  bad.writeUInt32LE(0, bad.length - 22 - 46 - 5); // break the central directory's signature
  assert.throws(() => readZip(bad), /damaged/);
  const commentWithFakeEocd = Buffer.concat([Buffer.from('note: '), Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(22)]);
  assert.equal(readZip(zip({ 'export.data': '{}' }, false, commentWithFakeEocd)).get('export.data')!.toString(), '{}');
});

test('readZip refuses archives over 50 MB in total', () => {
  const big = zip({ 'a.bin': Buffer.alloc(30 * 1024 * 1024), 'b.bin': Buffer.alloc(30 * 1024 * 1024) });
  assert.throws(() => readZip(big), /more than 50 MB/);
});

test('URLs: trimmed, deduped, at most 10; notes at most 10,000 characters; titles fall back', () => {
  const urls = Array.from({ length: 14 }, (_, i) => `https://s${i}.example.com`);
  const r = parseImport('x.csv', lines(
    'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp',
    `,,login,,"${'n'.repeat(12_000)}",,," https://a.example.com ,https://a.example.com,${urls.join(',')}",alice,pw,`,
    ',,login,,,,,,bob,pw2,',
    ',,login,,,,,,,pw3,',
  ));
  assert.equal(r.items[0].urls.length, 10);
  assert.equal(r.items[0].urls[0], 'https://a.example.com');
  assert.equal(r.items[0].notes!.length, 10_000);
  assert.equal(r.items[0].title, 'a.example.com');
  assert.equal(r.items[1].title, 'bob');
  assert.equal(r.items[2].title, 'Untitled');
});

test('big files stop at 20,000 items with a warning', () => {
  const rows = ['name,url,username,password'];
  for (let i = 0; i < 20_005; i++) rows.push(`n${i},https://e${i}.example.com,u,p`);
  const r = parseImport('big.csv', lines(...rows));
  assert.equal(r.items.length, 20_000);
  assert.match(r.warnings.join(' '), /only the first 20000 were imported, 5 were not/);
});

test('warnings and errors never carry a value of the file', () => {
  const r = parseImport('x.csv', lines('Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes', 'T,https://e.example,alice,SECRET-PW,,false,true,,'));
  assert.ok(!r.warnings.join(' ').includes('SECRET-PW'));
  const bw = parseImport('x.csv', lines(
    'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp',
    ',,SECRET-PW,Example,,,0,,,,',
    ',,ANOTHER-SECRET,Second,,,0,,,,',
  ));
  assert.equal(bw.skipped, 2);
  assert.ok(!bw.warnings.join(' ').includes('SECRET'));
  assert.deepEqual(bw.warnings, ['2 items left out: other Bitwarden types are not imported.']);
  const bwExplicit = parseImport('other.csv', lines('type,value', 'SECRET-CELL,1'), 'bitwarden-csv');
  assert.ok(!bwExplicit.warnings.join(' ').includes('SECRET'));
  assert.deepEqual(bwExplicit.warnings, ['1 item left out: other Bitwarden types are not imported.']);
  for (const f of ['bitwarden-json', 'enpass-json', 'protonpass-json'] as const) {
    assert.throws(() => parseImport('x.json', buf('{"password": "SECRET-PW"'), f), (e: Error) => !e.message.includes('SECRET') && /not valid JSON/.test(e.message));
  }
});

test('the format can be given instead of detected, and every format has a label and a how-to', () => {
  const r = parseImport('x.txt', lines('name,url,username,password', 'Example,https://example.com/,alice,pw'), 'chrome-csv');
  assert.equal(r.format, 'chrome-csv');
  assert.equal(r.items[0].username, 'alice');
  assert.equal(new Set(FORMATS.map((f) => f.id)).size, 18);
  for (const f of FORMATS) { assert.ok(f.label); assert.match(f.how, /\.$/); }
});

test('CSV: a comma inside an address stays, a comma before a new address splits', () => {
  const urls = (cell: string) => parseImport('1p.csv', Buffer.from(`Title,Url,Username,Password,Archived\nW,"${cell}",jane@example.com,fake-pw,\n`)).items[0].urls;
  assert.deepEqual(urls('https://example.com/a?scope=openid,profile&ids=1,2'), ['https://example.com/a?scope=openid,profile&ids=1,2']);
  assert.deepEqual(urls('https://example.com,example.org/login'), ['https://example.com', 'example.org/login']);
});

test('KeePass XML: the additional websites of an entry come in too', () => {
  // KeePassXC (browser integration) and KeePass2Android keep them as KP2A_URL, KP2A_URL_1, …
  const entry = (fields: Record<string, string>) => `<Entry>${Object.entries(fields).map(([k, v]) => `<String><Key>${k}</Key><Value>${v}</Value></String>`).join('')}</Entry>`;
  const xml = `<KeePassFile><Root><Group><Name>DB</Name>${entry({
    KP2A_URL_1: 'https://login.example.org', KP2A_URL: 'https://example.net', Title: 'Work', Password: 'pw', URL: 'https://example.com', URL_NOTE: 'https://no.example.com',
  })}${entry({ Title: 'App', Password: 'pw', KP2A_URL: 'androidapp://com.example.app' })}</Group></Root></KeePassFile>`;
  const r = read('Database.xml', buf(xml), 'keepass-xml');
  assert.deepEqual(r.items.map((i) => i.urls), [['https://example.com', 'https://login.example.org', 'https://example.net'], ['androidapp://com.example.app']]);
});

test('KeePass XML: NUL and lone surrogate numeric entities stay intact', () => {
  const xml = Buffer.from('<KeePassFile><Root><Group><Name>G</Name><Entry><String><Key>Title</Key><Value>A&#0;&#xD800;&#55296;B</Value></String><String><Key>Password</Key><Value>pw</Value></String></Entry></Group></Root></KeePassFile>');
  assert.equal(parseImport('k.xml', xml, 'keepass-xml').items[0].title, 'A&#0;&#xD800;&#55296;B');
});

test('parseXml: close tags with no open element of that name stay linear', () => {
  // Each `</b>` used to walk every open `<a>` (quadratic: 80 000 of each took over 10 s). The bound is wide: the
  // linear walk takes well under 100 ms here.
  const n = 80000;
  const started = performance.now();
  const root = parseXml('<a>'.repeat(n) + '</b>'.repeat(n));
  assert.ok(performance.now() - started < 2500, `took ${Math.round(performance.now() - started)} ms`);
  assert.equal(root.kids[0]?.name, 'a');
  const nested = parseXml('<r><x><y><z>t</x><w/></r>');
  const r = nested.kids[0]!;
  assert.deepEqual(r.kids.map((c) => c.name), ['x', 'w']);
  assert.equal(r.kids[0]!.kids[0]!.kids[0]!.text, 't');
  const stray = parseXml('<r><x></q>a</x><x>b</x></r>');
  assert.deepEqual(stray.kids[0]!.kids.map((c) => c.text), ['a', 'b']);
});

test('CSV: semicolon-separated exports and Excel sep= lines import cleanly', () => {
  const semi = parseImport('Chrome Passwords.csv', Buffer.from('name;url;username;password\nBank;https://bank.example;alice;pw123\n'));
  assert.equal(semi.format, 'chrome-csv');
  assert.deepEqual(semi.items.map((i) => [i.title, i.username, i.password]), [['Bank', 'alice', 'pw123']]);
  const withDir = parseImport('Export.csv', Buffer.from('sep=;\r\nname;url;username;password\r\nMail;https://mail.example;bob;pw456\r\n'));
  assert.deepEqual(withDir.items.map((i) => [i.title, i.username, i.password]), [['Mail', 'bob', 'pw456']]);
});

test('CSV: leading blank lines before the header or sep= line do not hide the columns (#8094)', () => {
  const chrome = read('Chrome Passwords.csv', Buffer.from('\uFEFF \r\n\r\nname,url,username,password\r\nGitHub,https://github.com,alice,pw1\r\n'), 'chrome-csv');
  assert.deepEqual(chrome.items.map((i) => [i.title, i.username, i.password]), [['GitHub', 'alice', 'pw1']]);
  assert.equal(chrome.skipped, 0);

  const generic = read('passwords.csv', Buffer.from('\n\nWebsite,Username,Password\nhttps://example.com,alice,pw1\n'), 'generic-csv');
  assert.deepEqual(generic.items.map((i) => [i.username, i.password]), [['alice', 'pw1']]);

  const keeper = read('keeper.csv', Buffer.from('\nFolder,Title,Login,Password,Website Address,Notes\nWork,GitHub,alice,pw1,https://github.com,\n'), 'keeper-csv');
  assert.deepEqual(keeper.items.map((i) => [i.title, i.username, i.password, i.folder]), [['GitHub', 'alice', 'pw1', 'Work']]);

  const withSep = read('export.csv', Buffer.from('\uFEFF \r\nsep=;\r\n\r\nname;url;username;password\r\nMail;https://mail.example;bob;pw2\r\n'), 'chrome-csv');
  assert.deepEqual(withSep.items.map((i) => [i.title, i.username, i.password]), [['Mail', 'bob', 'pw2']]);
});
