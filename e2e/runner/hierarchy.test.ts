import assert from 'node:assert/strict';
import { test } from 'node:test';

import { boxById, parseHierarchy, readTreeWith } from './hierarchy';

const tree = (...ids: string[]) =>
  JSON.stringify({
    children: ids.map((id) => ({ attributes: { 'resource-id': id, bounds: '[8,78][44,114]' } })),
  });

test('a line Maestro logs after the tree is not part of it', () => {
  const printed = JSON.stringify(JSON.parse(tree('share-close')), null, 2);
  const logged = '2026-12-22T10:07:06.130354Z Thread-2 ERROR Process failed with exit code 3\n';
  assert.deepEqual(parseHierarchy(`${printed}${logged}`), JSON.parse(printed));
  assert.deepEqual(parseHierarchy(`Running on iPhone\n${printed}\n`), JSON.parse(printed));
  assert.throws(() => parseHierarchy(printed.slice(0, -1)), SyntaxError);
});

// Each read takes the next tree, and the last one repeats.
const screen = (...trees: string[]) => {
  let reads = 0;
  return {
    hierarchy: async () => trees[Math.min(reads++, trees.length - 1)],
    reads: () => reads,
  };
};

test('a read without the share sheet in it is taken again', async () => {
  const device = screen(tree(), tree('share-back'));
  const root = await readTreeWith(device, 'share-back');
  assert.equal(device.reads(), 2);
  assert.equal(boxById(root, 'share-back').top, 78);
});

test('a control that never shows up still fails by name', async () => {
  const root = await readTreeWith(screen(tree('share-add')), 'share-back', 0);
  assert.throws(() => boxById(root, 'share-back'), /expected one #share-back, found 0/);
});
