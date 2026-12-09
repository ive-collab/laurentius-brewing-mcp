import { BodyTooLarge, readJson } from './json.ts';
import type { Quota } from './quota.ts';

const API = 'https://api.brewfather.app/v2';
const RESPONSE_LIMIT = 4 * 1024 * 1024;
export const DEFAULT_PAGE_SIZE = 10;
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

type RecordData = Record<string, unknown>;
export type ListPath = '/recipes' | '/batches' | `/inventory/${'fermentables' | 'hops' | 'yeasts' | 'miscs'}`;

export interface PageOptions {
  limit?: number;
  cursor?: string;
  complete?: boolean;
  status?: string;
  inventory_exists?: boolean;
}

export class BrewfatherError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export function encodeBasicCredentials(userId: string, apiKey: string): string {
  const bytes = new TextEncoder().encode(`${userId}:${apiKey}`);
  return btoa(String.fromCharCode(...bytes));
}

function retryAfter(header: string | null, now = Date.now()): number {
  if (!header) return 60;
  const seconds = /^\d+$/.test(header)
    ? Number(header)
    : Math.ceil((Date.parse(header) - now) / 1000);
  return Number.isNaN(seconds) ? 60 : Math.max(1, Math.min(seconds, 86_400));
}

function isRecord(data: unknown): data is RecordData {
  return data !== null && typeof data === 'object' && !Array.isArray(data);
}

function invalidResponse() {
  return new BrewfatherError('invalid_response', 'Brewfather returned an unexpected response.');
}

export class BrewfatherClient {
  private readonly authorization: string;

  constructor(
    encodedCredentials: string,
    private readonly quota: Quota,
    private readonly request: typeof fetch = (...args) => fetch(...args),
  ) {
    this.authorization = `Basic ${encodedCredentials}`;
  }

  async page(path: ListPath, { cursor, limit = DEFAULT_PAGE_SIZE, ...filters }: PageOptions) {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set('start_after', cursor);
    for (const [name, value] of Object.entries(filters)) {
      if (value !== undefined) query.set(name, String(value));
    }
    const items = await this.getList(path, query);
    const lastId = items.at(-1)?._id;
    if (items.length < limit) return { items, next_cursor: null };
    if (typeof lastId !== 'string' || !ID_PATTERN.test(lastId) || lastId === cursor) throw invalidResponse();
    return { items, next_cursor: lastId };
  }

  async detail(resource: 'recipes' | 'batches', id: string): Promise<RecordData> {
    const data = await this.get(`/${resource}/${encodeURIComponent(id)}`);
    if (!isRecord(data)) throw invalidResponse();
    return data;
  }

  async readings(id: string, latest: boolean, offset: number, limit: number) {
    const path = `/batches/${encodeURIComponent(id)}/readings` as const;
    if (latest) {
      const data = await this.get(`${path}/last`);
      if (!isRecord(data)) throw invalidResponse();
      return { items: [data], next_offset: null };
    }
    const data = await this.getList(path);
    const end = offset + limit;
    return { items: data.slice(offset, end), next_offset: end < data.length ? end : null };
  }

  private async getList(path: ListPath | `/batches/${string}/readings`, query?: URLSearchParams): Promise<RecordData[]> {
    const data = await this.get(path, query);
    if (!Array.isArray(data) || !data.every(isRecord)) throw invalidResponse();
    return data;
  }

  private async get(path: ListPath | `/recipes/${string}` | `/batches/${string}`, query?: URLSearchParams) {
    const retry = await this.quota.reserve().catch(() => {
      throw new BrewfatherError('quota_unavailable', 'Brewfather quota coordination is temporarily unavailable.');
    });
    if (retry) throw new BrewfatherError('rate_limited', 'Brewfather request quota is temporarily exhausted.', retry);

    const url = new URL(API + path);
    if (query) url.search = query.toString();
    const signal = AbortSignal.timeout(12_000);
    let response: Response;
    try {
      response = await this.request(url, {
        method: 'GET',
        headers: { authorization: this.authorization, accept: 'application/json' },
        redirect: 'manual',
        cache: 'no-store',
        signal,
      });
    } catch {
      throw this.networkError(signal);
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      switch (response.status) {
        case 400: throw new BrewfatherError('bad_request', 'Brewfather rejected the request. Check the tool arguments and cursor.');
        case 401: throw new BrewfatherError('upstream_auth', 'Brewfather did not accept the configured credentials.');
        case 403: throw new BrewfatherError('upstream_scope', 'The Brewfather key is missing the required read scope.');
        case 404: throw new BrewfatherError('not_found', 'Brewfather could not find the requested record or reading.');
        case 429: {
          const seconds = retryAfter(response.headers.get('Retry-After'));
          await this.quota.pause(seconds).catch(() => undefined);
          throw new BrewfatherError('rate_limited', 'Brewfather is rate limiting requests. Wait before retrying.', seconds);
        }
        default: throw this.networkError(signal);
      }
    }

    try {
      return await readJson(response.body, RESPONSE_LIMIT);
    } catch (error) {
      if (signal.aborted) throw this.networkError(signal);
      if (error instanceof BodyTooLarge) {
        throw new BrewfatherError('response_too_large', 'The Brewfather response exceeded 4 MiB. Use a smaller page or request the latest reading.');
      }
      throw invalidResponse();
    }
  }

  private networkError(signal: AbortSignal) {
    return signal.aborted
      ? new BrewfatherError('upstream_timeout', 'The Brewfather request timed out.')
      : new BrewfatherError('upstream_unavailable', 'Brewfather is temporarily unavailable.');
  }
}
