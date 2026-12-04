// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.

// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import {
  createScanner,
  parseTree,
  ScanError,
  SyntaxKind,
  type Node,
  type ParseError,
} from 'jsonc-parser';

import {redactQueryCredentials} from './queryCredentials.js';

export const MAX_DEPTH = 32;
const SECRET_FIELD =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token)$/i;
const REDACTED_JSON = '"[REDACTED]"';
const BOM = '\uFEFF';
const URL_TAIL = /(?<=(?<![a-z\d+.-])[a-z][a-z\d+.-]*):\/\/[^\s"]*/iy;

/** Replace sensitive value ranges without reserializing adjacent JSON literals. */
export function redactJson(
  text: string,
  depth: number,
  redactText: (value: string, depth: number) => string,
  preserveWorkingDirectory: boolean,
  literal: {key: string; redact: (text: string) => string}
): string | undefined {
  if (!/^[{["]/.test(text.trimStart())) return undefined;
  // Replace `BOM` during parsing so node offsets still index `text`.
  const source = text.startsWith(BOM) ? ' ' + text.slice(BOM.length) : text;
  const errors: ParseError[] = [];
  let root: Node | undefined;
  try {
    root = parseTree(source, errors, {disallowComments: true});
  } catch (error) {
    if (error instanceof RangeError) return REDACTED_JSON;
    throw error;
  }
  if (!root || errors.length) return undefined;
  if (text === literal.key) return JSON.stringify(literal.redact(text));

  const pieces: string[] = [];
  let offset = 0;
  visit(root, depth, false);
  pieces.push(text.slice(offset));
  return pieces.join('');

  function replace(node: Node, replacement: string): void {
    pieces.push(text.slice(offset, node.offset), replacement);
    offset = node.offset + node.length;
  }

  function replaceString(node: Node, clean: string): void {
    if (clean !== node.value) replace(node, JSON.stringify(clean));
  }

  function visit(node: Node, level: number, cookieEntry: boolean): void {
    if (level > MAX_DEPTH) {
      replace(node, REDACTED_JSON);
      return;
    }
    if (
      node.length === literal.key.length &&
      text.startsWith(literal.key, node.offset)
    ) {
      replace(node, JSON.stringify(literal.redact(literal.key)));
      return;
    }
    if (node.type === 'string' && typeof node.value === 'string') {
      const value = node.value;
      const clean =
        literal.key && value === literal.key
          ? literal.redact(value)
          : redactText(value, level + 1);
      replaceString(node, clean);
      return;
    }
    if (node.type === 'array') {
      for (const item of node.children ?? [])
        visit(item, level + 1, cookieEntry);
      return;
    }
    if (node.type !== 'object') {
      const raw = text.slice(node.offset, node.offset + node.length);
      if (literal.redact(raw) !== raw) replace(node, REDACTED_JSON);
      return;
    }
    const properties = node.children ?? [];
    const keys = new Set(
      properties.map(property =>
        String(property.children![0]!.value).toLowerCase()
      )
    );
    const secretName = properties.some(property => {
      const [key, value] = property.children!;
      return (
        String(key!.value).toLowerCase() === 'name' &&
        typeof value!.value === 'string' &&
        SECRET_FIELD.test(value!.value)
      );
    });
    const cookie =
      keys.has('name') &&
      (keys.has('httponly') ||
        keys.has('samesite') ||
        (keys.has('domain') && keys.has('path')));
    for (const property of properties) {
      const [key, value] = property.children!;
      const keyText = String(key!.value);
      const name = keyText.toLowerCase();
      replaceString(key!, literal.redact(keyText));
      if (
        SECRET_FIELD.test(name) ||
        (name === 'value' && (cookieEntry || cookie || secretName))
      ) {
        replace(value!, REDACTED_JSON);
        continue;
      }
      if (
        preserveWorkingDirectory &&
        node === root &&
        key!.value === 'working_directory' &&
        value!.type === 'string'
      ) {
        replaceString(value!, literal.redact(String(value!.value)));
        continue;
      }

      visit(value!, level + 1, name === 'cookies');
    }
  }
}

/** Mask quoted fields in failed JSON while preserving surrounding literals. */
export function redactJsonFragments(
  text: string,
  redactDocument: (line: string) => string | undefined,
  redactHeaders: (text: string, decoded?: string) => string,
  maskLiteral: (text: string) => string = value => value
): string {
  let field: string | undefined;
  let expectsValue = false;
  return text.split('\n').map(redactLine).join('\n');

  function redactLine(line: string): string {
    if (field === undefined && !line.includes('"'))
      return (
        redactDocument(line) ??
        maskLiteral(redactQueryCredentials(redactHeaders(line)))
      );

    const source = line.endsWith('\r') ? line.slice(0, -1) : line;
    const scanner = createScanner(source, true);
    const pieces: string[] = [];
    let offset = 0;
    let continuedSecret = false;
    let token = scanner.scan();
    const firstTokenOffset = scanner.getTokenOffset();

    for (; token !== SyntaxKind.EOF; token = scanner.scan()) {
      const start = scanner.getTokenOffset();
      if (token === SyntaxKind.ColonToken) {
        // Skip URL slashes before `scanner` treats them as comment trivia.
        URL_TAIL.lastIndex = start;
        if (URL_TAIL.test(source)) scanner.setPosition(URL_TAIL.lastIndex);

        if (!expectsValue && field !== undefined) {
          expectsValue = true;
          continue;
        }
      }

      const quoted = token === SyntaxKind.StringLiteral;
      const error = scanner.getTokenError();
      if (quoted && expectsValue && field !== undefined) {
        const end = scanner.getPosition();
        const secret = SECRET_FIELD.test(field);
        if (secret || error === ScanError.None) {
          continuedSecret ||= secret && start === firstTokenOffset;
          if (start >= offset) {
            // Include the opening quote to detect a header spanning the fragment.
            const prefix = redactHeaders(line.slice(offset, start + 1));
            if (prefix.endsWith('"')) {
              const raw = line.slice(start, end);
              pieces.push(
                prefix.slice(0, -1),
                secret
                  ? REDACTED_JSON
                  : redactHeaders(raw, scanner.getTokenValue())
              );
            } else {
              pieces.push(prefix);
              const carriageReturn = line.indexOf('\r', start);
              offset = carriageReturn === -1 ? line.length : carriageReturn;
            }
          }
          offset = Math.max(offset, end);
        }
        field = undefined;
      } else {
        field =
          quoted && error === ScanError.None
            ? scanner.getTokenValue()
            : undefined;
      }
      expectsValue = false;
    }

    if (!continuedSecret) {
      const document = redactDocument(line);
      if (document !== undefined) return document;
    }

    pieces.push(redactHeaders(line.slice(offset)));
    return maskLiteral(redactQueryCredentials(pieces.join('')));
  }
}
