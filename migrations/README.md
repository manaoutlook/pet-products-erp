# Migrations

**`npm run db:push` (`drizzle-kit push`) is the single mechanism that creates and updates
the schema.** It compares `db/schema.ts` with the database and applies the difference,
in development and in CI (`tests/global-setup.ts` runs it before the suites).

## Why there is no Drizzle journal here

`meta/_journal.json` listed only `0000`–`0003` while twelve `.sql` files exist, so
`migrate()` — drizzle's runner, which iterates the journal — applied the first four files
and **silently skipped `0004`–`0011`** (product dimensions and weight, price tiers,
`stock_movements`, `user_sessions`, …). A fresh database set up with `migrate()` was
missing columns that the application writes, and nothing failed loudly.

The journal (and its two stale snapshots) has been removed rather than back-filled: the
snapshots no longer match `db/schema.ts`, `0002` is duplicated by two unrelated files
(`0002_aberrant_ulik.sql`, `0002_inter_store_transfers.sql`), and `drizzle-kit generate`
hangs trying to reconcile the drift. Regenerating a correct history is a separate, larger
job; until then the `.sql` files below are kept as **reference only** — they document how
each change was made, and several are hand-written rather than generated.

## What that means in practice

- New environments: `npm run db:push` (or start the test suite, which pushes for you).
- Changing the schema: edit `db/schema.ts`, then `npm run db:push`.
- Do not run `drizzle-kit migrate`/`generate` against this repository until the history is
  rebuilt; without a journal they cannot represent the current schema.

## The files

