-- 0039: purchase order lines carry the supplier's wording, not a catalogue product.
--
-- A purchase order is a commercial promise, not an inventory fact. Forcing a product master at
-- order time means either creating dead products for orders that never ship, or blocking the
-- buyer until a catalogue row exists. Instead the line now stores a free-text `description`
-- (what the supplier called the item) and `product_id` becomes nullable; the catalogue product
-- is linked or created when the goods are actually received (server/goods-receipt.ts).
--
-- Same "reference only" rule as the other files here (see migrations/README.md): `db:push` owns
-- the schema, this file documents the change and leaves a database in the same shape. Every
-- statement is idempotent.

ALTER TABLE "purchase_order_items" ALTER COLUMN "product_id" DROP NOT NULL;
ALTER TABLE "purchase_order_items" ADD COLUMN IF NOT EXISTS "description" text NOT NULL DEFAULT '';

-- Backfill existing lines from the product they already point at, so an old order still prints.
UPDATE "purchase_order_items" AS poi
SET "description" = p."name"
FROM "products" AS p
WHERE poi."product_id" = p."id"
  AND (poi."description" IS NULL OR poi."description" = '');

-- A product created automatically at goods receipt needs a category (`products.category_id` is
-- NOT NULL). This is the placeholder it falls back to until someone classifies the product.
INSERT INTO "categories" ("name", "description")
SELECT 'Uncategorized', 'Placeholder category for products created automatically at goods receipt.'
WHERE NOT EXISTS (SELECT 1 FROM "categories" WHERE lower("name") = 'uncategorized');
