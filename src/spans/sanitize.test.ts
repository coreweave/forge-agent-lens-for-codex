// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.

// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import fc from 'fast-check';
import {expect, it} from 'vitest';

import {sanitizeText} from './sanitize.js';

const PRIVATE = 'sensitive-test-value';
const QUERY_FIELDS = [
  'jwt',
  'TOKEN',
  'access_token',
  'refresh_token',
  'id_token',
  'client_secret',
  'api_key',
  'signature',
  'sig',
  'X-Amz-Signature',
  'X-Amz-Security-Token',
  'X-Goog-Signature',
  '%6Awt',
] as const;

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
  for (const field of QUERY_FIELDS) {
    const input = `https://unrelated.example/proof.png?width=100&${field}=${PRIVATE}%26suffix&theme=night#preview`;
    const expected = `https://unrelated.example/proof.png?width=100&${field}=[REDACTED]&theme=night#preview`;
    expect(sanitizeText(input)).toBe(expected);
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

it('redacts nested queries and complete parenthesized values at supported depths', () => {
  const prefix = 'https://outer.test/?next=https://inner.test/?';
  const query = `%69d_token=${PRIVATE}(part)tail&client_secret=${PRIVATE})tail&client_id=keep#preview`;
  const expected =
    '%69d_token=[REDACTED]&client_secret=[REDACTED]&client_id=keep#preview';

  for (let depth = 0; depth <= 3; depth++) {
    const input = `retry ${encodeLayers(prefix + query, depth)} failed`;
    expect(sanitizeText(input)).toBe(
      `retry ${encodeLayers(prefix + expected, depth)} failed`
    );
  }

  for (const [depth, key] of [
    [0, '%252574oken'],
    [1, '%2574oken'],
  ] as const) {
    const nested = `https://inner.test/?${key}=${PRIVATE}&%63lient_id=keep#preview`;
    const clean = nested.replace(PRIVATE, '[REDACTED]');
    expect(sanitizeText(encodeLayers(nested, depth))).toBe(
      encodeLayers(clean, depth)
    );
  }

  const wrapped = `(https://inner.test/?token=${PRIVATE}(part)), retrying`;
  expect(sanitizeText(wrapped)).toBe(
    '(https://inner.test/?token=[REDACTED]), retrying'
  );
  const tooDeep = encodeLayers(`https://inner.test/?token=${PRIVATE}`, 4);
  expect(sanitizeText(tooDeep)).toBe(tooDeep);
  for (const depth of [2, 3]) {
    const tooDeepKey = encodeLayers(
      `https://inner.test/?%2569d_token=${PRIVATE}`,
      depth
    );
    expect(sanitizeText(tooDeepKey)).toBe(tooDeepKey);
  }
});

it('preserves link boundaries and ordinary keys when redacting query credentials', () => {
  const cases = [
    [
      '[one](https://example.test/?token=one)[two](https://example.test/?token=two)',
      '[one](https://example.test/?token=[REDACTED])[two](https://example.test/?token=[REDACTED])',
    ],
    [
      'https://example.test/api(v2?token=sample)',
      'https://example.test/api(v2?token=[REDACTED]',
    ],
    [
      'https://example.test/?filter?token=public-label&client_id=keep',
      'https://example.test/?filter?token=public-label&client_id=keep',
    ],
    [
      'https://example.test/??token=public-label&token=sample',
      'https://example.test/??token=public-label&token=[REDACTED]',
    ],
  ] as const;

  for (const [input, expected] of cases) {
    for (let depth = 0; depth <= 3; depth++) {
      expect(sanitizeText(encodeLayers(input, depth))).toBe(
        encodeLayers(expected, depth)
      );
    }
  }

  const mixed =
    'https%3A%2F%2Fone.test%2F%3Ftoken%3Dsample(%20https://two.test/?token=other)';
  const expected =
    'https%3A%2F%2Fone.test%2F%3Ftoken%3D%5BREDACTED%5D%20https://two.test/?token=[REDACTED]';
  expect(sanitizeText(mixed)).toBe(expected);
  expect(sanitizeText(expected)).toBe(expected);
});

it('bounds CPU time for long runs of malformed query starts', () => {
  const malformed = '?'.repeat(65_536) + PRIVATE;
  const encoded = encodeLayers(malformed, 3);
  const start = process.cpuUsage();
  const rawResult = sanitizeText(malformed);
  const encodedResult = sanitizeText(encoded);
  const elapsed = process.cpuUsage(start);

  expect(elapsed.user + elapsed.system).toBeLessThan(1_000_000);
  expect(rawResult).toBe(malformed);
  expect(encodedResult).toBe(encoded);
});

it('preserves neighboring query data and is idempotent across URL encodings', () => {
  const value = fc.string({
    unit: fc.constantFrom('a', 'Z', '7', '(', ')', '?', '='),
    minLength: 1,
    maxLength: 24,
  });
  fc.assert(
    fc.property(
      fc.constantFrom(...QUERY_FIELDS),
      value,
      value,
      (field, secret, clientId) => {
        const prefix = `https://example.test/?client_id=${clientId}&${field}=`;
        const suffix = '&state=ready#preview';
        for (let depth = 0; depth <= 3; depth++) {
          const input = `fetch("${encodeLayers(prefix + secret + suffix, depth)}") failed`;
          const expected = `fetch("${encodeLayers(prefix + '[REDACTED]' + suffix, depth)}") failed`;
          const sanitized = sanitizeText(input);
          expect(sanitized).toBe(expected);
          expect(sanitizeText(sanitized)).toBe(expected);
        }
      }
    )
  );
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
    '\uFEFF{\n  "n": 98765432101234567890, "id": "42e3", "token_type": "normal",\n  "api_key":\n    "one", "api_key":"two"\n}';
  expect(sanitizeText(input)).toBe(
    input.replace('"one"', '"[REDACTED]"').replace('"two"', '"[REDACTED]"')
  );
});

it('masks quoted credentials in fenced tool output and preserves neighboring text', () => {
  const input = `Script completed
Output:
Authorization: Bearer ${PRIVATE}
\`\`\`json
{
  "access_token": "${PRIVATE}", "message": "request failed\\nAuthor\\u0069zation: Bearer ${PRIVATE}\\nretrying", "n": 1.00e+03,
  "status": "retry",
  "api\\u005fkey"
    :
    "${PRIVATE}\\"suffix"
}
\`\`\`
request failed: https://example.test/a//b?jwt=${PRIVATE}&retry=1 {"api_key":"${PRIVATE}","status":"retry"}
fetch failed: ftp://example.test/a {"api_key":"${PRIVATE}"}
read failed: file:///tmp/input {"api_key":"${PRIVATE}"}`;

  expect
    .soft(sanitizeText(input))
    .toBe(
      input
        .replace(`Bearer ${PRIVATE}`, '[REDACTED]')
        .replace(
          `Author\\u0069zation: Bearer ${PRIVATE}`,
          'Author\\u0069zation: [REDACTED]'
        )
        .replace(`"${PRIVATE}\\"suffix"`, '"[REDACTED]"')
        .replace(`"${PRIVATE}"`, '"[REDACTED]"')
        .replace(`jwt=${PRIVATE}`, 'jwt=[REDACTED]')
        .replaceAll(`"api_key":"${PRIVATE}"`, '"api_key":"[REDACTED]"')
    );

  expect
    .soft(
      sanitizeText(
        String.raw`Cookie: metadata={"api_key":"fake\q"}; session=artificial-cookie`
      )
    )
    .toBe('Cookie: [REDACTED]');
  expect
    .soft(
      sanitizeText(
        String.raw`fragment {"message":"https://example.test/a\u0026?token=artificial-token\nAuthorization: Bearer dummy\nretrying"}`
      )
    )
    .toBe(
      String.raw`fragment {"message":"https://example.test/a\u0026?token=[REDACTED]\nAuthorization: [REDACTED]\nretrying"}`
    );
  const emptyHeader = String.raw`fragment {"message":"Authorization:\rretrying","n":1.00e+03}`;
  expect(sanitizeText(emptyHeader)).toBe(emptyHeader);
});

it('masks complete and truncated quoted credentials in incomplete JSON', () => {
  const input = `\uFEFF{\n  "status": "retry", "api_key": "${PRIVATE}\\q",\n  "offset": -0, "access_token":\n    "${PRIVATE}`;

  expect
    .soft(sanitizeText(input))
    .toBe(
      '\uFEFF{\n  "status": "retry", "api_key": "[REDACTED]",\n  "offset": -0, "access_token":\n    "[REDACTED]"'
    );

  const fenced = `\`\`\`json\r\n{\r\n  "api_key": "${PRIVATE}\\\r\n\`\`\``;
  expect(sanitizeText(fenced)).toBe(
    '\`\`\`json\r\n{\r\n  "api_key": "[REDACTED]"\r\n\`\`\`'
  );
});

function encodeLayers(value: string, depth: number): string {
  for (let layer = 0; layer < depth; layer++) {
    value = encodeURIComponent(value);
  }

  return value;
}
