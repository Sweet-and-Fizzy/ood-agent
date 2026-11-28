// How stored and streamed messages become what the thread shows.
import { isChartWorthy, parsePayload, type ChartPayload } from '@connectci/xdmod-charts';
import type { CallView, Message } from './api.js';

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
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string; tools: ToolView[]; incomplete?: 'stopped' | 'failed' | 'interrupted' | 'length' };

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
    if (message.role === 'user') items.push({ kind: 'user', id: message.id, text: message.content });
    else if (message.role === 'assistant') {
      const views = (message.toolCalls ?? []).map((c) => ({ id: c.id, name: c.function.name, args: c.function.arguments, status: 'done' }));
      for (const view of views) tools.set(view.id, view);
      // A turn's charts come on its last assistant message, keyed by the call that sent each.
      for (const record of message.metadata?.charts ?? []) {
        const tool = tools.get(record.toolCallId);
        const chart = chartFrom(record.toolCallId, record.chart, record.instance);
        if (tool && chart) tool.chart = chart;
      }
      const incomplete = message.metadata?.incomplete;
      items.push({ kind: 'assistant', id: message.id, text: message.content ?? '', tools: views, ...(incomplete ? { incomplete } : {}) });
    } else {
      const tool = tools.get(message.toolCallId);
      if (tool) tool.result = message.content;
    }
  }
  for (const tool of tools.values()) tool.status = toolStatus(tool, calls, false);
  return items;
}

/**
 * The chart each turn shows: the last one its tools sent, under the turn's
 * last assistant message, by that message's id.
 */
export function turnCharts(items: Item[]): Map<string, ChartShown> {
  const shown = new Map<string, ChartShown>();
  let answer: string | undefined;
  let chart: ChartShown | undefined;
  const endTurn = () => {
    if (answer && chart) shown.set(answer, chart);
    answer = undefined;
    chart = undefined;
  };
  for (const item of items) {
    if (item.kind === 'user') {
      endTurn();
      continue;
    }
    answer = item.id;
    for (const tool of item.tools) if (tool.chart) chart = tool.chart;
  }
  endTurn();
  return shown;
}

/**
 * The name each shown chart goes by, keyed by the call that sent it: the
 * chart's title, with " · chart N" on charts whose title another chart of
 * the conversation shares, numbered in the order they appear, as in ACCESS.
 */
export function chartLabels(charts: Iterable<ChartShown>): Map<string, string> {
  const list = [...charts];
  const counts = new Map<string, number>();
  for (const shown of list) counts.set(shown.chart.measure.label, (counts.get(shown.chart.measure.label) ?? 0) + 1);
  const seen = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const shown of list) {
    const title = shown.chart.measure.label;
    if ((counts.get(title) ?? 0) < 2) {
      labels.set(shown.toolCallId, title);
      continue;
    }
    const n = (seen.get(title) ?? 0) + 1;
    seen.set(title, n);
    labels.set(shown.toolCallId, `${title} · chart ${n}`);
  }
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

// Control characters other than line breaks and tabs, and characters that
// change text direction or hide themselves.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁩﻿]/;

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
  // A turn's chart, by the call that sent it. `auto` when it opened as the
  // chart arrived rather than from its entry, so closing it sends focus to
  // the message box.
  | { kind: 'chart'; call: string; auto?: boolean }
);
