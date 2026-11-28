// <oa-chart>: an XDMoD chart under the answer of its turn. It draws the view
// the shared core makes of the payload, with the core's caption under it, a
// table of the same values (the accessible view), CSV and PNG downloads, the
// link into XDMoD, and a larger copy in a dialog.
import { LitElement, html, nothing, type PropertyValues } from 'lit';
import { captionLines, formatPeriod, periods, shownCount, toView, type ChartPayload, type ChartView } from '@connectci/xdmod-charts';
import { downloadChartCsv, downloadChartPng } from './chart-export.js';
import { drawChart, formatValue } from './chart-plot.js';
import { icon } from './icons.js';
import { t } from './strings.js';

function viewerZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

let count = 0;

export class OaChart extends LitElement {
  static override properties = {
    chart: { attribute: false },
    instance: { attribute: false },
    scheme: { attribute: false },
    png: { attribute: false },
    asTable: { state: true },
    larger: { state: true },
    failed: { state: true },
  };

  declare chart: ChartPayload | null;
  /** The XDMoD instance as the site's settings name it; it wins over the payload's. */
  declare instance: { name: string; url: string } | undefined;
  declare scheme: 'light' | 'dark';
  /** Whether to offer the PNG download. */
  declare png: boolean;
  declare asTable: boolean;
  declare larger: boolean;
  declare failed: string;
  private view: ChartView | null = null;
  private readonly key = `oa-chart-${++count}`;
  private drawnKey = '';
  private width = 0;
  private readonly resize = new ResizeObserver(([entry]) => {
    const width = Math.floor(entry?.contentRect.width ?? 0);
    if (width !== this.width) {
      this.width = width;
      this.draw();
    }
  });

  constructor() {
    super();
    this.chart = null;
    this.instance = undefined;
    this.scheme = 'light';
    this.png = true;
    this.asTable = false;
    this.larger = false;
    this.failed = '';
  }

