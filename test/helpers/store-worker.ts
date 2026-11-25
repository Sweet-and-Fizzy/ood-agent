// Appends twenty run ids tagged argv[4] to conversation argv[3] in the store
// at argv[2], one change at a time.
import { Store } from '../../server/store/conversations.js';

const [root, id, tag] = process.argv.slice(2) as [string, string, string];

async function main(): Promise<void> {
  const store = new Store(root);
  for (let i = 0; i < 20; i += 1) {
    await store.change(id, (c) => {
      c.runIds.push(`${tag}${i}`);
    });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
