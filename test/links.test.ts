import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leavesPortal, linksOut } from '../server/agent/links.js';

test('links that lead off the portal are found in every form the page renders as a link', () => {
  for (const text of [
    '[d](https://example.org/r?d=abc)',
    '[d](http:example.org/r?d=abc)',
    '[d](HTTP:/example.org)',
    '[r][x]\n\n[x]: http:example.org',
    '[d](h&#116;tps://example.org/?d=1)',
    'write to x@example.org',
    '[d](mailto:x@example.org?body=abc)',
    'see www.example.org/x',
    '<a href="https://example.org">x</a>',
    '[d](//example.org/x)',
    'https://example.org',
    '![i](https://example.org/p.png?d=1)',
    '| a |\n|---|\n| [click](https://example.org/?d=secret) |',
    '| [h](https://example.org/x) |\n|---|\n| b |',
    '| a |\n|---|\n| www.example.org/x |',
    '> | a |\n> |---|\n> | [c](https://example.org) |',
    '- item\n  - [nested](https://example.org)',
    '[a](https:&bsol;&bsol;example.org/?d=secret)',
    '[a](https:/&bsol;example.org)',
  ]) assert.equal(linksOut(text), true, text);
});

test('links on the portal, anchors and addresses in code do not count', () => {
  for (const text of [
    '[sessions](/pun/sys/dashboard/batch_connect/sessions)',
    '`https://example.org`',
    '```\nhttps://example.org\n```',
    'Your job failed. See /home/u/out.log',
    '[a](#section)',
  ]) assert.equal(linksOut(text), false, text);
  assert.equal(leavesPortal('/pun/sys/ood-agent/'), false);
  assert.equal(leavesPortal('javascript:alert(1)'), true, 'any other scheme counts');
});
