CREATE TABLE ingredient_prices (
    id INTEGER PRIMARY KEY,
    ingredient_kind TEXT NOT NULL CHECK (ingredient_kind IN ('fermentable', 'hop', 'yeast', 'misc')),
    brewfather_ingredient_id TEXT NOT NULL CHECK (length(brewfather_ingredient_id) > 0),
    supplier TEXT NOT NULL CHECK (length(supplier) > 0),
    currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
    price_minor_units INTEGER NOT NULL CHECK (price_minor_units >= 0),
    package_quantity_milliunits INTEGER NOT NULL CHECK (package_quantity_milliunits > 0),
    package_unit TEXT NOT NULL CHECK (package_unit IN ('g', 'ml', 'each')),
    effective_at_ms INTEGER NOT NULL CHECK (effective_at_ms >= 0),
    UNIQUE (ingredient_kind, brewfather_ingredient_id, supplier, currency, effective_at_ms)
) STRICT;

CREATE INDEX ingredient_prices_lookup
    ON ingredient_prices (ingredient_kind, brewfather_ingredient_id, currency, effective_at_ms DESC);
