// MCP_DISABLED_TOOLS hides tools a deployment can't serve — e.g.
// get_estimate_cost on a host without Playwright/Chromium, where every call
// would only return install instructions nobody can act on.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');

const { __test } = require('../mcp-server.js');
const { parseDisabledTools } = __test;

function listTools(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp-server.js')], {
      env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => {
      out += d;
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 2) { child.kill(); resolve({ tools: msg.result.tools.map((t) => t.name), stderr: err }); }
        if (msg.id === 3) { /* handled below */ }
      }
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    setTimeout(() => { child.kill(); reject(new Error(`no tools/list reply; stderr: ${err}`)); }, 10000);
  });
}

test('parseDisabledTools: comma list, trimmed, empty when unset', () => {
  assert.deepStrictEqual([...parseDisabledTools({})], []);
  assert.deepStrictEqual([...parseDisabledTools({ MCP_DISABLED_TOOLS: '' })], []);
  assert.deepStrictEqual([...parseDisabledTools({ MCP_DISABLED_TOOLS: ' get_estimate_cost , import_estimate ' })].sort(), ['get_estimate_cost', 'import_estimate']);
});

test('all 10 tools are listed by default', async () => {
  const { tools } = await listTools({ MCP_DISABLED_TOOLS: '' });
  assert.strictEqual(tools.length, 10);
  assert.ok(tools.includes('get_estimate_cost'));
});

test('a disabled tool is absent from tools/list and from get_server_info', async () => {
  const { tools } = await listTools({ MCP_DISABLED_TOOLS: 'get_estimate_cost' });
  assert.strictEqual(tools.length, 9);
  assert.ok(!tools.includes('get_estimate_cost'));

  const info = JSON.parse((await __test.getServerInfoResult({ MCP_DISABLED_TOOLS: 'get_estimate_cost' })).content[0].text);
  assert.ok(!info.tools.includes('get_estimate_cost'));
  assert.strictEqual(info.tools.length, 9);
});

test('an unknown name is ignored with a warning, not a crash', async () => {
  const { tools, stderr } = await listTools({ MCP_DISABLED_TOOLS: 'no_such_tool' });
  assert.strictEqual(tools.length, 10);
  assert.match(stderr, /MCP_DISABLED_TOOLS.*no_such_tool/);
});