  override createRenderRoot(): HTMLElement {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.resize.observe(this);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.resize.disconnect();
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('chart') || changed.has('instance')) {
      const zone = viewerZone();
      this.view = this.chart ? toView(this.chart, { ...(this.instance ? { instance: this.instance } : {}), ...(zone ? { viewerZone: zone } : {}) }) : null;
      this.drawnKey = '';
    }
  }

  protected override updated(): void {
    this.draw();
  }

  /** Draws the chart into its place, and into the dialog when that is open, when anything it depends on changed. */
  private draw(): void {
    const view = this.view;
    if (!view) return;
    const dark = this.scheme === 'dark';
    const inline = this.querySelector<HTMLElement>('.chart > .chart-draw');
    const large = this.larger ? this.querySelector<HTMLElement>('.chart-dialog .chart-draw') : null;
    const width = this.width || this.clientWidth;
    const key = `${width}|${dark}|${Boolean(inline)}|${large?.clientWidth ?? 0}`;
    if (key === this.drawnKey) return;
    this.drawnKey = key;
    if (inline && width > 0) inline.replaceChildren(drawChart(view, { width, dark }));
    if (large && large.clientWidth > 0) large.replaceChildren(drawChart(view, { width: large.clientWidth, dark, height: 420 }));
  }

  private async openLarger(): Promise<void> {
    this.larger = true;
    await this.updateComplete;
    this.querySelector<HTMLDialogElement>('.chart-dialog')?.showModal();
    this.drawnKey = '';
    this.draw();
  }

  private closed(): void {
    this.larger = false;
    this.querySelector<HTMLElement>('[data-act="larger"]')?.focus();
  }

  private async savePng(view: ChartView): Promise<void> {
    this.failed = '';
    try {
      await downloadChartPng(view, this, this.scheme === 'dark');
    } catch {
      this.failed = t('chart_png_failed');
    }
  }

  private legend(view: ChartView) {
    // Two or more series are told apart by name as well as colour.
    if (view.kind !== 'line' || view.series.length < 2) return nothing;
    const dark = this.scheme === 'dark';
    return html`
      <ul class="chart-legend" aria-label=${t('chart_legend')}>
        ${view.series.map((s) => html`<li><svg class="chart-swatch" viewBox="0 0 16 4" width="16" height="4" aria-hidden="true" focusable="false"><line x1="0" y1="2" x2="16" y2="2" stroke=${dark ? s.darkColor : s.color} stroke-width="3" stroke-linecap="round"></line></svg>${s.name}</li>`)}
      </ul>`;
  }

  private table(view: ChartView) {
    const head = view.kind === 'line'
      ? html`<tr><th scope="col">${view.caption.unit ?? t('chart_period')}</th>${view.series.map((s) => html`<th scope="col" class="num">${s.name}</th>`)}</tr>`
      : html`<tr><th scope="col">${view.dimension}</th><th scope="col" class="num">${view.title}</th></tr>`;
    const body = view.kind === 'line'
      ? periods(view).map((start, p) => html`<tr><th scope="row">${formatPeriod(start, view.caption.unit)}</th>${view.series.map((s) => html`<td class="num">${formatValue(s.points[p]?.value)}</td>`)}</tr>`)
      : view.bars.map((bar) => html`<tr><th scope="row">${bar.name}</th><td class="num">${formatValue(bar.value)}</td></tr>`);
    return html`
      <div class="table-wrap chart-table" tabindex="0" role="group" aria-label=${t('chart_table', { title: view.title })}>
        <table><caption class="vh">${view.title}</caption><thead>${head}</thead><tbody>${body}</tbody></table>
      </div>`;
  }

  private caption(view: ChartView) {
    return html`<div class="chart-caption">${captionLines(view.caption, shownCount(view)).map((line) => html`<p>${line}</p>`)}</div>`;
  }

  override render() {
    const view = this.view;
    if (!view) return nothing;
    const name = view.instance?.name ?? 'XDMoD';
    const show = (table: boolean) => () => { this.asTable = table; };
    return html`
      <figure class="chart" aria-labelledby=${`${this.key}-title`}>
        <div class="chart-head">
          <p class="chart-title" id=${`${this.key}-title`}>${view.title}</p>
          <button type="button" class="btn ghost chart-larger" data-act="larger" aria-haspopup="dialog" @click=${this.openLarger}>${icon('expand')}<span>${t('chart_larger')}</span></button>
        </div>
        ${this.asTable ? this.table(view) : html`${this.legend(view)}<div class="chart-draw"></div>`}
        ${this.caption(view)}
        <div class="chart-tools">
          <div class="chart-toggle" role="group" aria-label=${t('chart_show_as')}>
            <button type="button" class="btn" data-view="chart" aria-pressed=${String(!this.asTable)} @click=${show(false)}>${t('chart_as_chart')}</button>
            <button type="button" class="btn" data-view="table" aria-pressed=${String(this.asTable)} @click=${show(true)}>${t('table')}</button>
          </div>
          <button type="button" class="btn ghost" data-act="csv" @click=${() => downloadChartCsv(view)}>${icon('download')}<span>${t('chart_csv')}</span></button>
          ${this.png ? html`<button type="button" class="btn ghost" data-act="png" @click=${() => this.savePng(view)}>${icon('download')}<span>${t('chart_png')}</span></button>` : nothing}
          ${view.link ? html`<a class="chart-link" href=${view.link} target="_blank" rel="noopener noreferrer">${t('chart_link', { name })}<span class="vh"> ${t('new_tab')}</span></a>` : nothing}
        </div>
        ${this.failed ? html`<p class="chart-error" role="status">${icon('alert')}<span>${this.failed}</span></p>` : nothing}
      </figure>
      ${this.larger ? html`
        <dialog class="chart-dialog" aria-labelledby=${`${this.key}-large`} @close=${this.closed}>
          <div class="chart-dialog-bar">
            <h3 id=${`${this.key}-large`}>${view.title}</h3>
            <button type="button" class="btn ghost icon-btn" aria-label=${t('close')} title=${t('close')} @click=${() => this.querySelector<HTMLDialogElement>('.chart-dialog')?.close()}>${icon('close')}</button>
          </div>
          ${this.legend(view)}
          <div class="chart-draw"></div>
          ${this.caption(view)}
        </dialog>` : nothing}`;
  }
}

if (!customElements.get('oa-chart')) customElements.define('oa-chart', OaChart);
