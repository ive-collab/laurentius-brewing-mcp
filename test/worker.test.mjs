import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';

const token = '0'.repeat(64);
const userId = 'mock_brewfather_account';
const key = 'mock_brewfather_key';
const basic = 'Basic ' + Buffer.from(userId + ':' + key).toString('base64');
const endpoint = 'https://brewing.example/mcp';
const requests = [];
let reply = () => Response.json([{ _id: 'item_1' }]);

const mf = new Miniflare(convertV4MiniflareOptions({
  name: 'brewing-test',
  modules: true,
  scriptPath: 'dist/index.js',
  compatibilityDate: '2026-12-09',
  bindings: { MCP_BEARER_TOKEN: token, BREWFATHER_USER_ID: userId, BREWFATHER_API_KEY: key },
  durableObjects: { BREWFATHER_QUOTA: { className: 'BrewfatherQuota', useSQLite: true } },
  outboundService(request) {
    assert.equal(new URL(request.url).origin, 'https://api.brewfather.app');
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.get('Authorization'), basic);
    requests.push(new URL(request.url));
    return reply();
  },
}));
after(async () => {
  await client.close();
  await mf.dispose();
});

const tokenHeader = { Authorization: 'Bearer ' + token };
const client = new Client({ name: 'integration-test', version: '1.0.0' });
const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
  requestInit: { headers: tokenHeader },
  fetch: (url, init) => mf.dispatchFetch(url, init),
});

test('health and authentication are enforced before reading the body', async () => {
  const health = await mf.dispatchFetch('https://brewing.example/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const anonymous = await mf.dispatchFetch(endpoint, { method: 'POST', body: 'invalid json' });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('WWW-Authenticate'), /^Bearer/);
  for (const [url, method, headers, expected] of [
    [endpoint, 'POST', { Authorization: 'Bearer ' + '1'.repeat(64) }, 401],
    [endpoint, 'POST', { ...tokenHeader, Origin: 'https://other.example' }, 403],
    [endpoint, 'POST', { ...tokenHeader, Origin: 'null' }, 403],
    ['http://brewing.example/mcp', 'POST', tokenHeader, 403],
    [endpoint + '?token=blocked', 'POST', tokenHeader, 400],
    [endpoint, 'GET', tokenHeader, 405],
    ['https://brewing.example/other', 'GET', tokenHeader, 404],
  ]) {
    const response = await mf.dispatchFetch(url, { method, headers });
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  const oversized = await mf.dispatchFetch(endpoint, {
    method: 'POST',
    headers: { ...tokenHeader, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ payload: 'x'.repeat(65_536) }),
  });
  assert.equal(oversized.status, 413);
  assert.equal(requests.length, 0);
});

test('2025 Streamable HTTP initializes through the same authenticated endpoint', async () => {
  const response = await mf.dispatchFetch(endpoint, {
    method: 'POST',
    headers: { ...tokenHeader, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy-test', version: '1.0.0' } },
    }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /laurentius-brewing-assistant/);
});

test('official MCP client discovers all nine read-only tools', async () => {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'get_batch', 'get_fermentables_inventory', 'get_fermentation_readings', 'get_hops_inventory',
    'get_misc_inventory', 'get_recipe', 'get_yeasts_inventory', 'list_batches', 'list_recipes',
  ]);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint));
});

async function call(name, args = {}) {
  return client.callTool({ name, arguments: args });
}

