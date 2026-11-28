// A chart payload as xdmod-mcp sends it, with synthetic names.
export function aggregateChart(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    realm: 'Jobs',
    statistic: 'job_count',
    group_by: 'resource',
    dataset_type: 'aggregate',
    requested: { start: '2026-10-01', end: '2026-10-31' },
    counted: { start: '2026-10-01', end: '2026-10-31' },
    last_period_incomplete: false,
    measure: { label: 'Number of Jobs Ended', description: 'The total number of jobs that ended during the selected period.', kind: 'total', missing: 'zero', unit: 'jobs' },
    dimension: { name: 'resource', ordered: false },
    filters: { notes: [] },
    categories: [{ name: 'cluster-zebra', value: 120 }, { name: 'cluster-yak', value: 80 }],
    offset: 0,
    data_through: null,
    data_through_precision: null,
    others_count: 0,
    last_data_period_partial: false,
    has_more: false,
    ranked_by: 'value',
    link: null,
    warnings: [],
    source: 'XDMoD',
    retrieved: '2026-11-27',
    ...extra,
  };
}
