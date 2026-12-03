// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.

// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

const REDACTED = '[REDACTED]';
const SECRET_QUERY_FIELD =
  /^(jwt|token|access_token|refresh_token|api[_-]?key|signature|sig|x-amz-signature|x-amz-security-token|x-goog-signature)$/i;
const MAX_QUERY_ENCODING_DEPTH = 3;
const QUERY_PARAMETERS = Array.from(
  {length: MAX_QUERY_ENCODING_DEPTH + 1},
  (_, depth) => ({
    pattern: queryParameterPattern(depth),
    replacement: encodeMarker(depth),
  })
);

export function redactQueryCredentials(text: string): string {
  let redacted = text;

  for (const {pattern, replacement} of QUERY_PARAMETERS) {
    redacted = redacted.replace(
      pattern,
      (parameter: string, delimiter: string, key: string, equals: string) => {
        const decodedKey = decodeQueryKey(key);
        if (!SECRET_QUERY_FIELD.test(decodedKey)) return parameter;

        return delimiter + key + equals + replacement;
      }
    );
  }

  return redacted;
}

function queryParameterPattern(depth: number): RegExp {
  if (depth === 0)
    return /([?&](?:amp;)?)([^=&#\s"'<>`\\]+)(=)([^&#\s"'<>`\\)]*)/gi;

  const prefix = `%${'25'.repeat(depth - 1)}`;
  const delimiter = `${prefix}(?:3f|26)`;
  const equals = `${prefix}3d`;
  const boundary = `${prefix}(?:26|23|22|27|20|3c|3e)|[&#\\s"'<>\x60\\\\)]`;
  const key = `(?:(?!${equals}|${boundary}).)+`;
  const value = `(?:(?!${boundary}).)*`;

  return new RegExp(`(${delimiter})(${key})(${equals})(${value})`, 'gi');
}

function decodeQueryKey(key: string): string {
  let decoded = key;

  for (let depth = 0; depth < MAX_QUERY_ENCODING_DEPTH; depth++) {
    if (!decoded.includes('%')) return decoded;

    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return decoded;
    }
  }

  return decoded;
}

function encodeMarker(depth: number): string {
  let marker = REDACTED;

  for (let level = 0; level < depth; level++) {
    marker = encodeURIComponent(marker);
  }

  return marker;
}
