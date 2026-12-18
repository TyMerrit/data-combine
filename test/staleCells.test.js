const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const load = require('./helpers/load');
const { StaleCells } = load('staleCells.js');

const h = s => crypto.createHash('sha1').update(s).digest('hex');

test('re-run and edits propagate staleness downstream only', async () => {
  const src = ['import pandas as pd', 'df = pd.DataFrame({"x":[1]})', 'df["y"] = df.x * 2', 'm = df.y.mean()', 'print(m)', 'z = 5'];
  const cells = src.map((_, i) => ({ index: i, kind: 2, document: { uri: { toString: () => 'c' + i }, getText: () => src[i] } }));
  const nb = { uri: { toString: () => 'nb' }, getCells: () => cells, cellAt: i => cells[i] };
  const ctx = { asAbsolutePath: p => path.join(__dirname, '..', p), subscriptions: [] };
  const s = new StaleCells(ctx, () => {});
  cells.forEach((c, i) => s.runs.set('c' + i, { t: i + 1, hash: h(src[i]) }));

  await s.recompute(nb);
  assert.deepStrictEqual(s.staleIndices(nb), []);

  s.runs.set('c2', { t: 10, hash: h(src[2]) });             // re-run cell 3
  await s.recompute(nb);
  assert.deepStrictEqual(s.staleIndices(nb), [3, 4]);
  assert.deepStrictEqual(s.info(nb, 3), { reason: 'upstream', via: 2, names: ['df'] });

  src[1] = 'df = pd.DataFrame({"x":[2]})';                   // edit cell 2 (e.g. by Claude)
  await s.recompute(nb);
  assert.deepStrictEqual(s.staleIndices(nb), [1, 2, 3, 4]);
  assert.strictEqual(s.info(nb, 1).reason, 'edited');
});
