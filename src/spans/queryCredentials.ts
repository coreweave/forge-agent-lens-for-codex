// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.

// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

const REDACTED = '[REDACTED]';
const SECRET_QUERY_FIELD =
  /^(jwt|token|access_token|refresh_token|id_token|client_secret|api[_-]?key|signature|sig|x-amz-signature|x-amz-security-token|x-goog-signature)$/i;
const MAX_QUERY_ENCODING_DEPTH = 3;
const TEXT_BOUNDARY = '[\\s"\'<>\\x60\\\\]';
const QUERY_LAYERS = Array.from(
  {length: MAX_QUERY_ENCODING_DEPTH + 1},
  (_, depth) => queryLayer(depth)
);

export function redactQueryCredentials(text: string): string {
  for (const layer of QUERY_LAYERS) {
    text = redactLayer(text, layer);
  }

  return text;
}

function redactLayer(
  text: string,
  layer: ReturnType<typeof queryLayer>
): string {
  const pieces: string[] = [];
  let copiedUntil = 0;
  let keyStart: number | undefined;
  let valueStart: number | undefined;
  let wrapperDepth = 0;

  for (const token of text.matchAll(layer.tokens)) {
    const {groups, index} = token;
    const end = index + token[0].length;
    if (groups?.wrapper || groups?.paren) {
      if (token[0] === '(') {
        if (
          wrapperDepth > 0 ||
          (groups.wrapper && keyStart === undefined && valueStart === undefined)
        )
          wrapperDepth++;
      } else if (wrapperDepth > 0) {
        wrapperDepth--;
        if (wrapperDepth === 0) {
          redactValue(index);
          keyStart = undefined;
        }
      }
      continue;
    }
    if (groups?.equals) {
      if (keyStart !== undefined && keyStart < index) {
        const key = text.slice(keyStart, index);
        if (SECRET_QUERY_FIELD.test(decodeQueryKey(key, layer.depth)))
          valueStart = end;
      }
      keyStart = undefined;
      continue;
    }
    if (groups?.question) {
      if (valueStart === undefined && keyStart === undefined) keyStart = end;
      continue;
    }

    redactValue(index);
    keyStart = groups?.ampersand ? end : undefined;
    if (!groups?.ampersand && !groups?.fragment) wrapperDepth = 0;
  }

  redactValue(text.length);
  if (!pieces.length) return text;

  pieces.push(text.slice(copiedUntil));
  return pieces.join('');

  function redactValue(end: number): void {
    if (valueStart === undefined) return;

    pieces.push(text.slice(copiedUntil, valueStart), layer.replacement);
    copiedUntil = end;
    valueStart = undefined;
  }
}

function queryLayer(depth: number) {
  const prefix = `%${'25'.repeat(Math.max(0, depth - 1))}`;
  const question = depth === 0 ? '\\?(?:amp;)?' : `${prefix}3f`;
  const ampersand = depth === 0 ? '&(?:amp;)?' : `${prefix}26`;
  const equals = depth === 0 ? '=' : `${prefix}3d`;
  const fragment = depth === 0 ? '#' : `#|${prefix}23`;
  const textEnd =
    depth === 0
      ? TEXT_BOUNDARY
      : `${TEXT_BOUNDARY}|&|${prefix}(?:22|27|20|3c|3e)`;
  const schemeSeparator = depth === 0 ? '://' : `${prefix}3a(?:${prefix}2f){2}`;
  const wrapper = `\\((?=https?${schemeSeparator})`;

  return {
    depth,
    tokens: new RegExp(
      [
        `(?<question>${question})`,
        `(?<ampersand>${ampersand})`,
        `(?<equals>${equals})`,
        `(?<fragment>${fragment})`,
        `(?<wrapper>${wrapper})`,
        '(?<paren>[()])',
        textEnd,
      ].join('|'),
      'gi'
    ),
    replacement: encodeMarker(depth),
  };
}

function decodeQueryKey(key: string, outerDepth: number): string {
  const maxDecodes =
    outerDepth === MAX_QUERY_ENCODING_DEPTH
      ? MAX_QUERY_ENCODING_DEPTH + 1
      : MAX_QUERY_ENCODING_DEPTH;
  let decoded = key;

  for (let depth = 0; depth < maxDecodes; depth++) {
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
