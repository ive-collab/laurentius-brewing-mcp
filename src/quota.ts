import { DurableObject } from 'cloudflare:workers';

const WINDOW_MS = 60 * 60 * 1000;
const CALLS_PER_HOUR = 500;

export interface Quota {
  reserve(): Promise<number>;
  pause(seconds: number): Promise<void>;
}

/** A single object coordinates all outbound calls made by this deployment. */
export class BrewfatherQuota extends DurableObject<unknown> implements Quota {
  private get sql() {
    return this.ctx.storage.sql;
  }

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.sql.exec('CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY, sent_at INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS requests_sent_at ON requests (sent_at)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS cooldown (id INTEGER PRIMARY KEY, until_ms INTEGER NOT NULL)');
  }

  async reserve(): Promise<number> {
    const now = Date.now();
    // No await between checking and reserving the slot.
    this.sql.exec('DELETE FROM requests WHERE sent_at <= ?', now - WINDOW_MS);
    const cooldown = this.sql.exec<{ until_ms: number }>('SELECT until_ms FROM cooldown WHERE id = 1').toArray()[0];
    const { count, oldest } = this.sql.exec<{ count: number; oldest: number | null }>(
      'SELECT COUNT(*) AS count, MIN(sent_at) AS oldest FROM requests',
    ).one();

    const overQuotaUntil = count >= CALLS_PER_HOUR && oldest !== null ? oldest + WINDOW_MS : 0;
    const blockedUntil = Math.max(cooldown?.until_ms ?? 0, overQuotaUntil);
    if (blockedUntil > now) return Math.ceil((blockedUntil - now) / 1000);

    this.sql.exec('INSERT INTO requests (sent_at) VALUES (?)', now);
    return 0;
  }

  async pause(seconds: number): Promise<void> {
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86_400) return;
    this.sql.exec(
      'INSERT INTO cooldown (id, until_ms) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)',
      Date.now() + seconds * 1000,
    );
  }
}
