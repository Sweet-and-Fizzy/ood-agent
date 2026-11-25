// Takes the lock at argv[2] twenty times, appending "in" and "out" to the log
// at argv[3] while holding it.
import { appendFileSync } from 'node:fs';
import { withLock } from '../../server/store/locks.js';

const [path, log] = process.argv.slice(2) as [string, string];

async function main(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await withLock(path, 10_000, async () => {
      appendFileSync(log, `in ${process.pid}\n`);
      await new Promise((r) => setTimeout(r, 2));
      appendFileSync(log, `out ${process.pid}\n`);
    });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
