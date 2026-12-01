// HTTP transport under overlapping requests, in both response modes.
//
// Hosted runtimes can send requests that overlap a running tool call — e.g.
// a periodic MCP `ping` to /mcp. The handler used to share one McpServer
// and call server.close() on every POST, so the overlapping request tore
// down the in-flight call's transport: the tool still ran and its write
// still committed, but its result went to the newer transport. Under SSE
// the caller got 200 with an empty body; under JSON it got no response.
//
// Estimate state lives in the store, not in the McpServer or the
// connection, so a per-request server must still let create → add → add
// build one estimate across separate HTTP requests.
const { test } = require('node:test');
const assert = require('node:assert');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const { __test } = require('../mcp-server.js');
const { createHttpApp, buildServer, httpResponseMode } = __test;

const SKIP_NETWORK = process.env.SKIP_NETWORK === '1';
const MODES = ['sse', 'json'];

function listen(app) {
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function stop(srv) {
  srv.closeAllConnections();
  srv.close();
}

// Parses either response shape into the JSON-RPC message (or null if empty).
function parseBody(contentType, text) {
  if (!text) return null;
  if ((contentType || '').includes('text/event-stream')) {
    const data = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    return data.length ? JSON.parse(data[data.length - 1]) : null;
  }
  return JSON.parse(text);
}

async function rpc(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000), // a stolen response never arrives; fail instead of hanging the run
  });
  const text = await res.text();
  return { status: res.status, contentType: res.headers.get('content-type'), body: parseBody(res.headers.get('content-type'), text) };
}

const PING = { jsonrpc: '2.0', id: 1, method: 'ping' };

function slowServerFactory(ms) {
  return () => {
    const s = new McpServer({ name: 'test', version: '0' });
    s.tool('slow', 'sleeps then answers', {}, async () => {
      await new Promise((r) => setTimeout(r, ms));
      return { content: [{ type: 'text', text: 'slow-done' }] };
    });
    return s;
  };
}

for (const mode of MODES) {
  test(`[${mode}] a ping arriving mid tool call does not steal the call's result`, async () => {
    const srv = await listen(createHttpApp(slowServerFactory(300), { responseMode: mode }));
    const url = `http://127.0.0.1:${srv.address().port}/mcp`;
    try {
      const call = rpc(url, { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'slow', arguments: {} } });
      await new Promise((r) => setTimeout(r, 100)); // ping lands while `slow` is sleeping
      const ping = await rpc(url, PING);
      assert.strictEqual(ping.status, 200);
      assert.deepStrictEqual(ping.body, { jsonrpc: '2.0', id: 1, result: {} });

      const res = await call;
      assert.strictEqual(res.status, 200);
      assert.ok(res.body, 'tool call got a non-empty response');
      assert.strictEqual(res.body.id, 42);
      assert.strictEqual(res.body.result.content[0].text, 'slow-done');
    } finally {
      stop(srv);
    }
  });

  test(`[${mode}] many overlapping tool calls each get their own result`, async () => {
    const srv = await listen(createHttpApp(slowServerFactory(150), { responseMode: mode }));
    const url = `http://127.0.0.1:${srv.address().port}/mcp`;
    try {
      const calls = [];
      for (let i = 0; i < 10; i++) {
        calls.push(rpc(url, { jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name: 'slow', arguments: {} } }));
        await new Promise((r) => setTimeout(r, 10));
      }
      const results = await Promise.all(calls);
      results.forEach((r, i) => {
        assert.strictEqual(r.status, 200);
        assert.ok(r.body, `call ${i} got a non-empty response`);
        assert.strictEqual(r.body.id, 100 + i);
        assert.strictEqual(r.body.result.content[0].text, 'slow-done');
      });
    } finally {
      stop(srv);
    }
  });
}

test('response mode sets the content type', async () => {
  for (const [mode, type] of [['sse', /^text\/event-stream/], ['json', /^application\/json/]]) {
    const srv = await listen(createHttpApp(slowServerFactory(0), { responseMode: mode }));
    try {
      const r = await rpc(`http://127.0.0.1:${srv.address().port}/mcp`, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'slow', arguments: {} } });
      assert.match(r.contentType || '', type, `${mode} → ${r.contentType}`);
      assert.strictEqual(r.body.result.content[0].text, 'slow-done');
    } finally {
      stop(srv);
    }
  }
});

test('MCP_HTTP_RESPONSE: default sse, accepts json, falls back to sse on junk', () => {
  assert.strictEqual(httpResponseMode({}), 'sse');
  assert.strictEqual(httpResponseMode({ MCP_HTTP_RESPONSE: 'json' }), 'json');
  assert.strictEqual(httpResponseMode({ MCP_HTTP_RESPONSE: 'JSON' }), 'json');
  assert.strictEqual(httpResponseMode({ MCP_HTTP_RESPONSE: 'sse' }), 'sse');
  assert.strictEqual(httpResponseMode({ MCP_HTTP_RESPONSE: 'xml' }), 'sse');
});

test('buildServer returns a fresh server each time', () => {
  assert.notStrictEqual(buildServer(), buildServer());
});

test('create → add → add across separate HTTP requests builds one estimate', { skip: SKIP_NETWORK && 'network (service definitions)' }, async () => {
  const srv = await listen(createHttpApp(buildServer));
  const url = `http://127.0.0.1:${srv.address().port}/mcp`;
  const call = (id, name, args) => rpc(url, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  try {
    const created = await call(1, 'create_estimate', { name: 'http-sequence' });
    const estimateId = JSON.parse(created.body.result.content[0].text).estimate_id;
    assert.ok(estimateId, 'create_estimate returned an id');

    const lambda = (description) => JSON.stringify([{
      service: 'aWSLambda',
      config: { region: 'us-east-1', description, numberOfRequests: { value: '1', unit: 'millionPerMonth' } },
    }]);
    for (const [id, d] of [[2, 'first'], [3, 'second']]) {
      const added = await call(id, 'add_service', { estimate_id: estimateId, services: lambda(d) });
      const results = JSON.parse(added.body.result.content[0].text);
      assert.ok(results.every((r) => r.success), `add_service #${id} succeeded: ${added.body.result.content[0].text}`);
    }

    const stored = await __test.store.get(estimateId);
    const descriptions = Object.values(stored.toJSON ? stored.toJSON().services : stored.services).map((s) => s.description);
    assert.deepStrictEqual(descriptions.sort(), ['first', 'second']);
  } finally {
    stop(srv);
  }
});
