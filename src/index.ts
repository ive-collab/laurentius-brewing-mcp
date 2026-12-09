import { createMcpHandler } from '@modelcontextprotocol/server';
import { BrewfatherClient, encodeBasicCredentials } from './brewfather.ts';
import { createServer } from './mcp.ts';
import type { BrewfatherQuota } from './quota.ts';

export { BrewfatherQuota } from './quota.ts';

interface Env {
  MCP_BEARER_TOKEN?: string;
  BREWFATHER_USER_ID?: string;
  BREWFATHER_API_KEY?: string;
  BREWFATHER_QUOTA: DurableObjectNamespace<BrewfatherQuota>;
  BREWING_DB?: D1Database;
}

const TOKEN_PATTERN = /^[a-fA-F0-9]{64}$/;
const encoder = new TextEncoder();

function respond(status: number, body: object, headers?: HeadersInit) {
  const safeHeaders = new Headers(headers);
  safeHeaders.set('Cache-Control', 'no-store');
  safeHeaders.set('X-Content-Type-Options', 'nosniff');
  return Response.json(body, { status, headers: safeHeaders });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      if (request.method !== 'GET') return respond(405, { error: 'Method not allowed' }, { Allow: 'GET' });
      return respond(200, { status: 'ok' });
    }
    if (url.pathname !== '/mcp') return respond(404, { error: 'Not found' });

    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin) return respond(403, { error: 'Origin not allowed' });
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      return respond(403, { error: 'HTTPS required' });
    }

    const { MCP_BEARER_TOKEN: token, BREWFATHER_USER_ID: userId, BREWFATHER_API_KEY: key } = env;
    if (!token || !TOKEN_PATTERN.test(token)) return respond(503, { error: 'Service unavailable' });
    const submitted = /^Bearer ([a-fA-F0-9]{64})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
    if (!submitted || !crypto.subtle.timingSafeEqual(encoder.encode(submitted), encoder.encode(token))) {
      return respond(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="laurentius-brewing"' });
    }
    if (request.method !== 'POST') return respond(405, { error: 'Method not allowed' }, { Allow: 'POST' });
    if (url.search) return respond(400, { error: 'Query parameters are unsupported' });
    if (!userId || !key || userId.length > 1024 || key.length > 1024 || userId.includes(':')) {
      return respond(503, { error: 'Service unavailable' });
    }

    try {
      const quota = env.BREWFATHER_QUOTA.getByName('brewfather');
      const basic = encodeBasicCredentials(userId, key);
      const client = new BrewfatherClient(basic, quota);
      const secrets = [token, basic, userId, key].sort((a, b) => b.length - a.length);
      const headers = new Headers(request.headers);
      headers.delete('Authorization');
      const safeRequest = new Request(request, { headers });
      const mcp = createMcpHandler(() => createServer(client, secrets), {
        responseMode: 'json',
        maxRequestBodySize: 64 * 1024,
        // SDK diagnostics may contain request data.
        logger: {},
        onerror() {},
      });
      const response = await mcp.fetch(safeRequest);
      const safeResponse = new Response(response.body, response);
      safeResponse.headers.set('Cache-Control', 'no-store');
      safeResponse.headers.set('X-Content-Type-Options', 'nosniff');
      return safeResponse;
    } catch {
      return respond(503, { error: 'Service unavailable' });
    }
  },
} satisfies ExportedHandler<Env>;
