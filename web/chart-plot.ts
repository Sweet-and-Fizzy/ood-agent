// Draws a chart view from @connectci/xdmod-charts with Observable Plot. Every
// value drawn is the view's own: nothing is filled, smoothed or summed here.
import * as Plot from '@observablehq/plot';
import { parseDay, periodContaining, periods, type ChartView } from '@connectci/xdmod-charts';

/** The chart's class, which chat.css styles in place of the stylesheet Plot would add. */
export const PLOT_CLASS = 'oa-plot';

const LABEL_CHARS = 18;
// About how wide a character of the axis text (12px) is, for margins.
const CHAR_PX = 7;

const NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
// Small averages (0.004 hours) would round to 0 at two decimals.
const SMALL = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 });
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** A value as the table shows it; never "0" for a value that isn't 0. */
export function formatValue(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return value !== 0 && Math.abs(value) < 1 ? SMALL.format(value) : NUMBER.format(value);
}

export const shortLabel = (name: string): string => (name.length > LABEL_CHARS ? `${name.slice(0, LABEL_CHARS - 1)}…` : name);

function tickFormat(values: (number | null)[]): (value: number) => string {
  const max = Math.max(0, ...values.map((v) => Math.abs(v ?? 0)));
  return (value) => (max >= 10_000 ? COMPACT.format(value) : formatValue(value));
}

/** About one value tick per 60px of height, so a taller chart is not crowded with them. */
const valueTicks = (height: number): number => Math.max(3, Math.round(height / 60));

/** Room for the value axis's longest tick label. */
function valueMargin(values: (number | null)[]): number {
  const format = tickFormat(values);
  const max = Math.max(0, ...values.map((v) => v ?? 0));
  return Math.max(36, format(max).length * CHAR_PX + 14);
}

/**
 * Where the dashed tail starts: the period XDMoD's data may only partly
 * cover, else a last period still running. From the period before it on,
 * nothing is settled, so the line is dashed from there.
 */
function dashFrom(view: ChartView, starts: string[]): number | null {
  const last = starts.length - 1;
  const partial = view.caption.partialPeriod ? periodContaining(starts, view.caption.partialPeriod) : -1;
  if (partial >= 1) return partial;
  if (view.caption.incomplete && last >= 1) return last;
  return null;
}

/** A period's start as an axis tick names it, at the chart's unit: "Aug 2026", "Q3 2026", "Oct 18". */
function periodTick(unit: string | undefined): (date: Date) => string {
  return (date) => {
    switch (unit) {
      case 'Year':
        return String(date.getUTCFullYear());
      case 'Quarter':
        return `Q${Math.floor(date.getUTCMonth() / 3) + 1} ${date.getUTCFullYear()}`;
      case 'Month':
        return date.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
      default:
        return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    }
  };
}

/**
 * Ticks on period starts only, as many as fit, evenly spaced; and room on
 * the right for the last one's label.
 */
function periodTicks(view: ChartView, room: number): { ticks: Date[]; format: (date: Date) => string; marginRight: number } {
  const dates = periods(view).map((s) => parseDay(s) ?? new Date(s));
  const format = periodTick(view.caption.unit);
  const label = Math.max(0, ...dates.map((d) => format(d).length)) * CHAR_PX;
  const fit = Math.max(1, Math.floor(room / (label + 16)));
  const step = Math.ceil(dates.length / fit);
  return { ticks: dates.filter((_, i) => i % step === 0), format, marginRight: Math.max(16, Math.ceil(label / 2) + 4) };
}

type Row = { x: Date; y: number | null };

function lineMarks(view: ChartView, dark: boolean): Plot.Markish[] {
  const starts = periods(view);
  const dates = starts.map((s) => parseDay(s) ?? new Date(s));
  const from = dashFrom(view, starts);
  const marks: Plot.Markish[] = [];
  view.series.forEach((s, i) => {
    const stroke = dark ? s.darkColor : s.color;
    const rows: Row[] = dates.map((x, k) => ({ x, y: s.points[k]?.value ?? null }));
    // The SVG as a whole is the image; its parts carry no names of their own.
    const common = { x: 'x', y: 'y', stroke, strokeWidth: 2, strokeLinejoin: 'round', strokeLinecap: 'round', ariaHidden: 'true' } as const;
    // A null value breaks the line; nothing joins across it.
    marks.push(Plot.lineY(from === null ? rows : rows.map((r, k) => (k < from ? r : { ...r, y: null })), { ...common, className: `oa-line oa-s${i}` }));
    if (from !== null) {
      marks.push(Plot.lineY(rows.map((r, k) => (k >= from - 1 ? r : { ...r, y: null })), { ...common, strokeDasharray: '4 4', className: `oa-line oa-dashed oa-s${i}` }));
    }
    // A value with no neighbour on either side draws no line, so it gets a dot.
    const isolated = rows.filter((r, k) => r.y !== null && (rows[k - 1]?.y ?? null) === null && (rows[k + 1]?.y ?? null) === null);
    if (isolated.length > 0) marks.push(Plot.dot(isolated, { x: 'x', y: 'y', r: 3, fill: stroke, className: 'oa-dot', ariaHidden: 'true' }));
  });
  return marks;
}

