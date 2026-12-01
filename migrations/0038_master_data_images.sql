-- 0038: pictures for master data records.
--
-- Categories and brands get an optional picture, suppliers an optional logo (a picture of the
-- shop we buy from). Before this, only products could carry an image; the master data screens
-- had no way to store one.
--
-- Same storage rule as `products.image_url` (see 0014): the column holds a short public URL,
-- never a base64 payload. `POST /api/master-data/images` writes the bytes to
-- `uploads/master-data/` and answers with `/uploads/master-data/<file>`, which is what the
-- record stores. An external http(s) URL is accepted too, so a brand logo hosted by the supplier
-- can be linked instead of copied.
--
-- Same "reference only" rule as the other files here (see migrations/README.md): `db:push` owns
-- the schema, this file documents the change. Every statement is idempotent, so re-running it
-- is a no-op.

ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "image_url" text;
ALTER TABLE "brands" ADD COLUMN IF NOT EXISTS "image_url" text;
ALTER TABLE "suppliers" ADD COLUMN IF NOT EXISTS "image_url" text;
