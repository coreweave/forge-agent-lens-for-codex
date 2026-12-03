// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.

// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import {expect, it} from 'vitest';

import {sanitizeText} from './sanitize.js';

const PRIVATE = 'sensitive-test-value';

it('redacts headers and cookie jars while retaining operational content', () => {
  const result = JSON.parse(
    sanitizeText(
      JSON.stringify({
        headers: {
          Authorization: PRIVATE,
          Cookie: PRIVATE,
          'Set-Cookie': PRIVATE,
          Accept: 'application/json',
        },
        cookies: [{name: 'session', value: PRIVATE}],
        nested: JSON.stringify({
          name: 'session',
          value: PRIVATE,
          domain: 'example.test',
          path: '/',
        }),
        requestHeaders: [{name: 'Authorization', value: PRIVATE}],
        result: {exit_code: 2, output: 'unknown option'},
        text: `curl -H 'Cookie: session=${PRIVATE}'\nrequest failed`,
        wrapped: `Script completed\nWall time: 0.1s\nOutput:\n\n${JSON.stringify({status: 'fulfilled', value: {exit_code: 0, output: JSON.stringify({cookies: [{name: 'session', value: PRIVATE}]})}})}`,
      })
    )
  );
  expect(JSON.stringify(result)).not.toContain(PRIVATE);
  expect(result).toMatchObject({
    headers: {Accept: 'application/json'},
    cookies: [{name: 'session', value: '[REDACTED]'}],
    result: {exit_code: 2, output: 'unknown option'},
  });
  expect(sanitizeText(`Authorization: Bearer ${PRIVATE}\nuseful output`)).toBe(
    'Authorization: [REDACTED]\nuseful output'
  );
  expect(
    JSON.parse(sanitizeText(JSON.stringify({output: `Cookie: ${PRIVATE}`})))
  ).toEqual({output: 'Cookie: [REDACTED]'});
});

it('redacts signed query credentials across URLs and encoding without losing diagnostics', () => {
  const fields = [
    'jwt',
    'TOKEN',
    'access_token',
    'refresh_token',
    'api_key',
    'signature',
    'sig',
    'X-Amz-Signature',
    'X-Amz-Security-Token',
    'X-Goog-Signature',
    '%6Awt',
  ];

  for (const field of fields) {
    const input = `https://unrelated.example/proof.png?width=100&${field}=${PRIVATE}%26suffix&theme=night#preview`;
    const expected = `https://unrelated.example/proof.png?width=100&${field}=[REDACTED]&theme=night#preview`;
    expect(sanitizeText(input)).toBe(expected);
    expect(sanitizeText(sanitizeText(input))).toBe(expected);
  }

  const input = `https://image.example/proof.png?jwt=${PRIVATE}&width=100`;
  let encoded = input;
  let expected = input.replace(PRIVATE, '[REDACTED]');

  for (let depth = 0; depth < 4; depth++) {
    expect(sanitizeText(`fetch("${encoded}") failed`)).toBe(
      `fetch("${expected}") failed`
    );
    encoded = encodeURIComponent(encoded);
    expected = encodeURIComponent(expected);
  }

  expect(
    sanitizeText(
      `https://example.test/?next=${encodeURIComponent(input)}&status=400`
    )
  ).toBe(
    `https://example.test/?next=${encodeURIComponent(input.replace(PRIVATE, '[REDACTED]'))}&status=400`
  );
  expect(
    sanitizeText(
      `https://example.test/?width=100&amp;jwt=${PRIVATE}&amp;theme=night`
    )
  ).toBe('https://example.test/?width=100&amp;jwt=[REDACTED]&amp;theme=night');
  expect(
    sanitizeText(
      'query token names; /path?token_count=12&key=value&jwt%=ordinary'
    )
  ).toBe('query token names; /path?token_count=12&key=value&jwt%=ordinary');
});

it('redacts query credentials in structured and wrapped tool output while retaining failure evidence', () => {
  const url = `https://image.example/proof.png?jwt=${PRIVATE}&width=100`;
  const document = {
    exit_code: 1,
    output: `upload failed: ${url}`,
    nested: JSON.stringify({url}),
  };
  const wrapped = `Script completed\nOutput:\n${JSON.stringify(document)}`;
  const result = sanitizeText(wrapped);
  expect(result).not.toContain(PRIVATE);
  expect(JSON.parse(result.split('\nOutput:\n')[1]!)).toEqual({
    exit_code: 1,
    output:
      'upload failed: https://image.example/proof.png?jwt=[REDACTED]&width=100',
    nested: JSON.stringify({
      url: 'https://image.example/proof.png?jwt=[REDACTED]&width=100',
    }),
  });
});

it('preserves numeric-looking text while redacting encoded credentials', () => {
  const content = JSON.stringify({
    ids: ['42e3', '1.00', '-0', '98765432101234567890'],
    nested: JSON.stringify({authorization: PRIVATE}),
  });

  expect(JSON.parse(sanitizeText(content))).toEqual({
    ids: ['42e3', '1.00', '-0', '98765432101234567890'],
    nested: JSON.stringify({authorization: '[REDACTED]'}),
  });
});

it('preserves neighboring JSON lexemes when masking repeated credential fields', () => {
  const input =
    '{ "n": 98765432101234567890, "id": "42e3", "token_type": "normal", "api_key":"one", "api_key":"two" }';
  expect(sanitizeText(input)).toBe(
    input.replace('"one"', '"[REDACTED]"').replace('"two"', '"[REDACTED]"')
  );
});
