// Writes THIRD_PARTY_NOTICES: the licence, and any NOTICE file, of every
// package whose code the built bundles contain, as esbuild recorded it in
// build/meta/. Run after `npm run build`. The run fails when a bundled
// package has no licence text, or when a bundle holds code that is neither
// this app's own source nor an installed package.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const META = ['server', 'eval', 'answers', 'probe', 'web', 'page-css'];
const OWN_SOURCE = /^(server|shared|web)\/|^scripts\/probe-model\.mjs$/;
const LICENCE_FILE = /^(licen[cs]e|copying)([.-].*)?$/i;
const NOTICE_FILE = /^notice(\.(md|txt))?$/i;

const unexpected = [];
const packages = new Map();
for (const name of META) {
  const file = join('build', 'meta', `${name}.json`);
  if (!existsSync(file)) throw new Error(`${file} is missing; run \`npm run build\` first`);
  const { inputs } = JSON.parse(readFileSync(file, 'utf8'));
  for (const input of Object.keys(inputs)) {
    const at = input.lastIndexOf('node_modules/');
    if (at < 0) {
      if (!OWN_SOURCE.test(input)) unexpected.push(input);
      continue;
    }
    const parts = input.slice(at + 'node_modules/'.length).split('/');
    const packageName = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    const dir = join(input.slice(0, at), 'node_modules', packageName);
    const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    packages.set(`${packageName}@${version}`, dir);
  }
}

if (unexpected.length > 0) {
  console.error(`Bundled code from outside the app's source and node_modules: ${unexpected.join(', ')}`);
  process.exit(1);
}

const missing = [];
const sections = [];
for (const [id, dir] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const entries = readdirSync(dir);
  const licences = entries.filter((entry) => LICENCE_FILE.test(entry)).sort();
  if (licences.length === 0) {
    missing.push(id);
    continue;
  }
  const texts = [...licences, ...entries.filter((entry) => NOTICE_FILE.test(entry)).sort()].map((entry) =>
    readFileSync(join(dir, entry), 'utf8').trim(),
  );
  const declared = typeof manifest.license === 'string' ? manifest.license : 'see the text below';
  sections.push(`${manifest.name} ${manifest.version}\nLicence: ${declared}\n\n${texts.join('\n\n')}`);
}

if (missing.length > 0) {
  console.error(`No licence text found for: ${missing.join(', ')}`);
  process.exit(1);
}

const rule = `\n\n${'-'.repeat(72)}\n\n`;
const header = `ood-agent's built files (build/server.cjs, public/app.js, public/widget.js and public/app.css) contain code from the packages below, each under its own licence.`;
writeFileSync('THIRD_PARTY_NOTICES', `${header}${rule}${sections.join(rule)}\n`);
console.log(`THIRD_PARTY_NOTICES: ${sections.length} packages`);
