// A chart's CSV and PNG downloads. The PNG carries the chart's title, legend
// and caption, so a copy pasted elsewhere still says what it counts.
import { captionLines, chartCsv, chartFileName, shownCount, type ChartView } from '@connectci/xdmod-charts';
import { PLOT_CLASS, drawChart } from './chart-plot.js';

function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  // Let the click start the download before the URL goes away.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function downloadChartCsv(view: ChartView): void {
  saveBlob(new Blob([chartCsv(view)], { type: 'text/csv;charset=utf-8' }), `${chartFileName(view)}.csv`);
}

/** Greedy word wrap; a word wider than the line gets a line of its own. */
function wrapText(text: string, maxWidth: number, measure: (s: string) => number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && measure(next) > maxWidth) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('The chart could not be drawn as an image.'));
    img.src = src;
  });
}

/**
 * The rules chat.css gives the chart, as text. An image drawn from a blob URL
 * sees no stylesheet of the page, so they go inside the image's own SVG.
 */
function chartRules(root: Node): string {
  const sheets = root instanceof ShadowRoot || root instanceof Document ? [...root.adoptedStyleSheets, ...root.styleSheets] : [];
  const rules: string[] = [];
  for (const sheet of sheets) {
    for (const rule of sheet.cssRules) {
      if (rule instanceof CSSStyleRule && rule.selectorText.includes(`.${PLOT_CLASS}`)) rules.push(rule.cssText);
    }
  }
  return rules.join('\n');
}

const WIDTH = 720;
const SCALE = 2;
const PAD = 16;

/**
 * Saves the chart as a PNG at a set width, in the colours of the page's
 * scheme. `shown` is the chart on the page, whose computed styles give the
 * image its text colour, background and font.
 */
export async function downloadChartPng(view: ChartView, shown: HTMLElement, dark: boolean, name = view.title): Promise<void> {
  const style = getComputedStyle(shown);
  const muted = getComputedStyle(shown.querySelector('.chart-caption p') ?? shown).color;
  const font = style.fontFamily;
  const svg = drawChart(view, { width: WIDTH, dark });
  const height = Number(svg.getAttribute('height'));
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const embedded = document.createElementNS('http://www.w3.org/2000/svg', 'style');
  // The page's own values for what chat.css sets through its variables.
  embedded.textContent = `${chartRules(shown.getRootNode())}\n.${PLOT_CLASS} { color: ${muted}; font-family: ${font}; font-size: 12px; }`;
  svg.prepend(embedded);
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
  let img: HTMLImageElement;
  try {
    img = await loadImage(url);
  } finally {
    URL.revokeObjectURL(url);
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('The chart could not be drawn as an image.');
  const textWidth = WIDTH - PAD * 2;
  const wrap = (text: string, fontSpec: string, indent = 0) => {
    ctx.font = fontSpec;
    return wrapText(text, textWidth - indent, (s) => ctx.measureText(s).width);
  };
  const titleFont = `600 15px ${font}`;
  const legendFont = `13px ${font}`;
  const captionFont = `12px ${font}`;
  const title = wrap(name, titleFont);
  const legend = view.kind === 'line' && view.series.length > 1
    ? view.series.map((s) => ({ color: dark ? s.darkColor : s.color, lines: wrap(s.name, legendFont, 18) }))
    : [];
  const caption = captionLines(view.caption, shownCount(view)).flatMap((line) => wrap(line, captionFont));
  const total = PAD + title.length * 21 + PAD / 2 + legend.reduce((n, e) => n + e.lines.length, 0) * 20 + height + PAD / 2 + caption.length * 17 + PAD;

  canvas.width = WIDTH * SCALE;
  canvas.height = total * SCALE;
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = style.backgroundColor;
  ctx.fillRect(0, 0, WIDTH, total);
  ctx.textBaseline = 'top';
  let y = PAD;
  ctx.font = titleFont;
  ctx.fillStyle = style.color;
  for (const line of title) {
    ctx.fillText(line, PAD, y);
    y += 21;
  }
  y += PAD / 2;
  ctx.font = legendFont;
  for (const entry of legend) {
    ctx.fillStyle = entry.color;
    ctx.fillRect(PAD, y + 6, 12, 3);
    ctx.fillStyle = style.color;
    for (const line of entry.lines) {
      ctx.fillText(line, PAD + 18, y);
      y += 20;
    }
  }
  ctx.drawImage(img, 0, y, WIDTH, height);
  y += height + PAD / 2;
  ctx.font = captionFont;
  ctx.fillStyle = muted;
  for (const line of caption) {
    ctx.fillText(line, PAD, y);
    y += 17;
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('The chart could not be saved as an image.');
  saveBlob(blob, `${chartFileName(view)}.png`);
}
