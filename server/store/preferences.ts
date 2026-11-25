// The user's own choices about the assistant, kept in one small file in
// their home and shared by every portal host.
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeAtomic } from './files.js';

export interface Preferences {
  /** Show every change for approval, even one the site's judge would let run. */
  askEveryTime: boolean;
}

const DEFAULTS: Preferences = { askEveryTime: false };

export function defaultPreferencesPath(home = homedir()): string {
  return join(home, '.config', 'ondemand', 'ood-agent', 'preferences.json');
}

export class PreferenceStore {
  constructor(readonly path: string) {}

  /**
   * The saved preferences. A file that cannot be read or understood asks
   * every time, since that is the choice that cannot surprise the user.
   */
  read(): Preferences {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULTS };
      return { askEveryTime: true };
    }
    try {
      const saved = JSON.parse(text) as { askEveryTime?: unknown };
      return { askEveryTime: saved.askEveryTime !== false };
    } catch {
      return { askEveryTime: true };
    }
  }

  write(preferences: Preferences): Preferences {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    writeAtomic(this.path, `${JSON.stringify({ askEveryTime: preferences.askEveryTime }, null, 2)}\n`);
    return this.read();
  }
}
