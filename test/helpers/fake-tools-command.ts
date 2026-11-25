// Makes an executable that starts the fake tool server, since the agent
// starts its helper as a command with no arguments.
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function fakeToolsCommand(): { command: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ood-agent-tools-'));
  const command = join(dir, 'mcp-stdio');
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${resolve(__dirname, 'fake-tools.js')}"\n`);
  chmodSync(command, 0o755);
  return { command, log };
}
