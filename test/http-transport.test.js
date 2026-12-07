// HTTP transport end to end (real mcp-server.js process): with
// MCP_HTTP_RESPONSE=json, initialize and tools/call each come back as a
// single application/json body. The default (sse) path is covered in
// http-concurrency.test.js.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const net = require('node:net');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp-server.js')], {
    env: { ...process.env, MCP_TRANSPORT: 'http', MCP_HTTP_RESPONSE: 'json', PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start within 10s')), 10000);
    child.stderr.on('data', (d) => {
      if (d.toString().includes('MCP server listening')) { clearTimeout(timer); resolve(); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited early: ${code}`)); });
  });
  return { url: `http://127.0.0.1:${port}/mcp`, stop: () => child.kill() };
}

function post(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
}

test('MCP_HTTP_RESPONSE=json: tools/call returns a complete application/json body', async () => {
  const server = await startServer();
  try {
    const res = await post(server.url, {
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_server_info', arguments: {} },
    });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^application\/json/);
    const msg = await res.json();
    assert.strictEqual(msg.id, 7);
    assert.ok(msg.result && Array.isArray(msg.result.content), 'expected a tools/call result');
  } finally {
    server.stop();
  }
});

test('MCP_HTTP_RESPONSE=json: initialize also returns application/json', async () => {
  const server = await startServer();
  try {
    const res = await post(server.url, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^application\/json/);
    const msg = await res.json();
    assert.strictEqual(msg.id, 1);
    assert.ok(msg.result && msg.result.serverInfo, 'expected serverInfo');
  } finally {
    server.stop();
  }
});
