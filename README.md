# Laurentius Brewing Assistant

Laurentius Brewing Assistant is a TypeScript MCP server for private access to Brewfather API v2. It runs on Cloudflare Workers and uses the official MCP TypeScript SDK. All nine Brewfather tools make HTTPS GET requests.

## Endpoints

| Route | Purpose |
| --- | --- |
| `POST /mcp` | Authenticated Streamable HTTP. The SDK serves current MCP clients and stateless 2025-era clients. |
| `GET /health` | Public liveness check returning `{"status":"ok"}`. It uses zero Brewfather calls and reports Worker availability only. |

Connect a client that supports Streamable HTTP and custom bearer credentials. Use your HTTPS Worker URL ending in `/mcp` and send `Authorization: Bearer <MCP_BEARER_TOKEN>` on every request. Clients that only support interactive OAuth need a separate OAuth gateway or server-side integration. The service is intended for clients trusted with the same Brewfather account. Any client holding the bearer token can read all data allowed by the configured Brewfather scopes.

Standalone GET and DELETE session operations receive HTTP 405. Requests with a browser `Origin` header must match the Worker origin. The intended connection is direct from a native client or a server-side integration.

## Tools

| Tool | Specific arguments | Brewfather v2 route |
| --- | --- | --- |
| `list_recipes` | — | `/recipes` |
| `get_recipe` | `id` | `/recipes/{id}` |
| `list_batches` | Optional `status` | `/batches` |
| `get_batch` | `id` | `/batches/{id}` |
| `get_fermentables_inventory` | Optional `inventory_exists` | `/inventory/fermentables` |
| `get_hops_inventory` | Optional `inventory_exists` | `/inventory/hops` |
| `get_yeasts_inventory` | Optional `inventory_exists` | `/inventory/yeasts` |
| `get_misc_inventory` | Optional `inventory_exists` | `/inventory/miscs` |
| `get_fermentation_readings` | `batch_id`, optional `mode`, `offset`, `limit` | `/batches/{id}/readings` or `/batches/{id}/readings/last` |

- Recipe, batch, and inventory lists accept `limit` (1–50, default 10), `cursor`, and `complete`. Pass `complete: true` for full records. A result contains `items` and `next_cursor`. To continue, reuse the same filters and pass `next_cursor` as `cursor`. Brewfather uses the last `_id` as `start_after`. A full final page can produce a cursor followed by an empty page. Stop when the cursor is null.
- Batch status accepts `Planning`, `Brewing`, `Fermenting`, `Conditioning`, `Completed`, or `Archived`. On inventory lists, `inventory_exists: true` requests positive stock.
- Use the Brewfather `_id` returned in a list as the detail `id` or the readings `batch_id`. Responses retain Brewfather's metric units and field names.
- Readings default to `mode: "all"`, `offset: 0`, and `limit: 100` (1–500). Continue with `next_offset` until it is null. Brewfather returns all readings for the batch in one upstream response. The Worker slices them in API order to keep each MCP result manageable. Each page uses one Brewfather call, and incoming readings can shift pages. Use `mode: "latest"` for a single most recent reading. A latest-reading 404 becomes a `not_found` tool error.
- Clients can read the result from MCP `structuredContent` or its equivalent JSON text. Tool failures use `isError: true` and `error.code`, with a safe message and `retry_after_seconds` when applicable.

## Local development

Use Node.js 24 or later. Tests use the official MCP client, the Wrangler bundle running in local workerd through Miniflare, and a mocked Brewfather API. Cloudflare and Brewfather credentials are unnecessary for the tests.

```sh
npm ci
npm run check
```

To run locally against your Brewfather account, create a dedicated key in Brewfather **Settings → API keys**. Grant `recipes.read`, `batches.read`, and `inventory.read` only. Generate the independent MCP bearer token with `openssl rand -hex 32`, copy `.dev.vars.example` to `.dev.vars`, and fill it with your token, Brewfather user ID, and API key. Keep the file private and restrict its permissions with `chmod 600 .dev.vars`.

```sh
npm run dev
curl --fail http://localhost:8787/health
```

For an authenticated smoke test, configure your MCP client with `http://localhost:8787/mcp` and the token from `.dev.vars`. Initialize the connection, list tools, then call `list_recipes` with `{"limit":1}`. Use HTTPS for any non-loopback connection.

