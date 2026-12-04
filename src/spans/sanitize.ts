// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.

// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import {redactQueryCredentials} from './queryCredentials.js';
import {MAX_DEPTH, redactJson} from './structured.js';

const OUTPUT_MARKER = '\nOutput:\n';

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
    return value
      .split('\n')
      .map(line => redactDocument(line) ?? redactPlainText(line))
      .join('\n');
  }
}

function redactPlainText(text: string): string {
  const headers = text.replace(
    /\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key)(\s*:\s*)[^\r\n]+/gi,
    '$1$2[REDACTED]'
  );
  return redactQueryCredentials(headers);
}
