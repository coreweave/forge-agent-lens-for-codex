// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.
// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import * as tracing from '@coreweave/forge-sdk/agentlens/tracing';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {DEFAULT_PROVIDER_NAME, VERSION} from '../constants.js';
import {parseLineMaybe, reconstructTurns} from '../rollout/parser.js';
import {FIXTURE_SESSION_ID, multiToolTurn} from '../test-support/fixtures.js';
import {emitTurn} from './emit.js';
import {RetainingSpanExporter} from '../test-support/retainingExporter.js';

function turnFromFixture() {
  return reconstructTurns(multiToolTurn().map(parseLineMaybe), {
    fallbackSessionId: 'x',
  }).turns[0]!;
}

const op = (s: ReadableSpan) => s.attributes['gen_ai.operation.name'];
const parentId = (s: ReadableSpan) =>
  (
    s as unknown as {
      parentSpanContext?: {spanId: string};
      parentSpanId?: string;
    }
  ).parentSpanContext?.spanId ??
  (s as unknown as {parentSpanId?: string}).parentSpanId;
const hrToMs = ([sec, nano]: [number, number]) => sec * 1000 + nano / 1e6;

function spanTree(spans: ReadableSpan[]) {
  const root = spans.find(s => parentId(s) === undefined)!;
  return {
    name: root.name,
    children: spans
      .filter(s => parentId(s) === root.spanContext().spanId)
      .map(s => s.name),
  };
}

