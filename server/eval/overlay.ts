// A fragment of settings merged into the site's settings for one battery run.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { isRecord } from '../settings.js';

/** `base` with `extra` merged in: mappings merge by key, down to any depth; anything else in `extra` replaces. */
export function mergeSettings(base: unknown, extra: unknown): unknown {
  if (!isRecord(base) || !isRecord(extra)) return extra;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) out[key] = Object.hasOwn(base, key) ? mergeSettings(base[key], value) : value;
  return out;
}

/** The YAML mapping in a file; throws an Error saying why when it cannot be read or is not a mapping. */
export function readOverlay(path: string): Record<string, unknown> {
  let fragment: unknown;
  try {
    fragment = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path} cannot be read as YAML (${(error as Error).message})`);
  }
  if (!isRecord(fragment)) throw new Error(`${path} must hold a mapping of settings`);
  return fragment;
}
