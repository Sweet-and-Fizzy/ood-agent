// Writes THIRD_PARTY_NOTICES: the licence of every package whose code the
// built bundles contain, as esbuild recorded it in build/meta/. Run after
// `npm run build`. A bundled package with no licence text fails the run,
// so a release never ships code without its notice.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LICENCE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;

function packagesIn(metaFile) {
  const { inputs } = JSON.parse(readFileSync(metaFile, 'utf8'));
  const found = new Map();
  for (const input of Object.keys(inputs)) {
    const at = input.lastIndexOf('node_modules/');
    if (at < 0) continue;
    const parts = input.slice(at + 'node_modules/'.length).split('/');
    const name = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    found.set(name, join(input.slice(0, at), 'node_modules', name));
  }
  return found;
}

const packages = new Map([...packagesIn('build/meta/server.json'), ...packagesIn('build/meta/web.json')]);
const missing = [];
const sections = [];
for (const [name, dir] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const file = readdirSync(dir).find((entry) => LICENCE_FILE.test(entry));
  if (!file) {
    missing.push(`${name}@${manifest.version}`);
    continue;
  }
  const text = readFileSync(join(dir, file), 'utf8').trim();
  sections.push(`${name} ${manifest.version}\nLicence: ${manifest.license}\n\n${text}`);
}

if (missing.length > 0) {
  console.error(`No licence text found for: ${missing.join(', ')}`);
  process.exit(1);
}

const rule = `\n\n${'-'.repeat(72)}\n\n`;
const header = `ood-agent's built files (build/server.cjs and public/app.js) contain code from the packages below, each under its own licence.`;
writeFileSync('THIRD_PARTY_NOTICES', `${header}${rule}${sections.join(rule)}\n`);
console.log(`THIRD_PARTY_NOTICES: ${sections.length} packages`);
