import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import { BrewfatherError, DEFAULT_PAGE_SIZE, ID_PATTERN } from './brewfather.ts';
import type { BrewfatherClient } from './brewfather.ts';

const recordId = z.string().regex(ID_PATTERN).describe('Brewfather record _id');
const pageSchema = z.strictObject({
  limit: z.number().int().min(1).max(50).default(DEFAULT_PAGE_SIZE),
  cursor: recordId.optional().describe('Use next_cursor from a previous page with the same filters'),
  complete: z.boolean().optional().describe('Include all fields'),
});
const inventorySchema = pageSchema.extend({
  inventory_exists: z.boolean().optional().describe('Set true to show stock quantities above zero only'),
});
const outputSchema = z.record(z.string(), z.unknown());
const detailSchema = z.strictObject({ id: recordId });
const readingsSchema = z.strictObject({
  batch_id: recordId,
  mode: z.enum(['all', 'latest']).default('all'),
  offset: z.number().int().min(0).max(10_000_000).default(0),
  limit: z.number().int().min(1).max(500).default(100),
});
const statuses = ['Planning', 'Brewing', 'Fermenting', 'Conditioning', 'Completed', 'Archived'] as const;
const inventoryTools = [
  ['get_fermentables_inventory', 'fermentables'],
  ['get_hops_inventory', 'hops'],
  ['get_yeasts_inventory', 'yeasts'],
  ['get_misc_inventory', 'miscs'],
] as const;

export function createServer(client: BrewfatherClient, secrets: string[]) {
  const server = new McpServer({
    name: 'laurentius-brewing-assistant',
    title: 'Laurentius Brewing Assistant',
    version: '0.1.0',
  });
  const redact = (value: string) =>
    secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
  function redactData(data: unknown): unknown {
    if (typeof data === 'string') return redact(data);
    if (Array.isArray(data)) return data.map(redactData);
    if (data !== null && typeof data === 'object') {
      return Object.fromEntries(Object.entries(data).map(([key, value]) => [redact(key), redactData(value)]));
    }
    return data;
  }

  function register<Schema extends z.ZodObject>(
    name: string,
    description: string,
    schema: Schema,
    run: (args: z.output<Schema>) => Promise<Record<string, unknown>>,
  ) {
    server.registerTool<typeof outputSchema, z.ZodObject>(name, {
      description,
      inputSchema: schema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async (args) => {
      try {
        const data = redactData(await run(args as z.output<Schema>)) as Record<string, unknown>;
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      } catch (cause) {
        const error = cause instanceof BrewfatherError
          ? { code: cause.code, message: cause.message, retry_after_seconds: cause.retryAfterSeconds }
          : { code: 'internal_error', message: 'The server could not complete the tool call.' };
        const data = { error };
        return { isError: true as const, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      }
    });
  }

  register('list_recipes', 'List one page of Brewfather recipes.', pageSchema, (args) => client.page('/recipes', args));
  register('get_recipe', 'Get a Brewfather recipe by ID.', detailSchema,
    ({ id }) => client.detail('recipes', id));
  register('list_batches', 'List one page of batches, optionally filtered by status.',
    pageSchema.extend({ status: z.enum(statuses).optional() }), (args) => client.page('/batches', args));
  register('get_batch', 'Get a Brewfather batch by ID.', detailSchema,
    ({ id }) => client.detail('batches', id));
  for (const [name, resource] of inventoryTools) {
    register(name, `List one page of Brewfather ${resource} inventory.`, inventorySchema,
      (args) => client.page(`/inventory/${resource}`, args));
  }
  register('get_fermentation_readings',
    'Get a page of logged readings in Brewfather order, or set mode to latest for the last reading. Offset and limit apply to all mode.',
    readingsSchema, ({ batch_id, mode, offset, limit }) => client.readings(batch_id, mode === 'latest', offset, limit));

  return server;
}
