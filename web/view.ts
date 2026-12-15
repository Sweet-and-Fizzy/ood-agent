// How stored and streamed messages become what the thread shows.
import { DIMENSION_LABELS, formatDay, isChartWorthy, parsePayload, toView, type ChartPayload, type ChartView } from '@connectci/xdmod-charts';
import { pathFromPartial, shownContent } from '../shared/secrets.js';
import type { CallView, ConnectNeed, Connectable, Message, ReadWarning } from './api.js';
import { t } from './strings.js';

/** A chart to draw: the payload, and the XDMoD instance the site's settings name for its server. */
export interface ChartShown {
  toolCallId: string;
  chart: ChartPayload;
  instance?: { name: string; url: string };
}

const isInstance = (value: unknown): value is { name: string; url: string } =>
  !!value && typeof value === 'object' && typeof (value as { name?: unknown }).name === 'string' && typeof (value as { url?: unknown }).url === 'string';

/** A tool's chart as the page draws it, or undefined when it is not a payload this page knows or holds a single value. */
export function chartFrom(toolCallId: string, chart: unknown, instance: unknown): ChartShown | undefined {
  const parsed = parsePayload(chart);
  if (!parsed || !isChartWorthy(parsed)) return undefined;
  return { toolCallId, chart: parsed, ...(isInstance(instance) ? { instance: { name: instance.name, url: instance.url } } : {}) };
}

export interface ToolView {
  id: string;
  name: string;
  /** The arguments as JSON text, as the model sent them. */
  args: string;
  result?: string;
  /** running, done, failed, or a write's state: pending, claimed, unknown, declined, expired, superseded, stopped. */
  status: string;
  /** The chart the tool sent beside its text. */
  chart?: ChartShown;
}

export type Item =
  | { kind: 'user'; id: string; text: string; connectNeeded?: ConnectNeed[] }
  | { kind: 'assistant'; id: string; text: string; tools: ToolView[]; incomplete?: 'stopped' | 'failed' | 'interrupted' | 'length'; readWarning?: ReadWarning; refusal?: string; entry?: string; moved?: { entry: string; from: string; why: 'unavailable' | 'access' } };

/** The entry of the nearest earlier answer that recorded a model, if any. */
function previousEntry(items: Item[], before: number): string | undefined {
  for (let i = before - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'assistant' && item.entry !== undefined) return item.entry;
  }
  return undefined;
}

/** A move is said only where the answering model changes from the last answer that recorded one. */
export function movedLine(items: Item[], at: number, moved: { entry: string; from: string; why: 'unavailable' | 'access' } | undefined): typeof moved {
  return moved !== undefined && previousEntry(items, at) !== moved.entry ? moved : undefined;
}

/** A tool line's status from its result and, for a write, its call record. */
export function toolStatus(tool: Pick<ToolView, 'id' | 'result'>, calls: CallView[], live: boolean): string {
  const call = calls.find((c) => c.id === tool.id);
  if (call) return call.state === 'claimed' && !call.running ? 'unknown' : call.state;
  if (tool.result === undefined) return live ? 'running' : 'done';
  return tool.result.startsWith('Error:') ? 'failed' : 'done';
}

