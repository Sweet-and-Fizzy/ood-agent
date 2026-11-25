// Takes a conversation's run lock in a separate process, prints "held", and
// keeps it until stdin closes.
import { Store } from '../../server/store/conversations.js';

const [root, id] = process.argv.slice(2) as [string, string];

void (async () => {
  const release = await new Store(root).runLock(id);
  process.stdout.write(release ? 'held\n' : 'busy\n');
  process.stdin.resume();
  process.stdin.on('end', () => {
    release?.();
    process.exit(0);
  });
})();
