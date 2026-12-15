// A conversation as a Markdown file the user can keep: what was asked, what
// was answered, and each tool the assistant used, with its arguments and
// result, and for a change, what became of it.
import { WAITING } from './history.js';
import type { AnswerModel, CallRecord, Conversation } from '../../shared/conversation.js';
import { shownContent } from '../../shared/secrets.js';
import { plainName } from '../tools/names.js';

/** A code fence longer than any run of backticks in the text, so the text cannot close it. */
function fenced(text: string, language = ''): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

const OUTCOMES: Record<CallRecord['state'], string> = {
  pending: 'waiting for approval',
  claimed: 'sent, outcome not yet known',
  unknown: 'may have gone through',
  done: 'done',
  failed: 'failed',
  declined: 'declined',
  expired: 'expired before an answer',
  superseded: 'replaced by a later request',
  stopped: 'stopped',
};

/** A call's arguments for the export. A write_file's content is masked, or named as key material, as the card shows it. */
function pretty(tool: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as unknown;
    if (tool === 'write_file' && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const given = parsed as Record<string, unknown>;
      if (typeof given.content === 'string') {
        const shown = shownContent(given.path, given.content);
        return JSON.stringify({ ...given, content: 'text' in shown ? shown.text : `Key material, ${shown.keyBytes} B` }, null, 2);
      }
    }
    return JSON.stringify(parsed, null, 2);
  } catch {
    // A write's arguments that are not JSON may hold anything, so they are not shown.
    return tool === 'write_file' ? '(arguments not shown)' : args;
  }
}

/**
 * A message's own Markdown, kept readable but unable to pass for the
 * export's structure: its headings are shown as text, so no message can
 * start a "## You" of its own, and a code fence it leaves open is closed,
 * so it cannot swallow what follows. A line of dashes or equals signs under
 * text would make that text a heading too, so it gets a blank line above.
 */
function body(text: string): string {
  let open: string | null = null;
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (open === null) open = fence;
      else if (fence[0] === open[0] && fence.length >= open.length) open = null;
      out.push(line);
    } else if (open !== null) out.push(line);
    else if (/^ {0,3}(=+|-+)\s*$/.test(line) && (out.at(-1) ?? '').trim() !== '') out.push('', line.replace(/^( {0,3})=/, '$1\\='));
    else out.push(line.replace(/^( {0,3})(#{1,6})(\s|$)/, '$1\\$2$3'));
  }
  if (open !== null) out.push(open);
  return out.join('\n');
}

/** Which model wrote an answer, and the move that brought the conversation to it. */
function modelLine(model: AnswerModel): string {
  const parts = [model.host, ...(model.project ? [`project ${model.project}`] : [])];
  if (model.moved_from) parts.push(model.moved_why === 'access' ? 'after access changed' : `after ${model.moved_from} was unavailable`);
  return `Model: ${model.entry} (${parts.join(', ')})`;
}

export function exportMarkdown(conversation: Conversation, assistantName: string, now = new Date()): string {
  const results = new Map<string, string>();
  for (const message of conversation.messages) if (message.role === 'tool' && !message.host) results.set(message.toolCallId, message.content);
  const records = new Map<string, CallRecord>();
  for (const record of conversation.calls) for (const id of [record.id, ...record.merged]) records.set(id, record);

  const out: string[] = [`# ${conversation.title.replace(/\s+/g, ' ').replace(/^#+\s*/, '')}`, '', `Exported ${now.toISOString()} from ${assistantName}.`];
  for (const message of conversation.messages) {
    if (message.role === 'user') {
      out.push('', '## You', '', body(message.content));
      for (const earlier of conversation.replaced ?? []) {
        if (earlier.after !== message.id) continue;
        const text = earlier.messages.flatMap((m) => (m.role === 'assistant' && m.content.trim() !== '' ? [m.content] : [])).join('\n\n');
        out.push('', `### Earlier answer, tried again ${earlier.at}`, '', text === '' ? '(No text.)' : body(text));
      }
    }
    if (message.role !== 'assistant') continue;
    if (message.content.trim() !== '') {
      out.push('', `## ${assistantName}`, '', body(message.content));
      if (message.model) out.push('', modelLine(message.model));
    }
    // A call the agent answered itself, such as suggest_connect, is no tool the user ran.
    for (const call of (message.toolCalls ?? []).filter((c) => !c.host)) {
      const record = records.get(call.id);
      out.push('', `### Tool: ${plainName(call.name)} (\`${call.name}\`)`);
      if (record) out.push('', `Change, ${OUTCOMES[record.state]}.`);
      out.push('', 'Arguments:', '', fenced(pretty(call.name, call.arguments), 'json'));
      // A change's own message says it is waiting until it runs; the outcome is what to show for one that never returned text.
      const stored = results.get(call.id);
      const result = stored !== undefined && !(record && stored === WAITING) ? stored : (record?.outcome ?? stored);
      if (result !== undefined) out.push('', 'Result:', '', fenced(result));
    }
  }
  return `${out.join('\n')}\n`;
}

/**
 * A file name from the title: letters, digits, spaces, dots, dashes and
 * underscores. A title with none of those, such as one in another script,
 * gets the start of the conversation's id, so two such exports differ.
 */
export function exportFileName(title: string, id = ''): string {
  const safe = title.normalize('NFKD').replace(/[^A-Za-z0-9 ._-]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 60);
  return `${safe || `conversation-${id.slice(0, 8)}`.replace(/-$/, '')}.md`;
}
