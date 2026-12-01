// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.
// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {describe, expect, it} from 'vitest';

import {readLastExport, writeLastExport} from './lastExport.js';

// A file of its own: the collector tests write the shared one in parallel.
async function recordFile(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'fc-last-export-')), 'record.json');
}

describe('last export record', () => {
  it('reads back what was written, keeping only the latest', async () => {
    const file = await recordFile();
    await writeLastExport(
      {
        at: '2026-01-02T03:04:05.000Z',
        project: 'ent/proj',
        result: 'failure',
        error: 'Not Found',
      },
      file
    );
    const latest = {
      at: '2026-01-02T03:05:00.000Z',
      project: 'ent/proj',
      result: 'success' as const,
      error: null,
    };
    await writeLastExport(latest, file);
    expect(await readLastExport(file)).toEqual(latest);
  });

  it('is null when the file is missing', async () => {
    expect(await readLastExport(await recordFile())).toBeNull();
  });

  it('is null when the file does not hold a record', async () => {
    const file = await recordFile();
    const record = {at: '2026-01-02T03:04:05.000Z', project: 'ent/proj'};
    for (const contents of [
      'not json',
      'null',
      JSON.stringify({...record, result: 'maybe', error: null}),
      JSON.stringify({...record, result: 'failure', error: {code: 404}}),
    ]) {
      await writeFile(file, contents);
      expect(await readLastExport(file)).toBeNull();
    }
  });
});
