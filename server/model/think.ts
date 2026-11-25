// Removes <think>…</think> spans from streamed text. A tag may arrive split
// across chunks, so a possible partial tag is held back until it resolves.
const OPEN = '<think>';
const CLOSE = '</think>';

function partialSuffix(text: string, tag: string): number {
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length--) {
    if (tag.startsWith(text.slice(text.length - length))) return length;
  }
  return 0;
}

export class ThinkFilter {
  private inside = false;
  private held = '';
  private shown = false;

  /** Takes the next chunk and returns the text that may be shown. */
  push(chunk: string): string {
    let input = this.held + chunk;
    this.held = '';
    let out = '';
    while (input !== '') {
      const tag = this.inside ? CLOSE : OPEN;
      const at = input.indexOf(tag);
      if (at >= 0) {
        if (!this.inside) out += input.slice(0, at);
        input = input.slice(at + tag.length);
        this.inside = !this.inside;
        continue;
      }
      const keep = partialSuffix(input, tag);
      if (!this.inside) out += input.slice(0, input.length - keep);
      this.held = input.slice(input.length - keep);
      input = '';
    }
    return this.visible(out);
  }

  /** Returns anything held back once the stream has ended. */
  end(): string {
    const rest = this.inside ? '' : this.held;
    this.held = '';
    return this.visible(rest);
  }

  private visible(text: string): string {
    if (this.shown) return text;
    const trimmed = text.replace(/^\s+/, '');
    if (trimmed !== '') this.shown = true;
    return trimmed;
  }
}
