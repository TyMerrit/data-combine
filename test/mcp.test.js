const test = require('node:test');
const assert = require('node:assert');
const load = require('./helpers/load');
const { McpServer } = load('mcpServer.js');

const ctx = { extension: { packageJSON: { version: 'test' } }, workspaceState: { get: () => undefined, update() {} }, subscriptions: [] };
const sf = {
  databases: async () => ['ANALYTICS', 'RAW'],
  columns: async () => [{ name: 'USER_ID', type: 'NUMBER', nullable: false, comment: 'id' }],
};
const server = new McpServer(ctx, {}, {}, sf, {}, () => {});
const call = msg => server.handle({ jsonrpc: '2.0', ...msg });

test('initialize negotiates protocol', async () => {
  const r = await call({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.strictEqual(r.result.protocolVersion, '2025-03-26');
  assert.strictEqual(r.result.serverInfo.name, 'data-combine');
});

test('notifications get no reply', async () => {
  assert.strictEqual(await call({ method: 'notifications/initialized' }), undefined);
});

test('tools/list marks write tools', async () => {
  const r = await call({ id: 2, method: 'tools/list' });
  const rw = r.result.tools.filter(t => !t.annotations.readOnlyHint).map(t => t.name).sort();
  assert.deepStrictEqual(rw, ['run_python', 'sql_query']);
});

test('tools/call returns content, errors are tool errors', async () => {
  const ok = await call({ id: 3, method: 'tools/call', params: { name: 'sql_schema', arguments: { target: 'A.B.T' } } });
  assert.match(ok.result.content[0].text, /USER_ID: NUMBER NOT NULL/);
  const unknown = await call({ id: 4, method: 'tools/call', params: { name: 'nope' } });
  assert.strictEqual(unknown.error.code, -32602);
});
