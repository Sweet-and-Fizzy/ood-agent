// suggest_connect, the one tool the agent answers itself. The model names a
// sign-in server the user has not connected, and the page shows a Connect
// button for it under the answer. The call runs no tool server, so it is never
// a tool row or a read, and not shown as a step row on the page, though it
// still uses a model step.

export const SUGGEST_CONNECT = 'suggest_connect';

/** A sign-in server the model may suggest: its name, display name, and what the site says it is for. */
export interface Suggestable {
  name: string;
  display: string;
  description?: string;
}

/** The tool as the model is offered it, with an enum of exactly these servers; undefined when there are none. */
export function suggestTool(servers: Suggestable[]): { name: string; description: string; parameters: Record<string, unknown> } | undefined {
  if (servers.length === 0) return undefined;
  const lines = servers.map((s) => `${s.name}: ${s.display}${s.description ? `, ${s.description}` : ''}`);
  return {
    name: SUGGEST_CONNECT,
    description:
      'Shows the user a button under your answer to connect their account for one of these servers, whose account is not connected or whose connection no longer works. ' +
      "Call it only when the user's request needs that server. Explain in one sentence why it is needed.\n" +
      lines.join('\n'),
    parameters: {
      type: 'object',
      properties: { server: { type: 'string', enum: servers.map((s) => s.name) } },
      required: ['server'],
      additionalProperties: false,
    },
  };
}

/** What the model is told after it suggests a server: what was done, in neutral words; the instruction is in the tool's description. */
export function suggestResult(display: string): string {
  return `A Connect ${display} button is shown under the answer.`;
}

/** The server a suggest_connect call names, or why the call is refused, as for any call whose arguments do not fit. */
export function suggestion(args: string, servers: Suggestable[]): { server: Suggestable } | { problem: string } {
  let parsed: unknown;
  try {
    parsed = args.trim() === '' ? {} : JSON.parse(args);
  } catch {
    return { problem: 'The arguments are not valid JSON.' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { problem: 'The arguments must be a JSON object.' };
  const { server, ...rest } = parsed as Record<string, unknown>;
  const found = servers.find((s) => s.name === server);
  if (Object.keys(rest).length > 0 || !found) {
    return { problem: `The arguments do not match the tool's schema: server must be one of ${servers.map((s) => s.name).join(', ')}.` };
  }
  return { server: found };
}
