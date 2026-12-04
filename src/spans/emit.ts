// SPDX-FileCopyrightText: 2026 CoreWeave, Inc.
// SPDX-License-Identifier: Apache-2.0
// SPDX-PackageName: forge-agent-lens-for-codex

import * as tracing from '@coreweave/forge-sdk/agentlens/tracing';
import type {
  Message,
  MessagePart,
  Usage,
} from '@coreweave/forge-sdk/agentlens/tracing';

import {VERSION} from '../constants.js';
import type {
  ChatCall,
  NormalizedUsage,
  ReconstructedTurn,
  ToolCall,
} from '../model.js';
import {CODEX, INTEGRATION, MCP} from '../semconv.js';
import {chatOutputMessages, finalMessages} from './messages.js';
import {maskConfiguredKey, sanitizeText} from './sanitize.js';

const AGENT_NAME = 'codex';
const INTEGRATION_NAME = 'forge-agent-lens-for-codex';
const MAX_CONTENT_BYTES = 128 * 1024;
const TRUNCATION_MARKER = '…[truncated]';
/** Keep the SDK batch queue bounded even for one unusually large turn. */
const SPANS_PER_FLUSH = 128;

type CaptureText = (text: string, toolCallId?: string) => string;

export interface EmittedTurn {
  turnId: string;
  conversationId: string;
}

/** Emit one reconstructed turn through Forge SDK in its own request scope. */
export async function emitTurn(
  turn: ReconstructedTurn,
  includeContent: boolean,
  providerName: string,
  forceFlush?: () => Promise<void>,
  apiKey = ''
): Promise<EmittedTurn> {
  const localShellCallIds = new Set(
    turn.tools
      .filter(tool => tool.kind === 'local_shell')
      .map(tool => tool.callId)
  );
  const captureText = includeContent
    ? (text: string, toolCallId?: string) => {
        const preserveWorkingDirectory =
          toolCallId !== undefined && localShellCallIds.has(toolCallId);
        return truncateText(
          sanitizeText(
            text,
            preserveWorkingDirectory,
            apiKey,
            fitExpandedDocument
          )
        );
      }
    : undefined;

  return tracing.runIsolated(async () => {
    const attributes: Record<string, string> = {
      [INTEGRATION.NAME]: INTEGRATION_NAME,
      [INTEGRATION.VERSION]: VERSION,
      [CODEX.SESSION_ID]: turn.sessionId,
      [CODEX.TURN_ID]: turn.turnId,
    };
    if (turn.cliVersion) {
      attributes[INTEGRATION.CODEX_CLI_VERSION] = turn.cliVersion;
    }
    if (includeContent && turn.cwd) {
      attributes[CODEX.CWD] = truncateText(maskConfiguredKey(turn.cwd, apiKey));
    }

    const conversation = tracing.startConversation({
      conversationId: turn.conversationId,
      agentName: AGENT_NAME,
      agentVersion: turn.cliVersion,
      model: turn.model,
      attributes,
    });
    const turnSpan = conversation.startTurn({
      startTime: turn.startTime,
      userMessage:
        captureText && turn.userMessage
          ? captureText(turn.userMessage)
          : undefined,
    });

    try {
      let childrenSinceFlush = 0;
      for (const chat of turn.chats) {
        emitChat(turnSpan, turn, chat, captureText, providerName);
        if (++childrenSinceFlush === SPANS_PER_FLUSH && forceFlush) {
          await forceFlush();
          childrenSinceFlush = 0;
        }
      }
      for (const tool of turn.tools) {
        emitTool(turnSpan, turn, tool, captureText);
        if (++childrenSinceFlush === SPANS_PER_FLUSH && forceFlush) {
          await forceFlush();
          childrenSinceFlush = 0;
        }
      }
      if (captureText) {
        turnSpan.record({
          outputMessages: captureMessages(finalMessages(turn), captureText),
        });
      }
      turnSpan.end({endTime: turn.endTime});
    } finally {
      conversation.end({endTime: turn.endTime});
    }

    return {turnId: turn.turnId, conversationId: turn.conversationId};
  });
}

function emitChat(
  turnSpan: tracing.Turn,
  turn: ReconstructedTurn,
  chat: ChatCall,
  captureText: CaptureText | undefined,
  providerName: string
): void {
  const llm = turnSpan.startLLM({
    model: turn.model,
    providerName,
    startTime: clamp(chat.startTime, turn.startTime, turn.endTime),
  });
  llm.record({
    outputMessages: captureText
      ? captureMessages(chatOutputMessages(chat), captureText)
      : [],
    usage: usage(chat.usage),
    responseModel: turn.model,
    finishReasons: [chat.finishReason],
  });
  llm.end({endTime: clamp(chat.endTime, turn.startTime, turn.endTime)});
}

function emitTool(
  turnSpan: tracing.Turn,
  turn: ReconstructedTurn,
  tool: ToolCall,
  captureText: CaptureText | undefined
): void {
  const toolSpan = turnSpan.startTool({
    name: tool.name,
    toolCallId: tool.callId,
    args:
      captureText && tool.arguments
        ? captureText(tool.arguments, tool.callId)
        : undefined,
    startTime: clamp(tool.startTime, turn.startTime, turn.endTime),
  });
  if (tool.mcpServer) {
    toolSpan.setAttributes({[MCP.SERVER_NAME]: tool.mcpServer});
  }
  toolSpan.end({
    result:
      captureText && tool.result != null ? captureText(tool.result) : undefined,
    endTime: clamp(tool.endTime, turn.startTime, turn.endTime),
  });
}

function usage(value: NormalizedUsage | undefined): Usage {
  if (!value) return {};
  return {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    ...(value.cachedInputTokens > 0
      ? {cacheReadInputTokens: value.cachedInputTokens}
      : {}),
    ...(value.reasoningOutputTokens > 0
      ? {reasoningTokens: value.reasoningOutputTokens}
      : {}),
  };
}

function captureMessages(
  messages: Message[],
  captureText: CaptureText
): Message[] {
  return messages.map(message => ({
    ...message,
    ...(message.content ? {content: captureText(message.content)} : {}),
    ...(message.parts
      ? {parts: message.parts.map(part => capturePart(part, captureText))}
      : {}),
  }));
}

function capturePart(part: MessagePart, captureText: CaptureText): MessagePart {
  if ('content' in part && part.content) {
    return {...part, content: captureText(part.content)};
  }
  if (part.type === 'tool_call' && part.arguments) {
    return {...part, arguments: captureText(part.arguments, part.id)};
  }
  return part;
}

function fitExpandedDocument(original: string, document: string): string {
  if (Buffer.byteLength(document) <= MAX_CONTENT_BYTES) return document;
  if (Buffer.byteLength(original) > MAX_CONTENT_BYTES) return document;

  return JSON.stringify(TRUNCATION_MARKER);
}

function truncateText(value: string): string {
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.byteLength <= MAX_CONTENT_BYTES) return value;
  const keepBytes =
    MAX_CONTENT_BYTES - Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
  return (
    new TextDecoder('utf-8').decode(buffer.subarray(0, keepBytes)) +
    TRUNCATION_MARKER
  );
}

function clamp(time: Date, windowStart: Date, windowEnd: Date): Date {
  const clampedMs = Math.min(
    Math.max(time.getTime(), windowStart.getTime()),
    windowEnd.getTime()
  );
  return new Date(clampedMs);
}
