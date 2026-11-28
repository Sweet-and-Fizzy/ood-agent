// The two views of a stored conversation: the model's chat history and the
// page's AG-UI messages.
import type { Message as AguiMessage } from '@ag-ui/core';
import type { ChartPayload } from '@connectci/xdmod-charts';
import type { CallRecord, Conversation } from '../../shared/conversation.js';
import type { ChatMessage } from '../model/client.js';

/** How a note from the agent starts in the model's history, which tells it apart from the user's messages. */
export const NOTE_PREFIX = "[Note from the assistant's host, not from the user]";

export const WAITING = "Waiting for the user's approval. Nothing has run yet.";

/** What the model is told about a write that has no tool message of its own. */
export function callStatus(record: CallRecord | undefined): string {
  if (record === undefined) return 'This call did not complete.';
  switch (record.state) {
    case 'pending':
      return WAITING;
    case 'claimed':
      return 'This change was sent and is still running. Its outcome will be reported.';
    case 'unknown':
      return 'This change may have gone through. Its outcome is not known.';
    default:
      return record.outcome ?? `This call ended ${record.state}.`;
  }
}

function recordFor(conversation: Conversation, callId: string): CallRecord | undefined {
  return conversation.calls.find((r) => r.id === callId || r.merged.includes(callId));
}

/**
 * The chat history for the model. Every tool call is followed by a tool
 * message, since chat completions refuses a history without one.
 */
export function modelHistory(conversation: Conversation, systemPrompt: string): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: systemPrompt }];
  const answered = new Set(conversation.messages.flatMap((m) => (m.role === 'tool' ? [m.toolCallId] : [])));
  const messages = conversation.messages;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    switch (message.role) {
      case 'user':
        out.push({ role: 'user', content: message.content });
        break;
      case 'note':
        out.push({ role: 'user', content: `${NOTE_PREFIX} ${message.content}` });
        break;
      case 'tool':
        out.push({ role: 'tool', tool_call_id: message.toolCallId, content: message.content });
        break;
      case 'assistant': {
        const calls = message.toolCalls ?? [];
        const cutShort = message.incomplete ? `${message.content}\n\n[This answer was cut short before it finished.]` : message.content;
        out.push({
          role: 'assistant',
          content: cutShort === '' ? null : cutShort,
          ...(calls.length > 0
            ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments } })) }
            : {}),
        });
        // Tool messages belong straight after their calls; any call without
        // one gets a stand-in at that point.
        let next = index + 1;
        const following: ChatMessage[] = [];
        while (next < messages.length && messages[next]!.role === 'tool') {
          const tool = messages[next] as Extract<(typeof messages)[number], { role: 'tool' }>;
          following.push({ role: 'tool', tool_call_id: tool.toolCallId, content: tool.content });
          next++;
        }
        for (const call of calls) {
          if (!answered.has(call.id)) following.push({ role: 'tool', tool_call_id: call.id, content: callStatus(recordFor(conversation, call.id)) });
        }
        out.push(...following);
        index = next - 1;
        break;
      }
    }
  }
  return out;
}

/**
 * The page's copy: user, assistant and tool messages, without the notes. The
 * charts of a turn's tool messages go on the turn's last assistant message,
 * its final answer, as `metadata.charts`.
 */
export function aguiMessages(conversation: Conversation): AguiMessage[] {
  const out: AguiMessage[] = [];
  let answer: AguiMessage | undefined;
  let charts: { toolCallId: string; chart: ChartPayload; instance: ChartPayload['instance'] }[] = [];
  const endTurn = () => {
    if (answer && charts.length > 0) answer.metadata = { ...answer.metadata, charts };
    answer = undefined;
    charts = [];
  };
  for (const message of conversation.messages) {
    if (message.role === 'user') {
      endTurn();
      out.push({ id: message.id, role: 'user', content: message.content });
    } else if (message.role === 'tool') {
      out.push({ id: message.id, role: 'tool', toolCallId: message.toolCallId, content: message.content });
      if (message.chart) charts.push({ toolCallId: message.toolCallId, chart: message.chart, instance: message.chart.instance });
    } else if (message.role === 'assistant') {
      answer = {
        id: message.id,
        role: 'assistant',
        content: message.content,
        ...(message.incomplete ? { metadata: { incomplete: message.incomplete } } : {}),
        ...(message.toolCalls?.length
          ? { toolCalls: message.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments } })) }
          : {}),
      };
      out.push(answer);
    }
  }
  endTurn();
  return out;
}
