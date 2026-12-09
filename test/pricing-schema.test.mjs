import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

test('the pricing migration stores historical prices and enforces package constraints', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(new URL('../migrations/0001_ingredient_prices.sql', import.meta.url), 'utf8'));
    const addPrice = db.prepare(`
      INSERT INTO ingredient_prices (
        ingredient_kind, brewfather_ingredient_id, supplier, currency,
        price_minor_units, package_quantity_milliunits, package_unit, effective_at_ms
      ) VALUES ('hop', 'h1', 'Supplier', 'HKD', ?, ?, 'g', ?)
    `);
    addPrice.run(210, 28_000, 1000);
    addPrice.run(240, 28_000, 2000);
    assert.throws(() => addPrice.run(250, 0, 3000), /CHECK constraint failed/);
    const row = db.prepare(`
      SELECT price_minor_units FROM ingredient_prices
      WHERE ingredient_kind = ? AND brewfather_ingredient_id = ? AND currency = ? AND effective_at_ms <= ?
      ORDER BY effective_at_ms DESC LIMIT 1
    `).get('hop', 'h1', 'HKD', 1500);
    assert.equal(row.price_minor_units, 210);
  } finally {
    db.close();
  }
});