| File | Change |
| --- | --- |
| `0000_thankful_wendell_vaughn.sql` | initial generated schema |
| `0001_pos_system_tables.sql` | POS / sales transaction tables |
| `0002_aberrant_ulik.sql` | generated follow-up |
| `0002_inter_store_transfers.sql` | transfer requests, approvals, history |
| `0003_hrbac_schema.sql` | hierarchical roles and permissions |
| `0004_categories_parent_id.sql` | category tree |
| `0005_products_price_tiers.sql` | tiered pricing |
| `0006_products_supplier_id.sql` | product → supplier link |
| `0007_products_dimensions.sql` | packaging dimensions |
| `0008_products_weight_kg.sql` | shipping weight |
| `0009_user_sessions.sql` | Postgres-backed session store |
| `0010_stock_movements.sql` | stock ledger |
| `0011_stock_movements_note.sql` | free-text note on a stock movement |
| `0012_goods_receipts.sql` | goods receipts (GRN): actual delivery date + import costs, and `purchase_order_items.landed_cost_per_unit` |
| `0013_goods_receipt_items.sql` | goods receipt lines: what each receipt covered (partial / multi-shipment deliveries) |
| `0014_products_images.sql` | product pictures: `products.image_url` (featured, shown in the grid) + `products.gallery_images` (up to ten extra picture URLs) |
| `0015_sales_orders_delivery_notes.sql` | sales orders + delivery notes: `sales_orders`, `sales_order_items`, `delivery_notes`, `delivery_note_items` |
| `0016_customer_profiles_customer_type.sql` | customer profiles describe the account, not a pet: `phone_number` → `mobile_number`, `pet_type` → `customer_type` (`B2B` / `B2C`, enforced by a `CHECK`), `pet_birthday` (date) → `land_line_number` (varchar) |
| `0017_normalize_customer_phone_numbers.sql` | strips the separators the legacy rows carried from `customer_profiles.mobile_number` / `land_line_number` (`+84-930-123-456` → `+84930123456`), so a seeded profile can be saved from the edit form |
| `0018_customer_profiles_company_name.sql` | a profile is a company *plus* the person we deal with: `name` → `contact_person`, new nullable `company_name` (empty for a B2C walk-in), matching `sales_orders.company_name` / `.contact_person` |
| `0019_delivery_notes_signed_document.sql` | proof of delivery: `delivery_notes.signed_document_url` (picture of the sheet the customer signed), `signed_document_uploaded_at`, `signed_document_uploaded_by_user_id` - a note without one is "Awaiting signature", with one it is "Signed/Completed" |
| `0020_company.sql` | the company letterhead: one-row `company` table (`company_name`, `registered_address`, `delivery_address`, `tax_id`, pinned to `id = 1` by a `CHECK`). Every printed document and the screen header read it; an incomplete row blocks printing |
| `0021_inventory_transactions.sql` | inventory transaction log: `stock_movements.transaction_type` (audited reason, backfilled for existing rows), `quantity_before`, `import_file_id`, and the `inventory_import_files` table that keeps the original CSV/Excel upload plus its per-row result |
| `0022_vat_invoices_immutable.sql` | VAT invoices and immutable documents: `vat_companies` (CI / HI, the two licensed issuers - the household business may not issue a VAT invoice), `invoice_counters.vat_company_id` (one invoice sequence per company, `CI-…` / `HI-…`), the stored money on `sales_transactions` (`subtotal` / `vat_rate` / `vat_amount` / `total_amount`, backfilled from what existing rows actually charged), `vat_company_id`, `printed_with_vat`, the archived issued document (`archived_document_url` / `archived_at`), and the `sales_transaction_items.product_code` / `description` snapshots that keep a reprint showing the name that was sold |
| `0023_customer_tax_id.sql` | `customer_profiles.tax_id` (mã số thuế): the buyer's tax code, kept on the profile so the POS fills the VAT invoice buyer block from the selected customer instead of the cashier re-typing it. Normalised and shape-checked at the API boundary (`shared/tax-code.ts`); the sale still snapshots it |
| `0024_inventory_supplier_single_source.sql` | inventory supplier is derived from the product: `products.supplier_id` is the single source of truth, `inventory.supplier_id` is a display copy. Repairs rows written before the rule (every stock row had the placeholder "SmartLife1") and is enforced in the API, the inventory/product imports and goods receipt |
| `0025_sales_order_vat_company.sql` | VAT moves to the sales order: `sales_orders.vat_company_id` + the `vat_company_code` / `_name` / `_tax_id` / `_address` letterhead snapshot (printed on the order, its delivery notes and its invoice), `sales_orders.customer_tax_id` (buyer block), `sales_orders.vat_invoice_number` / `vat_invoice_issued_at` (allocated once from the company's own `CI-…` / `HI-…` sequence), and the same company snapshot on `delivery_notes` |
| `0026_vat_company_vat_rate.sql` | each licensed company charges its own rate: `vat_companies.vat_rate` (fraction, `0.0800` = 8%, default 10% - edited as a percentage on the VAT Companies screen) is charged on every invoice that company issues, and is snapshotted onto `sales_orders.vat_rate` when an order is saved so a later rate change cannot rewrite an issued invoice |
| `0027_invoice_payments.sql` | accounts receivable: `invoices` (what is owed, one per sale/order, with the money snapshot) and `invoice_payments` (each receipt, numbered `RCPT-…`, voided rather than deleted) |
| `0028_finance_accounts.sql` | financial accounts: `finance_partners` (whose money it is) and `finance_entries` (expenses, non-sale income, partner deposits/withdrawals - numbered `FIN-…`, direction checked against type, partner fields checked against type, voided rather than deleted). Customer receipts are not copied: `invoice_payments` stays their only home and the report adds the two streams. Existing roles inherit `finance` from their `receipts` grant |
| `0029_vat_margin_settings.sql` | the VAT Margin Calculator's global defaults: `app_settings` (key/value, `value` is TEXT) storing `vat_margin.income_tax_rate` and `vat_margin.default_profit_margin_rate` (92%-98%, default 97%), upserted by `server/vat-margin-settings.ts` and pre-filled on the calculator so two statements cannot disagree. The `vat_margin.default_service_fee_rate` key this file originally created is deleted by `0034` |
| `0032_products_description_unescape_newlines.sql` | product descriptions imported from a supplier catalogue stored escaped line breaks (`\n` as two characters, often after a real CR), which the details dialog rendered verbatim as a stray `\n`. Rewrites the escapes in `products.description` as real newlines; the same normalisation now runs on product create/update and the spreadsheet import (`shared/product-description.ts`) |
| `0033_delivery_note_cancellation.sql` | delivery note cancellation audit trail: `delivery_notes.cancelled_at`, `cancelled_by_user_id` and `cancel_reason`. `status` already allowed `'cancelled'` but nothing wrote it; cancelling now returns the note's units through a `cancel` / `RETURN` stock movement (`server/sales-order-stock.ts`) and is refused for a signed note or a VAT-invoiced order |
| `0034_vat_margin_remove_service_fee.sql` | retires the VAT invoice service fee: deletes `vat_margin.default_service_fee_rate` from `app_settings`. The VAT Margin Calculator no longer has a service-fee field or column; the sales value splits into payback (N) and the VAT company's profit plus income tax (K + L) |
| `0035_role_permissions_new_modules.sql` | backfills the three permission modules that `db:push` cannot touch, because `roles.permissions` is `jsonb NOT NULL` with no default and a missing key is a deny: `vatCompanies` and `companyProfile` copy the role's `masterData` grant, `vatMargin` copies its `orders` grant. Nobody loses a screen on deploy; the Role Permissions screen is where they are tightened (the VAT margin split is partner-only, so a shop may want it off for sales staff) |
| `0037_website_stock_sync.sql` | website stock sync: `website_channels` (one WooCommerce shop, with its API key encrypted by `server/integration-secrets.ts`), `website_product_links` (sku ↔ WooCommerce id, per shop), `website_stock_sync_runs` / `_items` (one row per click of "Sync now" and per product sent, including the shop's own refusal) and `website_stock_state` (the last quantity each shop accepted, so a delta run only sends what changed). Backfills `roles.permissions.websiteSync` for existing roles - read-only by default, full access for admin roles - because `db:push` adds tables but cannot grant a permission |
| `0036_money_on_hand.sql` | money on hand starts from the truth: `opening_balance` becomes a credit entry type (money the shop already had when the books opened - counted in "money on hand", never in income or profit), which means the two `finance_entries` CHECK constraints must accept it. `db:push` does not diff CHECK constraints on an existing database, so they are dropped and recreated here. Also adds `purchase_orders.payment_method`, which `db:push` handles on its own but is included so the file leaves a database in one consistent shape |
| `0038_master_data_images.sql` | optional pictures on master data: `categories.image_url` (category picture), `brands.image_url` (brand picture) and `suppliers.image_url` (supplier logo). Stored as short `/uploads/master-data/<file>` URLs written by `POST /api/master-data/images` - the same rule as `products.image_url`, never a base64 payload |
| `0039_purchase_order_items_free_text.sql` | purchase order lines carry the supplier's wording: `purchase_order_items.description` (NOT NULL, backfilled from the linked product) and `product_id` becomes nullable, so an order no longer needs a catalogue product. The product is linked or created when the goods are received (`server/goods-receipt.ts`); a product minted there needs a category, so an `Uncategorized` category is seeded |