test('maps every tool to a GET route and handles both kinds of pagination', async () => {
  for (const [name, path] of [
    ['list_recipes', '/recipes'], ['list_batches', '/batches'], ['get_fermentables_inventory', '/inventory/fermentables'],
    ['get_hops_inventory', '/inventory/hops'], ['get_yeasts_inventory', '/inventory/yeasts'], ['get_misc_inventory', '/inventory/miscs'],
  ]) {
    const first = await call(name, { limit: 1, complete: true });
    assert.deepEqual(first.structuredContent, { items: [{ _id: 'item_1' }], next_cursor: 'item_1' });
    assert.equal(requests.at(-1).pathname, '/v2' + path);
    assert.equal(requests.at(-1).searchParams.get('limit'), '1');
    assert.equal(requests.at(-1).searchParams.get('complete'), 'true');
  }
  const second = await call('list_batches', { limit: 2, cursor: 'item_1', status: 'Fermenting' });
  assert.deepEqual(second.structuredContent, { items: [{ _id: 'item_1' }], next_cursor: null });
  assert.equal(requests.at(-1).searchParams.get('start_after'), 'item_1');
  assert.equal(requests.at(-1).searchParams.get('status'), 'Fermenting');
  await call('get_hops_inventory', { inventory_exists: true });
  assert.equal(requests.at(-1).searchParams.get('inventory_exists'), 'true');

  reply = () => Response.json({ _id: 'item_1' });
  for (const [name, path] of [['get_recipe', '/recipes/item_1'], ['get_batch', '/batches/item_1']]) {
    assert.deepEqual((await call(name, { id: 'item_1' })).structuredContent, { _id: 'item_1' });
    assert.equal(requests.at(-1).pathname, '/v2' + path);
  }
  const latest = await call('get_fermentation_readings', { batch_id: 'item_1', mode: 'latest' });
  assert.equal(requests.at(-1).pathname, '/v2/batches/item_1/readings/last');
  assert.deepEqual(latest.structuredContent, { items: [{ _id: 'item_1' }], next_offset: null });
  reply = () => Response.json([{ time: 1 }, { time: 2 }, { time: 3 }]);
  const readings = await call('get_fermentation_readings', { batch_id: 'item_1', offset: 1, limit: 1 });
  assert.equal(requests.at(-1).pathname, '/v2/batches/item_1/readings');
  assert.equal(requests.at(-1).search, '');
  assert.deepEqual(readings.structuredContent, { items: [{ time: 2 }], next_offset: 2 });
});

test('rejects malformed arguments and redacts upstream errors and echoed credentials', async () => {
  const baseline = requests.length;
  const invalid = await call('get_batch', { id: '../recipes' }).catch((error) => error);
  assert.ok(invalid instanceof Error || invalid.isError);
  assert.equal(requests.length, baseline);

  for (const [status, code] of [[400, 'bad_request'], [401, 'upstream_auth'], [403, 'upstream_scope'], [404, 'not_found'], [502, 'upstream_unavailable']]) {
    reply = () => new Response(key, { status });
    const result = await call('get_recipe', { id: 'item_1' });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, code);
    assert.ok(!JSON.stringify(result).includes(key));
  }
  reply = () => new Response(null, { status: 302, headers: { Location: 'https://other.example/redirect' } });
  const beforeRedirect = requests.length;
  const redirect = await call('get_recipe', { id: 'item_1' });
  assert.equal(redirect.structuredContent.error.code, 'upstream_unavailable');
  assert.equal(requests.length, beforeRedirect + 1);

  reply = () => Response.json({ notes: `${basic} ${key} ${userId}`, [key]: 'hidden' });
  const echoed = await call('get_recipe', { id: 'item_1' });
  assert.equal(echoed.isError, undefined);
  for (const secret of [basic, key, userId]) assert.ok(!JSON.stringify(echoed).includes(secret));
});

test('honors Brewfather Retry-After and shares its cooldown across calls', async () => {
  reply = () => new Response('private upstream payload', { status: 429, headers: { 'Retry-After': '90' } });
  const throttled = await call('list_recipes');
  assert.equal(throttled.structuredContent.error.retry_after_seconds, 90);
  const baseline = requests.length;
  const blocked = await call('list_batches');
  assert.equal(blocked.structuredContent.error.code, 'rate_limited');
  assert.ok(blocked.structuredContent.error.retry_after_seconds > 0);
  assert.equal(requests.length, baseline);
});

test('the Durable Object admits at most 500 concurrent reservations per rolling hour', async () => {
  const namespace = await mf.getDurableObjectNamespace('BREWFATHER_QUOTA');
  const quota = namespace.get(namespace.idFromName('independent-test-quota'));
  const reservations = await Promise.all(Array.from({ length: 501 }, () => quota.reserve()));
  assert.equal(reservations.filter((wait) => wait === 0).length, 500);
  assert.equal(reservations.filter((wait) => wait > 0 && wait <= 3600).length, 1);
});
