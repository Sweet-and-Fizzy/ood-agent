// Colour arithmetic for the few tokens CSS cannot derive by itself: which
// of black or white reads on a fill, and whether an inherited colour has
// enough contrast to be used as text.

export type Rgb = [number, number, number];

let context: CanvasRenderingContext2D | null = null;

// Any CSS colour the browser understands, as [r, g, b] 0-255.
export function toRgb(color: string): Rgb {
  if (context === null) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    context = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  }
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = '#000';
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

export function luminance([r, g, b]: Rgb): number {
  const [x = 0, y = 0, z = 0] = [r, g, b].map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * x + 0.7152 * y + 0.0722 * z;
}

export function contrast(a: Rgb, b: Rgb): number {
  const [hi = 0, lo = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const mix = (a: Rgb, b: Rgb, amount: number): Rgb => a.map((channel, i) => Math.round(channel + ((b[i] ?? 0) - channel) * amount)) as Rgb;
export const css = ([r, g, b]: Rgb): string => `rgb(${r} ${g} ${b})`;

// White when it reaches 4.5:1 on the fill, otherwise whichever of black or
// white reads better. On a mid blue such as Bootstrap 3's #337ab7 the two
// ratios are within a hair of each other and black wins on the number,
// but white is what reads as intended there.
export function onFill(fill: Rgb): string {
  const white = contrast(fill, [255, 255, 255]);
  if (white >= 4.5) return '#fff';
  return white >= contrast(fill, [0, 0, 0]) ? '#fff' : '#000';
}

// color if it has `ratio` against every background, otherwise color moved
// toward `toward` in steps until it has. Returns null when no change was
// needed.
export function readable(color: Rgb, backgrounds: Rgb[], toward: Rgb, ratio = 4.5): Rgb | null {
  const passes = (candidate: Rgb): boolean => backgrounds.every(background => contrast(candidate, background) >= ratio);
  if (passes(color)) return null;
  for (let step = 1; step <= 10; step++) {
    const candidate = mix(color, toward, step / 10);
    if (passes(candidate)) return candidate;
  }
  return toward;
}
