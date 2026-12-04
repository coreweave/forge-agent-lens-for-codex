// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.

// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import {parseTree, type Node, type ParseError} from 'jsonc-parser';

export const MAX_DEPTH = 32;
const SECRET_FIELD =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token)$/i;
const REDACTED_JSON = '"[REDACTED]"';

/** Replace sensitive value ranges without reserializing adjacent JSON literals. */
export function redactJson(
  text: string,
  depth: number,
  redactText: (value: string, depth: number) => string,
  preserveWorkingDirectory: boolean
): string | undefined {
  if (!/^[{["]/.test(text.trimStart())) return undefined;
  const errors: ParseError[] = [];
  let root: Node | undefined;
  try {
    root = parseTree(text, errors, {disallowComments: true});
  } catch (error) {
    if (error instanceof RangeError) return REDACTED_JSON;
    throw error;
  }
  if (!root || errors.length) return undefined;

  const pieces: string[] = [];
  let offset = 0;
  visit(root, depth, false);
  pieces.push(text.slice(offset));
  return pieces.join('');

  function replace(node: Node, replacement: string): void {
    pieces.push(text.slice(offset, node.offset), replacement);
    offset = node.offset + node.length;
  }

  function visit(node: Node, level: number, cookieEntry: boolean): void {
    if (level > MAX_DEPTH) {
      replace(node, REDACTED_JSON);
      return;
    }
    if (node.type === 'string' && typeof node.value === 'string') {
      const clean = redactText(node.value, level + 1);
      if (clean !== node.value) replace(node, JSON.stringify(clean));
      return;
    }
    if (node.type === 'array') {
      for (const item of node.children ?? [])
        visit(item, level + 1, cookieEntry);
      return;
    }
    if (node.type !== 'object') return;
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
      const name = String(key!.value).toLowerCase();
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
      )
        continue;

      visit(value!, level + 1, name === 'cookies');
    }
  }
}
