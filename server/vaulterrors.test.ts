import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limited, offline, readableConnectorError, readableVaultError } from './vaulterrors.ts';

test('1Password errors read as what to do; a rate limit names the time reads come back', () => {
  const until = new Date(2026, 11, 4, 14, 35).getTime();
  const r = readableVaultError('1Password: Too many requests', { vault: 'Linedesk · geschützt', until });
  assert.equal(r.limited, true);
  assert.equal(r.retry, false);
  assert.match(r.text, /^1Password limits reads of “Linedesk · geschützt” right now; try again after 14:35\./);
  assert.ok(limited('rate limit exceeded') && limited(new Error('HTTP 429')) && !limited('A JavaScript exception occurred'));
  assert.match(readableVaultError('A JavaScript exception occurred').text, /1Password reader stopped/);
  assert.equal(readableVaultError('A JavaScript exception occurred').retry, true);
  const net = readableVaultError('1Password: authentication error: request library compatibility issue, check that the your environment uses compatible versions: reqwest library: error sending request');
  assert.match(net.text, /could not be reached \(network\)/);
  assert.match(readableVaultError('1Password: item is not in an active state').text, /archived or deleted/);
  assert.equal(readableVaultError('1Password: invalid service account token', { vault: 'X' }).retry, false);
  assert.match(readableVaultError('something new').text, /^something new$/);
  assert.equal(readableConnectorError('invalid_grant: token expired').retry, false);
  assert.match(readableConnectorError('The Internet connection appears to be offline.').text, /network/);
  // The phone's own refusal names the consent page: it stays as it is, not "sign in again".
  const more = readableConnectorError('Microsoft gave more than read access: ... (account.live.com/consent/Manage) and add it again.');
  assert.match(more.text, /^Microsoft gave more than read access/);
  assert.equal(more.retry, false);
});

test('offline: the SDK\'s wrapped network errors (also inside "authentication error"), never a token or rate-limit error', () => {
  const sdk = '1Password: authentication error: request library compatibility issue, check that the your environment uses compatible versions: reqwest library: error sending request';
  assert.ok(offline(sdk));
  assert.ok(offline(new Error('1Password: Unexpected error when retrieving response contents')));
  assert.match(readableVaultError(sdk).text, /could not be reached \(network\)/);
  assert.ok(!offline('1Password: authentication error: invalid service account token'));
  assert.ok(!offline('Too many requests'));
});

test('long vault and connector errors keep whole characters at their limits', () => {
  const fallback = `${'e'.repeat(299)}\u{1F600}tail`;
  assert.equal(readableVaultError(fallback).text, 'e'.repeat(299));

  const rate = 'Too many requests ';
  const rateHead = rate + 'r'.repeat(159 - rate.length);
  const limitedErr = readableVaultError(`${rateHead}\u{1F600}tail`);
  assert.ok(limitedErr.text.includes(`(${rateHead})`), limitedErr.text);
  assert.ok(limitedErr.text.isWellFormed());

  const consent = 'more than read access ';
  const consentHead = consent + 'c'.repeat(399 - consent.length);
  const connector = readableConnectorError(`${consentHead}\u{1F600}tail`);
  assert.equal(connector.text, consentHead);
  assert.ok(connector.text.isWellFormed());

  const connectorFallback = readableConnectorError(`${'x'.repeat(299)}\u{1F600}tail`);
  assert.equal(connectorFallback.text, 'x'.repeat(299));
});