## Deploy to Cloudflare

1. Sign in with `npx wrangler login`. Enable a `workers.dev` subdomain for your account, or configure a Cloudflare custom domain for the Worker.
2. Use a production bearer token and a Brewfather key dedicated to this integration. Create a restricted, ignored `.env.production` file with the same three names as `.dev.vars.example`. Use environment-specific credentials if you run multiple deployments with independent quotas.
3. Run `npm run deploy -- --secrets-file .env.production` to upload code and the three Worker secrets. Wrangler creates the SQLite Durable Object class from the migration in `wrangler.jsonc`. Remove the temporary local production secret file after deployment if it is no longer needed.
4. Read the HTTPS URL printed by Wrangler. Check `/health`, confirm unauthenticated requests to `/mcp` return 401, then repeat the authenticated smoke test with the production HTTPS endpoint.

Subsequent code-only deployments use `npm run deploy`. Rotate credentials with `npx wrangler secret put MCP_BEARER_TOKEN` or `npx wrangler secret put BREWFATHER_API_KEY`. For a client-token rotation, update each client to the new token. For a Brewfather rotation, verify the new read-only key, then revoke the previous key in Brewfather. Store actual values in Cloudflare secrets and your client's credential store.

## Request and rate-limit behavior

- The Worker compares a 256-bit random bearer token with Cloudflare's constant-time primitive before admitting MCP requests. The inbound bearer token is stripped before passing the request to the SDK. The outbound Basic credentials are sent only to the fixed Brewfather API, with redirects rejected.
- The Worker sets `Cache-Control: no-store` on its responses. It discards upstream error bodies, redacts configured credentials from successful tool results, and suppresses SDK diagnostics and Worker observability by default. Keep sensitive headers out of any proxy access logs added around the Worker.
- The SDK caps MCP request bodies at 64 KiB. Brewfather calls use a 12-second timeout and a 4 MiB decoded JSON body cap. For a large list response, use a smaller page or the default partial record. For oversized fermentation histories, request the latest reading.
- One SQLite-backed Durable Object enforces a rolling budget of 500 Brewfather requests per hour across this Worker deployment. Every outbound attempt consumes one reservation. Brewfather may return 429 earlier, such as when another integration uses the same key. The Worker shares a cooldown based on the upstream `Retry-After` header, accepting both seconds and HTTP dates. Missing or invalid values use 60 seconds. The cooldown is capped at 24 hours. The Worker returns a `rate_limited` tool error and makes no automatic retries. Wait the reported duration before retrying.
- `upstream_auth` usually means the Brewfather user ID or key is invalid. `upstream_scope` means the key lacks the required read scope. `quota_unavailable` indicates a Durable Object binding or runtime issue. `upstream_unavailable` and `upstream_timeout` indicate a transient upstream or network failure. The public health endpoint can remain green in these cases.

## Architecture and future D1 costing

`src/index.ts` authenticates and routes HTTP requests. `src/mcp.ts` defines the MCP contracts and maps them to `src/brewfather.ts`, the GET-only Brewfather client. `src/quota.ts` coordinates upstream request reservations. No pricing feature or database connection is required for this release.

The future pricing store has an optional `BREWING_DB` binding and a starter versioned migration in `migrations/`. The schema stores supplier-specific historical prices keyed by Brewfather ingredient type and ID. It stores money in currency minor units and package quantity in thousandths of grams, milliliters, or units. A future calculation can select a price effective at brew time, convert the recipe quantity to the matching package unit, and apportion the package price. Keep the calculations and D1 queries behind a separate pricing service. Store local prices in D1 while continuing to read ingredient and recipe data from Brewfather.

When enabling D1, run `npx wrangler d1 create laurentius-brewing-pricing`. Add the returned UUID to `wrangler.jsonc` using a binding of this form.

```json
{
  "d1_databases": [{
    "binding": "BREWING_DB",
    "database_name": "laurentius-brewing-pricing",
    "database_id": "REPLACE_WITH_RETURNED_UUID",
    "migrations_dir": "migrations"
  }]
}
```

Apply the migration with `npx wrangler d1 migrations apply laurentius-brewing-pricing --local` for local development or the same command with `--remote` for production.

## References

- [Brewfather API v2](https://docs.brewfather.app/api)
- [Official MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Cloudflare D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)
