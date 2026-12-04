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
  preserveWorkingDirectory = false
): string {
  return sanitizeAtDepth(text, 0, preserveWorkingDirectory);
}

function sanitizeAtDepth(
  text: string,
  depth: number,
  preserveWorkingDirectory = false
): string {
  if (depth > MAX_DEPTH) return '[REDACTED]';
  const redactDocument = (value: string) =>
    redactJson(value, depth, sanitizeAtDepth, preserveWorkingDirectory);
  const document = redactDocument(text);
  if (document !== undefined) return document;

  const marker = text.indexOf(OUTPUT_MARKER);
  if (marker !== -1) {
    const boundary = marker + OUTPUT_MARKER.length;
    const output = redactDocument(text.slice(boundary));
    if (output !== undefined)
      return redactLines(text.slice(0, boundary)) + output;
  }
  return redactLines(text);

  function redactLines(value: string): string {
    return redactJsonFragments(value, redactDocument, redactHeaders);
  }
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
