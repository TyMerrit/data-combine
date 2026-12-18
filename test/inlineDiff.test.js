const test = require('node:test');
const assert = require('node:assert');
const load = require('./helpers/load');
const { computeHunks, rebuild, computeCellHunks } = load('extension.js');
const { diffLines } = require('diff');

const cases = [
  ['a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n'],
  ['x\ny\nz', 'x\nz\nw'],
  ['', 'new\nfile\n'],
  ['1\n2\n3\n4\n5\n6\n', '1\n3\n4\nX\n5\n6\n7\n'],
];

test('rebuild reproduces both sides', () => {
  for (const [base, cur] of cases) {
    const parts = diffLines(base, cur);
    const st = { parts, hunks: computeHunks(parts) };
    assert.strictEqual(rebuild(st, h => h.added), cur);
    assert.strictEqual(rebuild(st, h => h.removed), base);
  }
});

test('accepting hunks one by one converges to current; rejecting converges to baseline', () => {
  for (const [base, cur] of cases) {
    const n = computeHunks(diffLines(base, cur)).length;
    let b = base;
    for (let k = 0; k < n; k++) {
      const p = diffLines(b, cur); const hs = computeHunks(p);
      b = rebuild({ parts: p, hunks: hs }, h => (h === hs[0] ? h.added : h.removed));
    }
    assert.strictEqual(b, cur);
    let c = cur;
    for (let k = 0; k < n; k++) {
      const p = diffLines(base, c); const hs = computeHunks(p);
      c = rebuild({ parts: p, hunks: hs }, h => (h === hs[0] ? h.removed : h.added));
    }
    assert.strictEqual(c, base);
  }
});

test('notebook cells: modified, added, removed', () => {
  const C = (kind, source) => ({ kind, source });
  const base = [C('markdown', '# T'), C('code', 'import a\nx=1'), C('code', 'print(x)'), C('code', 'old')];
  const cur = [C('markdown', '# T'), C('code', 'import a\nx=2\ny=3'), C('code', 'new cell'), C('code', 'print(x)')];
  const hs = computeCellHunks(base, cur).map(h => [h.type, h.baseIdx, h.curIdx]);
  assert.deepStrictEqual(hs, [['modified', 1, 1], ['added', 2, 2], ['removed', 3, 4]]);
});