describe('emitTurn', () => {
  let exporter: InMemorySpanExporter;
  let spans: ReadableSpan[];

  beforeEach(async () => {
    exporter = new InMemorySpanExporter();
    await tracing.init('ent/proj', {
      spanProcessor: new SimpleSpanProcessor(exporter),
      serviceName: 'forge-agent-lens-for-codex',
    });
    await emitTurn(turnFromFixture(), true, DEFAULT_PROVIDER_NAME);
    spans = exporter.getFinishedSpans();
  });

  afterEach(async () => {
    await tracing.shutdown();
  });

  it('builds one invoke_agent root with sibling chat and tool spans', () => {
    expect(spans).toHaveLength(6);
    expect(spanTree(spans)).toEqual({
      name: 'invoke_agent codex',
      children: [
        'chat gpt-5-codex',
        'chat gpt-5-codex',
        'chat gpt-5-codex',
        'execute_tool shell',
        'execute_tool read_file',
      ],
    });
  });

  it('stamps the conversation id and integration attributes on every span', () => {
    for (const span of spans) {
      expect(span.attributes).toMatchObject({
        'gen_ai.conversation.id': FIXTURE_SESSION_ID,
        'forge.integration.name': 'forge-agent-lens-for-codex',
        'forge.integration.version': VERSION,
        'forge.integration.codex.cli_version': '0.50.0',
        'codex.session.id': FIXTURE_SESSION_ID,
        'codex.turn.id': 't9',
      });
    }
  });

  it('uses typed Forge fields for the turn and model calls', () => {
    const root = spans.find(s => op(s) === 'invoke_agent')!;
    expect(root.attributes).toMatchObject({
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'codex',
      'gen_ai.agent.version': '0.50.0',
      'gen_ai.request.model': 'gpt-5-codex',
    });

    const chat = spans.find(s => op(s) === 'chat')!;
    expect(chat.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'gpt-5-codex',
      'gen_ai.response.model': 'gpt-5-codex',
      'gen_ai.response.finish_reasons': ['tool_call'],
      'gen_ai.usage.input_tokens': 1000,
    });
  });

  it('records the bridge provider override on model spans only', async () => {
    exporter.reset();
    await emitTurn(turnFromFixture(), true, 'wandb-inference');
    const overridden = exporter.getFinishedSpans();
    expect(
      overridden
        .filter(s => op(s) === 'chat')
        .map(s => s.attributes['gen_ai.provider.name'])
    ).toEqual(['wandb-inference', 'wandb-inference', 'wandb-inference']);
    expect(
      overridden.find(s => op(s) === 'invoke_agent')!.attributes[
        'gen_ai.provider.name'
      ]
    ).toBeUndefined();
  });

  it('records per-chat usage and keeps cached input separate', () => {
    const chats = spans.filter(s => op(s) === 'chat');
    expect(chats.map(s => s.attributes['gen_ai.usage.input_tokens'])).toEqual([
      1000, 1100, 1200,
    ]);
    expect(
      chats.map(s => s.attributes['gen_ai.usage.cache_read.input_tokens'] ?? 0)
    ).toEqual([100, 0, 0]);
    expect(
      spans.find(s => op(s) === 'invoke_agent')!.attributes[
        'gen_ai.usage.input_tokens'
      ]
    ).toBeUndefined();
  });

  it('emits tool content and structural MCP server metadata', () => {
    const tools = spans.filter(s => op(s) === 'execute_tool');
    expect(
      tools.find(s => s.attributes['gen_ai.tool.name'] === 'shell')!.attributes
    ).toMatchObject({
      'gen_ai.tool.name': 'shell',
      'gen_ai.tool.call.id': 'call_1',
      'gen_ai.tool.call.arguments': '{"command":["ls"]}',
      'gen_ai.tool.call.result': 'a.txt\nb.txt',
    });
    expect(
      tools.find(s => s.attributes['mcp.server.name'] === 'fs')
    ).toBeDefined();
  });

  it('redacts captured credentials and preserves identifiers in emitted spans', async () => {
    const turn = turnFromFixture();
    const apiKey = 'synthetic-configured-api-key-value';
    const redacted = '[REDACTED]';
    const message = (id: string) =>
      JSON.stringify({id, authorization: `synthetic-${id}`, note: apiKey});
    const expected = (id: string) =>
      JSON.stringify({id, authorization: redacted, note: redacted});
    const path = '/tmp/run?token=notes&sig=draft#1';
    turn.cwd = `${path}/${apiKey}`;
    turn.userMessage = message('user');
    turn.finalAssistantMessage = message('final');
    turn.chats[0]!.reasoning = message('reasoning');
    turn.chats[0]!.text = message('chat');
    turn.chats[0]!.toolCalls[0]!.arguments = message('chat-arguments');
    turn.tools[0]!.arguments = String.raw`{"note":"synthetic\u002dconfigured-api-key-value https://example.test/?token=synthetic-tool-arguments","echo":"synthetic\u002dconfigured-api-key-value","label":"\u0078","n":1.00e+03}`;
    const truncation = '…[truncated]';
    const result = 'fetch failed: https://example.test/?token=';
    const resultSuffix = '&status=403\n';
    const padding = 'x'.repeat(
      128 * 1024 -
        Buffer.byteLength(truncation) -
        result.length -
        resultSuffix.length -
        2 * redacted.length
    );
    turn.tools[0]!.result = `${result}synthetic-result${resultSuffix}${padding}${apiKey} trailing output`;
    exporter.reset();
    await emitTurn(turn, true, DEFAULT_PROVIDER_NAME, undefined, apiKey);

    const emitted = exporter.getFinishedSpans();
    const root = emitted.find(span => op(span) === 'invoke_agent')!;
    const chat = emitted.find(span => op(span) === 'chat')!;
    const tool = emitted.find(span => op(span) === 'execute_tool')!;
    expect(JSON.stringify(emitted.map(span => span.attributes))).not.toContain(
      apiKey
    );
    expect(root.attributes['codex.cwd']).toBe(`${path}/${redacted}`);
    expect(
      JSON.parse(String(root.attributes['gen_ai.input.messages']))[0].parts
    ).toEqual([{type: 'text', content: expected('user')}]);
    expect(
      JSON.parse(String(root.attributes['gen_ai.output.messages']))[0].content
    ).toBe(expected('final'));
    expect(
      JSON.parse(String(chat.attributes['gen_ai.output.messages']))[0].parts
    ).toMatchObject([
      {content: expected('reasoning')},
      {content: expected('chat')},
      {arguments: expected('chat-arguments')},
    ]);
    expect(tool.attributes['gen_ai.tool.call.arguments']).toBe(
      String.raw`{"note":"[REDACTED] https://example.test/?token=[REDACTED]","echo":"[REDACTED]","label":"\u0078","n":1.00e+03}`
    );
    expect(tool.attributes['gen_ai.tool.call.result']).toBe(
      `${result}${redacted}${resultSuffix}${padding}${redacted}${truncation}`
    );
  });

  it.each([
    {
      apiKey: 'k',
      input: '{"api_key":"synthetic-other-secret"}',
      expected: '{"api_[REDACTED]ey":"[REDACTED]"}',
    },
    {
      apiKey: 'true',
      input: String.raw`{"enabled":true,"note":"\u0074rue","n":1.00e+03}`,
      expected: '{"enabled":"[REDACTED]","note":"[REDACTED]","n":1.00e+03}',
    },
    {
      apiKey: '"',
      input: String.raw`tool said "example"
{"note":"synthetic \"quoted\"","enabled":true}`,
      expected:
        'tool said [REDACTED]example[REDACTED]\n{"note":"synthetic [REDACTED]quoted[REDACTED]","enabled":true}',
    },
    {
      apiKey: '\n',
      input: '{\n"note":"first\\nsecond"\n}',
      expected: '{\n"note":"first[REDACTED]second"\n}',
    },
    {
      apiKey: '[12345]',
      input: String.raw`{"note":"[12345]","escaped":"\u005b12345]","nested":"{\"arr\":[12345],\"n\":42}"}`,
      expected: String.raw`{"note":"[REDACTED]","escaped":"[REDACTED]","nested":"{\"arr\":\"[REDACTED]\",\"n\":42}"}`,
    },
    {
      apiKey: 'sentinel\n[0]',
      input: 'before sentinel\n[0]\nafter',
      expected: 'before [REDACTED]\nafter',
    },
    {
      apiKey: 'Output:\n[0]',
      input: 'Script completed\nOutput:\n[0]',
      expected: 'Script completed\n[REDACTED]',
    },
    {
      apiKey: '\n[0]',
      input: 'Script completed\nOutput:\n[\n[0]\n]',
      expected: 'Script completed\nOutput:\n[\n[0]\n]',
    },
  ])(
    'masks configured keys while keeping JSON valid ($apiKey)',
    async ({apiKey, input, expected}) => {
      const turn = turnFromFixture();
      turn.tools[0]!.arguments = input;
      turn.tools[0]!.result = `first${apiKey}second`;
      exporter.reset();
      await emitTurn(turn, true, DEFAULT_PROVIDER_NAME, undefined, apiKey);

      const tool = exporter
        .getFinishedSpans()
        .find(span => op(span) === 'execute_tool')!;
      expect(tool.attributes).toMatchObject({
        'gen_ai.tool.call.arguments': expected,
        'gen_ai.tool.call.result': 'first[REDACTED]second',
      });
    }
  );

  it('keeps an in-limit JSON capture valid when key masking expands it', async () => {
    const turn = turnFromFixture();
    const empty = String.raw`{"note":"\u0078"}`;
    const padding = 'a'.repeat(128 * 1024 - Buffer.byteLength(empty));
    turn.tools[0]!.arguments = String.raw`{"note":"${padding}\u0078"}`;
    exporter.reset();
    await emitTurn(turn, true, DEFAULT_PROVIDER_NAME, undefined, 'x');

    const tool = exporter
      .getFinishedSpans()
      .find(span => op(span) === 'execute_tool')!;
    expect(
      JSON.parse(String(tool.attributes['gen_ai.tool.call.arguments']))
    ).toBe('…[truncated]');
  });

  it('preserves local shell working directories in both exported argument fields', async () => {
    const apiKey = 'synthetic-configured-api-key-value';
    const cwd = '/tmp/run?token=notes&sig=draft#1';
    const action = {
      type: 'exec',
      working_directory: `${cwd}/${apiKey}`,
      command: ['echo', 'https://example.test/?token=synthetic-command'],
    };
    const lines = multiToolTurn().map(parseLineMaybe);
    const toolIndex = lines.findIndex(
      line =>
        line?.type === 'response_item' && line.payload.type === 'function_call'
    );
    const toolLine = lines[toolIndex];
    if (toolLine?.type !== 'response_item')
      throw new Error('Expected a tool response item');
    lines[toolIndex] = {
      ...toolLine,
      payload: {
        type: 'local_shell_call',
        call_id: 'call_1',
        action: {...action, type: 'exec'},
      },
    };
    const turn = reconstructTurns(lines, {fallbackSessionId: 'x'}).turns[0]!;
    exporter.reset();
    await emitTurn(turn, true, DEFAULT_PROVIDER_NAME, undefined, apiKey);

    const expected = JSON.stringify({
      ...action,
      working_directory: `${cwd}/[REDACTED]`,
      command: ['echo', 'https://example.test/?token=[REDACTED]'],
    });
    const emitted = exporter.getFinishedSpans();
    const chat = emitted.find(span => op(span) === 'chat')!;
    const tool = emitted.find(
      span => span.attributes['gen_ai.tool.name'] === 'local_shell'
    )!;
    expect(tool.attributes['gen_ai.tool.call.arguments']).toBe(expected);
    expect(
      JSON.parse(String(chat.attributes['gen_ai.output.messages']))[0].parts
    ).toContainEqual({
      type: 'tool_call',
      name: 'local_shell',
      id: 'call_1',
      arguments: expected,
    });
  });

  it('backdates and clamps child timestamps to the turn window', async () => {
    const turn = turnFromFixture();
    turn.chats[0]!.startTime = new Date(turn.startTime.getTime() - 1000);
    turn.chats[0]!.endTime = new Date(turn.endTime.getTime() + 1000);
    exporter.reset();
    await emitTurn(turn, true, DEFAULT_PROVIDER_NAME);

    const emitted = exporter.getFinishedSpans();
    const root = emitted.find(s => op(s) === 'invoke_agent')!;
    const firstChat = emitted.find(s => op(s) === 'chat')!;
    expect(hrToMs(root.endTime) - hrToMs(root.startTime)).toBe(8000);
    expect(hrToMs(firstChat.startTime)).toBe(hrToMs(root.startTime));
    expect(hrToMs(firstChat.endTime)).toBe(hrToMs(root.endTime));
  });

  it('omits content but keeps structure, usage, and MCP metadata', async () => {
    exporter.reset();
    await emitTurn(turnFromFixture(), false, DEFAULT_PROVIDER_NAME);
    const noContent = exporter.getFinishedSpans();
    for (const span of noContent) {
      expect(span.attributes['gen_ai.input.messages']).toBeUndefined();
      expect(span.attributes['gen_ai.output.messages']).toBeUndefined();
      expect(span.attributes['gen_ai.tool.call.arguments']).toBeUndefined();
      expect(span.attributes['gen_ai.tool.call.result']).toBeUndefined();
      expect(span.attributes['codex.cwd']).toBeUndefined();
    }
    expect(
      noContent.find(s => op(s) === 'chat')!.attributes[
        'gen_ai.usage.input_tokens'
      ]
    ).toBe(1000);
    expect(
      noContent.find(s => s.attributes['mcp.server.name'] === 'fs')
    ).toBeDefined();
  });

  it('returns stable turn identifiers and lets Forge own resource attribution', async () => {
    exporter.reset();
    const result = await emitTurn(
      turnFromFixture(),
      true,
      DEFAULT_PROVIDER_NAME
    );
    expect(result).toEqual({
      turnId: 't9',
      conversationId: FIXTURE_SESSION_ID,
    });
    const emitted = exporter.getFinishedSpans();
    expect([
      ...new Set(emitted.map(s => s.spanContext().traceId)),
    ]).toHaveLength(1);
    expect(
      emitted.find(s => op(s) === 'invoke_agent')!.resource.attributes[
        'wandb.sdk.name'
      ]
    ).toBe('forge');
  });

  it('flushes within a large turn before the SDK batch queue can overflow', async () => {
    await tracing.shutdown();
    const retaining = new RetainingSpanExporter();
    await tracing.init('ent/proj', {
      spanProcessor: new BatchSpanProcessor(retaining, {
        maxQueueSize: 160,
        maxExportBatchSize: 64,
        scheduledDelayMillis: 60_000,
      }),
      serviceName: 'forge-agent-lens-for-codex',
    });
    const turn = turnFromFixture();
    turn.chats = Array.from({length: 300}, () => ({...turn.chats[0]!}));
    turn.tools = [];

    await emitTurn(turn, true, DEFAULT_PROVIDER_NAME, tracing.forceFlush);
    await tracing.shutdown();

    expect(retaining.getFinishedSpans()).toHaveLength(301);
  });
});
