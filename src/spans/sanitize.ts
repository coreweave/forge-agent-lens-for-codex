// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.

// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import {MAX_DEPTH, redactJson, redactJsonFragments} from './structured.js';

const OUTPUT_MARKER = '\nOutput:\n';
const HEADER_VALUE =
  /(\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*)[^\r\n]+/gi;
const HEADER_LINE = /[^\r\n]+/g;
const JSON_ESCAPE = /\\(?:u[0-9a-f]{4}|.)/gi;
const REDACTED = '[REDACTED]';

/** Redact captured documents, script output envelopes, and plain header lines. */
export function sanitizeText(
  text: string,
  preserveWorkingDirectory = false,
  apiKey = '',
  fitExpandedDocument?: (original: string, document: string) => string
): string {
  const multilineKey = apiKey.includes('\n');
  let maskedKey = false;
  const literal = {key: apiKey, redact: redactLiteral};

  return sanitizeAtDepth(text, 0, preserveWorkingDirectory);

  function redactLiteral(value: string, before?: number): string {
    const clean = maskConfiguredKey(value, apiKey, before);
    maskedKey ||= clean !== value;
    return clean;
  }

  function sanitizeAtDepth(
    value: string,
    depth: number,
    preserveDirectory = false
  ): string {
    if (depth > MAX_DEPTH) return REDACTED;
    const redactDocument = (source: string) =>
      redactJson(source, depth, sanitizeAtDepth, preserveDirectory, literal);
    const document = redactDocument(value);
    if (document !== undefined) {
      if (depth === 0 && maskedKey && fitExpandedDocument)
        return fitExpandedDocument(value, document);
      return document;
    }

    const marker = value.indexOf(OUTPUT_MARKER);
    if (marker !== -1) {
      const boundary = marker + OUTPUT_MARKER.length;
      const output = redactDocument(value.slice(boundary));
      if (output !== undefined) {
        const prefix = redactLines(value.slice(0, boundary));
        const capture = prefix + output;
        return multilineKey ? redactLiteral(capture, prefix.length) : capture;
      }
    }

    const capture = redactLines(value);
    return multilineKey ? redactLiteral(capture) : capture;

    function redactLines(source: string): string {
      return redactJsonFragments(
        source,
        redactDocument,
        redactHeaders,
        multilineKey ? undefined : redactLiteral
      );
    }
  }
}

/** Mask configured-key matches whose starts precede `before`. */
export function maskConfiguredKey(
  text: string,
  apiKey: string,
  before = text.length
): string {
  if (!apiKey) return text;
  if (before === text.length) return text.replaceAll(apiKey, REDACTED);

  const searchEnd = before + apiKey.length - 1;
  return (
    text.slice(0, searchEnd).replaceAll(apiKey, REDACTED) +
    text.slice(searchEnd)
  );
}

function redactHeaders(text: string, decoded?: string): string {
  if (decoded === undefined) return text.replace(HEADER_VALUE, `$1${REDACTED}`);

  const pieces: string[] = [];
  const escapes = text.matchAll(JSON_ESCAPE);
  let escape = escapes.next();
  let rawOverhead = '"'.length;
  let offset = 0;

  for (const line of decoded.matchAll(HEADER_LINE)) {
    for (const header of line[0].matchAll(HEADER_VALUE)) {
      const start = rawOffset(line.index + header.index + header[1]!.length);
      const end = rawOffset(line.index + header.index + header[0].length);
      pieces.push(text.slice(offset, start), REDACTED);
      offset = end;
    }
  }
  if (!pieces.length) return text;

  pieces.push(text.slice(offset));
  return pieces.join('');

  function rawOffset(index: number): number {
    while (!escape.done && escape.value.index < index + rawOverhead) {
      rawOverhead += escape.value[0].length - 1;
      escape = escapes.next();
    }

    return index + rawOverhead;
  }
}
