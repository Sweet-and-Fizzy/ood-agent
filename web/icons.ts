import { html, type TemplateResult } from 'lit';
import { unsafeSVG } from 'lit/directives/unsafe-svg.js';

export type IconName =
  | 'plus' | 'close' | 'list' | 'back' | 'search' | 'send' | 'stop' | 'copy' | 'check'
  | 'trash' | 'chevron' | 'info' | 'alert' | 'prompt' | 'clock' | 'home' | 'panel' | 'widen' | 'chat' | 'expand' | 'more' | 'pin' | 'archive' | 'download' | 'chart' | 'edit' | 'thumbUp' | 'thumbDown' | 'retry' | 'down' | 'up' | 'end' | 'gear';

// 16px line icons, drawn here so no icon font or sprite is needed. All are
// decorative: whatever an icon means is also said in text or a label.
// The strings are constants of this file, never data.
const F = 'fill="currentColor" stroke="none"';
const PATHS: Record<IconName, string> = {
  plus: '<path d="M8 3v10M3 8h10"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  list: '<path d="M2.5 4h11M2.5 8h11M2.5 12h7"/>',
  back: '<path d="M10 3.5L5.5 8l4.5 4.5"/>',
  search: '<circle cx="7" cy="7" r="4.25"/><path d="M10.2 10.2L13.5 13.5"/>',
  send: '<path d="M8 13V3.2M3.8 7.2L8 3l4.2 4.2"/>',
  down: '<path d="M8 3v9.8M3.8 8.8L8 13l4.2-4.2"/>',
  up: '<path d="M8 13V3.2M3.8 7.2L8 3l4.2 4.2"/>',
  end: '<path d="M8 2.5v8.3M3.8 6.6L8 10.8l4.2-4.2M3.5 13.5h9"/>',
  stop: `<rect x="4" y="4" width="8" height="8" rx="1.5" ${F}/>`,
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/>',
  check: '<path d="M3 8.6l3.1 3.1L13 4.8"/>',
  trash: '<path d="M2.8 4.5h10.4M6.4 4.5V2.6h3.2v1.9M4.3 4.5l.6 8.9h6.2l.6-8.9"/>',
  chevron: '<path d="M6 4l4 4-4 4"/>',
  info: '<circle cx="8" cy="8" r="5.75"/><path d="M8 7.3v3.4M8 5.2v.1"/>',
  alert: '<path d="M8 2.6l5.8 10.2H2.2zM8 6.6v2.9M8 11.2v.1"/>',
  prompt: '<path d="M3 4.5L6.5 8 3 11.5M8.5 12H13"/>',
  clock: '<circle cx="8" cy="8" r="5.75"/><path d="M8 4.8V8l2.2 1.4"/>',
  home: '<path d="M2.5 7.2L8 2.8l5.5 4.4M4 6.2v6.8h3v-3.5h2V13h3V6.2"/>',
  panel: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M9.5 3v10"/>',
  thumbUp: '<path d="M5 7.2V13.5H2.8V7.2zM5 7.2l2.6-4.7c.9 0 1.6.8 1.4 1.7L8.6 6.4h3.6a1.3 1.3 0 0 1 1.3 1.5l-.8 4.4a1.4 1.4 0 0 1-1.4 1.2H5"/>',
  thumbDown: '<path d="M5 8.8V2.5H2.8v6.3zM5 8.8l2.6 4.7c.9 0 1.6-.8 1.4-1.7l-.4-2.2h3.6a1.3 1.3 0 0 0 1.3-1.5l-.8-4.4a1.4 1.4 0 0 0-1.4-1.2H5"/>',
  retry: '<path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.8v2.6h-2.6"/>',
  more: `<circle cx="3.5" cy="8" r="1.1" ${F}/><circle cx="8" cy="8" r="1.1" ${F}/><circle cx="12.5" cy="8" r="1.1" ${F}/>`,
  pin: '<path d="M6 2.5h4M7 2.5v4L4.5 9h7L9 6.5v-4M8 9v4.5"/>',
  archive: '<rect x="2" y="3" width="12" height="3" rx="1"/><path d="M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M6.5 9h3"/>',
  download: '<path d="M8 2.5v8M4.5 7L8 10.5 11.5 7M3 13.5h10"/>',
  chart: '<path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5"/>',
  edit: '<path d="M10.5 2.8l2.7 2.7L6 12.7 2.8 13.2l.5-3.2z"/>',
  chat: '<path d="M2.5 4a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 13.5 4v5.5A1.5 1.5 0 0 1 12 11H6.5L3.5 13.5V11h0A1 1 0 0 1 2.5 10z"/>',
  expand: '<path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9"/>',
  gear: '<circle cx="8" cy="8" r="3.75"/><circle cx="8" cy="8" r="1.5"/><path d="M8 1.5v2.25M8 12.25v2.25M1.5 8h2.25M12.25 8h2.25M3.4 3.4l1.6 1.6M11 11l1.6 1.6M3.4 12.6L5 11M11 5l1.6-1.6"/>',
  widen: '<path d="M2.5 8h11M5 5.5L2.5 8 5 10.5M11 5.5l2.5 2.5-2.5 2.5"/>',
};

function markup(name: IconName): string {
  return `<svg class="ic" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${PATHS[name]}</svg>`;
}

// For Lit templates.
export const icon = (name: IconName): TemplateResult => html`${unsafeSVG(markup(name))}`;

// For DOM built by hand (the markdown renderer).
export function iconNode(name: IconName): Node {
  const template = document.createElement('template');
  template.innerHTML = markup(name);
  return template.content.firstChild as Node;
}