export function itemsFrom(messages: Message[], calls: CallView[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, ToolView>();
  for (const message of messages) {
    if (message.role === 'user') {
      const needed = message.metadata?.connectNeeded;
      items.push({ kind: 'user', id: message.id, text: message.content, ...(needed?.length ? { connectNeeded: needed } : {}) });
    } else if (message.role === 'assistant') {
      const views = (message.toolCalls ?? []).map((c) => ({ id: c.id, name: c.function.name, args: c.function.arguments, status: 'done' }));
      for (const view of views) tools.set(view.id, view);
      // A turn's charts come on its last assistant message, keyed by the call that sent each.
      for (const record of message.metadata?.charts ?? []) {
        const tool = tools.get(record.toolCallId);
        const chart = chartFrom(record.toolCallId, record.chart, record.instance);
        if (tool && chart) tool.chart = chart;
      }
      const incomplete = message.metadata?.incomplete;
      const readWarning = message.metadata?.readWarning;
      const refusal = message.metadata?.refusal;
      const model = message.metadata?.model;
      const record = model?.moved_from ? { entry: model.entry, from: model.moved_from, why: model.moved_why ?? 'unavailable' } : undefined;
      const moved = movedLine(items, items.length, record);
      items.push({ kind: 'assistant', id: message.id, text: message.content ?? '', tools: views, ...(refusal ? { refusal } : {}), ...(model?.entry ? { entry: model.entry } : {}), ...(moved ? { moved } : {}), ...(incomplete ? { incomplete } : {}), ...(readWarning?.reads.length ? { readWarning } : {}) });
    } else {
      const tool = tools.get(message.toolCallId);
      if (tool) tool.result = message.content;
    }
  }
  for (const tool of tools.values()) tool.status = toolStatus(tool, calls, false);
  return items;
}

/**
 * Whether the widget sends the user to the full page to connect this server:
 * a pasted token or code would be typed on the page the widget sits on,
 * where that page's own scripts could read it.
 */
export function connectsOnFullPage(entry: Pick<Connectable, 'sign_in' | 'callback'>): boolean {
  return entry.sign_in !== 'oauth' || entry.callback === 'paste';
}

/** A question's servers to connect, as the thread shows them: as buttons only for the latest such question. */
export interface ConnectsShown {
  question: string;
  needed: ConnectNeed[];
  live: boolean;
}

/**
 * Each question's servers to connect, keyed by the item they show under:
 * the turn's last answer with text, or the question when the turn has none.
 * Servers `known` does not name, which the site has since removed, are
 * dropped. Only the latest question with any left shows them as buttons.
 */
export function connectsShown(items: Item[], known: (server: string) => boolean): Map<string, ConnectsShown> {
  const shown = new Map<string, ConnectsShown>();
  let question: { id: string; needed: ConnectNeed[] } | undefined;
  let under = '';
  const endTurn = () => {
    if (question) shown.set(under, { question: question.id, needed: question.needed, live: false });
    question = undefined;
  };
  for (const item of items) {
    if (item.kind === 'user') {
      endTurn();
      const needed = (item.connectNeeded ?? []).filter((need) => known(need.server));
      question = needed.length ? { id: item.id, needed } : undefined;
      under = item.id;
    } else if (item.text.trim() !== '') under = item.id;
  }
  endTurn();
  const latest = [...shown.values()].at(-1);
  if (latest) latest.live = true;
  return shown;
}

/** A turn's chart, with the turn it belongs to: the id of the turn's question, which stays put while the answer arrives. */
export type TurnChart = ChartShown & { turn: string };

/**
 * The chart each turn shows: the last one its tools sent, under the turn's
 * last assistant message, by that message's id.
 */
export function turnCharts(items: Item[]): Map<string, TurnChart> {
  const shown = new Map<string, TurnChart>();
  let turn = 'start';
  let answer: string | undefined;
  let chart: ChartShown | undefined;
  const endTurn = () => {
    if (answer && chart) shown.set(answer, { ...chart, turn });
    answer = undefined;
    chart = undefined;
  };
  for (const item of items) {
    if (item.kind === 'user') {
      endTurn();
      turn = item.id;
      continue;
    }
    answer = item.id;
    for (const tool of item.tools) if (tool.chart) chart = tool.chart;
  }
  endTurn();
  return shown;
}

// A chart's view, made once per payload: labels are worked out on every render.
const views = new WeakMap<ChartPayload, ChartView>();
function viewOf(chart: ChartPayload): ChartView {
  let view = views.get(chart);
  if (!view) views.set(chart, (view = toView(chart)));
  return view;
}

/** A filter note's value, short: 'resource "Delta" included …' is "Delta". */
function filterValue(note: string): string {
  const rest = note.replace(/^\S+\s+/, '');
  const quoted = /^"([^"]+)"/.exec(rest);
  return (quoted ? quoted[1] ?? rest : rest).replace(/ \(not checked against XDMoD's names\)$/, '');
}

// What can tell two charts of one measure apart, in the order ACCESS names them.
const FACETS: Array<(v: ChartView) => string> = [
  (v) => v.caption.filters.map(filterValue).join(', ') || 'unfiltered',
  (v) => (v.dimension === DIMENSION_LABELS.none ? 'total' : `by ${v.dimension.toLowerCase()}`),
  (v) => `${formatDay(v.caption.counted.start)} to ${formatDay(v.caption.counted.end)}`,
  (v) => (v.caption.unit ? `by ${v.caption.unit.toLowerCase()}` : 'total'),
];

/**
 * The name each shown chart goes by, keyed by the call that sent it, as
 * ACCESS names charts (127326a): the title, then whatever differs from the
 * charts of the same title (filter, grouping, range, period), and
 * " · chart N" only when that still matches an earlier chart's name. A
 * chart is compared only with the charts before it, so a name once shown
 * does not change when a later chart arrives; the first of a name keeps
 * the bare title, and a repeat of it is "· chart 2".
 */
export function chartLabels(charts: Iterable<ChartShown>): Map<string, string> {
  const list = [...charts].map((shown) => ({ key: shown.toolCallId, view: viewOf(shown.chart) }));
  const labels = new Map<string, string>();
  const names: string[] = [];
  list.forEach(({ key, view }, i) => {
    const same = list.slice(0, i + 1).filter((o) => o.view.title === view.title).map((o) => o.view);
    const parts = FACETS.filter((f) => new Set(same.map(f)).size > 1).map((f) => f(view));
    const name = [view.title, ...parts].join(' · ');
    const n = names.filter((earlier) => earlier === name).length + 1;
    names.push(name);
    labels.set(key, n > 1 ? `${name} · chart ${n}` : name);
  });
  return labels;
}

const SUMMARY_LIMIT = 300;

/**
 * A read's arguments as one short text: the path first when there is one,
 * then every other key and value. Text past the limit is cut, and the cut
 * says how much it left out.
 */
export function readSummary(args: Record<string, unknown>): string {
  const { path, ...rest } = args;
  const parts = [
    ...(typeof path === 'string' ? [path] : path === undefined ? [] : [`path: ${JSON.stringify(path)}`]),
    ...Object.entries(rest).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`),
  ];
  const text = parts.join(', ');
  const chars = [...text];
  if (chars.length <= SUMMARY_LIMIT) return text;
  return `${chars.slice(0, SUMMARY_LIMIT).join('')}… (${chars.length - SUMMARY_LIMIT} more characters)`;
}

/** One argument's value as text: strings as they are, anything else as indented JSON. */
export function argText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/** A byte count in binary units. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return t('size_b', { n: bytes });
  const [key, divisor] = bytes < 1024 * 1024 ? (['size_kib', 1024] as const) : (['size_mib', 1024 * 1024] as const);
  return t(key, { n: (bytes / divisor).toFixed(1) });
}

/**
 * What to show for one argument of a tool call. A write_file's content is
 * masked line by line, or named as key material; nothing else is changed.
 * Every place that shows a call's arguments goes through this, so the stored
 * value, which the server needs, is never what is rendered.
 */
export function shownValue(tool: string | undefined, key: string, value: unknown, args: Record<string, unknown>): unknown {
  if (tool !== 'write_file' || key !== 'content' || typeof value !== 'string') return value;
  const shown = shownContent(args.path, value);
  return 'text' in shown ? shown.text : t('arg_key_material', { size: sizeText(shown.keyBytes) });
}

/**
 * A call's arguments as the page shows them. Arguments still arriving are not
 * yet JSON: they are shown as they are, except for write_file, whose content
 * may hold a secret, so only its path is shown until the arguments are whole.
 */
export function shownArguments(tool: string, raw: string): { entries: Array<[string, unknown]>; raw: boolean } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const args = parsed as Record<string, unknown>;
      return { entries: Object.entries(args).map(([key, value]) => [key, shownValue(tool, key, value, args)]), raw: false };
    }
  } catch {
    // Falls through.
  }
  if (tool === 'write_file') {
    const path = pathFromPartial(raw);
    return { entries: path === undefined ? [] : [['path', path]], raw: false };
  }
  return { entries: raw.trim() === '' ? [] : [['', raw]], raw: true };
}

// Control characters other than line breaks and tabs, and characters that
// draw nothing or change how the text around them reads: every default
// ignorable code point (zero-width and direction marks, soft hyphen,
// combining grapheme joiner, Hangul fillers, Mongolian vowel separator,
// variation selectors and tag characters among them), and the interlinear
// annotation marks U+FFF9 to U+FFFB.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Default_Ignorable_Code_Point}\ufff9-\ufffb]/u;

/** Splits text into plain runs and the hidden characters between them, named by code point. */
export function revealHidden(text: string): Array<string | { code: string }> {
  const parts: Array<string | { code: string }> = [];
  let run = '';
  for (const char of text) {
    if (HIDDEN.test(char)) {
      if (run !== '') parts.push(run);
      run = '';
      parts.push({ code: `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}` });
    } else run += char;
  }
  if (run !== '') parts.push(run);
  return parts;
}

/** What the side pane shows: one item from the thread, named by a key so the control that opened it can be found again. */
export type PaneItem = { key: string; title: string } & (
  | { kind: 'code'; text: string }
  | { kind: 'table'; table: HTMLTableElement }
  | { kind: 'tool'; id: string }
  | { kind: 'settings' }
  // A turn's chart, by its turn, so the pane follows a newer chart of the
  // same turn. `auto` when it opened as the chart arrived rather than from
  // its entry, so closing it does not look for the entry.
  | { kind: 'chart'; turn: string; auto?: boolean }
);
