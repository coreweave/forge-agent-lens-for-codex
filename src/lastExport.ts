// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.
// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

/**
 * The outcome of the most recent trace export, kept in one small file so
 * `status` can show it. A failed export from the Stop hook otherwise reaches
 * only the log.
 */
import {randomUUID} from 'node:crypto';
import {promises as fs} from 'node:fs';
import {dirname, join} from 'node:path';

import {FORGE_CODEX_HOME} from './constants.js';

const LAST_EXPORT_FILE = join(FORGE_CODEX_HOME, 'last-export.json');

export interface LastExport {
  /** ISO 8601 time the export attempt finished. */
  at: string;
  /** The `entity/project` the attempt was sent to. */
  project: string;
  result: 'success' | 'failure';
  error: string | null;
}

/**
 * Replace the record. One entry only, so the file never grows. `file` is
 * injected so a test can use a file of its own.
 */
export async function writeLastExport(
  record: LastExport,
  file: string = LAST_EXPORT_FILE
): Promise<void> {
  await fs.mkdir(dirname(file), {recursive: true});
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(record, null, 2), {
      mode: 0o600,
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

/** The record, or null when there is none or it cannot be read. */
export async function readLastExport(
  file: string = LAST_EXPORT_FILE
): Promise<LastExport | null> {
  try {
    const record = JSON.parse(
      await fs.readFile(file, 'utf8')
    ) as Partial<LastExport> | null;
    if (
      typeof record?.at !== 'string' ||
      typeof record.project !== 'string' ||
      (record.result !== 'success' && record.result !== 'failure') ||
      (typeof record.error !== 'string' && record.error !== null)
    )
      return null;
    return record as LastExport;
  } catch {
    return null;
  }
}
