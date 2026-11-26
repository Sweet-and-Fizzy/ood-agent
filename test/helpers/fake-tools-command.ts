// Makes an executable that starts the fake tool server, passing on its
// arguments. Each call makes its own script and call log. A name other than
// ood-api serves that set of tools (FAKE_TOOLS_SET) and writes to its log
// without either reaching it through the environment, since an extra
// server's child is given only the variables the site lists. `env` adds more
// of the fake's own settings to the script, such as FAKE_TOOLS_EXIT.
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function fakeToolsCommand(name = 'ood-api', env: Record<string, string> = {}): { command: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), `ood-agent-tools-${name}-`));
  const command = join(dir, name === 'ood-api' ? 'mcp-stdio' : name);
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const own = name === 'ood-api' ? {} : { FAKE_TOOLS_SET: name, FAKE_TOOLS_LOG: log };
  const exports = Object.entries({ ...own, ...env }).map(([key, value]) => `${key}='${value}'`);
  const script = exports.length > 0 ? `export ${exports.join(' ')}\n` : '';
  writeFileSync(command, `#!/bin/sh\n${script}exec "${process.execPath}" "${resolve(__dirname, 'fake-tools.js')}" "$@"\n`);
  chmodSync(command, 0o755);
  return { command, log };
}
