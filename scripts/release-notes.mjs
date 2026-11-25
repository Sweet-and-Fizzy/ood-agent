// Checks that a version can be released and prints its notes. The version
// must be the one in package.json, and CHANGELOG.md must have a section for
// it, whose text becomes the release notes.
//
// Usage: node scripts/release-notes.mjs 0.1.0
import { readFileSync } from 'node:fs';

const version = process.argv[2] ?? '';
function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`"${version}" is not a version such as 0.1.0`);
const declared = JSON.parse(readFileSync('package.json', 'utf8')).version;
if (declared !== version) fail(`package.json says ${declared}; bump it to ${version} in a pull request first`);

const changelog = readFileSync('CHANGELOG.md', 'utf8');
const heading = new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\] - \\d{4}-\\d{2}-\\d{2}$`, 'm');
const start = changelog.search(heading);
if (start < 0) fail(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section`);
const body = changelog.slice(start).split('\n').slice(1).join('\n');
// The section ends at the next second-level heading, or at the block of
// link definitions that closes the file.
const end = body.search(/^(## |\[[^\]]+\]: )/m);
const notes = (end < 0 ? body : body.slice(0, end)).trim();
if (notes === '') fail(`the CHANGELOG.md section for ${version} is empty`);
// Link definitions live at the end of the file; the ones the notes use go with them.
const definitions = [...changelog.matchAll(/^\[([^\]]+)\]: .*$/gm)].filter(([, label]) => notes.includes(`[${label}]`));
const links = definitions.map(([line]) => line).join('\n');
process.stdout.write(`${notes}${links ? `\n\n${links}` : ''}\n`);