export interface DrawOptions {
  width: number;
  /** Draw each series in its dark-mode colour. */
  dark: boolean;
  /** The line chart's height; bars take what their count needs. */
  height?: number;
}

/**
 * The chart as an SVG element, named for screen readers by the view's
 * summary. Plot's own <style> element is taken out before the chart is
 * shown: the page's CSP would refuse it, and its rules are in chat.css.
 */
export function drawChart(view: ChartView, { width, dark, height = 240 }: DrawOptions): SVGSVGElement {
  const values = view.kind === 'line' ? view.series.flatMap((s) => s.points.map((p) => p.value)) : view.bars.map((b) => b.value);
  const format = tickFormat(values);
  const common = { width, className: PLOT_CLASS, ariaLabel: view.summary, figure: false } as const;
  let svg: Element;
  if (view.kind === 'line') {
    const marginLeft = valueMargin(values);
    const time = periodTicks(view, width - marginLeft);
    svg = Plot.plot({
      ...common,
      height,
      marginLeft,
      marginRight: time.marginRight,
      x: { type: 'utc', label: null, ticks: time.ticks, tickFormat: time.format },
      y: { grid: true, zero: true, nice: true, label: null, tickFormat: format, ticks: valueTicks(height) },
      marks: [Plot.ruleY([0], { strokeOpacity: 0.3, ariaHidden: 'true' }), ...lineMarks(view, dark)],
    });
  } else {
    const fill = dark ? view.bars[0]?.darkColor : view.bars[0]?.color;
    const names = view.bars.map((b) => b.name);
    // A bar with no value has its label and no bar; the table says "—".
    const data = view.bars.filter((b) => b.value !== null);
    const longest = Math.max(0, ...names.map((n) => shortLabel(n).length));
    if (view.kind === 'bar-ranked') {
      svg = Plot.plot({
        ...common,
        height: names.length * 28 + 44,
        marginLeft: Math.min(Math.round(width * 0.42), longest * CHAR_PX + 14),
        marginRight: 24,
        x: { grid: true, nice: true, label: null, tickFormat: format, ticks: Math.max(2, Math.floor(width / 110)) },
        y: { domain: names, label: null, tickFormat: shortLabel, padding: 0.25 },
        marks: [Plot.barX(data, { x: 'value', y: 'name', fill, className: 'oa-bar', ariaHidden: 'true' }), Plot.ruleX([0], { strokeOpacity: 0.5, ariaHidden: 'true' })],
      });
    } else {
      const left = valueMargin(values);
      // Buckets keep XDMoD's order; labels too wide for their bar are turned.
      const band = (width - left - 16) / Math.max(1, names.length);
      const turned = longest * CHAR_PX > band * 0.9;
      svg = Plot.plot({
        ...common,
        height: height + (turned ? longest * 5 : 0),
        marginLeft: left,
        marginRight: 16,
        marginBottom: turned ? longest * 5 + 18 : 30,
        x: { domain: names, label: null, tickFormat: shortLabel, padding: 0.2, ...(turned ? { tickRotate: -40 } : {}) },
        y: { grid: true, zero: true, nice: true, label: null, tickFormat: format, ticks: valueTicks(height) },
        marks: [Plot.barY(data, { x: 'name', y: 'value', fill, className: 'oa-bar', ariaHidden: 'true' }), Plot.ruleY([0], { strokeOpacity: 0.5, ariaHidden: 'true' })],
      });
    }
  }
  for (const style of svg.querySelectorAll('style')) style.remove();
  svg.setAttribute('role', 'img');
  return svg as SVGSVGElement;
}
