import { createServer, type Server } from "http";
// `Express` is a TYPE, not the global namespace: without this import `app: Express` falls back to
// the ambient `Express` namespace, `app` becomes `any`, and every `(req, res)` handler below loses
// its contextual typing (193 implicit-any errors).
import type { Express } from "express";
import { setupAuth } from "./auth";
import { registerStoreRoutes } from "./routes/stores";
import { registerCompanyRoutes } from "./routes/company";
import { registerVatCompanyRoutes } from "./routes/vat-companies";
import { registerSalesOrderRoutes, registerSalesOrderWriteRoutes } from "./routes/sales-orders";
import { registerDeliveryNoteRoutes } from "./routes/delivery-notes";
import { registerFinanceRoutes } from "./routes/finance";
import { registerAttachmentRoutes } from "./routes/attachments";
import { registerVatMarginRoutes } from "./routes/vat-margin";
import { registerWebsiteSyncRoutes } from "./routes/website-sync";
import { db } from "@db";
import {
  buildProductDeletionError,
  describeProductDeletionBlockers,
  getProductDeletionBlockers,
  hasProductDeletionBlockers,
} from "./product-delete";
import {
  products, inventory, orders, orderItems, users,
  roles, stores, userStoreAssignments, regions,
  categories, brands, suppliers, purchaseOrders,
  purchaseOrderItems, purchaseOrderActions, goodsReceipts, customerProfiles, insertCustomerProfileSchema,
  insertPurchaseOrderActionSchema, selectPurchaseOrderActionSchema,
  insertUserSchema, updateUserSchema, salesTransactions, salesTransactionItems,
  salesTransactionActions, invoiceCounters,
  transferRequests, transferRequestItems, transferActions, transferHistory,
  insertTransferRequestSchema, insertTransferRequestItemSchema, insertTransferActionSchema,
  selectTransferRequestSchema, selectTransferRequestItemSchema,
  stockMovements, inventoryImportFiles, INVENTORY_TRANSACTION_TYPES
} from "@db/schema";
import { sql } from "drizzle-orm";
import { eq, and, or, desc, gte, lt, isNull, gt } from "drizzle-orm";
import { requireRole, requireAuth, requirePermission } from "./middleware";
import { checkHierarchicalPermission, isAdminRole } from "../shared/permissions";
import {
  BACK_DATED_PURCHASE_ORDER_MESSAGE,
  isBackDatedPurchaseOrderDate,
} from "../shared/purchase-order-dates";
import { vietnamDayOf } from "../shared/vietnam-day";
import { PAYMENT_METHODS } from "../shared/invoice-payment";
import { normalizeDescriptionNewlines } from "@shared/product-description";
import { importProducts } from "./product-import";
import { importInventory } from "./inventory-import";
import {
  InventoryImportFileError,
  saveInventoryImportFile,
  type StoredInventoryImportFile,
} from "./inventory-import-files";
import { importBrands, importCategories, importSuppliers } from "./master-data-import";
import {
  bulkDeleteBrands,
  bulkDeleteCategories,
  bulkDeleteSuppliers,
} from "./master-data-bulk-delete";
import { z } from "zod";
import { validateBody, validateParams, idParamSchema } from "./validate";
import { resolveScope, scopeDenies, scopeStoreFilter } from "./scoping";
import { getDashboardStats, getOrderTrend } from "./dashboard-stats";
import { getStorePerformance } from "./store-performance";
import {
  applyStockChange,
  recordOpeningStock,
  recordStockMovement,
  recordStockMovements,
  StockError,
} from "./stock-ledger";
import { adjustStock, listStockTake } from "./stock-adjust";
import { listInventoryTransactions } from "./inventory-transactions";
import { crypto } from "./auth";
import { createSale, refundSale, cancelSale, SaleError } from "./sales";
import {
  InvoiceError,
  backfillInvoices,
  cancelInvoice,
  getInvoice,
  listInvoices,
} from "./invoices";
import {
  getPayment,
  listInvoicePayments,
  listReceipts,
  recordPayment,
  voidPayment,
} from "./payments";
import {
  InvoiceDocumentError,
  archiveIssuedInvoiceDocument,
  buildInvoicePayload,
} from "./invoice-documents";
import { generateInventoryBarcode, generateOrderNumber, generateTransferNumber } from "./numbering";
import {
  movePurchaseOrderExpenseDate,
  postPurchaseOrderExpense,
  setPurchaseOrderExpensePaymentMethod,
  voidPurchaseOrderExpense,
} from "./purchase-order-finance";
import { inventoryTypeForStore } from "./inventory-type";
import { receiveGoods } from "./goods-receipt";
import {
  MAX_GALLERY_IMAGES,
  ProductImageError,
  isMasterDataImageUrl,
  isProductImageUrl,
  saveMasterDataImage,
  saveProductImage,
} from "./product-images";

/**
 * Picture URL of a master data record (category picture, brand picture, supplier logo).
 * Set by POST /api/master-data/images, which stores the file and returns the short URL;
 * an external http(s) image is accepted too. Declared at module scope because the
 * category/brand/supplier endpoints are registered before the products block.
 */
const masterDataImageUrlSchema = z
  .string()
  .trim()
  .min(1, "Picture URL cannot be empty")
  .max(500, "Picture URL is too long")
  .refine(isMasterDataImageUrl, {
    message: "Picture URL must be an upload (/uploads/master-data/...) or an http(s) URL",
  });

/**
 * Reads `imageUrl` from a master data request body.
 *
 * `undefined` means "the client did not send the field" (an update leaves the stored
 * picture untouched); `null`/"" means "remove the picture". Anything else must be a
 * valid upload URL.
 *
 * Exported for tests: it is the one place that decides between "leave", "clear" and
 * "store", so a change here silently changes every PUT /api/categories|brands|suppliers.
 */
export function parseMasterDataImageUrl(value: unknown):
  | { ok: true; value: string | null | undefined }
  | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === "") return { ok: true, value: null };

  const parsed = masterDataImageUrlSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.errors[0]?.message ?? "Invalid picture URL" };
  }
  return { ok: true, value: parsed.data };
}

// Schema validations
const createPurchaseOrderSchema = z.object({
  supplierId: z.number().positive("Supplier ID is required"),
  // AI Agent Note: destinationStoreId is the specific Warehouse (Store Type WAREHOUSE) receiving the goods.
  destinationStoreId: z.number().positive("Destination Warehouse is required").optional(),
  deliveryDate: z.string().datetime("Valid delivery date is required"),
  // How the supplier is paid. It decides which line of "money on hand" the order's expense lands
  // in, so it belongs on the order rather than being assumed. Old clients omit it; CASH is what
  // every order meant before the field existed.
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  notes: z.string().optional(),
  items: z.array(z.object({
    // The supplier's own wording for the line. This is what the PO prints and what the goods
    // receipt turns into a product master, so it is the one field a line cannot do without.
    description: z.string().trim().min(1, "Item description is required").max(500, "Description is too long"),
    // Optional link to a catalogue product (a reorder, or a line the buyer already matched).
    // Left out when the buyer is ordering something the catalogue does not have yet.
    productId: z.number().positive("Product ID must be positive").optional(),
    quantity: z.number().positive("Quantity must be positive"),
    unitPrice: z.number().positive("Unit price must be positive"), // VND amount
  })).min(1, "At least one item is required"),
});

const updatePurchaseOrderSchema = z.object({
  status: z.enum(['pending', 'confirmed', 'shipped', 'delivered', 'cancelled']),
  deliveryDate: z.string().datetime().optional(),
  notes: z.string().optional(),
});

// Body of PUT /api/purchase-orders/:id - correcting the dates (and the note) of an order that
// already exists. `orderDate` is the day the order was actually placed: it is what the list, the
// printed order and the Finance period of the order's expense all read. Every field is optional
// so the dialog can send just what changed, but sending none of them is a mistake worth a 400.
const editPurchaseOrderSchema = z
  .object({
    orderDate: z.string().datetime().optional(),
    deliveryDate: z.string().datetime().optional(),
    // Correcting how the order was paid also corrects the expense that posted for it, so the
    // cash/bank split of "money on hand" keeps matching the order.
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
    notes: z.string().max(2000, "Note is too long").nullable().optional(),
  })
  .refine(
    (value) =>
      value.orderDate !== undefined ||
      value.deliveryDate !== undefined ||
      value.paymentMethod !== undefined ||
      value.notes !== undefined,
    { message: "Nothing to change" }
  );

// Body of POST /api/purchase-orders/:id/goods-receipt: the figures that only exist once the
// goods physically arrive. Every fee is optional and defaults to 0, so a domestic delivery
// with no customs costs still just needs the actual date.
//
// `items` is what this shipment carried. Leaving it out means "everything still outstanding",
// which keeps the old one-click complete delivery working.
const goodsReceiptSchema = z.object({
  actualDeliveryDate: z.string().datetime("Valid actual delivery date is required"),
  shippingFee: z.number().min(0, "Shipping fee cannot be negative").default(0),
  customsDuty: z.number().min(0, "Customs duty cannot be negative").default(0),
  customsTax: z.number().min(0, "Customs tax cannot be negative").default(0),
  brokerageFee: z.number().min(0, "Brokerage fee cannot be negative").default(0),
  additionalFee: z.number().min(0, "Additional fee cannot be negative").default(0),
  additionalFeeNote: z.string().max(500).optional(),
  notes: z.string().max(2000).optional(),
  items: z
    .array(
      z.object({
        itemId: z.number().int().positive("Line id is required"),
        quantity: z.number().int().positive("Received quantity must be a whole number"),
        // Optional corrections for a line that was ordered as free text. The server mints a
        // product from the order line's description; these let the receiving user fix the code,
        // name or category before that happens. Ignored for a line already linked to a product.
        product: z
          .object({
            sku: z.string().trim().min(1, "Product code cannot be blank").max(64).optional(),
            name: z.string().trim().min(1, "Product name cannot be blank").max(200).optional(),
            categoryId: z.number().int().positive().optional(),
          })
          .optional(),
      })
    )
    .min(1, "Receive at least one line")
    .optional(),
});

// Shared body schemas for the master data screens (Categories, Brands,
// Suppliers): the checkbox selection uses one, the CSV/Excel import the other.
const masterDataBulkDeleteSchema = z.object({
  ids: z
    .array(z.number().int().positive())
    .min(1, "Select at least one entry")
    .max(1000, "Delete at most 1000 entries at a time"),
});

const masterDataImportSchema = z.object({
  rows: z
    .array(z.record(z.unknown()))
    .min(1, "At least one row is required")
    .max(5000, "Too many rows - import 5000 rows at a time"),
  // Update entries that already exist (matched by name)
  updateExisting: z.boolean().optional(),
});

// --- POS / stock schemas ---------------------------------------------------
// AI Agent Note: these bodies used to be hand-checked inside the handlers, so a
// string "12" or a missing field only failed later, inside Postgres, as a 500.
const saleItemSchema = z.object({
  productId: z.number().int().positive("productId must be a positive integer"),
  quantity: z.number().int().positive("quantity must be a positive integer"),
});

const saleBuyerSchema = z.object({
  name: z.string().trim().min(1, "Buyer name is required").max(200),
  companyName: z.string().trim().max(200).nullish(),
  taxId: z.string().trim().max(50).nullish(),
  address: z.string().trim().max(500).nullish(),
  phone: z.string().trim().max(50).nullish(),
  email: z.string().trim().max(200).nullish(),
});

const createSaleSchema = z.object({
  items: z.array(saleItemSchema).min(1, "Add at least one item"),
  paymentMethod: z.string().min(1, "Payment method is required").max(50),
  customerProfileId: z.number().int().positive().nullish(),
  transactionType: z.enum(['STORE_SALE', 'DC_SALE']).optional(),
  // The till asks "Print with VAT?" before the sale is written. VAT cannot be added to a
  // sale afterwards - it would be a new legal document - so the choice is part of creation.
  withVat: z.boolean().optional(),
  vatCompanyId: z.number().int().positive().nullish(),
  // The buyer block for a VAT invoice, snapshotted onto the sale by createSale.
  buyer: saleBuyerSchema.nullish(),
  // How much of the sale is paid right now. Omitted = the whole thing (a normal counter sale);
  // a smaller amount leaves a balance on the sale's invoice, which is then collected through
  // /api/invoices/:id/payments (a business customer on credit).
  amountPaidNow: z
    .union([z.number(), z.string(), z.null()])
    .optional()
    .transform((value) => (value === null || value === undefined || value === '' ? undefined : Number(value)))
    .refine((value) => value === undefined || (Number.isFinite(value) && value >= 0), {
      message: "The amount paid must be zero or more",
    }),
});

const refundSaleSchema = z.object({
  refundAmount: z.number().positive("Refund amount must be greater than zero").optional(),
  reason: z.string().max(500, "Reason must be 500 characters or fewer").optional(),
  items: z.array(z.object({
    id: z.number().int().positive(),
    quantity: z.number().int().positive(),
  })).optional(),
});

const cancelSaleSchema = z.object({
  reason: z.string().max(500, "Reason must be 500 characters or fewer").optional(),
});

// Receivables: one receipt against an invoice. The amount is deliberately a raw number or text
// here and validated by shared/invoice-payment.ts, which is the same rule the UI shows, so
// "1.500.000" typed into a text box fails with a readable sentence instead of a zod dump.
const recordInvoicePaymentSchema = z.object({
  amount: z.union([z.number(), z.string()]),
  paymentMethod: z.string().trim().min(1, "Choose how the money was received").max(20),
  paidAt: z.union([z.string(), z.null(), z.undefined()]).optional(),
  reference: z.string().max(100, "Reference must be 100 characters or fewer").nullish(),
  notes: z.string().max(500, "Notes must be 500 characters or fewer").nullish(),
  storeId: z.number().int().positive().nullish(),
});

const voidInvoicePaymentSchema = z.object({
  reason: z.string().trim().min(1, "A reason is required to void a receipt").max(500),
});

const cancelInvoiceSchema = z.object({
  reason: z.string().max(500, "Reason must be 500 characters or fewer").optional(),
});


const checkStockSchema = z.object({
  items: z.array(saleItemSchema).min(1, "Provide at least one item"),
  storeId: z.number().int().positive().nullish(),
});

// Stock adjust / stock-take: either a signed delta or a counted quantity, never both.
const adjustStockSchema = z.object({
  delta: z.number().int().refine((value) => value !== 0, {
    message: "delta must be a non-zero whole number",
  }).optional(),
  countedQuantity: z.number().int().min(0, "countedQuantity cannot be negative").optional(),
  reason: z.string().trim()
    .min(3, "A reason is required for a stock adjustment")
    .max(200, "Reason must be 200 characters or fewer"),
  source: z.enum(['stock_adjust', 'stock_take']).optional(),
  // The audited reason shown in the inventory transaction list. A stock take defaults to
  // PHYSICAL_COUNT; use DAMAGE_OR_WRITE_OFF for breakage/loss and MANUAL_ADJUSTMENT otherwise.
  transactionType: z.enum(['MANUAL_ADJUSTMENT', 'PHYSICAL_COUNT', 'DAMAGE_OR_WRITE_OFF']).optional(),
}).refine(
  (value) => (value.delta === undefined) !== (value.countedQuantity === undefined),
  { message: "Send either delta or countedQuantity, not both" },
);

// Transaction-log filters. Query strings arrive as text, so every number is coerced.
const inventoryTransactionQuerySchema = z.object({
  productId: z.coerce.number().int().positive().optional(),
  storeId: z.coerce.number().int().positive().optional(),
  inventoryId: z.coerce.number().int().positive().optional(),
  importFileId: z.coerce.number().int().positive().optional(),
  type: z.enum(INVENTORY_TRANSACTION_TYPES).optional(),
  /**
   * Comma-separated list of types, e.g. `types=MANUAL_ADJUSTMENT,DAMAGE_OR_WRITE_OFF`.
   * The stock-adjustment screen uses this to show only the corrections family.
   */
  types: z.string().trim().optional().transform((raw, ctx) => {
    if (!raw) return undefined;
    const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
    if (parts.length === 0) return undefined;
    const invalid = parts.filter(
      (part) => !(INVENTORY_TRANSACTION_TYPES as readonly string[]).includes(part),
    );
    if (invalid.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown transaction type: ${invalid.join(', ')}`,
      });
      return z.NEVER;
    }
    return parts as (typeof INVENTORY_TRANSACTION_TYPES)[number][];
  }),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

// --- access control schemas ----------------------------------------------
const roleBodySchema = z.object({
  name: z.string().min(1, "Role name is required").max(100),
  description: z.string().max(500).nullish(),
  isSystemAdmin: z.boolean().optional(),
  permissions: z.record(z.any()).nullish(),
});

const rolePermissionsSchema = z.object({
  permissions: z.record(z.any()).refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one permission",
  }),
});


// Helper functions
// AI Agent Note: generateOrderNumber / generateInventoryBarcode live in server/numbering.ts
// so the routes, the imports and the goods receipt all stamp documents the same way.

// AI Agent Note: Builds human readable name lists for validation messages, e.g.
// ["A"] => "A", ["A", "B"] => "A and B", ["A", "B", "C"] => "A, B and C".
// Long lists are truncated so the message stays readable in a toast.
function formatNameList(names: string[], maxNames = 5): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];

  const shown = names.slice(0, maxNames);
  const remaining = names.length - shown.length;

  if (remaining > 0) {
    return `${shown.join(", ")} and ${remaining} more`;
  }

  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

// AI Agent Note: Names pasted from documents/PDFs can carry Unicode whitespace
// variants (U+00A0, U+202F narrow no-break space, ...). Collapse them into plain
// spaces so lookups, uniqueness checks and searches behave predictably.
function normalizeWhitespace(value: string): string {
  return value
    .replace(/[\s\u00a0\u1680\u2000-\u200f\u2028\u2029\u202f\u205f\u3000]+/g, " ")
    .trim();
}

// AI Agent Note: Human readable summary of a master data CSV/Excel import, e.g.
// "Import finished: 3 created, 1 updated, 2 failed".
function buildMasterDataImportMessage(result: {
  created: number;
  updated: number;
  skipped: number;
  createdParents: number;
  errors: { length: number };
}): string {
  const parts: string[] = [];
  if (result.created) parts.push(`${result.created} created`);
  if (result.updated) parts.push(`${result.updated} updated`);
  if (result.skipped) parts.push(`${result.skipped} skipped`);
  if (result.createdParents) {
    parts.push(
      `${result.createdParents} parent categor${result.createdParents === 1 ? "y" : "ies"} created`
    );
  }
  if (result.errors.length) parts.push(`${result.errors.length} failed`);

  return parts.length ? `Import finished: ${parts.join(", ")}` : "Nothing to import";
}

// AI Agent Note: "Deleted 3 brands · 1 could not be deleted" style summary of a
// master data bulk delete (mirrors the products bulk delete response).
function buildBulkDeleteMessage(singular: string, deletedCount: number, failedCount: number): string {
  const base = `Deleted ${deletedCount} ${singular}${deletedCount === 1 ? "" : "s"}`;
  return failedCount === 0 ? base : `${base} · ${failedCount} could not be deleted`;
}

export function registerRoutes(app: Express): Server {
  setupAuth(app);

  // Add middleware to log all API requests
  app.use('/api', (req, res, next) => {
    console.log(`${req.method} ${req.path}`);
    next();
  });

  app.use('/api', requireAuth);

  // Store Management endpoints live in server/routes/stores.ts (backlog P2 #9).
  registerStoreRoutes(app);

  // The company letterhead. Registered early because every other document reads it - a
  // route that prints must never be reachable before the thing it prints is queryable.
  registerCompanyRoutes(app);

  // The two companies a VAT invoice may be issued under (CI / HI), each with its own
  // invoice number sequence. Registered next to the company letterhead because both are the
  // seller block of a printed document.
  registerVatCompanyRoutes(app);

  // Sales Orders + Delivery Notes. Registered after the store routes and before the rest of
  // routes.ts for the same reason the store slice moved out: this file keeps shrinking.
  registerSalesOrderRoutes(app);
  registerSalesOrderWriteRoutes(app);
  registerDeliveryNoteRoutes(app);

  // Financial accounts: the manual money book (expenses, other income, partner capital) and the
  // report that adds it to the invoice receipts owned by Receivables. Registered after the order
  // documents because `GET /api/finance/outstanding` reads the same invoices they issue.
  registerFinanceRoutes(app);

  // Proof documents (receipt photos, bank-transfer screenshots, paperwork) on purchase orders,
  // goods receipts, customer receipts and finance entries. Registered before the page routes so
  // /api/attachments is matched once, and after the transactions it hangs off.
  registerAttachmentRoutes(app);

  // VAT Margin Calculator: the profit split the two partners agree on for an issued VAT
  // invoice. Registered after the order documents because it prices their lines from the
  // Product module and never writes any of them.
  registerVatMarginRoutes(app);

  // Website stock sync: pushes ERP stock to the WooCommerce shops. Registered last among the
  // read/write screens because it owns its own /api/website-sync namespace and writes nothing the
  // rest of the app reads - the shops are downstream copies, never a source.
  registerWebsiteSyncRoutes(app);

  // Purchase Orders endpoints
  app.get("/api/purchase-orders", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // AI Agent Note: this used to be findMany() with no filter at all, so every
      // user saw every region's purchase orders.
      const scope = await resolveScope(user);
      const storeFilter = scopeStoreFilter(scope, purchaseOrders.destinationStoreId);

      const allPurchaseOrders = await db.query.purchaseOrders.findMany({
        where: storeFilter,
        with: {
          supplier: true,
          items: {
            with: {
              product: true
            }
          },
          actions: {
            with: {
              performedByUser: true
            }
          },
          destinationStore: true,
          // Light summary only: the list needs to know whether a delivery has partly landed
          // (so the row can say "partially received" instead of showing a stale status).
          goodsReceipts: {
            columns: { id: true, receiptNumber: true, actualDeliveryDate: true }
          }
        },
        orderBy: [desc(purchaseOrders.updatedAt)],
      });
      res.json(allPurchaseOrders);
    } catch (error) {
      console.error('Error fetching purchase orders:', error);
      res.status(500).json({
        message: "Failed to fetch purchase orders",
        suggestion: "Please try again later"
      });
    }
  });

  app.post("/api/purchase-orders", requireAuth, async (req, res) => {
    try {
      const result = createPurchaseOrderSchema.safeParse(req.body);
      if (!result.success) {
        return res.status(400).json({
          message: "Invalid input",
          errors: result.error.errors.map(err => ({
            field: err.path.join('.'),
            message: err.message
          }))
        });
      }

      const { supplierId, destinationStoreId, deliveryDate, paymentMethod, notes, items } =
        result.data;

      // AI Agent Note: entering an order after the fact is bookkeeping, but it is the
      // administrator's call - the expected date drives the register's overdue count and every
      // goods receipt's "days late". The dialog hides the option for everyone else; this is the
      // endpoint that actually enforces it (shared/purchase-order-dates.ts).
      if (!isAdminRole(req.user?.role) && isBackDatedPurchaseOrderDate(deliveryDate)) {
        return res.status(403).json({
          message: BACK_DATED_PURCHASE_ORDER_MESSAGE,
          suggestion: "Choose today or a later delivery date, or ask an administrator to enter the order",
        });
      }

      // Generate unique order number
      const orderNumber = generateOrderNumber();

      // Calculate total amount in VND
      const totalAmount = items.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);

      const supplier = await db.query.suppliers.findFirst({
        where: eq(suppliers.id, supplierId),
      });
      if (!supplier) {
        return res.status(400).json({
          message: "The supplier on this order no longer exists",
          suggestion: "Choose another supplier and try again",
        });
      }

      /*
       * The order, its lines and the expense that pays for it commit together.
       *
       * A purchase order is money going out, so the Finance module posts its total as a
       * "Supplier purchases" expense (reference = PO number, dated today in Vietnam). Doing it in
       * the same transaction is what stops the report from ever seeing one without the other: a
       * failed line insert rolls the expense back, and a failed expense rolls the order back.
       */
      const purchaseOrderWithDetails = await db.transaction(async (tx) => {
        const [newPurchaseOrder] = await tx
          .insert(purchaseOrders)
          .values({
            orderNumber,
            supplierId,
            destinationStoreId: destinationStoreId || null,
            deliveryDate: new Date(deliveryDate),
            status: 'pending',
            totalAmount: totalAmount.toString(), // Store as string for decimal
            paymentMethod,
            notes: notes || null
          })
          .returning();

        // Create purchase order items
        await tx.insert(purchaseOrderItems).values(
          items.map(item => ({
            purchaseOrderId: newPurchaseOrder.id,
            productId: item.productId ?? null,
            description: item.description,
            quantity: item.quantity,
            unitPrice: item.unitPrice.toString(), // Store as string for decimal
            totalPrice: (item.quantity * item.unitPrice).toString(), // Store as string for decimal
            deliveredQuantity: 0
          }))
        );

        await postPurchaseOrderExpense(tx, {
          orderNumber,
          supplierName: supplier.name,
          amount: totalAmount,
          paymentMethod,
          createdByUserId: req.user!.id,
        });

        // Fetch the complete purchase order with items and supplier
        return tx.query.purchaseOrders.findFirst({
          where: eq(purchaseOrders.id, newPurchaseOrder.id),
          with: {
            supplier: true,
            items: {
              with: {
                product: true
              }
            }
          }
        });
      });

      res.json({
        message: "Purchase order created successfully",
        purchaseOrder: purchaseOrderWithDetails
      });
    } catch (error) {
      console.error('Error creating purchase order:', error);
      res.status(500).json({
        message: "Failed to create purchase order",
        suggestion: "Please try again later"
      });
    }
  });

  // Purchase Order Actions endpoints
  app.get("/api/purchase-orders/:id/actions", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;

      const actions = await db.query.purchaseOrderActions.findMany({
        where: eq(purchaseOrderActions.purchaseOrderId, parseInt(id)),
        with: {
          performedByUser: true
        },
        orderBy: [desc(purchaseOrderActions.performedAt)],
      });

      res.json(actions);
    } catch (error) {
      console.error('Error fetching purchase order actions:', error);
      res.status(500).json({
        message: "Failed to fetch purchase order actions",
        suggestion: "Please try again later"
      });
    }
  });

  app.post("/api/purchase-orders/:id/actions", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { actionType, actionData, performedAt } = req.body;

      if (!actionType) {
        return res.status(400).json({
          message: "Action type is required",
        });
      }

      // The operator can state when the action actually happened (e.g. the supplier's invoice
      // date or the day the bank transfer left). Absent means "now", which is what older
      // clients and machine-driven actions expect.
      let performedAtDate: Date | undefined;
      if (performedAt !== undefined && performedAt !== null && performedAt !== "") {
        const parsed = new Date(performedAt);
        if (Number.isNaN(parsed.getTime())) {
          return res.status(400).json({
            message: "Invalid action date",
            suggestion: "Send the date as an ISO 8601 datetime, e.g. 2026-11-08T12:00:00.000Z",
          });
        }
        performedAtDate = parsed;
      }

      const validActionTypes = ['cancel', 'print', 'invoice_received', 'payment_sent', 'goods_receipt'];
      if (!validActionTypes.includes(actionType)) {
        return res.status(400).json({
          message: "Invalid action type",
          validTypes: validActionTypes
        });
      }

      // Check if purchase order exists
      const purchaseOrder = await db.query.purchaseOrders.findFirst({
        where: eq(purchaseOrders.id, parseInt(id)),
      });

      if (!purchaseOrder) {
        return res.status(404).json({
          message: "Purchase order not found"
        });
      }

      // Business logic based on action type
      if (actionType === 'invoice_received') {
        // Auto-confirm pending orders when invoice is received
        if (purchaseOrder.status === 'pending') {
          await db
            .update(purchaseOrders)
            .set({
              status: 'confirmed',
              updatedAt: new Date()
            })
            .where(eq(purchaseOrders.id, parseInt(id)));
        }
      }

      if (actionType === 'cancel') {
        if (purchaseOrder.status === 'delivered' || purchaseOrder.status === 'cancelled') {
          return res.status(400).json({
            message: "Cannot cancel a delivered or already cancelled order"
          });
        }
        /*
         * Cancelling voids the "Supplier purchases" expense the order posted when it was created.
         * Both writes share one transaction: a cancelled order must never keep money out in the
         * Finance report, and a failed void must leave the order un-cancelled so it can be retried.
         */
        await db.transaction(async (tx) => {
          await tx
            .update(purchaseOrders)
            .set({
              status: 'cancelled',
              updatedAt: new Date()
            })
            .where(eq(purchaseOrders.id, parseInt(id)));

          await voidPurchaseOrderExpense(tx, {
            orderNumber: purchaseOrder.orderNumber,
            voidedByUserId: req.user!.id,
            reason: "Purchase order cancelled",
          });
        });
      }

      // AI Agent Note: booking goods in is no longer a bare action - it has to carry the
      // actual delivery date and the import costs, and it stocks inventory atomically.
      // That lives in POST /api/purchase-orders/:id/goods-receipt (server/goods-receipt.ts).
      // This branch stays only to fail loudly for any old client instead of silently
      // stocking inventory without a goods receipt behind it.
      if (actionType === 'goods_receipt') {
        return res.status(400).json({
          message: "Use the Receive Goods form to book goods in",
          suggestion: "POST /api/purchase-orders/:id/goods-receipt with the actual delivery date and costs."
        });
      }


      // Create action record
      const [newAction] = await db
        .insert(purchaseOrderActions)
        .values({
          purchaseOrderId: parseInt(id),
          actionType,
          actionData: actionData || null,
          performedByUserId: req.user!.id,
          ...(performedAtDate ? { performedAt: performedAtDate } : {}),
        })
        // `performedByUser` is a relation, not a column, so it cannot be spread into
        // `returning()`. The full row (with its user) is fetched below instead.
        .returning();

      // Fetch complete action with user info
      const actionWithUser = await db.query.purchaseOrderActions.findFirst({
        where: eq(purchaseOrderActions.id, newAction.id),
        with: {
          performedByUser: true
        }
      });

      res.json({
        message: `Action '${actionType}' logged successfully`,
        action: actionWithUser
      });
    } catch (error) {
      console.error('Error creating purchase order action:', error);
      res.status(500).json({
        message: "Failed to log action",
        suggestion: "Please try again later"
      });
    }
  });

  // Receive goods: the physical arrival of a purchase order, with the import costs that are
  // only knowable now. Creates a Goods Receipt Note for the lines that actually turned up,
  // stocks the destination warehouse, spreads *this shipment's* fees over its units (landed
  // cost) and closes the order only when every line is complete - all in one transaction.
  app.post("/api/purchase-orders/:id/goods-receipt", requireAuth, async (req, res) => {
    const purchaseOrderId = parseInt(req.params.id);
    if (Number.isNaN(purchaseOrderId)) {
      return res.status(400).json({ message: "Invalid purchase order id" });
    }

    const parsed = goodsReceiptSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid input",
        errors: parsed.error.errors.map((err) => ({
          field: err.path.join('.'),
          message: err.message,
        })),
      });
    }

    try {
      const result = await db.transaction((tx) =>
        receiveGoods(tx, {
          ...parsed.data,
          purchaseOrderId,
          userId: req.user!.id,
          actualDeliveryDate: new Date(parsed.data.actualDeliveryDate),
        })
      );

      res.status(201).json({
        message: `Goods received - ${result.receipt.receiptNumber}`,
        ...result,
      });
    } catch (error) {
      if (error instanceof StockError) {
        return res.status(error.status).json({
          message: error.message,
          suggestion: error.suggestion,
        });
      }
      console.error("Error receiving goods:", error);
      res.status(500).json({
        message: "Failed to receive goods",
        suggestion: "Please try again later",
      });
    }
  });


  app.get("/api/purchase-orders/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;

      const purchaseOrder = await db.query.purchaseOrders.findFirst({
        where: eq(purchaseOrders.id, parseInt(id)),
        with: {
          supplier: true,
          items: {
            with: {
              product: true
            }
          },
          destinationStore: true,
          // The goods receipts (actual date + landed costs). Exposed on the detail endpoint so
          // the order screen can show what each delivery really cost, next to the PO itself.
          goodsReceipts: {
            with: {
              // Only the identity of the receiver - never the user's other columns.
              receivedByUser: {
                columns: { id: true, username: true }
              },
              // What this particular shipment carried, so a partial delivery is visible.
              items: {
                with: {
                  purchaseOrderItem: {
                    with: {
                      product: { columns: { id: true, name: true, sku: true } }
                    }
                  }
                }
              }
            },
            orderBy: [desc(goodsReceipts.createdAt)]
          }
        }
      });

      if (!purchaseOrder) {
        return res.status(404).json({
          message: "Purchase order not found",
          suggestion: "Please verify the purchase order ID"
        });
      }

      res.json(purchaseOrder);
    } catch (error) {
      console.error('Error fetching purchase order:', error);
      res.status(500).json({
        message: "Failed to fetch purchase order",
        suggestion: "Please try again later"
      });
    }
  });

  /*
   * Correct the dates of an order that already exists.
   *
   * There is no full edit screen for a purchase order - the supplier, the lines and the amounts are
   * priced once and the goods receipts depend on them. The date, however, is entered by hand and is
   * regularly wrong (the order was placed on the phone on Monday and typed in on Thursday), so the
   * two dates and the note can be corrected from the pencil in the actions row.
   *
   * Two dates, two meanings: `orderDate` is when the order was placed and drives the Finance
   * period of the expense the order posted, while `deliveryDate` is the date the supplier
   * promised and drives the overdue report and every receipt's "days late". Back-dating either
   * one is an administrator's call, exactly as at creation (`shared/purchase-order-dates.ts`).
   */
  app.put("/api/purchase-orders/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const result = editPurchaseOrderSchema.safeParse(req.body);

      if (!result.success) {
        return res.status(400).json({
          message: "Invalid input",
          errors: result.error.errors.map((err) => ({
            field: err.path.join("."),
            message: err.message,
          })),
        });
      }

      const { orderDate, deliveryDate, paymentMethod, notes } = result.data;
      const orderId = parseInt(id);

      const currentPO = await db.query.purchaseOrders.findFirst({
        where: eq(purchaseOrders.id, orderId),
      });

      if (!currentPO) {
        return res.status(404).json({
          message: "Purchase order not found",
          suggestion: "Please verify the purchase order ID",
        });
      }

      const nextOrderDate = orderDate ? new Date(orderDate) : null;
      const nextDeliveryDate = deliveryDate ? new Date(deliveryDate) : null;

      // Only a date that actually moves is judged: re-saving an order whose expected date is
      // already in the past (or just editing its note) must not demand an administrator.
      const orderDayChanged =
        nextOrderDate !== null && vietnamDayOf(nextOrderDate) !== vietnamDayOf(currentPO.orderDate);
      const deliveryDayChanged =
        nextDeliveryDate !== null &&
        (!currentPO.deliveryDate ||
          vietnamDayOf(nextDeliveryDate) !== vietnamDayOf(currentPO.deliveryDate));

      const backDating =
        (orderDayChanged && isBackDatedPurchaseOrderDate(nextOrderDate!)) ||
        (deliveryDayChanged && isBackDatedPurchaseOrderDate(nextDeliveryDate!));

      if (backDating && !isAdminRole(req.user?.role)) {
        return res.status(403).json({
          message: BACK_DATED_PURCHASE_ORDER_MESSAGE,
          suggestion: "Choose today or a later date, or ask an administrator to correct the order",
        });
      }

      /*
       * The order and its expense move together. The expense the order posted is dated by the
       * order date, so back-dating the order has to re-date that row too - otherwise a November
       * purchase corrected to October would still be counted in November's expenses. The same
       * applies to the payment method: the expense is what splits money on hand into cash and
       * bank, so correcting it here keeps the till and the bank honest.
       */
      const updatedPO = await db.transaction(async (tx) => {
        await tx
          .update(purchaseOrders)
          .set({
            ...(nextOrderDate && { orderDate: nextOrderDate }),
            ...(nextDeliveryDate && { deliveryDate: nextDeliveryDate }),
            ...(paymentMethod && { paymentMethod }),
            ...(notes !== undefined && { notes }),
            updatedAt: new Date(),
          })
          .where(eq(purchaseOrders.id, orderId));

        if (nextOrderDate && orderDayChanged) {
          await movePurchaseOrderExpenseDate(tx, {
            orderNumber: currentPO.orderNumber,
            entryDate: vietnamDayOf(nextOrderDate),
          });
        }

        if (paymentMethod && paymentMethod !== currentPO.paymentMethod) {
          await setPurchaseOrderExpensePaymentMethod(tx, {
            orderNumber: currentPO.orderNumber,
            paymentMethod,
          });
        }

        return tx.query.purchaseOrders.findFirst({
          where: eq(purchaseOrders.id, orderId),
          with: {
            supplier: true,
            items: { with: { product: true } },
          },
        });
      });

      res.json({
        message: "Purchase order updated",
        purchaseOrder: updatedPO,
      });
    } catch (error) {
      console.error("Error updating purchase order:", error);
      res.status(500).json({
        message: "Failed to update purchase order",
        suggestion: "Please try again later",
      });
    }
  });

  app.put("/api/purchase-orders/:id/status", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const result = updatePurchaseOrderSchema.safeParse(req.body);

      if (!result.success) {
        return res.status(400).json({
          message: "Invalid input",
          errors: result.error.errors.map(err => ({
            field: err.path.join('.'),
            message: err.message
          }))
        });
      }

      const { status, deliveryDate, notes } = result.data;

      // Get the current purchase order
      const currentPO = await db.query.purchaseOrders.findFirst({
        where: eq(purchaseOrders.id, parseInt(id)),
        with: {
          items: true,
          // The supplier names the expense row if a cancelled order is re-opened below.
          supplier: true
        }
      });

      if (!currentPO) {
        return res.status(404).json({
          message: "Purchase order not found",
          suggestion: "Please verify the purchase order ID"
        });
      }

      /*
       * The status change and the Finance side of it commit together:
       *   - moving to 'cancelled' voids the "Supplier purchases" expense the order posted;
       *   - moving off 'cancelled' posts it again, because the order is live money out once more.
       * `postPurchaseOrderExpense` is idempotent, so an order that still has a posted expense is
       * not counted twice.
       */
      const [updatedPO] = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(purchaseOrders)
          .set({
            status,
            ...(deliveryDate && { deliveryDate: new Date(deliveryDate) }),
            ...(notes && { notes }),
            updatedAt: new Date()
          })
          .where(eq(purchaseOrders.id, parseInt(id)))
          .returning();

        if (status === 'cancelled' && currentPO.status !== 'cancelled') {
          await voidPurchaseOrderExpense(tx, {
            orderNumber: currentPO.orderNumber,
            voidedByUserId: req.user!.id,
            reason: "Purchase order cancelled",
          });
        } else if (status !== 'cancelled' && currentPO.status === 'cancelled') {
          await postPurchaseOrderExpense(tx, {
            orderNumber: currentPO.orderNumber,
            supplierName: currentPO.supplier?.name ?? "supplier",
            amount: currentPO.totalAmount,
            paymentMethod: currentPO.paymentMethod,
            createdByUserId: req.user!.id,
          });
        }

        return [updated];
      });

      // If status changed to 'delivered', update inventory
      if (status === 'delivered' && currentPO.status !== 'delivered') {
        for (const item of currentPO.items) {
          // A line ordered as free text has no product to stock until it is received through the
          // goods receipt (which mints and links one). Marking the order delivered in one click
          // cannot invent a product, so those lines are left to the GRN flow.
          if (!item.productId) continue;
          const productId = item.productId;

          // AI Agent Note: Search inventory in the specific destination warehouse/store
          const [currentInventory] = await db
            .select({
              id: inventory.id,
              quantity: inventory.quantity
            })
            .from(inventory)
            .where(
              and(
                eq(inventory.productId, productId),
                currentPO.destinationStoreId
                  ? eq(inventory.storeId, currentPO.destinationStoreId)
                  : eq(inventory.inventoryType, 'DC')
              )
            )
            .limit(1);

          if (currentInventory) {
            // Update existing inventory
            await applyStockChange(db, {
              inventoryId: currentInventory.id,
              delta: item.quantity,
              reason: 'po_receipt',
              productId,
              storeId: currentPO.destinationStoreId ?? null,
              refType: 'purchase_order',
              refId: currentPO.id,
              userId: req.user?.id ?? null,
            });
          } else {
            // Create new inventory entry. The supplier is the product's: the purchase
            // order records who it was bought from, but it does not own the product link.
            const product = await db.query.products.findFirst({
              where: eq(products.id, productId),
            });
            const barcode = generateInventoryBarcode('DC', productId.toString(), currentPO.destinationStoreId);
            const [createdInventory] = await db
              .insert(inventory)
              .values({
                productId,
                quantity: item.quantity,
                inventoryType: 'DC',
                storeId: currentPO.destinationStoreId, // Explicitly link to the DC/Warehouse
                barcode,
                supplierId: product?.supplierId ?? null,
                // `purchase_date` is a date column, which drizzle types as a 'YYYY-MM-DD' string.
                purchaseDate: new Date().toISOString().split('T')[0]
              })
              .returning({ id: inventory.id });

            await recordOpeningStock(db, {
              inventoryId: createdInventory.id,
              quantity: item.quantity,
              reason: 'po_receipt',
              productId,
              storeId: currentPO.destinationStoreId ?? null,
              refType: 'purchase_order',
              refId: currentPO.id,
              userId: req.user?.id ?? null,
            });
          }

          // Update delivered quantity in purchase order item
          await db
            .update(purchaseOrderItems)
            .set({
              deliveredQuantity: item.quantity,
              updatedAt: new Date()
            })
            .where(eq(purchaseOrderItems.id, item.id));
        }
      }

      // Fetch updated purchase order with all details
      const purchaseOrderWithDetails = await db.query.purchaseOrders.findFirst({
        where: eq(purchaseOrders.id, updatedPO.id),
        with: {
          supplier: true,
          items: {
            with: {
              product: true
            }
          }
        }
      });

      res.json({
        message: "Purchase order updated successfully",
        purchaseOrder: purchaseOrderWithDetails
      });
    } catch (error) {
      console.error('Error updating purchase order:', error);
      res.status(500).json({
        message: "Failed to update purchase order",
        suggestion: "Please try again later"
      });
    }
  });

  app.get("/api/purchase-orders/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;

      const purchaseOrder = await db.query.purchaseOrders.findFirst({
        where: eq(purchaseOrders.id, parseInt(id)),
        with: {
          supplier: true,
          items: {
            with: {
              product: true
            }
          }
        }
      });

      if (!purchaseOrder) {
        return res.status(404).json({
          message: "Purchase order not found",
          suggestion: "Please verify the purchase order ID"
        });
      }

      res.json(purchaseOrder);
    } catch (error) {
      console.error('Error fetching purchase order:', error);
      res.status(500).json({
        message: "Failed to fetch purchase order",
        suggestion: "Please try again later"
      });
    }
  });

  app.get("/api/customer-profiles", requirePermission('customerProfiles', 'read'), async (req, res) => {
    try {
      const allCustomerProfiles = await db.query.customerProfiles.findMany({
        orderBy: [desc(customerProfiles.updatedAt)],
      });
      res.json(allCustomerProfiles);
    } catch (error) {
      console.error('Error fetching customer profiles:', error);
      res.status(500).json({
        message: "Failed to fetch customer profiles",
        suggestion: "Please try again later"
      });
    }
  });

  app.post("/api/customer-profiles", requirePermission('customerProfiles', 'create'), async (req, res) => {
    try {
      const result = insertCustomerProfileSchema.safeParse(req.body);
      if (!result.success) {
        return res.status(400).json({
          message: "Invalid input",
          errors: result.error.errors.map(err => ({
            field: err.path.join('.'),
            message: err.message
          }))
        });
      }

      const { mobileNumber, companyName, contactPerson, email, address, photo, landLineNumber, taxId, customerType } = result.data;

      // Check if customer profile exists
      const existingProfile = await db.query.customerProfiles.findFirst({
        where: eq(customerProfiles.mobileNumber, mobileNumber),
      });

      if (existingProfile) {
        return res.status(400).json({
          message: "Customer profile with this phone number already exists",
          suggestion: "Please use a different phone number"
        });
      }

      const [newCustomerProfile] = await db
        .insert(customerProfiles)
        .values({
          mobileNumber,
          companyName,
          contactPerson,
          email,
          address,
          photo: photo || null,
          landLineNumber: landLineNumber || null,
          // `""` (no tax code) rather than null: the column is NOT NULL and an invoice prints
          // the buyer block by presence, not by nullness.
          taxId,
          customerType,
        })
        .returning();

      res.json({
        message: "Customer profile created successfully",
        customerProfile: newCustomerProfile,
      });
    } catch (error) {
      console.error('Error creating customer profile:', error);
      res.status(500).json({
        message: "Failed to create customer profile",
        suggestion: "Please try again later"
      });
    }
  });

  app.put("/api/customer-profiles/:id", requirePermission('customerProfiles', 'update'), async (req, res) => {
    try {
      const { id } = req.params;
      const result = insertCustomerProfileSchema.safeParse(req.body);
      if (!result.success) {
        return res.status(400).json({
          message: "Invalid input",
          errors: result.error.errors.map(err => ({
            field: err.path.join('.'),
            message: err.message
          }))
        });
      }

      const { mobileNumber, companyName, contactPerson, email, address, photo, landLineNumber, taxId, customerType } = result.data;

      // Check if phone number is already used by another profile
      const existingProfile = await db.query.customerProfiles.findFirst({
        where: and(
          eq(customerProfiles.mobileNumber, mobileNumber),
          sql`id != ${id}`
        ),
      });

      if (existingProfile) {
        return res.status(400).json({
          message: "Phone number already exists",
          suggestion: "Please use a different phone number"
        });
      }

      const [updatedProfile] = await db
        .update(customerProfiles)
        .set({
          mobileNumber,
          companyName,
          contactPerson,
          email,
          address,
          photo: photo || null,
          landLineNumber: landLineNumber || null,
          taxId,
          customerType,
          updatedAt: new Date()
        })
        .where(eq(customerProfiles.id, parseInt(id)))
        .returning();

      res.json({
        message: "Customer profile updated successfully",
        customerProfile: updatedProfile,
      });
    } catch (error) {
      console.error('Error updating customer profile:', error);
      res.status(500).json({
        message: "Failed to update customer profile",
        suggestion: "Please try again later"
      });
    }
  });

  app.delete("/api/customer-profiles/:id", requirePermission('customerProfiles', 'delete'), async (req, res) => {
    try {
      const { id } = req.params;

      // Check if customer profile exists
      const profile = await db.query.customerProfiles.findFirst({
        where: eq(customerProfiles.id, parseInt(id)),
      });

      if (!profile) {
        return res.status(404).json({
          message: "Customer profile not found",
          suggestion: "Please verify the profile ID"
        });
      }

      await db
        .delete(customerProfiles)
        .where(eq(customerProfiles.id, parseInt(id)));

      res.json({ message: "Customer profile deleted successfully" });
    } catch (error) {
      console.error('Error deleting customer profile:', error);
      res.status(500).json({
        message: "Failed to delete customer profile",
        suggestion: "Please try again later"
      });
    }
  });



  // Roles endpoints
  app.get("/api/roles", requirePermission('users', 'read'), async (req, res) => {
    try {
      const allRoles = await db.query.roles.findMany({
        orderBy: roles.name,
      });
      res.json(allRoles);
    } catch (error) {
      console.error('Error fetching roles:', error);
      res.status(500).send("Failed to fetch roles");
    }
  });

  app.post("/api/roles", requirePermission('users', 'create'), validateBody(roleBodySchema, "Provide a role name and optional permissions"), async (req, res) => {
    try {
      const { name, description, isSystemAdmin, permissions } = req.body;

      if (!name) {
        return res.status(400).send("Role name is required");
      }

      // Set default permissions - Admin gets all permissions by default
      const defaultPermissions = permissions || (name === 'admin' ? {
        products: { create: true, read: true, update: true, delete: true },
        orders: { create: true, read: true, update: true, delete: true },
        vatMargin: { create: true, read: true, update: true, delete: true },
        inventory: { create: true, read: true, update: true, delete: true },
        users: { create: true, read: true, update: true, delete: true },
        stores: { create: true, read: true, update: true, delete: true },
        masterData: { create: true, read: true, update: true, delete: true },
        companyProfile: { create: true, read: true, update: true, delete: true },
        vatCompanies: { create: true, read: true, update: true, delete: true },
        pos: { create: true, read: true, update: true, delete: true },
        receipts: { create: true, read: true, update: true, delete: true },
        finance: { create: true, read: true, update: true, delete: true },
        customerProfiles: { create: true, read: true, update: true, delete: true }
      } : {
        products: { create: false, read: true, update: false, delete: false },
        orders: { create: false, read: false, update: false, delete: false },
        vatMargin: { create: false, read: false, update: false, delete: false },
        inventory: { create: false, read: false, update: false, delete: false },
        users: { create: false, read: false, update: false, delete: false },
        stores: { create: false, read: false, update: false, delete: false },
        masterData: { create: false, read: false, update: false, delete: false },
        companyProfile: { create: false, read: false, update: false, delete: false },
        vatCompanies: { create: false, read: false, update: false, delete: false },
        pos: { create: false, read: false, update: false, delete: false },
        receipts: { create: false, read: false, update: false, delete: false },
        finance: { create: false, read: false, update: false, delete: false },
        customerProfiles: { create: false, read: false, update: false, delete: false }
      });

      const [newRole] = await db
        .insert(roles)
        .values({
          name,
          description,
          isSystemAdmin: !!isSystemAdmin,
          permissions: defaultPermissions,
        })
        .returning();

      res.json({
        message: "Role created successfully",
        role: newRole,
      });
    } catch (error) {
      console.error('Error creating role:', error);
      res.status(500).send("Failed to create role");
    }
  });

  app.put("/api/roles/:id", requirePermission('users', 'update'), validateParams(idParamSchema, "Use a numeric role id"), validateBody(roleBodySchema, "Provide a role name"), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, description, isSystemAdmin } = req.body;

      if (!name) {
        return res.status(400).send("Role name is required");
      }

      // Prevent updating admin role name
      const roleToUpdate = await db.query.roles.findFirst({
        where: eq(roles.id, parseInt(id)),
      });

      if (roleToUpdate?.name === 'admin' && name !== 'admin') {
        return res.status(400).send("Cannot modify admin role name");
      }

      const [updatedRole] = await db
        .update(roles)
        .set({
          name,
          description,
          isSystemAdmin: !!isSystemAdmin,
          updatedAt: new Date(),
        })
        .where(eq(roles.id, parseInt(id)))
        .returning();

      res.json({
        message: "Role updated successfully",
        role: updatedRole,
      });
    } catch (error) {
      console.error('Error updating role:', error);
      res.status(500).send("Failed to update role");
    }
  });

  app.delete("/api/roles/:id", requirePermission('users', 'delete'), validateParams(idParamSchema, "Use a numeric role id"), async (req, res) => {
    try {
      const id = Number(req.params.id);

      // Check if role exists and is not admin
      const roleToDelete = await db.query.roles.findFirst({
        where: eq(roles.id, id),
      });

      if (!roleToDelete) {
        return res.status(404).send("Role not found");
      }

      if (roleToDelete.name === 'admin') {
        return res.status(400).send("Cannot delete admin role");
      }

      // Check if role is assigned to any users
      const usersWithRole = await db.query.users.findMany({
        where: eq(users.roleId, id),
      });

      if (usersWithRole.length > 0) {
        return res.status(400).send("Cannot delete role that is assigned to users");
      }

      await db
        .delete(roles)
        .where(eq(roles.id, id));

      res.json({ message: "Role deleted successfully" });
    } catch (error) {
      console.error('Error deleting role:', error);
      res.status(500).send("Failed to delete role");
    }
  });

  // Add new endpoint for updating role permissions
  app.put("/api/roles/:id/permissions", requirePermission('users', 'update'), validateParams(idParamSchema, "Use a numeric role id"), validateBody(rolePermissionsSchema, "Send a permissions object"), async (req, res) => {
    try {
      const { id } = req.params;
      const { permissions } = req.body;

      // Prevent modifying admin role permissions
      const roleToUpdate = await db.query.roles.findFirst({
        where: eq(roles.id, parseInt(id)),
      });

      if (!roleToUpdate) {
        return res.status(404).send("Role not found");
      }

      if (roleToUpdate.name === 'admin') {
        return res.status(400).send("Cannot modify admin role permissions");
      }

      const [updatedRole] = await db
        .update(roles)
        .set({
          permissions,
          updatedAt: new Date(),
        })
        .where(eq(roles.id, parseInt(id)))
        .returning();

      res.json({
        message: "Role permissions updated successfully",
        role: updatedRole,
      });
    } catch (error) {
      console.error('Error updating role permissions:', error);
      res.status(500).send("Failed to update role permissions");
    }
  });

  // Region Management endpoints - admin and regional managers only
  app.get("/api/regions", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // Global managers and admins can see all regions
      // Regional managers can only see their own region
      let whereCondition = undefined;

      if (user.role?.hierarchyLevel === 'regional_manager') {
        // Regional managers can only see regions they manage
        whereCondition = eq(regions.managerUserId, user.id);
      }

      const allRegions = await db.query.regions.findMany({
        where: whereCondition,
        with: {
          managerUser: true,
        },
        orderBy: [desc(regions.updatedAt)],
      });

      res.json(allRegions);
    } catch (error) {
      console.error('Error fetching regions:', error);
      res.status(500).json({
        message: "Failed to fetch regions",
        suggestion: "Please try again later"
      });
    }
  });

  app.post("/api/regions", requirePermission('stores', 'create'), async (req, res) => {
    try {
      const { name, description, managerUserId } = req.body;

      if (!name) {
        return res.status(400).json({
          message: "Region name is required",
          suggestion: "Provide a name for the region"
        });
      }

      // Check if region name already exists
      const existingRegion = await db.query.regions.findFirst({
        where: eq(regions.name, name),
      });

      if (existingRegion) {
        return res.status(400).json({
          message: "Region with this name already exists",
          suggestion: "Please use a different region name"
        });
      }

      // Validate manager user if provided
      if (managerUserId) {
        const managerUser = await db.query.users.findFirst({
          where: eq(users.id, managerUserId),
          with: {
            role: true,
          },
        });

        if (!managerUser) {
          return res.status(400).json({
            message: "Manager user not found",
            suggestion: "Select a valid user as region manager"
          });
        }

        if (managerUser.role?.hierarchyLevel !== 'regional_manager') {
          return res.status(400).json({
            message: "Manager must have regional_manager role",
            suggestion: "Assign regional_manager role to the user first"
          });
        }

        // Check if user is already managing another region
        const existingManagedRegion = await db.query.regions.findFirst({
          where: eq(regions.managerUserId, managerUserId),
        });

        if (existingManagedRegion) {
          return res.status(400).json({
            message: "User is already managing another region",
            suggestion: "Select a different user or remove them from their current region"
          });
        }
      }

      const [newRegion] = await db
        .insert(regions)
        .values({
          name,
          description: description || null,
          managerUserId: managerUserId || null,
        })
        .returning();

      // Fetch the complete region with manager
      const regionWithManager = await db.query.regions.findFirst({
        where: eq(regions.id, newRegion.id),
        with: {
          managerUser: true,
        },
      });

      res.json({
        message: "Region created successfully",
        region: regionWithManager,
      });
    } catch (error) {
      console.error('Error creating region:', error);
      res.status(500).json({
        message: "Failed to create region",
        suggestion: "Please try again later"
      });
    }
  });

  app.put("/api/regions/:id", requirePermission('stores', 'update'), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, description, managerUserId } = req.body;

      if (!name) {
        return res.status(400).json({
          message: "Region name is required",
          suggestion: "Provide a name for the region"
        });
      }

      // Check if another region has the same name
      const existingRegion = await db.query.regions.findFirst({
        where: and(
          eq(regions.name, name),
          sql`id != ${id}`
        ),
      });

      if (existingRegion) {
        return res.status(400).json({
          message: "Region with this name already exists",
          suggestion: "Please use a different region name"
        });
      }

      // Validate manager user if provided
      if (managerUserId) {
        const managerUser = await db.query.users.findFirst({
          where: eq(users.id, managerUserId),
          with: {
            role: true,
          },
        });

        if (!managerUser) {
          return res.status(400).json({
            message: "Manager user not found",
            suggestion: "Select a valid user as region manager"
          });
        }

        if (managerUser.role?.hierarchyLevel !== 'regional_manager') {
          return res.status(400).json({
            message: "Manager must have regional_manager role",
            suggestion: "Assign regional_manager role to the user first"
          });
        }

        // Check if user is already managing another region (excluding current)
        const existingManagedRegion = await db.query.regions.findFirst({
          where: and(
            eq(regions.managerUserId, managerUserId),
            sql`id != ${id}`
          ),
        });

        if (existingManagedRegion) {
          return res.status(400).json({
            message: "User is already managing another region",
            suggestion: "Select a different user or remove them from their current region"
          });
        }
      }

      const [updatedRegion] = await db
        .update(regions)
        .set({
          name,
          description: description || null,
          managerUserId: managerUserId || null,
          updatedAt: new Date(),
        })
        .where(eq(regions.id, parseInt(id)))
        .returning();

      if (!updatedRegion) {
        return res.status(404).json({
          message: "Region not found",
          suggestion: "Please verify the region ID"
        });
      }

      // Fetch the complete region with manager
      const regionWithManager = await db.query.regions.findFirst({
        where: eq(regions.id, updatedRegion.id),
        with: {
          managerUser: true,
        },
      });

      res.json({
        message: "Region updated successfully",
        region: regionWithManager,
      });
    } catch (error) {
      console.error('Error updating region:', error);
      res.status(500).json({
        message: "Failed to update region",
        suggestion: "Please try again later"
      });
    }
  });

  app.delete("/api/regions/:id", requirePermission('stores', 'delete'), async (req, res) => {
    try {
      const { id } = req.params;

      // Check if region exists
      const region = await db.query.regions.findFirst({
        where: eq(regions.id, parseInt(id)),
      });

      if (!region) {
        return res.status(404).json({
          message: "Region not found",
          suggestion: "Please verify the region ID"
        });
      }

      // Check if region has any stores assigned
      const storesInRegion = await db.query.stores.findMany({
        where: eq(stores.regionId, parseInt(id)),
        limit: 1,
      });

      if (storesInRegion.length > 0) {
        return res.status(400).json({
          message: "Cannot delete region with assigned stores",
          suggestion: "Reassign or remove all stores from this region first"
        });
      }

      await db
        .delete(regions)
        .where(eq(regions.id, parseInt(id)));

      res.json({
        message: "Region deleted successfully"
      });
    } catch (error) {
      console.error('Error deleting region:', error);
      res.status(500).json({
        message: "Failed to delete region",
        suggestion: "Please try again later"
      });
    }
  });

  // Master data pictures (category picture, brand picture, supplier logo).
  // Same contract as POST /api/products/images: the browser sends a base64 data
  // URL, the server writes the file and returns the short URL stored on the record.
  app.post("/api/master-data/images", requireAuth, async (req, res) => {
    const parsed = z
      .object({
        image: z.string().min(1, "Image data is required"),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid input",
        errors: parsed.error.errors.map((err) => ({
          field: err.path.join("."),
          message: err.message,
        })),
      });
    }

    try {
      const url = await saveMasterDataImage(parsed.data.image);
      res.json({ message: "Image uploaded successfully", url });
    } catch (error) {
      if (error instanceof ProductImageError) {
        return res.status(400).json({ message: error.message });
      }
      console.error("Error saving master data image:", error);
      res.status(500).json({
        message: "Failed to save the image",
        suggestion: "Please try again later",
      });
    }
  });

  // Category Management endpoints
  app.get("/api/categories", requirePermission('masterData', 'read'), async (req, res) => {
    try {
      const allCategories = await db.query.categories.findMany({
        orderBy: [desc(categories.updatedAt)],
      });
      res.json(allCategories);
    } catch (error) {
      console.error('Error fetching categories:', error);
      res.status(500).send("Failed to fetch categories");
    }
  });

  app.post("/api/categories", requirePermission("masterData", "create"), async (req, res) => {
    try {
      const { name, description, parentId } = req.body;
      const categoryName = typeof name === "string" ? normalizeWhitespace(name) : "";

      if (!categoryName) {
        return res.status(400).send("Category name is required");
      }

      const imageUrl = parseMasterDataImageUrl(req.body.imageUrl);
      if (!imageUrl.ok) {
        return res.status(400).send(imageUrl.message);
      }

      // Check if category exists
      const existingCategory = await db.query.categories.findFirst({
        where: eq(categories.name, categoryName),
      });

      if (existingCategory) {
        return res.status(400).send("Category name already exists");
      }

      const [newCategory] = await db
        .insert(categories)
        .values({
          name: categoryName,
          description,
          parentId: parentId || null,
          imageUrl: imageUrl.value ?? null,
        })
        .returning();

      res.json({
        message: "Category created successfully",
        category: newCategory,
      });
    } catch (error) {
      console.error("Error creating category:", error);
      res.status(500).send("Failed to create category");
    }
  });

  app.put("/api/categories/:id", requirePermission("masterData", "update"), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, description, parentId } = req.body;
      const categoryName = typeof name === "string" ? normalizeWhitespace(name) : "";

      if (!categoryName) {
        return res.status(400).send("Category name is required");
      }

      const imageUrl = parseMasterDataImageUrl(req.body.imageUrl);
      if (!imageUrl.ok) {
        return res.status(400).send(imageUrl.message);
      }

      // Check if category exists
      const existingCategory = await db.query.categories.findFirst({
        where: and(
          eq(categories.name, categoryName),
          sql`id != ${id}`
        ),
      });

      if (existingCategory) {
        return res.status(400).send("Category name already exists");
      }

      const [updatedCategory] = await db
        .update(categories)
        .set({
          name: categoryName,
          description,
          parentId: parentId || null,
          // `undefined` leaves the stored picture alone; null removes it.
          imageUrl: imageUrl.value,
          updatedAt: new Date(),
        })
        .where(eq(categories.id, parseInt(id)))
        .returning();

      if (!updatedCategory) {
        return res.status(404).send("Category not found");
      }

      res.json({
        message: "Category updated successfully",
        category: updatedCategory,
      });
    } catch (error) {
      console.error("Error updating category:", error);
      res.status(500).send("Failed to update category");
    }
  });

  app.delete("/api/categories/:id", requirePermission('masterData', 'delete'), async (req, res) => {
    try {
      const categoryId = parseInt(req.params.id, 10);

      if (Number.isNaN(categoryId)) {
        return res.status(400).json({
          code: "INVALID_CATEGORY_ID",
          message: "Invalid category id",
        });
      }

      const category = await db.query.categories.findFirst({
        where: eq(categories.id, categoryId),
      });

      if (!category) {
        return res.status(404).json({
          code: "CATEGORY_NOT_FOUND",
          message: "Category not found",
        });
      }

      // Rule 1: a category that has sub categories cannot be deleted
      const subCategories = await db.query.categories.findMany({
        where: eq(categories.parentId, categoryId),
        columns: { name: true },
        orderBy: [categories.name],
      });

      if (subCategories.length > 0) {
        const subCategoryNames = subCategories.map((sub) => sub.name);
        const quotedNames = subCategoryNames.map((name) => `"${name}"`);

        const message = subCategoryNames.length === 1
          ? `Cannot delete category "${category.name}" because sub category ${quotedNames[0]} exists. Please delete or move this sub category first.`
          : `Cannot delete category "${category.name}" because ${subCategoryNames.length} sub categories exist (${formatNameList(quotedNames)}). Please delete or move these sub categories first.`;

        return res.status(409).json({
          code: "CATEGORY_HAS_SUB_CATEGORIES",
          message,
          subCategoryCount: subCategoryNames.length,
          subCategories: subCategoryNames,
        });
      }

      // Rule 2: a category that is assigned to products cannot be deleted
      const categoryProducts = await db.query.products.findMany({
        where: eq(products.categoryId, categoryId),
        columns: { name: true },
        orderBy: [products.name],
      });

      if (categoryProducts.length > 0) {
        const productNames = categoryProducts.map((product) => product.name);
        const quotedNames = productNames.map((name) => `"${name}"`);

        const message = productNames.length === 1
          ? `Cannot delete category "${category.name}" because product ${quotedNames[0]} is associated to this category. Please remove the product association first.`
          : `Cannot delete category "${category.name}" because ${productNames.length} products are associated to this category (${formatNameList(quotedNames)}). Please remove the product associations first.`;

        return res.status(409).json({
          code: "CATEGORY_HAS_PRODUCTS",
          message,
          productCount: productNames.length,
          products: productNames,
        });
      }

      await db
        .delete(categories)
        .where(eq(categories.id, categoryId));

      res.json({ message: "Category deleted successfully" });
    } catch (error) {
      console.error('Error deleting category:', error);
      res.status(500).json({
        code: "CATEGORY_DELETE_FAILED",
        message: "Failed to delete category"
      });
    }
  });

  // CSV/Excel import for the Categories screen. Rows are matched by name; the
  // optional "Parent Category" column is resolved by name and created as a root
  // category when it does not exist yet.
  app.post("/api/categories/import", requirePermission("masterData", "create"), async (req, res) => {
    const parsed = masterDataImportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid import request",
        errors: parsed.error.errors.map(err => ({
          field: err.path.join('.'),
          message: err.message,
        })),
      });
    }

    try {
      const result = await importCategories(parsed.data.rows, {
        updateExisting: parsed.data.updateExisting,
      });

      res.json({
        message: buildMasterDataImportMessage(result),
        ...result,
      });
    } catch (error) {
      console.error('Error importing categories:', error);
      res.status(500).json({ message: "Failed to import categories" });
    }
  });

  // Bulk delete for the Categories screen (checkbox selection in the list). Each
  // category keeps the same rules as the single delete endpoint; protected
  // categories are reported back instead of aborting the batch.
  app.post("/api/categories/bulk-delete", requirePermission('masterData', 'delete'), async (req, res) => {
    const parsed = masterDataBulkDeleteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid delete request",
        suggestion: parsed.error.issues[0]?.message ?? "Provide an array of category ids",
      });
    }

    try {
      const { deleted, failed } = await bulkDeleteCategories(parsed.data.ids);

      res.json({
        message: buildBulkDeleteMessage("category", deleted.length, failed.length),
        deletedCount: deleted.length,
        failedCount: failed.length,
        deleted,
        failed,
      });
    } catch (error) {
      console.error('Error bulk deleting categories:', error);
      res.status(500).json({ message: "Failed to delete categories" });
    }
  });

  // Role Mapping endpoint
  app.get("/api/roles/mapping", requirePermission('users', 'read'), async (req, res) => {
    try {
      // Fetch roles with users and role types
      const roles = await db.query.roles.findMany({
        with: {
          users: {
            columns: {
              id: true,
              username: true,
              password: false, // Exclude sensitive data
              roleId: true,
              createdAt: false,
              updatedAt: false
            }
          }
        },
      });

      res.json({
        roles,
      });
    } catch (error) {
      console.error('Error fetching role mapping:', error);
      res.status(500).json({
        message: "Failed to fetch role mapping",
        suggestion: "Please try again later"
      });
    }
  });

  // User management endpoints
  app.get("/api/users", requirePermission('users', 'read'), async (req, res) => {
    try {
      const allUsers = await db.query.users.findMany({
        with: {
          role: true,
        },
      });

      // Remove sensitive information
      const sanitizedUsers = allUsers.map(({ password, ...user }) => user);
      res.json(sanitizedUsers);
    } catch (error) {
      console.error('Error fetching users:', error);
      res.status(500).send("Failed to fetch users");
    }
  });

  app.post("/api/users", requirePermission('users', 'create'), validateBody(insertUserSchema, "Provide a username, password and role"), async (req, res) => {
    try {
      const { username, password, roleId } = req.body;

      // Check if user exists
      const existingUser = await db.query.users.findFirst({
        where: eq(users.username, username),
      });

      if (existingUser) {
        return res.status(400).send("Username already exists");
      }

      // Hash password using the crypto utility
      const hashedPassword = await crypto.hash(password);

      const [newUser] = await db
        .insert(users)
        .values({
          username,
          password: hashedPassword,
          roleId,
        })
        .returning();

      // Fetch the complete user with role
      const userWithRole = await db.query.users.findFirst({
        where: eq(users.id, newUser.id),
        with: {
          role: true,
        },
      });

      res.json({
        message: "User created successfully",
        user: userWithRole,
      });
    } catch (error) {
      console.error('Error creating user:', error);
      res.status(500).send("Failed to create user");
    }
  });

  app.put("/api/users/:id", requirePermission('users', 'update'), validateParams(idParamSchema, "Use a numeric user id"), validateBody(updateUserSchema, "Provide the fields to update"), async (req, res) => {
    try {
      const id = Number(req.params.id);

      // Validate input
      const { username, roleId, password } = req.body;

      if (!username && !roleId && !password) {
        return res.status(400).json({
          message: "No updates provided",
          suggestion: "Provide either username or roleId to update"
        });
      }

      // Verify user exists
      const existingUser = await db.query.users.findFirst({
        where: eq(users.id, id),
        with: {
          role: true,
        },
      });

      if (!existingUser) {
        return res.status(404).json({
          message: "User not found",
          suggestion: "Please verify the user ID"
        });
      }

      // Check if new username is already taken by another user
      if (username) {
        const duplicateUser = await db.query.users.findFirst({
          where: and(
            eq(users.username, username),
            sql`id != ${id}`
          ),
        });

        if (duplicateUser) {
          return res.status(400).json({
            message: "Username already exists",
            suggestion: "Please choose a different username"
          });
        }
      }

      //If password provided, hash it
      const hashedPassword = password ? await crypto.hash(password) : existingUser.password;


      // If roleId provided, verify it exists
      if (roleId) {
        const role = await db.query.roles.findFirst({
          where: eq(roles.id, roleId),
        });

        if (!role) {
          return res.status(400).json({
            message: "Invalid role ID",
            suggestion: "Please provide a valid role ID"
          });
        }
      }

      // Update user
      const [updatedUser] = await db
        .update(users)
        .set({
          ...(username && { username }),
          ...(roleId && { roleId }),
          ...(password && { password: hashedPassword }),
          updatedAt: new Date(),
        })
        .where(eq(users.id, id))
        .returning();

      // Fetch updated user with role information
      const userWithRole = await db.query.users.findFirst({
        where: eq(users.id, updatedUser.id),
        with: {
          role: true,
        },
      });

      res.json({
        message: "User updated successfully",
        user: userWithRole,
      });
    } catch (error) {
      console.error('Error updating user:', error);
      res.status(500).json({
        message: "Failed to update user",
        suggestion: "Please try again later"
      });
    }
  });

  app.delete("/api/users/:id", requirePermission('users', 'delete'), validateParams(idParamSchema, "Use a numeric user id"), async (req, res) => {
    try {
      const id = Number(req.params.id);

      // Prevent deleting the last admin
      const adminRole = await db.query.roles.findFirst({
        where: eq(roles.name, 'admin'),
      });

      if (adminRole) {
        const adminUsers = await db.query.users.findMany({
          where: eq(users.roleId, adminRole.id),
        });

        if (adminUsers.length <= 1) {
          const userToDelete = await db.query.users.findFirst({
            where: eq(users.id, id),
            with: {
              role: true,
            },
          });

          if (userToDelete?.role.name === 'admin') {
            return res.status(400).send("Cannot delete the last admin user");
          }
        }
      }

      await db
        .delete(users)
        .where(eq(users.id, id));

      res.json({ message: "User deleted successfully" });
    } catch (error) {
      console.error('Error deleting user:', error);
      res.status(500).send("Failed to delete user");
    }
  });

  // User-Store Assignment endpoints
  app.get("/api/store-assignments", requirePermission('stores', 'read'), async (req, res) => {
    try {
      const assignments = await db.query.userStoreAssignments.findMany({
        with: {
          user: true,
          store: true,
        },
      });
      res.json(assignments);
    } catch (error) {
      console.error('Error fetching store assignments:', error);
      res.status(500).send("Failed to fetch store assignments");
    }
  });

  app.get("/api/store-assignments/users", requirePermission('users', 'read'), async (req, res) => {
    try {
      // Get all non-system admin users
      const storeUsers = await db
        .select({
          id: users.id,
          username: users.username,
          role: {
            id: roles.id,
            name: roles.name,
            isSystemAdmin: roles.isSystemAdmin
          }
        })
        .from(users)
        .innerJoin(roles, eq(users.roleId, roles.id))
        .where(eq(roles.isSystemAdmin, false));

      console.log('Store users found:', storeUsers.length);
      res.json(storeUsers);
    } catch (error) {
      console.error('Error fetching store users:', error);
      res.status(500).json({
        message: "Failed to fetch store users",
        suggestion: "Please try again later"
      });
    }
  });

  app.post("/api/store-assignments", requirePermission('users', 'create'), async (req, res) => {
    try {
      const { userId, storeId } = req.body;

      if (!userId || !storeId) {
        return res.status(400).send("User ID and Store ID are required");
      }

      // Check if user exists and has a non-admin (store) role
      const user = await db.query.users.findFirst({
        where: eq(users.id, userId),
        with: {
          role: true
        }
      });

      if (!user) {
        return res.status(404).send("User not found");
      }

      if (user.role?.isSystemAdmin) {
        return res.status(400).send("System administrators cannot be assigned to specific stores as they have global access");
      }

      // Check if store exists
      const store = await db.query.stores.findFirst({
        where: eq(stores.id, storeId)
      });

      if (!store) {
        return res.status(404).send("Store not found");
      }

      // Check if assignment already exists
      const existingAssignment = await db.query.userStoreAssignments.findFirst({
        where: and(
          eq(userStoreAssignments.userId, userId),
          eq(userStoreAssignments.storeId, storeId)
        )
      });

      if (existingAssignment) {
        return res.status(400).send("User is already assigned to this store");
      }

      const [newAssignment] = await db
        .insert(userStoreAssignments)
        .values({
          userId,
          storeId
        })
        .returning();

      const assignmentWithDetails = await db.query.userStoreAssignments.findFirst({
        where: eq(userStoreAssignments.id, newAssignment.id),
        with: {
          user: true,
          store: true
        }
      });

      res.json({
        message: "Store assignment created successfully",
        assignment: assignmentWithDetails
      });
    } catch (error) {
      console.error('Error creating store assignment:', error);
      res.status(500).send("Failed to create store assignment");
    }
  });

  app.delete("/api/store-assignments/:id", requirePermission('users', 'delete'), async (req, res) => {
    try {
      const { id } = req.params;

      const [assignment] = await db
        .select()
        .from(userStoreAssignments)
        .where(eq(userStoreAssignments.id, parseInt(id)))
        .limit(1);

      if (!assignment) {
        return res.status(404).send("Assignment not found");
      }

      await db
        .delete(userStoreAssignments)
        .where(eq(userStoreAssignments.id, parseInt(id)));

      res.json({ message: "Store assignment deleted successfully" });
    } catch (error) {
      console.error('Error deleting store assignment:', error);
      res.status(500).send("Failed to delete store assignment");
    }
  });

  // Dashboard in one round trip: the tiles and the chart must agree, so they are read together
  // under one scope resolution. The two endpoints below stay for compatibility (and for any
  // bookmark that hits them directly), but the screen itself only calls this one.
  app.get("/api/dashboard", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const scope = await resolveScope(user);
      const [stats, trend] = await Promise.all([getDashboardStats(scope), getOrderTrend(scope)]);
      res.json({ stats, trend });
    } catch (error) {
      console.error("Error fetching dashboard:", error);
      res.status(500).json({ message: "Failed to fetch dashboard" });
    }
  });

  // Stats API - the dashboard tiles.
  //
  // `requireAuth`, not `users:read`: this is a dashboard aggregate, not user data, and a cashier
  // who may open the till must be able to see today's takings. The aggregates are store-scoped
  // inside getDashboardStats, exactly like the order lists.
  app.get("/api/stats", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const scope = await resolveScope(user);
      res.json(await getDashboardStats(scope));
    } catch (error) {
      console.error('Error fetching stats:', error);
      res.status(500).send("Failed to fetch stats");
    }
  });

  //// Orders trend for chart
  app.get("/api/stats/orders-trend", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const scope = await resolveScope(user);
      // Bucketed by Vietnamese day, last 30 days, store-scoped - see getOrderTrend.
      res.json(await getOrderTrend(scope));
    } catch (error) {
      console.error("Error fetching order trends:", error);
      res.status(500).json({ message: "Failed to fetch order trends" });
    }
  });

  // Products API - available to all authenticated users
  app.get("/api/products", requireAuth, async (req, res) => {
    try {
      const allProducts = await db.query.products.findMany({
        with: {
          category: true,
          inventory: true,
          brand: true,
          supplier: true,
        },
        orderBy: [desc(products.updatedAt)],
      });
      res.json(allProducts);
    } catch (error) {
      console.error('Error fetching products:', error);
      res.status(500).send("Failed to fetch products");
    }
  });

  // Products API - Get products available in a specific store with stock > 0
  app.get("/api/products/available-in-store", requireAuth, async (req, res) => {
    try {
      const { storeId } = req.query;

      if (!storeId) {
        return res.status(400).json({
          message: "storeId query parameter is required",
          suggestion: "Provide a storeId to filter products"
        });
      }

      // Parse storeId - if it's "DC", treat as null for DC inventory
      const parsedStoreId = storeId === 'DC' ? null : parseInt(storeId as string);

      if (storeId !== 'DC' && isNaN(parsedStoreId!)) {
        return res.status(400).json({
          message: "Invalid storeId format",
          suggestion: "storeId must be a number or 'DC'"
        });
      }

      // Get products that have inventory > 0 in the specified store
      const productsWithInventory = await db
        .select({
          id: products.id,
          name: products.name,
          sku: products.sku,
          price: products.price,
          landingPrice: products.landingPrice,
          b2bPrice: products.b2bPrice,
          b2cPrice: products.b2cPrice,
          description: products.description,
          categoryId: products.categoryId,
          brandId: products.brandId,
          minStock: products.minStock,
          category: {
            id: categories.id,
            name: categories.name,
          },
          brand: {
            id: brands.id,
            name: brands.name,
          },
          inventory: {
            id: inventory.id,
            quantity: inventory.quantity,
            storeId: inventory.storeId,
            inventoryType: inventory.inventoryType,
          },
        })
        .from(products)
        .innerJoin(inventory, eq(products.id, inventory.productId))
        .leftJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(brands, eq(products.brandId, brands.id))
        .where(
          and(
            gt(inventory.quantity, 0),
            parsedStoreId === null
              ? isNull(inventory.storeId)
              : eq(inventory.storeId, parsedStoreId)
          )
        )
        .orderBy(products.name);

      res.json(productsWithInventory);
    } catch (error) {
      console.error('Error fetching products available in store:', error);
      res.status(500).json({
        message: "Failed to fetch products available in store",
        suggestion: "Please try again later"
      });
    }
  });

  // Products schema
  // Picture URLs come from POST /api/products/images (an uploaded file) or from an
  // external http(s) host. The value is stored, never the image bytes. Declared
  // before `insertProductSchema` because that schema references them.
  const productImageUrlSchema = z
    .string()
    .trim()
    .min(1, "Image URL cannot be empty")
    .max(500, "Image URL is too long")
    .refine(isProductImageUrl, {
      message: "Image URL must be an upload (/uploads/products/...) or an http(s) URL",
    });

  const galleryImagesSchema = z
    .array(productImageUrlSchema)
    .max(MAX_GALLERY_IMAGES, `Up to ${MAX_GALLERY_IMAGES} extra pictures are allowed`);

  const insertProductSchema = z.object({
    name: z.string().min(1, "Product name is required"),
    description: z.string().nullable().optional(),
    sku: z.string().min(1, "SKU is required"),
    // `price` is no longer entered in the product form. It is kept as the
    // effective selling price and derived from the price tiers below.
    price: z.number().min(0, "Price must be positive").optional(),
    // Optional price tiers - omitted/null when not provided.
    // B2C (retail) price is mandatory: it is the selling price used by the
    // product list and POS, and it is what the legacy `price` is derived from.
    landingPrice: z.number().min(0, "Landing price must be positive").nullable().optional(),
    b2bPrice: z.number().min(0, "B2B price must be positive").nullable().optional(),
    b2cPrice: z
      .number({
        required_error: "B2C price is required",
        invalid_type_error: "B2C price is required",
      })
      .min(0, "B2C price must be positive"),
    categoryId: z.number().positive("Category ID is required"),
    minStock: z.number().int().min(0, "Minimum stock must be positive").optional(),
    // Brands are optional: the UI sends `null` when "No brand" is selected
    brandId: z.number().positive("Brand ID is required").nullable().optional(),
    // Suppliers are optional: the UI sends `null` when "No supplier" is selected
    supplierId: z.number().positive("Supplier ID is required").nullable().optional(),
    // Optional physical attributes: weight is in kilograms, dimensions in centimetres.
    weightKg: z.number().min(0, "Weight must be positive").nullable().optional(),
    lengthCm: z.number().min(0, "Length must be positive").nullable().optional(),
    widthCm: z.number().min(0, "Width must be positive").nullable().optional(),
    heightCm: z.number().min(0, "Height must be positive").nullable().optional(),
    // Product pictures: one featured image (shown in the product grid) plus up to
    // ten extra gallery pictures. Both are URLs returned by
    // POST /api/products/images; an explicit null clears the featured image.
    imageUrl: productImageUrlSchema.nullable().optional(),
    galleryImages: galleryImagesSchema.optional(),
  });


  // The product form no longer collects a separate price, so the legacy
  // `price` column (used by POS/sales) is derived from the price tiers,
  // preferring the retail (B2C) value.
  const derivePrice = ({
    price,
    landingPrice,
    b2bPrice,
    b2cPrice,
  }: {
    price?: number | null;
    landingPrice?: number | null;
    b2bPrice?: number | null;
    b2cPrice?: number | null;
  }): number | undefined => {
    if (price !== undefined && price !== null) return price;
    return b2cPrice ?? b2bPrice ?? landingPrice ?? undefined;
  };

  // Decimal columns are stored as strings; null means "not set".
  const toDecimalOrNull = (value: number | null | undefined) =>
    value === undefined || value === null ? null : String(value);

  // Picture URLs come from POST /api/products/images (an uploaded file) or from an
  // external http(s) host. The value is stored, never the image bytes.
  // Products API - Upload one product picture (featured or gallery).
  app.post("/api/products/images", requireAuth, async (req, res) => {
    const parsed = z
      .object({
        image: z.string().min(1, "Image data is required"),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid input",
        errors: parsed.error.errors.map((err) => ({
          field: err.path.join("."),
          message: err.message,
        })),
      });
    }

    try {
      const url = await saveProductImage(parsed.data.image);
      res.json({ message: "Image uploaded successfully", url });
    } catch (error) {
      if (error instanceof ProductImageError) {
        return res.status(400).json({ message: error.message });
      }
      console.error("Error saving product image:", error);
      res.status(500).json({
        message: "Failed to save the image",
        suggestion: "Please try again later",
      });
    }
  });

  // Products API - Create product
  app.post("/api/products", requirePermission('products', 'create'), async (req, res) => {
    try {
      const result = insertProductSchema.safeParse(req.body);
      if (!result.success) {
        return res.status(400).json({
          message: "Invalid input",
          errors: result.error.errors.map(err => ({
            field: err.path.join('.'),
            message: err.message
          }))
        });
      }

      const { name, sku, price, description, categoryId, minStock, brandId, supplierId, landingPrice, b2bPrice, b2cPrice, weightKg, lengthCm, widthCm, heightCm, imageUrl, galleryImages } = result.data;


      // Check if SKU already exists
      const existingProduct = await db.query.products.findFirst({
        where: eq(products.sku, sku),
      });

      if (existingProduct) {
        return res.status(400).json({
          message: "SKU already exists",
          suggestion: "Please use a different SKU"
        });
      }

      // Check if category exists
      const category = await db.query.categories.findFirst({
        where: eq(categories.id, categoryId),
      });

      if (!category) {
        return res.status(400).json({
          message: "Category not found",
          suggestion: "Please select a valid category"
        });
      }

      // Check if brand exists (only when a brand was actually selected).
      // Note: brandId is optional, so we must never query with `undefined` —
      // postgres-js throws UNDEFINED_VALUE for undefined bind parameters.
      if (brandId !== undefined && brandId !== null) {
        const brand = await db.query.brands.findFirst({
          where: eq(brands.id, brandId),
        });

        if (!brand) {
          return res.status(400).json({
            message: "Brand not found",
            suggestion: "Please select a valid brand"
          });
        }
      }

      // Check if supplier exists (only when a supplier was actually selected).
      if (supplierId !== undefined && supplierId !== null) {
        const supplier = await db.query.suppliers.findFirst({
          where: eq(suppliers.id, supplierId),
        });

        if (!supplier) {
          return res.status(400).json({
            message: "Supplier not found",
            suggestion: "Please select a valid supplier"
          });
        }
      }

      const [newProduct] = await db
        .insert(products)
        .values({
          name,
          sku,
          price: String(derivePrice({ price, landingPrice, b2bPrice, b2cPrice }) ?? 0),
          landingPrice: toDecimalOrNull(landingPrice),
          b2bPrice: toDecimalOrNull(b2bPrice),
          b2cPrice: toDecimalOrNull(b2cPrice),
          description: description == null ? null : normalizeDescriptionNewlines(description),
          categoryId,
          minStock: minStock ?? 0,
          brandId: brandId ?? null,
          supplierId: supplierId ?? null,
          // Optional physical attributes (nullable when not provided).
          weightKg: toDecimalOrNull(weightKg),
          lengthCm: toDecimalOrNull(lengthCm),
          widthCm: toDecimalOrNull(widthCm),
          heightCm: toDecimalOrNull(heightCm),
          // Pictures: featured first, then the extra gallery pictures (max 10).
          imageUrl: imageUrl ?? null,
          galleryImages: galleryImages ?? [],
        })
        .returning();

      // Fetch the complete product with category, brand and supplier
      const productWithCategoryAndBrand = await db.query.products.findFirst({
        where: eq(products.id, newProduct.id),
        with: {
          category: true,
          brand: true,
          supplier: true,
        },
      });

      res.json({
        message: "Product created successfully",
        product: productWithCategoryAndBrand,
      });
    } catch (error) {
      console.error('Error creating product:', error);
      res.status(500).json({
        message: "Failed to create product",
        suggestion: "Please try again later"
      });
    }
  });

  // Products API - Update product
  app.put("/api/products/:id", requirePermission('products', 'update'), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, description, sku, price, categoryId, minStock, brandId, supplierId, landingPrice, b2bPrice, b2cPrice, weightKg, lengthCm, widthCm, heightCm, imageUrl, galleryImages } = req.body;


      if (!name || !sku || !categoryId) {
        return res.status(400).send("Name, SKU, and category are required");
      }

      // B2C (retail) price is mandatory, so it can never be cleared. It is
      // allowed to be omitted (PATCH-like update), but not to be null/negative.
      if (b2cPrice === null || (b2cPrice !== undefined && (typeof b2cPrice !== 'number' || b2cPrice < 0))) {
        return res.status(400).json({
          message: "B2C price is required",
          suggestion: "Provide a B2C (retail) price of 0 or more",
        });
      }

      // Check if another product has the same SKU
      const [existingProduct] = await db
        .select()
        .from(products)
        .where(
          and(
            eq(products.sku, sku),
            sql`id != ${id}`
          )
        )
        .limit(1);

      if (existingProduct) {
        return res.status(400).send("Another product with this SKU already exists");
      }

      // Check if category exists
      const category = await db.query.categories.findFirst({
        where: eq(categories.id, categoryId),
      });

      if (!category) {
        return res.status(400).json({
          message: "Category not found",
          suggestion: "Please select a valid category"
        });
      }

      // Check if brand exists (only when a brand was actually selected).
      // Querying with `undefined` makes postgres-js throw UNDEFINED_VALUE.
      if (brandId !== undefined && brandId !== null) {
        const brand = await db.query.brands.findFirst({
          where: eq(brands.id, brandId),
        });

        if (!brand) {
          return res.status(400).json({
            message: "Brand not found",
            suggestion: "Please select a valid brand"
          });
        }
      }

      // Check if supplier exists (only when a supplier was actually selected).
      if (supplierId !== undefined && supplierId !== null) {
        const supplier = await db.query.suppliers.findFirst({
          where: eq(suppliers.id, supplierId),
        });

        if (!supplier) {
          return res.status(400).json({
            message: "Supplier not found",
            suggestion: "Please select a valid supplier"
          });
        }
      }

      // Picture URLs are validated the same way as on create, so a malformed value
      // cannot be written straight into the product row.
      if (imageUrl !== undefined && imageUrl !== null) {
        const parsedImageUrl = productImageUrlSchema.safeParse(imageUrl);
        if (!parsedImageUrl.success) {
          return res.status(400).json({ message: parsedImageUrl.error.errors[0]?.message ?? "Invalid image URL" });
        }
      }

      if (galleryImages !== undefined) {
        const parsedGallery = galleryImagesSchema.safeParse(galleryImages);
        if (!parsedGallery.success) {
          return res.status(400).json({ message: parsedGallery.error.errors[0]?.message ?? "Invalid gallery images" });
        }
      }

      // Only include columns that were actually provided — `undefined` values
      // are rejected by the postgres driver.
      const updateValues: Partial<typeof products.$inferInsert> = {
        name,
        sku,
        categoryId,
        brandId: brandId || null,
        updatedAt: new Date(),
      };

      // An explicit `null` clears the stored supplier.
      if (supplierId !== undefined) {
        updateValues.supplierId = supplierId ?? null;
      }

      // The form no longer sends `price`; derive it from the tiers when the
      // client provided any of them (explicit `price` still wins).
      const derivedPrice = derivePrice({ price, landingPrice, b2bPrice, b2cPrice });
      if (derivedPrice !== undefined) {
        updateValues.price = String(derivedPrice);
      }

      if (description !== undefined) {
        updateValues.description =
          description === null ? null : normalizeDescriptionNewlines(description);
      }

      if (minStock !== undefined) {
        updateValues.minStock = minStock;
      }

      // Optional price tiers: only touched when the client sent them, and an
      // explicit `null` clears the stored value.
      if (landingPrice !== undefined) {
        updateValues.landingPrice = toDecimalOrNull(landingPrice);
      }

      if (b2bPrice !== undefined) {
        updateValues.b2bPrice = toDecimalOrNull(b2bPrice);
      }

      if (b2cPrice !== undefined) {
        updateValues.b2cPrice = toDecimalOrNull(b2cPrice);
      }

      // Optional physical attributes: only touched when the client sent them,
      // and an explicit `null` clears the stored value.
      if (weightKg !== undefined) {
        updateValues.weightKg = toDecimalOrNull(weightKg);
      }

      if (lengthCm !== undefined) {
        updateValues.lengthCm = toDecimalOrNull(lengthCm);
      }

      if (widthCm !== undefined) {
        updateValues.widthCm = toDecimalOrNull(widthCm);
      }

      if (heightCm !== undefined) {
        updateValues.heightCm = toDecimalOrNull(heightCm);
      }

      // Pictures: an explicit null clears the featured image, an empty array clears
      // the gallery. Both are only touched when the client actually sent them.
      if (imageUrl !== undefined) {
        updateValues.imageUrl = imageUrl ?? null;
      }

      if (galleryImages !== undefined) {
        updateValues.galleryImages = galleryImages ?? [];
      }

      const [updatedProduct] = await db
        .update(products)
        .set(updateValues)
        .where(eq(products.id, parseInt(id)))
        .returning();

      if (!updatedProduct) {
        return res.status(404).send("Product not found");
      }

      // The product owns the supplier; inventory only mirrors it. When the supplier
      // changes, every stock row for this product is updated in the same request so the
      // two copies cannot drift. `supplierId` is only cascaded when the client sent it.
      if (supplierId !== undefined) {
        await db
          .update(inventory)
          .set({ supplierId: updatedProduct.supplierId ?? null, updatedAt: new Date() })
          .where(eq(inventory.productId, updatedProduct.id));
      }

      res.json({
        message: "Product updated successfully",
        product: updatedProduct,
      });
    } catch (error) {
      console.error('Error updating product:', error);
      res.status(500).send("Failed to update product");
    }
  });

  // Products API - Bulk import (CSV/Excel) used by the Products page.
  // The file is parsed in the browser and posted as rows of canonical fields.
  app.post("/api/products/import", requirePermission('products', 'create'), async (req, res) => {
    try {
      const importProductsSchema = z.object({
        rows: z
          .array(z.record(z.unknown()))
          .min(1, "At least one row is required")
          .max(5000, "Too many rows - import 5000 products at a time"),
        // Update products that already exist (matched by SKU)
        updateExisting: z.boolean().optional(),
        // Create categories/brands/suppliers that are not in the database yet
        createMissing: z.boolean().optional(),
      });

      const parsed = importProductsSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          message: "Invalid input",
          errors: parsed.error.errors.map(err => ({
            field: err.path.join('.'),
            message: err.message,
          })),
        });
      }

      const result = await importProducts(parsed.data.rows, {
        updateExisting: parsed.data.updateExisting,
        createMissing: parsed.data.createMissing,
      });

      const parts: string[] = [];
      if (result.created) parts.push(`${result.created} created`);
      if (result.updated) parts.push(`${result.updated} updated`);
      if (result.skipped) parts.push(`${result.skipped} skipped`);
      if (result.errors.length) parts.push(`${result.errors.length} failed`);

      res.json({
        message: parts.length
          ? `Import finished: ${parts.join(', ')}`
          : 'Nothing to import',
        ...result,
      });
    } catch (error) {
      console.error('Error importing products:', error);
      res.status(500).json({
        message: "Failed to import products",
        suggestion: "Please check the file format and try again",
      });
    }
  });

  // Products API - Delete product
  app.delete("/api/products/:id", requirePermission('products', 'delete'), async (req, res) => {
    try {
      const { id } = req.params;

      // Check if product exists
      const product = await db.query.products.findFirst({
        where: eq(products.id, parseInt(id)),
      });

      if (!product) {
        return res.status(404).json({
          message: "Product not found",
          suggestion: "Please verify the product ID"
        });
      }

      // A product with stock or order/sales/transfer history cannot be removed: deleting
      // it would either destroy inventory rows or orphan accounting records. The counts
      // are collected so the response can name the product and say exactly what blocks it.
      const blockers = await getProductDeletionBlockers(parseInt(id));
      if (hasProductDeletionBlockers(blockers)) {
        return res.status(400).json(buildProductDeletionError(product.name, blockers));
      }

      // Delete the product
      await db
        .delete(products)
        .where(eq(products.id, parseInt(id)));

      res.json({ message: "Product deleted successfully" });
    } catch (error) {
      // A row created between the association check and the delete still cannot be
      // orphaned: the foreign key rejects it, so report a conflict instead of a 500.
      if ((error as { code?: string }).code === "23503") {
        return res.status(400).json({
          message: "Cannot delete product because related records still exist",
          suggestion: "Refresh the products list to see the linked records",
        });
      }
      console.error('Error deleting product:', error);
      res.status(500).json({
        message: "Failed to delete product",
        suggestion: "Please try again later"
      });
    }
  });

  // Products API - Bulk delete products (multi-select action on the product list)
  app.post("/api/products/bulk-delete", requirePermission('products', 'delete'), async (req, res) => {
    const bulkDeleteSchema = z.object({
      ids: z
        .array(z.number().int().positive())
        .min(1, "Select at least one product")
        .max(1000, "Delete at most 1000 products at a time"),
    });

    const parsed = bulkDeleteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid delete request",
        suggestion: parsed.error.issues[0]?.message ?? "Provide an array of product ids",
      });
    }

    // De-duplicate so a repeated id cannot be counted (or deleted) twice.
    const ids = Array.from(new Set(parsed.data.ids));
    const deleted: number[] = [];
    const failed: { id: number; name: string | null; message: string }[] = [];

    // Each product keeps the same rules as the single delete endpoint: stock or any
    // order/sales/transfer history blocks removal. Failures are collected so one bad
    // row does not abort the whole batch.
    for (const id of ids) {
      try {
        const product = await db.query.products.findFirst({
          where: eq(products.id, id),
        });

        if (!product) {
          failed.push({ id, name: null, message: "Product not found" });
          continue;
        }

        const blockers = await getProductDeletionBlockers(id);
        if (hasProductDeletionBlockers(blockers)) {
          failed.push({
            id,
            name: product.name,
            message: `Linked to ${describeProductDeletionBlockers(blockers)}`,
          });
          continue;
        }

        await db.delete(products).where(eq(products.id, id));
        deleted.push(id);
      } catch (error) {
        console.error(`Error deleting product ${id}:`, error);
        failed.push({ id, name: null, message: "Failed to delete product" });
      }
    }

    const message =
      failed.length === 0
        ? `Deleted ${deleted.length} product${deleted.length === 1 ? "" : "s"}`
        : `Deleted ${deleted.length} product${deleted.length === 1 ? "" : "s"} · ${failed.length} could not be deleted`;

    res.json({
      message,
      deletedCount: deleted.length,
      failedCount: failed.length,
      deleted,
      failed,
    });
  });

  // Orders API
  app.get("/api/orders", requirePermission('orders', 'read'), async (req, res) => {
    try {
      const allOrders = await db.query.orders.findMany({
        with: {
          items: {
            with: {
              product: true,
            },
          },
        },
        orderBy: [desc(orders.createdAt)],
      });
      res.json(allOrders);
    } catch (error) {
      console.error('Error fetching orders:', error);
      res.status(500).send("Failed to fetch orders");
    }
  });

  // Inventory Management endpoints
  // Update inventory endpoint to include supplier data
  app.get("/api/inventory", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).send("Unauthorized");
      }

      // AI Agent Note: the list was unfiltered, so a cashier assigned to one store
      // could read every store's stock. DC (warehouse) rows have a NULL store_id and
      // are shared company stock the POS sells from, so they stay visible; other
      // stores' rows do not.
      const scope = await resolveScope(user);
      const storeFilter = scopeStoreFilter(scope, inventory.storeId);

      const inventoryItems = await db.query.inventory.findMany({
        where: storeFilter ? or(storeFilter, isNull(inventory.storeId)) : undefined,
        with: {
          // The supplier is shown from the product: `inventory.supplier_id` is only a
          // denormalised copy and must never be edited on its own.
          product: { with: { supplier: true } },
          store: true,
        },
      });

      res.json(inventoryItems);
    } catch (error) {
      console.error('Error fetching inventory:', error);
      res.status(500).send("Failed to fetch inventory");
    }
  });

  app.post("/api/inventory", requireAuth, async (req, res) => {
    try {
      // The supplier is not part of the request: it is derived from the product.
      const { productId, storeId, quantity, location, inventoryType } = req.body;

      if (!productId || !quantity || !inventoryType) {
        return res.status(400).send("Product, quantity, and inventory type are required");
      }

      // Verify product exists
      const product = await db.query.products.findFirst({
        where: eq(products.id, parseInt(productId)),
      });

      if (!product) {
        return res.status(404).send("Product not found");
      }

      // Generate barcode
      const barcode = generateInventoryBarcode(
        inventoryType as 'DC' | 'STORE',
        product.sku,
        storeId ? parseInt(storeId) : null
      );

      // Create inventory item with the supplier derived from the product.
      // AI Agent Note: the opening quantity is a stock movement like any other. Without it
      // every manually created row would look like unexplained drift to `npm run stock:reconcile`.
      const newInventory = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(inventory)
          .values({
            productId: parseInt(productId),
            storeId: storeId ? parseInt(storeId) : null,
            supplierId: product.supplierId ?? null,
            quantity: parseInt(quantity),
            location,
            inventoryType,
            barcode,
          })
          .returning();

        await recordOpeningStock(tx, {
          inventoryId: created.id,
          quantity: created.quantity,
          reason: 'adjustment',
          productId: created.productId,
          storeId: created.storeId,
          refType: 'inventory_create',
          refId: created.id,
          userId: req.user?.id ?? null,
        });

        return created;
      });

      // Fetch complete inventory item with relations
      const inventoryWithRelations = await db.query.inventory.findFirst({
        where: eq(inventory.id, newInventory.id),
        with: {
          product: { with: { supplier: true } },
          store: true,
        },
      });

      res.json({
        message: "Inventory item created successfully",
        inventory: inventoryWithRelations,
      });
    } catch (error) {
      console.error('Error creating inventory:', error);
      res.status(500).send("Failed to create inventory item");
    }
  });

  // Inventory API - Bulk import (CSV/Excel) used by the Inventory Management page.
  // The file is parsed in the browser and posted as rows of canonical fields.
  app.post("/api/inventory/import", requirePermission('inventory', 'create'), async (req, res) => {
    try {
      const importInventorySchema = z.object({
        rows: z
          .array(z.record(z.unknown()))
          .min(1, "At least one row is required")
          .max(5000, "Too many rows - import 5000 rows at a time"),
        // Update inventory that already exists (matched by product + store + type)
        updateExisting: z.boolean().optional(),
        // The original upload. Optional so older clients keep working, but the app always
        // sends it - an import whose source file is gone cannot be audited.
        file: z
          .object({
            fileName: z.string().trim().min(1).max(255),
            mimeType: z.string().trim().max(120).optional(),
            dataUrl: z.string().min(16, "The uploaded file is empty"),
          })
          .optional(),
      });

      const parsed = importInventorySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          message: "Invalid input",
          errors: parsed.error.errors.map(err => ({
            field: err.path.join('.'),
            message: err.message,
          })),
        });
      }

      const userId = req.user?.id ?? null;

      // Retain the original upload first: even a file that turns out to be invalid is
      // evidence of what was submitted, and the bytes are what the audit trail refers to.
      let importFileId: number | null = null;
      let storedFile: StoredInventoryImportFile | null = null;

      if (parsed.data.file) {
        storedFile = await saveInventoryImportFile({
          fileName: parsed.data.file.fileName,
          mimeType: parsed.data.file.mimeType,
          dataUrl: parsed.data.file.dataUrl,
        });

        const [record] = await db
          .insert(inventoryImportFiles)
          .values({
            originalFileName: storedFile.originalFileName,
            storedFileUrl: storedFile.storedFileUrl,
            mimeType: storedFile.mimeType,
            fileSize: storedFile.fileSize,
            status: 'processing',
            totalRows: parsed.data.rows.length,
            uploadedByUserId: userId,
          })
          .returning({ id: inventoryImportFiles.id });

        importFileId = record.id;
      }

      const result = await importInventory(parsed.data.rows, {
        updateExisting: parsed.data.updateExisting,
        userId,
        importFileId,
        fileName: storedFile?.originalFileName ?? null,
      }).catch(async (error) => {
        // The retained record must never stay at 'processing' - a crashed import has to
        // read as failed, otherwise the audit trail claims work that never finished.
        if (importFileId !== null) {
          await db
            .update(inventoryImportFiles)
            .set({ status: 'failed', completedAt: new Date() })
            .where(eq(inventoryImportFiles.id, importFileId));
        }
        throw error;
      });

      if (importFileId !== null) {
        // The record keeps the outcome (including per-row failures) next to the file.
        await db
          .update(inventoryImportFiles)
          .set({
            status: result.status,
            totalRows: result.total,
            createdRows: result.created,
            updatedRows: result.updated,
            skippedRows: result.skipped,
            failedRows: result.errors.length,
            result: result.rowResults,
            completedAt: new Date(),
          })
          .where(eq(inventoryImportFiles.id, importFileId));
      }

      const parts: string[] = [];
      if (result.created) parts.push(`${result.created} created`);
      if (result.updated) parts.push(`${result.updated} updated`);
      if (result.skipped) parts.push(`${result.skipped} skipped`);
      if (result.errors.length) parts.push(`${result.errors.length} failed`);

      const summary = parts.length ? parts.join(', ') : 'Nothing to import';

      res.json({
        message:
          result.status === 'failed'
            ? `Nothing was imported - the file has ${result.errors.length} error${
                result.errors.length === 1 ? '' : 's'
              }. Fix the highlighted rows and upload it again.`
            : `Import finished: ${summary}`,
        file: storedFile
          ? { id: importFileId, ...storedFile }
          : null,
        ...result,
      });
    } catch (error) {
      if (error instanceof InventoryImportFileError) {
        return res.status(400).json({
          message: error.message,
          suggestion: "Upload a .csv, .xlsx or .xls spreadsheet up to 5 MB",
        });
      }
      console.error('Error importing inventory:', error);
      res.status(500).json({
        message: "Failed to import inventory",
        suggestion: "Please check the file format and try again",
      });
    }
  });

  app.put("/api/inventory/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      // The supplier is not part of the request: it is derived from the product.
      const { productId, storeId, quantity, location, inventoryType } = req.body;

      if (!productId || !quantity || !inventoryType) {
        return res.status(400).send("Product, quantity, and inventory type are required");
      }

      // Verify inventory item exists
      const existingInventory = await db.query.inventory.findFirst({
        where: eq(inventory.id, parseInt(id)),
      });

      if (!existingInventory) {
        return res.status(404).send("Inventory item not found");
      }

      // Verify product exists
      const product = await db.query.products.findFirst({
        where: eq(products.id, parseInt(productId)),
      });

      if (!product) {
        return res.status(404).send("Product not found");
      }

      // Update inventory item with supplier
      const nextQuantity = parseInt(quantity);

      // AI Agent Note: this endpoint sets the quantity outright, so the interesting number
      // is the difference. Recording it as an 'adjustment' movement with the real delta is
      // what makes an unexplained correction visible in the ledger instead of silent.
      // The delta is computed from a read inside the same transaction that writes the row,
      // so a concurrent change cannot make the movement disagree with the stored quantity.
      const updatedInventory = await db.transaction(async (tx) => {
        const current = await tx.query.inventory.findFirst({
          where: eq(inventory.id, parseInt(id)),
        });

        const [row] = await tx
          .update(inventory)
          .set({
            productId: parseInt(productId),
            storeId: storeId ? parseInt(storeId) : null,
            supplierId: product.supplierId ?? null,
            quantity: nextQuantity,
            location,
            inventoryType,
            updatedAt: new Date(),
          })
          .where(eq(inventory.id, parseInt(id)))
          .returning();

        const quantityDelta = nextQuantity - (current?.quantity ?? nextQuantity);
        if (quantityDelta !== 0) {
          await recordStockMovement(tx, {
            inventoryId: row.id,
            delta: quantityDelta,
            reason: 'adjustment',
            productId: row.productId,
            storeId: row.storeId,
            quantityAfter: nextQuantity,
            refType: 'inventory_edit',
            refId: row.id,
            userId: req.user?.id ?? null,
          });
        }

        return row;
      });

      // Fetch complete inventory item with relations
      const inventoryWithRelations = await db.query.inventory.findFirst({
        where: eq(inventory.id, updatedInventory.id),
        with: {
          product: { with: { supplier: true } },
          store: true,
        },
      });

      res.json({
        message: "Inventory item updated successfully",
        inventory: inventoryWithRelations,
      });
    } catch (error) {
      console.error('Error updating inventory:', error);
      res.status(500).send("Failed to update inventory item");
    }
  });
  // ---------------------------------------------------------------------------
  // Stock adjust / stock-take (P1 #2)
  //
  // AI Agent Note: correcting a count used to mean PUT /api/inventory/:id, which only
  // overwrites the number. These two endpoints are the supported path: the correction is
  // written through the stock ledger with a required reason, and /stock-take gives the
  // screen the system quantity next to the last count so the difference is visible.
  // ---------------------------------------------------------------------------

  app.get("/api/inventory/stock-take", requirePermission('inventory', 'read'), async (req, res) => {
    try {
      const scope = await resolveScope(req.user!);
      const rows = await listStockTake(scope);
      res.json(rows);
    } catch (error) {
      console.error('Error building stock take list:', error);
      res.status(500).json({
        message: "Failed to load the stock take list",
        suggestion: "Refresh the page and try again",
      });
    }
  });

  app.post("/api/inventory/:id/adjust", requirePermission('inventory', 'update'), async (req, res) => {
    try {
      const parsedId = idParamSchema.safeParse(req.params);
      if (!parsedId.success) {
        return res.status(400).json({
          message: "Invalid inventory id",
          suggestion: "Reload the stock list and try again",
        });
      }

      const body = adjustStockSchema.safeParse(req.body);
      if (!body.success) {
        return res.status(400).json({
          message: body.error.issues[0]?.message ?? "Invalid adjustment",
          suggestion: "Send either delta or countedQuantity, plus a reason",
        });
      }

      const scope = await resolveScope(req.user!);
      const target = await db.query.inventory.findFirst({
        where: eq(inventory.id, parsedId.data.id),
        columns: { id: true, storeId: true },
      });

      if (!target) {
        return res.status(404).json({
          message: "Inventory item not found",
          suggestion: "Reload the stock list and try again",
        });
      }

      // AI Agent Note: without this a user could adjust another store's stock by guessing
      // the id. DC rows (store_id NULL) are shared company stock, same rule as the list.
      if (target.storeId !== null && scopeDenies(scope, target.storeId)) {
        return res.status(403).json({
          message: "You do not have access to that store",
          suggestion: "Ask an administrator to assign you to the store",
        });
      }

      const result = await adjustStock({
        inventoryId: target.id,
        delta: body.data.delta,
        countedQuantity: body.data.countedQuantity,
        reason: body.data.reason,
        // The module derives stock_take vs stock_adjust itself when no source is given.
        source: body.data.source,
        transactionType: body.data.transactionType,
        userId: req.user?.id ?? null,
      });

      res.json({
        message: result.movementWritten
          ? "Stock adjusted"
          : "Counted quantity matches the system - nothing to change",
        adjustment: result,
      });
    } catch (error) {
      if (error instanceof StockError) {
        return res.status(error.status).json({
          message: error.message,
          suggestion: error.suggestion,
        });
      }
      console.error('Error adjusting stock:', error);
      res.status(500).json({
        message: "Failed to adjust stock",
        suggestion: "Nothing was changed - refresh the page and try again",
      });
    }
  });



  app.delete("/api/inventory/:id", requirePermission('inventory', 'delete'), async (req, res) => {
    try {
      const { id } = req.params;

      // Check if inventory item exists
      const [inventoryItem] = await db
        .select()
        .from(inventory)
        .where(eq(inventory.id, parseInt(id)))
        .limit(1);

      if (!inventoryItem) {
        return res.status(404).send("Inventory item not found");
      }

      await db
        .delete(inventory)
        .where(eq(inventory.id, parseInt(id)));

      res.json({ message: "Inventory item deleted successfully" });
    } catch (error) {
      console.error('Error deleting inventory item:', error);
      res.status(500).send("Failed to delete inventory item");
    }
  });

  // Store Performance API endpoints
  app.get("/api/stores/performance", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const scope = await resolveScope(user);
      res.json(await getStorePerformance(scope));
    } catch (error) {
      console.error('Error fetching store performance:', error);
      res.status(500).json({
        message: "Failed to fetch store performance metrics",
        suggestion: "Please try again later"
      });
    }
  });

  // Brand Management endpoints
  app.get("/api/brands", requirePermission('masterData', 'read'), async (req, res) => {
    try {
      const allBrands = await db.query.brands.findMany({
        orderBy: [desc(brands.updatedAt)],
      });
      res.json(allBrands);
    } catch (error) {
      console.error('Error fetching brands:', error);
      res.status(500).send("Failed to fetch brands");
    }
  });

  app.post("/api/brands", requirePermission('masterData', 'create'), async (req, res) => {
    try {
      const { name, description } = req.body;

      if (!name) {
        return res.status(400).send("Brand name is required");
      }

      const imageUrl = parseMasterDataImageUrl(req.body.imageUrl);
      if (!imageUrl.ok) {
        return res.status(400).send(imageUrl.message);
      }

      // Check if brand exists
      const existingBrand = await db.query.brands.findFirst({
        where: eq(brands.name, name),
      });

      if (existingBrand) {
        return res.status(400).send("Brand name already exists");
      }

      const [newBrand] = await db
        .insert(brands)
        .values({
          name,
          description,
          imageUrl: imageUrl.value ?? null,
        })
        .returning();

      res.json({
        message: "Brand created successfully",
        brand: newBrand,
      });
    } catch (error) {
      console.error('Error creating brand:', error);
      res.status(500).send("Failed to create brand");
    }
  });

  app.put("/api/brands/:id", requirePermission('masterData', 'update'), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, description } = req.body;

      if (!name) {
        return res.status(400).send("Brand name is required");
      }

      const imageUrl = parseMasterDataImageUrl(req.body.imageUrl);
      if (!imageUrl.ok) {
        return res.status(400).send(imageUrl.message);
      }

      // Check if brand exists
      const existingBrand = await db.query.brands.findFirst({
        where: and(
          eq(brands.name, name),
          sql`id != ${id}`
        ),
      });

      if (existingBrand) {
        return res.status(400).send("Brand name already exists");
      }

      const [updatedBrand] = await db
        .update(brands)
        .set({
          name,
          description,
          // `undefined` leaves the stored picture alone; null removes it.
          imageUrl: imageUrl.value,
          updatedAt: new Date(),
        })
        .where(eq(brands.id, parseInt(id)))
        .returning();

      if (!updatedBrand) {
        return res.status(404).send("Brand not found");
      }

      res.json({
        message: "Brand updated successfully",
        brand: updatedBrand,
      });
    } catch (error) {
      console.error('Error updating brand:', error);
      res.status(500).send("Failed to update brand");
    }
  });

  app.delete("/api/brands/:id", requirePermission('masterData', 'delete'), async (req, res) => {
    try {
      const { id } = req.params;

      // Check if brand is used by any products
      const productsWithBrand = await db.query.products.findMany({
        where: eq(products.brandId, parseInt(id)),
        limit: 1,
      });

      if (productsWithBrand.length > 0) {
        return res.status(400).send("Cannot delete brand that is assigned to products");
      }

      await db
        .delete(brands)
        .where(eq(brands.id, parseInt(id)));

      res.json({ message: "Brand deleted successfully" });
    } catch (error) {
      console.error('Error deleting brand:', error);
      res.status(500).send("Failed to delete brand");
    }
  });

  // CSV/Excel import for the Brands screen (matched by name).
  app.post("/api/brands/import", requirePermission('masterData', 'create'), async (req, res) => {
    const parsed = masterDataImportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid import request",
        errors: parsed.error.errors.map(err => ({
          field: err.path.join('.'),
          message: err.message,
        })),
      });
    }

    try {
      const result = await importBrands(parsed.data.rows, {
        updateExisting: parsed.data.updateExisting,
      });

      res.json({
        message: buildMasterDataImportMessage(result),
        ...result,
      });
    } catch (error) {
      console.error('Error importing brands:', error);
      res.status(500).json({ message: "Failed to import brands" });
    }
  });

  // Bulk delete for the Brands screen. Brands assigned to products are reported
  // back as failures (same rule as the single delete endpoint).
  app.post("/api/brands/bulk-delete", requirePermission('masterData', 'delete'), async (req, res) => {
    const parsed = masterDataBulkDeleteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid delete request",
        suggestion: parsed.error.issues[0]?.message ?? "Provide an array of brand ids",
      });
    }

    try {
      const { deleted, failed } = await bulkDeleteBrands(parsed.data.ids);

      res.json({
        message: buildBulkDeleteMessage("brand", deleted.length, failed.length),
        deletedCount: deleted.length,
        failedCount: failed.length,
        deleted,
        failed,
      });
    } catch (error) {
      console.error('Error bulk deleting brands:', error);
      res.status(500).json({ message: "Failed to delete brands" });
    }
  });

  // Supplier Management endpoints - admin only
  app.get("/api/suppliers", requirePermission('masterData', 'read'), async (req, res) => {
    try {
      const allSuppliers = await db.query.suppliers.findMany({
        orderBy: [desc(suppliers.updatedAt)],
      });
      res.json(allSuppliers);
    } catch (error) {
      console.error('Error fetching suppliers:', error);
      res.status(500).send("Failed to fetch suppliers");
    }
  });

  app.post("/api/suppliers", requirePermission('masterData', 'create'), async (req, res) => {
    try {
      const { name, contactInfo, address } = req.body;

      if (!name || !contactInfo || !address) {
        return res.status(400).send("Name, contact information, and address are required");
      }

      const imageUrl = parseMasterDataImageUrl(req.body.imageUrl);
      if (!imageUrl.ok) {
        return res.status(400).send(imageUrl.message);
      }

      const [newSupplier] = await db
        .insert(suppliers)
        .values({
          name,
          contactInfo,
          address,
          imageUrl: imageUrl.value ?? null,
        })
        .returning();

      res.json({
        message: "Supplier created successfully",
        supplier: newSupplier,
      });
    } catch (error) {
      console.error('Error creating supplier:', error);
      res.status(500).send("Failed to create supplier");
    }
  });

  app.put("/api/suppliers/:id", requirePermission('masterData', 'update'), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, contactInfo, address } = req.body;

      if (!name || !contactInfo || !address) {
        return res.status(400).send("Name, contact information, and address are required");
      }

      const imageUrl = parseMasterDataImageUrl(req.body.imageUrl);
      if (!imageUrl.ok) {
        return res.status(400).send(imageUrl.message);
      }

      const [updatedSupplier] = await db
        .update(suppliers)
        .set({
          name,
          contactInfo,
          address,
          // `undefined` leaves the stored logo alone; null removes it.
          imageUrl: imageUrl.value,
          updatedAt: new Date(),
        })
        .where(eq(suppliers.id, parseInt(id)))
        .returning();

      if (!updatedSupplier) {
        return res.status(404).send("Supplier not found");
      }

      res.json({
        message: "Supplier updated successfully",
        supplier: updatedSupplier,
      });
    } catch (error) {
      console.error('Error updating supplier:', error);
      res.status(500).send("Failed to update supplier");
    }
  });

  app.delete("/api/suppliers/:id", requirePermission('masterData', 'delete'), async (req, res) => {
    try {
      const { id } = req.params;

      // Check if supplier exists
      const [supplier] = await db
        .select()
        .from(suppliers)
        .where(eq(suppliers.id, parseInt(id)))
        .limit(1);

      if (!supplier) {
        return res.status(404).send("Supplier not found");
      }

      // A supplier is in use when a product is assigned to it. Stock rows only mirror the
      // product, so checking inventory alone would let a delete through that the product
      // foreign key then rejects with an opaque 500.
      const [productCount] = await db
        .select({ count: sql<number>`count(*)` })
        .from(products)
        .where(eq(products.supplierId, parseInt(id)));

      if (productCount.count > 0) {
        return res.status(400).send("Cannot delete a supplier that products are assigned to");
      }

      // Check if supplier has any inventory
      const [inventoryCount] = await db
        .select({ count: sql<number>`count(*)` })
        .from(inventory)
        .where(eq(inventory.supplierId, parseInt(id)));

      if (inventoryCount.count > 0) {
        return res.status(400).send("Cannot delete supplier with existing inventory");
      }

      await db
        .delete(suppliers)
        .where(eq(suppliers.id, parseInt(id)));

      res.json({ message: "Supplier deleted successfully" });
    } catch (error) {
      console.error('Error deleting supplier:', error);
      res.status(500).send("Failed to delete supplier");
    }
  });

  // CSV/Excel import for the Suppliers screen (matched by name). Name, contact
  // information and address are mandatory because the create form requires them.
  app.post("/api/suppliers/import", requirePermission('masterData', 'create'), async (req, res) => {
    const parsed = masterDataImportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid import request",
        errors: parsed.error.errors.map(err => ({
          field: err.path.join('.'),
          message: err.message,
        })),
      });
    }

    try {
      const result = await importSuppliers(parsed.data.rows, {
        updateExisting: parsed.data.updateExisting,
      });

      res.json({
        message: buildMasterDataImportMessage(result),
        ...result,
      });
    } catch (error) {
      console.error('Error importing suppliers:', error);
      res.status(500).json({ message: "Failed to import suppliers" });
    }
  });

  // Bulk delete for the Suppliers screen. Suppliers that still have inventory or
  // products are reported back as failures (same rules as the single endpoint).
  app.post("/api/suppliers/bulk-delete", requirePermission('masterData', 'delete'), async (req, res) => {
    const parsed = masterDataBulkDeleteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid delete request",
        suggestion: parsed.error.issues[0]?.message ?? "Provide an array of supplier ids",
      });
    }

    try {
      const { deleted, failed } = await bulkDeleteSuppliers(parsed.data.ids);

      res.json({
        message: buildBulkDeleteMessage("supplier", deleted.length, failed.length),
        deletedCount: deleted.length,
        failedCount: failed.length,
        deleted,
        failed,
      });
    } catch (error) {
      console.error('Error bulk deleting suppliers:', error);
      res.status(500).json({ message: "Failed to delete suppliers" });
    }
  });

  // POS Sales Transaction API endpoints
  // Create new sales transaction
  app.post("/api/sales-transactions", requirePermission('pos', 'create'), validateBody(createSaleSchema, "Each item must have productId and positive quantity"), async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const { items, paymentMethod, customerProfileId, transactionType, withVat, vatCompanyId, buyer, amountPaidNow } = req.body;

      const transaction = await createSale({
        userId: user.id,
        items,
        paymentMethod,
        customerProfileId,
        transactionType,
        withVat,
        vatCompanyId,
        buyer,
        amountPaidNow,
      });

      res.json({
        message: "Sales transaction completed successfully",
        transaction,
      });
    } catch (error) {
      // A sale writes its invoice in the same transaction, so an invoice problem (e.g. "paid more
      // than the sale is worth") is a sale problem and must not surface as a 500.
      if (error instanceof SaleError || error instanceof InvoiceError) {
        return res.status(error.status).json({
          message: error.message,
          ...(error.suggestion ? { suggestion: error.suggestion } : {}),
        });
      }
      console.error('Error creating sales transaction:',
        error instanceof Error ? error.message : 'unknown error');
      res.status(500).json({
        message: "Failed to complete sales transaction",
        suggestion: "Please try again later"
      });
    }
  });

  // Get sales transactions with filtering
  app.get("/api/sales-transactions", requireAuth, async (req, res) => {
    try {
      const {
        search,
        store_id,
        transaction_type,
        cashier_user_id,
        status,
        start_date,
        end_date,
        limit = '50',
        offset = '0'
      } = req.query as {
        search?: string;
        store_id?: string;
        transaction_type?: string;
        cashier_user_id?: string;
        status?: string;
        start_date?: string;
        end_date?: string;
        limit?: string;
        offset?: string;
      };

      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // Build where conditions
      const whereConditions = [];

      // Store filtering: the user's scope decides what is visible, and an explicit
      // ?store_id= may only narrow it - it must never replace it.
      const scope = await resolveScope(user);

      if (store_id) {
        const storeIdNum = parseInt(store_id, 10);
        if (Number.isNaN(storeIdNum)) {
          return res.status(400).json({
            message: "Invalid store filter",
            suggestion: "store_id must be a number"
          });
        }
        // AI Agent Note: ?store_id= used to replace the user's scope entirely, so any
        // cashier could read another store's receipts by editing the URL.
        if (scopeDenies(scope, storeIdNum)) {
          return res.status(403).json({
            message: "You do not have access to that store",
            suggestion: "Choose one of your assigned stores"
          });
        }
        whereConditions.push(eq(salesTransactions.storeId, storeIdNum));
      } else {
        // Outside global scope a cashier still sees the sales they rang up themselves,
        // but the store filter is always applied - it is never dropped.
        const storeFilter = scopeStoreFilter(scope, salesTransactions.storeId);
        if (storeFilter) {
          whereConditions.push(or(storeFilter, eq(salesTransactions.cashierUserId, user.id)));
        }
      }

      if (transaction_type) {
        whereConditions.push(eq(salesTransactions.transactionType, transaction_type));
      }

      if (cashier_user_id) {
        whereConditions.push(eq(salesTransactions.cashierUserId, parseInt(cashier_user_id)));
      }

      if (status) {
        whereConditions.push(eq(salesTransactions.status, status));
      }

      if (start_date) {
        whereConditions.push(sql`${salesTransactions.transactionDate} >= ${start_date}`);
      }

      if (end_date) {
        whereConditions.push(sql`${salesTransactions.transactionDate} <= ${end_date}`);
      }

      // Handle search by modifying where conditions
      if (search && typeof search === 'string') {
        const searchTerm = search.trim();
        if (searchTerm) {
          // Add search conditions to existing where conditions
          whereConditions.push(sql`
            (${salesTransactions.invoiceNumber} ILIKE ${`%${searchTerm}%`} OR
             CAST(${salesTransactions.id} AS TEXT) = ${searchTerm} OR
             EXISTS (
               SELECT 1 FROM customer_profiles cp
               WHERE cp.id = ${salesTransactions.customerProfileId}
               AND (cp.name ILIKE ${`%${searchTerm}%`} OR cp.mobile_number ILIKE ${`%${searchTerm}%`})
             ))
          `);
        }
      }

      const whereClause = whereConditions.length > 0 ? and(...whereConditions) : undefined;

      const transactions = await db.query.salesTransactions.findMany({
        where: whereClause,
        with: {
          items: {
            with: {
              product: true,
            },
          },
          store: true,
          cashierUser: true,
          customerProfile: true,
        },
        limit: parseInt(limit),
        offset: parseInt(offset),
        orderBy: [desc(salesTransactions.transactionDate)],
      });

      res.json(transactions);
    } catch (error) {
      console.error('Error fetching sales transactions:', error);
      res.status(500).json({
        message: "Failed to fetch sales transactions",
        suggestion: "Please try again later"
      });
    }
  });

  // Get specific sales transaction
  app.get("/api/sales-transactions/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;

      // Check if ID is numeric (transaction ID) or string (invoice number)
      const isNumericId = /^\d+$/.test(id);

      let whereCondition;
      if (isNumericId) {
        // Search by transaction ID
        whereCondition = eq(salesTransactions.id, parseInt(id));
      } else {
        // Search by invoice number
        whereCondition = eq(salesTransactions.invoiceNumber, id);
      }

      const transaction = await db.query.salesTransactions.findFirst({
        where: whereCondition,
        with: {
          items: {
            with: {
              product: true,
              inventory: true,
            },
          },
          actions: {
            with: {
              performedByUser: true,
            },
            orderBy: [desc(salesTransactionActions.performedAt)],
          },
          store: true,
          cashierUser: true,
          customerProfile: true,
        },
      });

      if (!transaction) {
        return res.status(404).json({
          message: "Sales transaction not found",
          suggestion: "Verify the transaction ID or invoice number"
        });
      }

      // AI Agent Note: guessing an id/invoice number used to return another store's
      // receipt. The scope is checked after the lookup so a foreign receipt is a
      // clear 403 instead of a misleading 404.
      const scope = await resolveScope(req.user!);
      if (scopeDenies(scope, transaction.storeId) && transaction.cashierUserId !== req.user!.id) {
        return res.status(403).json({
          message: "You do not have access to this transaction",
          suggestion: "Ask an administrator to assign you to the store"
        });
      }

      // Format transaction data for receipt generation
      //
      // AI Agent Note: these numbers are READ from the sale. This block used to contain
      //   subtotal: total / 1.1, tax: total - total / 1.1
      // which is the bug that made one 100,000 sale print as 110,000 at the till, 100,000 in
      // the database and 90,909.09 + 9,090.91 on the reprint. `subtotal`, `vatRate`,
      // `vatAmount` and `totalAmount` are written once by createSale (shared/tax.ts) and must
      // never be derived from each other here.
      //
      // `product.name`/`sku` in the receipt lines come from the SNAPSHOT columns on the sale
      // item, not from the live product row, so a rename cannot change an issued receipt.
      const receiptData = {
        invoiceNumber: transaction.invoiceNumber,
        transactionDate: transaction.transactionDate,
        cashierName:
          (transaction.cashierUser as { username?: string } | null)?.username || 'Unknown',
        storeName: (transaction.store as { name?: string } | null)?.name,
        status: transaction.status,
        withVat: transaction.printedWithVat,
        items: transaction.items.map(item => {
          const productRow = item.product as { id: number; name: string; sku: string } | null;
          return {
            productId: item.productId,
            product: {
              id: productRow?.id ?? item.productId,
              name: item.description?.trim() || productRow?.name || '',
              sku: item.productCode?.trim() || productRow?.sku || '',
              price: item.unitPrice,
            },
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            totalPrice: item.totalPrice,
          };
        }),
        subtotal: parseFloat(transaction.subtotal),
        vatRate: parseFloat(transaction.vatRate),
        tax: parseFloat(transaction.vatAmount),
        total: parseFloat(transaction.totalAmount),
        paymentMethod: transaction.paymentMethod,
        // The buyer block is the snapshot stored on the sale (see createSale), so a reprint
        // still shows the buyer as they were when the invoice was issued.
        buyer: transaction.buyerName
          ? {
              name: transaction.buyerName,
              companyName: transaction.buyerCompanyName,
              taxId: transaction.buyerTaxId,
              address: transaction.buyerAddress,
              phone: transaction.buyerPhone,
              email: transaction.buyerEmail,
            }
          : null,
        archivedDocumentUrl: transaction.archivedDocumentUrl,
      };

      res.json({
        transaction,
        receiptData,
      });
    } catch (error) {
      console.error('Error fetching sales transaction:', error);
      res.status(500).json({
        message: "Failed to fetch sales transaction",
        suggestion: "Please try again later"
      });
    }
  });

  // ---------------------------------------------------------------------------------
  // Issued invoice document
  // ---------------------------------------------------------------------------------
  // GET  /api/sales-transactions/:id/invoice           - everything the A4 invoice prints
  // POST /api/sales-transactions/:id/invoice/archive   - store the PDF that was issued
  //
  // AI Agent Note: the payload is built from the stored sale only (server/invoice-documents.ts),
  // so the till receipt, the A4 invoice and a reprint a year from now all show the same
  // numbers, the same buyer and the same product names. The PDF is archived on first issue and
  // then re-served from /uploads/invoices/, so a reprint cannot differ from the issued copy.
  //
  // Invoice access is `pos:create` OR `receipts:read` rather than a single module: the cashier
  // who just rang the sale up must be able to print it, and the back office must be able to
  // reprint it, without granting one the other's screen.
  const requireInvoiceAccess = async (req: any, res: any, next: any) => {
    const user = req.user;
    if (!user?.role) {
      return res.status(403).json({ message: "Access denied: No role assigned" });
    }
    if (user.role.name === 'admin') return next();

    const level = user.role.hierarchyLevel || 'staff';
    const allowed =
      checkHierarchicalPermission(level, 'pos', 'create', user.role.permissions) ||
      checkHierarchicalPermission(level, 'receipts', 'read', user.role.permissions);

    if (!allowed) {
      return res.status(403).json({
        message: "Access denied: Insufficient permission to print invoices",
        suggestion: "Ask for POS create or Receipts read permission",
      });
    }
    next();
  };

  app.get(
    "/api/sales-transactions/:id/invoice",
    requireAuth,
    requireInvoiceAccess,
    validateParams(idParamSchema, "Use a numeric transaction id"),
    async (req, res) => {
      try {
        const transactionId = Number(req.params.id);

        // Scope is checked against the sale, not the invoice number, so a foreign invoice is a
        // clear 403 instead of a misleading 404 (same rule as GET /:id).
        const owner = await db.query.salesTransactions.findFirst({
          where: eq(salesTransactions.id, transactionId),
          columns: { id: true, storeId: true, cashierUserId: true },
        });

        const scope = await resolveScope(req.user!);
        const foreign =
          !owner ||
          (scopeDenies(scope, owner.storeId) && owner.cashierUserId !== req.user!.id);

        if (foreign) {
          return res.status(404).json({
            message: "Sales transaction not found",
            suggestion: "Verify the transaction ID",
          });
        }

        const invoice = await buildInvoicePayload(transactionId);
        res.json({ invoice });
      } catch (error) {
        if (error instanceof InvoiceDocumentError) {
          return res.status(error.status).json({ message: error.message });
        }
        console.error('Error building invoice document:', error);
        res.status(500).json({
          message: "Failed to build the invoice document",
          suggestion: "Please try again later"
        });
      }
    }
  );

  app.post(
    "/api/sales-transactions/:id/invoice/archive",
    requireAuth,
    requireInvoiceAccess,
    validateParams(idParamSchema, "Use a numeric transaction id"),
    async (req, res) => {
      try {
        const transactionId = Number(req.params.id);
        const documentHtml = typeof req.body?.document === 'string' ? req.body.document : '';

        if (!documentHtml) {
          return res.status(400).json({
            message: "The invoice document is required",
            suggestion: "Build the A4 document in the browser and post it in `document`"
          });
        }

        const result = await archiveIssuedInvoiceDocument(transactionId, documentHtml);
        res.json({
          archivedDocumentUrl: result.url,
          // `created: false` means a copy already existed and it was kept untouched - the
          // client prints that file instead of the one it just rendered.
          created: result.created,
          message: result.created ? "Invoice archived" : "Invoice was already archived",
        });
      } catch (error) {
        if (error instanceof InvoiceDocumentError) {
          return res.status(error.status).json({ message: error.message });
        }
        console.error('Error archiving invoice document:', error);
        res.status(500).json({
          message: "Failed to archive the invoice document",
          suggestion: "Please try again later"
        });
      }
    }
  );

  // ---------------------------------------------------------------------------------
  // Receivables: invoices and payment receipts
  // ---------------------------------------------------------------------------------
  // GET  /api/invoices                      - the outstanding report (totals + aging)
  // GET  /api/invoices/:id                  - one invoice with its receipts
  // GET  /api/invoices/:id/payments         - the receipts of one invoice
  // POST /api/invoices/:id/payments         - record a receipt (partial payments)
  // POST /api/invoices/:id/cancel           - cancel (refuses while receipts exist)
  // POST /api/invoices/backfill             - register sales made before receivables existed
  // GET  /api/invoice-payments              - the customer-receipt register (RCPT-…)
  // GET  /api/invoice-payments/:id          - one receipt (reprint)
  // POST /api/invoice-payments/:id/void     - void a receipt, keeping the row
  //
  // AI Agent Note: these endpoints never change what an invoice SAYS - the sale value, the VAT
  // and the buyer are snapshots written at issue time (server/invoices.ts). Recording money only
  // moves `amount_paid` / `balance_due`; a mistake is a void with a reason, never an edit or a
  // delete. Permission module is `receipts`, the same one that gates refunds and cancellation of
  // an issued sale.
  //
  // A sales-order invoice has no `store_id` (it is a company document shipped from whichever
  // warehouse had stock, and sales orders are not store-scoped either), so store scoping only
  // applies to till invoices. A storeless invoice is therefore visible to any user who holds
  // the permission - the same rule GET /api/sales-orders applies.

  /** Load an invoice and refuse one from a store the user cannot see (as a 404, not a 403). */
  const loadInvoiceForUser = async (invoiceId: number, user: any) => {
    const invoice = await getInvoice(invoiceId);
    const scope = await resolveScope(user);
    if (invoice.storeId != null && scopeDenies(scope, invoice.storeId)) {
      throw new InvoiceError('Invoice not found', 404, 'Reload the receivables list');
    }
    return invoice;
  };

  /** The one place invoice/payment errors turn into JSON, so every route answers alike. */
  const handleInvoiceError = (res: any, error: unknown, fallback: string) => {
    if (error instanceof InvoiceError) {
      return res.status(error.status).json({
        message: error.message,
        ...(error.suggestion ? { suggestion: error.suggestion } : {}),
      });
    }
    console.error(`${fallback}:`, error instanceof Error ? error.message : error);
    return res.status(500).json({
      message: fallback,
      suggestion: "Please try again later",
    });
  };

  app.get(
    "/api/invoices",
    requirePermission('receipts', 'read'),
    async (req, res) => {
      try {
        const scope = await resolveScope(req.user!);

        res.json(
          await listInvoices({
            status: typeof req.query.status === 'string' ? req.query.status : undefined,
            kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
            source: typeof req.query.source === 'string' ? req.query.source : undefined,
            search: typeof req.query.search === 'string' ? req.query.search : undefined,
            from: typeof req.query.from === 'string' ? req.query.from : undefined,
            to: typeof req.query.to === 'string' ? req.query.to : undefined,
            customerProfileId: req.query.customerProfileId
              ? Number(req.query.customerProfileId)
              : undefined,
            limit: req.query.limit ? Number(req.query.limit) : undefined,
            offset: req.query.offset ? Number(req.query.offset) : undefined,
            storeIds: scope.kind === 'global' ? null : scope.storeIds,
          })
        );
      } catch (error) {
        handleInvoiceError(res, error, "Failed to load the receivables report");
      }
    }
  );

  app.get(
    "/api/invoices/:id",
    requirePermission('receipts', 'read'),
    validateParams(idParamSchema, "Use a numeric invoice id"),
    async (req, res) => {
      try {
        const invoice = await loadInvoiceForUser(Number(req.params.id), req.user);
        res.json({ invoice });
      } catch (error) {
        handleInvoiceError(res, error, "Failed to load the invoice");
      }
    }
  );

  app.get(
    "/api/invoices/:id/payments",
    requirePermission('receipts', 'read'),
    validateParams(idParamSchema, "Use a numeric invoice id"),
    async (req, res) => {
      try {
        const invoice = await loadInvoiceForUser(Number(req.params.id), req.user);
        res.json({ payments: await listInvoicePayments(invoice.id) });
      } catch (error) {
        handleInvoiceError(res, error, "Failed to load the invoice receipts");
      }
    }
  );

  app.post(
    "/api/invoices/:id/payments",
    requirePermission('receipts', 'update'),
    validateParams(idParamSchema, "Use a numeric invoice id"),
    validateBody(recordInvoicePaymentSchema, "Check the amount, method and date"),
    async (req, res) => {
      try {
        const user = req.user!;
        const invoice = await loadInvoiceForUser(Number(req.params.id), user);

        // The receipt belongs to the shop that took the money. A scoped user may only book it to
        // a store they are assigned to; global users may leave it empty, in which case it follows
        // the invoice's store (or stays storeless for a sales order invoice).
        const scope = await resolveScope(user);
        const requestedStoreId: number | null = req.body.storeId ?? null;
        if (
          requestedStoreId != null &&
          scope.kind !== 'global' &&
          !scope.storeIds.includes(requestedStoreId)
        ) {
          return res.status(403).json({
            message: "You cannot record money for that store",
            suggestion: "Pick a store you are assigned to",
          });
        }

        const result = await recordPayment({
          invoiceId: invoice.id,
          amount: req.body.amount,
          paymentMethod: req.body.paymentMethod,
          paidAt: req.body.paidAt,
          reference: req.body.reference,
          notes: req.body.notes,
          userId: user.id,
          storeId: requestedStoreId ?? (scope.kind === 'global' ? null : scope.storeIds[0] ?? null),
        });

        res.status(201).json({
          message: "Payment recorded",
          receiptNumber: result.payment.receiptNumber,
          payment: result.payment,
          invoice: result.invoice,
        });
      } catch (error) {
        handleInvoiceError(res, error, "Failed to record the payment");
      }
    }
  );

  app.post(
    "/api/invoices/:id/cancel",
    requirePermission('receipts', 'update'),
    validateParams(idParamSchema, "Use a numeric invoice id"),
    validateBody(cancelInvoiceSchema, "Check the cancellation reason"),
    async (req, res) => {
      try {
        const user = req.user!;
        const invoice = await loadInvoiceForUser(Number(req.params.id), user);

        const cancelled = await cancelInvoice({
          invoiceId: invoice.id,
          userId: user.id,
          reason: req.body.reason,
        });

        res.json({ message: "Invoice cancelled", invoice: cancelled });
      } catch (error) {
        handleInvoiceError(res, error, "Failed to cancel the invoice");
      }
    }
  );

  app.post(
    "/api/invoices/backfill",
    requirePermission('receipts', 'update'),
    async (req, res) => {
      try {
        // `?dryRun=true` counts what would be created without writing anything, so the numbers can
        // be checked before the receivables register is touched.
        const dryRun = req.query.dryRun === 'true' || req.body?.dryRun === true;
        res.json(await backfillInvoices({ dryRun }));
      } catch (error) {
        handleInvoiceError(res, error, "Failed to backfill the receivables register");
      }
    }
  );

  app.get(
    "/api/invoice-payments",
    requirePermission('receipts', 'read'),
    async (req, res) => {
      try {
        const scope = await resolveScope(req.user!);
        const status = req.query.status;

        res.json(
          await listReceipts({
            status: status === 'active' || status === 'voided' ? status : undefined,
            method: typeof req.query.method === 'string' ? req.query.method : undefined,
            search: typeof req.query.search === 'string' ? req.query.search : undefined,
            from: typeof req.query.from === 'string' ? req.query.from : undefined,
            to: typeof req.query.to === 'string' ? req.query.to : undefined,
            limit: req.query.limit ? Number(req.query.limit) : undefined,
            offset: req.query.offset ? Number(req.query.offset) : undefined,
            storeIds: scope.kind === 'global' ? null : scope.storeIds,
          })
        );
      } catch (error) {
        handleInvoiceError(res, error, "Failed to load the customer receipts");
      }
    }
  );

  app.get(
    "/api/invoice-payments/:id",
    requirePermission('receipts', 'read'),
    validateParams(idParamSchema, "Use a numeric receipt id"),
    async (req, res) => {
      try {
        const payment = await getPayment(Number(req.params.id));
        // The receipt inherits the invoice's store, so the same scope rule decides visibility.
        await loadInvoiceForUser(payment.invoiceId, req.user);
        res.json({ payment });
      } catch (error) {
        handleInvoiceError(res, error, "Failed to load the receipt");
      }
    }
  );

  app.post(
    "/api/invoice-payments/:id/void",
    requirePermission('receipts', 'update'),
    validateParams(idParamSchema, "Use a numeric receipt id"),
    validateBody(voidInvoicePaymentSchema, "Give a reason for voiding the receipt"),
    async (req, res) => {
      try {
        const user = req.user!;
        const receipt = await getPayment(Number(req.params.id));
        await loadInvoiceForUser(receipt.invoiceId, user);

        const result = await voidPayment({
          paymentId: receipt.id,
          userId: user.id,
          reason: req.body.reason,
        });

        res.json({
          message: "Receipt voided",
          payment: result.payment,
          invoice: result.invoice,
        });
      } catch (error) {
        handleInvoiceError(res, error, "Failed to void the receipt");
      }
    }
  );

  // Process refund for sales transaction
  app.post("/api/sales-transactions/:id/refund", requirePermission('receipts', 'update'), validateParams(idParamSchema, "Use a numeric transaction id"), validateBody(refundSaleSchema, "Check the refund amount and quantities"), async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const transactionId = Number(req.params.id);

      const { refundAmount, reason, items } = req.body;

      const result = await refundSale({
        transactionId,
        userId: user.id,
        refundAmount,
        reason,
        items,
      });

      res.json({
        message: "Refund processed successfully",
        refundAmount: result.refundAmount,
      });
    } catch (error) {
      if (error instanceof SaleError) {
        return res.status(error.status).json({
          message: error.message,
          ...(error.suggestion ? { suggestion: error.suggestion } : {}),
        });
      }
      console.error('Error processing refund:',
        error instanceof Error ? error.message : 'unknown error');
      res.status(500).json({
        message: "Failed to process refund",
        suggestion: "Please try again later"
      });
    }
  });

  // Cancel sales transaction
  app.post("/api/sales-transactions/:id/cancel", requirePermission('receipts', 'update'), validateParams(idParamSchema, "Use a numeric transaction id"), validateBody(cancelSaleSchema, "Check the cancellation reason"), async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const transactionId = Number(req.params.id);

      await cancelSale({ transactionId, userId: user.id, reason: req.body?.reason });

      res.json({ message: "Transaction cancelled successfully" });
    } catch (error) {
      if (error instanceof SaleError) {
        return res.status(error.status).json({
          message: error.message,
          ...(error.suggestion ? { suggestion: error.suggestion } : {}),
        });
      }
      console.error('Error cancelling transaction:',
        error instanceof Error ? error.message : 'unknown error');
      res.status(500).json({
        message: "Failed to cancel transaction",
        suggestion: "Please try again later"
      });
    }
  });

  // Get invoice counters
  app.get("/api/invoice-counters", requirePermission('users', 'read'), async (req, res) => {
    try {
      const counters = await db.query.invoiceCounters.findMany({
        with: {
          store: true,
        },
        orderBy: [invoiceCounters.counterType, invoiceCounters.storeId],
      });

      res.json(counters);
    } catch (error) {
      console.error('Error fetching invoice counters:', error);
      res.status(500).json({
        message: "Failed to fetch invoice counters",
        suggestion: "Please try again later"
      });
    }
  });

  // Check stock availability for POS
  app.post("/api/inventory/check-stock", requireAuth, validateBody(checkStockSchema, "Each item must have productId and quantity"), async (req, res) => {
    try {
      const { items, storeId } = req.body;

      const stockCheckResults = [];

      for (const item of items) {
        // Find available inventory - prioritize store inventory over DC
        let inventoryItem = null;

        if (storeId) {
          // First check store-specific inventory
          inventoryItem = await db.query.inventory.findFirst({
            where: and(
              eq(inventory.productId, item.productId),
              eq(inventory.storeId, storeId)
            ),
            with: {
              product: true,
            },
          });
        }

        // If no store inventory, check DC inventory
        if (!inventoryItem) {
          inventoryItem = await db.query.inventory.findFirst({
            where: and(
              eq(inventory.productId, item.productId),
              eq(inventory.inventoryType, 'DC')
            ),
            with: {
              product: true,
            },
          });
        }

        if (!inventoryItem) {
          stockCheckResults.push({
            productId: item.productId,
            productName: 'Unknown Product',
            requestedQuantity: item.quantity,
            availableQuantity: 0,
            sufficientStock: false,
            message: 'Product not available in inventory',
            inventoryType: null,
            storeId: null,
          });
        } else {
          const sufficientStock = inventoryItem.quantity >= item.quantity;
          stockCheckResults.push({
            productId: item.productId,
            productName: inventoryItem.product?.name ?? 'Unknown Product',
            requestedQuantity: item.quantity,
            availableQuantity: inventoryItem.quantity,
            sufficientStock,
            message: sufficientStock
              ? 'Stock available'
              : `Insufficient stock. Available: ${inventoryItem.quantity}, Requested: ${item.quantity}`,
            inventoryType: inventoryItem.inventoryType,
            storeId: inventoryItem.storeId,
            inventoryId: inventoryItem.id,
          });
        }
      }

      const allItemsAvailable = stockCheckResults.every(result => result.sufficientStock);

      res.json({
        allItemsAvailable,
        stockCheckResults,
      });
    } catch (error) {
      console.error('Error checking stock:', error);
      res.status(500).json({
        message: "Failed to check stock availability",
        suggestion: "Please try again later"
      });
    }
  });

  // Get real-time inventory levels for POS
  app.get("/api/inventory/real-time", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // Get user's store assignment for store-specific inventory
      const userAssignment = await db.query.userStoreAssignments.findFirst({
        where: eq(userStoreAssignments.userId, user.id),
      });

      const storeId = userAssignment?.storeId;

      // Get inventory levels for POS display
      let inventoryQuery = db.query.inventory.findMany({
        with: {
          product: {
            // Relational queries use `columns` for scalar fields and a nested `with` for
            // relations; `category`/`brand` are relations, not columns.
            columns: {
              id: true,
              name: true,
              sku: true,
              price: true,
              minStock: true,
            },
            with: {
              category: { columns: { name: true } },
              brand: { columns: { name: true } },
            },
          },
        },
        where: storeId ? eq(inventory.storeId, storeId) : eq(inventory.inventoryType, 'DC'),
      });

      const inventoryItems = await inventoryQuery;

      // Format for POS consumption. `inventory.productId` is nullable, so a stray stock row
      // without a product cannot be rung up - drop it instead of failing on null.
      const formattedInventory = inventoryItems.flatMap((item) => {
        const product = item.product;
        if (!product) return [];
        return [{
          id: item.id,
          productId: item.productId,
          productName: product.name,
          sku: product.sku,
          price: product.price,
          category: product.category?.name,
          brand: product.brand?.name,
          quantity: item.quantity,
          inventoryType: item.inventoryType,
          storeId: item.storeId,
          location: item.location,
          lastUpdated: item.updatedAt,
          isLowStock: item.quantity <= (product.minStock || 10),
        }];
      });

      res.json({
        inventory: formattedInventory,
        storeId,
        lastUpdated: new Date().toISOString(),
      });
    } catch (error) {
      console.error('Error fetching real-time inventory:', error);
      res.status(500).json({
        message: "Failed to fetch real-time inventory",
        suggestion: "Please try again later"
      });
    }
  });

  // Inventory transaction log: one row per stock change, whatever caused it.
  // Query params: productId, storeId, inventoryId, type, importFileId, limit, offset.
  app.get("/api/inventory/transactions", requirePermission('inventory', 'read'), async (req, res) => {
    try {
      const query = inventoryTransactionQuerySchema.safeParse(req.query);
      if (!query.success) {
        return res.status(400).json({
          message: "Invalid filter",
          errors: query.error.errors.map(err => ({
            field: err.path.join('.'),
            message: err.message,
          })),
        });
      }

      const scope = await resolveScope(req.user!);
      const transactions = await listInventoryTransactions(scope, {
        productId: query.data.productId,
        storeId: query.data.storeId,
        inventoryId: query.data.inventoryId,
        transactionType: query.data.type,
        transactionTypes: query.data.types,
        importFileId: query.data.importFileId,
        limit: query.data.limit,
        offset: query.data.offset,
      });

      res.json({
        transactions,
        total: transactions.length,
        limit: query.data.limit ?? 100,
        offset: query.data.offset ?? 0,
      });
    } catch (error) {
      console.error('Error fetching inventory transactions:', error);
      res.status(500).json({
        message: "Failed to fetch inventory transactions",
        suggestion: "Please try again later"
      });
    }
  });


  // ===============================
  // INTER-STORE TRANSFER ENDPOINTS
  // ===============================

  // Create transfer request
  app.post("/api/transfer-requests", requireAuth, async (req, res) => {
    try {
      const { fromStoreId, toStoreId, priority, notes, items } = req.body;
      const user = req.user;

      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      if (fromStoreId === undefined || toStoreId === undefined || !items || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          message: "From store, to store, and items are required",
          suggestion: "Provide valid transfer request data"
        });
      }

      if (fromStoreId === toStoreId) {
        return res.status(400).json({
          message: "Cannot transfer to the same store",
          suggestion: "Select different source and destination stores"
        });
      }

      // Check if user has access to the source store
      const userAssignment = await db.query.userStoreAssignments.findFirst({
        where: eq(userStoreAssignments.userId, user.id),
      });

      // Special handling: Allow anyone with inventory:create to transfer FROM DC if they don't have a restricted assignment 
      // or if they are explicitly allowed. For now, let's just make it allow null fromStoreId if it's DC.
      if (userAssignment && fromStoreId !== null && userAssignment.storeId !== fromStoreId) {
        return res.status(403).json({
          message: "You can only create transfers from your assigned store",
          suggestion: "Contact administrator for store assignment"
        });
      }

      // Validate items and check stock availability
      const validatedItems = [];
      for (const item of items) {
        if (!item.productId || !item.quantity || item.quantity <= 0) {
          return res.status(400).json({
            message: "Each item must have productId and positive quantity",
            suggestion: "Provide valid item data"
          });
        }

        // Check if product exists
        const product = await db.query.products.findFirst({
          where: eq(products.id, item.productId),
        });

        if (!product) {
          return res.status(400).json({
            message: `Product with ID ${item.productId} not found`,
            suggestion: "Verify product exists"
          });
        }

        // Check available stock in source store
        // If fromStoreId is null, check for inventory where storeId is null (DC)
        const sourceInventory = await db.query.inventory.findFirst({
          where: and(
            eq(inventory.productId, item.productId),
            fromStoreId === null
              ? isNull(inventory.storeId)
              : eq(inventory.storeId, fromStoreId)
          ),
        });

        if (!sourceInventory || sourceInventory.quantity < item.quantity) {
          return res.status(400).json({
            message: `Insufficient stock for ${product.name}. Available: ${sourceInventory?.quantity || 0}, Requested: ${item.quantity}`,
            suggestion: "Reduce quantity or check inventory"
          });
        }

        validatedItems.push({
          productId: item.productId,
          requestedQuantity: item.quantity,
          notes: item.notes || null,
        });
      }

      // Generate transfer number - Vietnam day + time of day, unique behind transfer_number's
      // UNIQUE constraint (see generateTransferNumber).
      const transferNumber = generateTransferNumber('TRF');

      // Create transfer request
      const [transferRequest] = await db
        .insert(transferRequests)
        .values({
          transferNumber,
          fromStoreId,
          toStoreId,
          requestedByUserId: user.id,
          status: 'pending',
          priority: priority || 'normal',
          notes: notes || null,
        })
        .returning();

      // Create transfer request items
      await Promise.all(validatedItems.map(item =>
        db.insert(transferRequestItems).values({
          transferRequestId: transferRequest.id,
          productId: item.productId,
          requestedQuantity: item.requestedQuantity,
          notes: item.notes,
        })
      ));

      // Log creation action
      await db.insert(transferActions).values({
        transferRequestId: transferRequest.id,
        actionType: 'created',
        actionData: { itemCount: validatedItems.length },
        performedByUserId: user.id,
      });

      // Fetch complete transfer request with items
      const completeTransfer = await db.query.transferRequests.findFirst({
        where: eq(transferRequests.id, transferRequest.id),
        with: {
          items: {
            with: {
              product: true,
            },
          },
          fromStore: true,
          toStore: true,
          requestedByUser: true,
        },
      });

      res.json({
        message: "Transfer request created successfully",
        transferRequest: completeTransfer,
      });
    } catch (error) {
      console.error('Error creating transfer request:', error);
      res.status(500).json({
        message: "Failed to create transfer request",
        suggestion: "Please try again later"
      });
    }
  });

  // Get transfer requests (with filtering)
  app.get("/api/transfer-requests", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // Express types query values as string | string[] | ParsedQs | ParsedQs[]; this endpoint
      // has always treated them as scalars, so narrow them in one place.
      const {
        status,
        from_store_id,
        to_store_id,
        priority,
        limit = '50',
        offset = '0'
      } = req.query as Record<string, string | undefined>;

      let whereConditions = [];

      // Status filter
      if (status) {
        whereConditions.push(eq(transferRequests.status, status));
      }

      // Store filters - a transfer is visible when either end is inside the user's scope.
      const scope = await resolveScope(user);
      const fromFilter = scopeStoreFilter(scope, transferRequests.fromStoreId);
      const toFilter = scopeStoreFilter(scope, transferRequests.toStoreId);

      if (fromFilter || toFilter) {
        // AI Agent Note: this used to look only at the user's *first* assignment, and
        // "no assignment" meant no filter at all - i.e. every transfer. Now an empty
        // scope yields an always-false predicate instead of a missing one.
        whereConditions.push(or(fromFilter, toFilter));
      }

      // Additional filters
      if (from_store_id) {
        whereConditions.push(eq(transferRequests.fromStoreId, parseInt(from_store_id)));
      }

      if (to_store_id) {
        whereConditions.push(eq(transferRequests.toStoreId, parseInt(to_store_id)));
      }

      if (priority) {
        whereConditions.push(eq(transferRequests.priority, priority));
      }

      const transferRequestsList = await db.query.transferRequests.findMany({
        where: whereConditions.length > 0 ? and(...whereConditions) : undefined,
        with: {
          items: {
            with: {
              product: true,
            },
          },
          fromStore: true,
          toStore: true,
          requestedByUser: true,
          actions: {
            with: {
              performedByUser: true,
            },
            orderBy: [desc(transferActions.performedAt)],
          },
        },
        limit: parseInt(limit),
        offset: parseInt(offset),
        orderBy: [desc(transferRequests.createdAt)],
      });

      res.json(transferRequestsList);
    } catch (error) {
      console.error('Error fetching transfer requests:', error);
      res.status(500).json({
        message: "Failed to fetch transfer requests",
        suggestion: "Please try again later"
      });
    }
  });

  // Get specific transfer request
  app.get("/api/transfer-requests/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user;

      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const transferRequest = await db.query.transferRequests.findFirst({
        where: eq(transferRequests.id, parseInt(id)),
        with: {
          items: {
            with: {
              product: true,
            },
          },
          fromStore: true,
          toStore: true,
          requestedByUser: true,
          actions: {
            with: {
              performedByUser: true,
            },
            orderBy: [desc(transferActions.performedAt)],
          },
          history: {
            with: {
              fromInventory: true,
              toInventory: true,
              product: true,
              transferredByUser: true,
            },
            orderBy: [desc(transferHistory.transferredAt)],
          },
        },
      });

      if (!transferRequest) {
        return res.status(404).json({
          message: "Transfer request not found",
          suggestion: "Verify the transfer request ID"
        });
      }

      // Check if user has access to this transfer
      const userAssignment = await db.query.userStoreAssignments.findFirst({
        where: eq(userStoreAssignments.userId, user.id),
      });

      if (userAssignment &&
        transferRequest.fromStoreId !== userAssignment.storeId &&
        transferRequest.toStoreId !== userAssignment.storeId) {
        return res.status(403).json({
          message: "You don't have access to this transfer request",
          suggestion: "Contact administrator for access"
        });
      }

      res.json(transferRequest);
    } catch (error) {
      console.error('Error fetching transfer request:', error);
      res.status(500).json({
        message: "Failed to fetch transfer request",
        suggestion: "Please try again later"
      });
    }
  });

  // Approve or reject transfer request
  app.post("/api/transfer-requests/:id/actions", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { actionType, approvedQuantities, rejectionReason, notes } = req.body;
      const user = req.user;

      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      if (!['approve', 'reject'].includes(actionType)) {
        return res.status(400).json({
          message: "Invalid action type",
          validTypes: ['approve', 'reject']
        });
      }

      // Get transfer request
      const transferRequest = await db.query.transferRequests.findFirst({
        where: eq(transferRequests.id, parseInt(id)),
        with: {
          items: true,
          toStore: true,
        },
      });

      if (!transferRequest) {
        return res.status(404).json({
          message: "Transfer request not found"
        });
      }

      if (transferRequest.status !== 'pending') {
        return res.status(400).json({
          message: "Transfer request is not in pending status",
          suggestion: "Only pending requests can be approved or rejected"
        });
      }

      // Check if user has access to the destination store (for approval)
      const userAssignment = await db.query.userStoreAssignments.findFirst({
        where: eq(userStoreAssignments.userId, user.id),
      });

      if (userAssignment && transferRequest.toStoreId !== null && userAssignment.storeId !== transferRequest.toStoreId) {
        return res.status(403).json({
          message: "You can only approve transfers for your assigned store",
          suggestion: "Contact administrator for store assignment"
        });
      }

      if (actionType === 'reject') {
        // Reject the transfer
        await db
          .update(transferRequests)
          .set({
            status: 'rejected',
            updatedAt: new Date(),
          })
          .where(eq(transferRequests.id, parseInt(id)));

        // Log rejection action
        await db.insert(transferActions).values({
          transferRequestId: parseInt(id),
          actionType: 'rejected',
          actionData: {
            reason: rejectionReason || 'No reason provided',
            notes: notes
          },
          performedByUserId: user.id,
        });

        res.json({
          message: "Transfer request rejected successfully",
        });

      } else if (actionType === 'approve') {
        // Validate approved quantities
        if (!approvedQuantities || !Array.isArray(approvedQuantities)) {
          return res.status(400).json({
            message: "Approved quantities are required for approval",
            suggestion: "Provide approved quantities for each item"
          });
        }

        // Update approved quantities and validate
        for (const approval of approvedQuantities) {
          const item = transferRequest.items.find(i => i.id === approval.itemId);
          if (!item) {
            return res.status(400).json({
              message: `Item ${approval.itemId} not found in transfer request`
            });
          }

          if (approval.quantity > item.requestedQuantity) {
            return res.status(400).json({
              message: `Approved quantity cannot exceed requested quantity for ${item.productId}`,
              suggestion: "Reduce approved quantity"
            });
          }

          if (approval.quantity <= 0) {
            return res.status(400).json({
              message: "Approved quantity must be positive",
              suggestion: "Provide positive approved quantity"
            });
          }

          // Update approved quantity
          await db
            .update(transferRequestItems)
            .set({
              approvedQuantity: approval.quantity,
              updatedAt: new Date(),
            })
            .where(eq(transferRequestItems.id, approval.itemId));
        }

        // Approve the transfer
        await db
          .update(transferRequests)
          .set({
            status: 'approved',
            updatedAt: new Date(),
          })
          .where(eq(transferRequests.id, parseInt(id)));

        // Log approval action
        await db.insert(transferActions).values({
          transferRequestId: parseInt(id),
          actionType: 'approved',
          actionData: {
            approvedItems: approvedQuantities.length,
            notes: notes
          },
          performedByUserId: user.id,
        });

        res.json({
          message: "Transfer request approved successfully",
        });
      }
    } catch (error) {
      console.error('Error processing transfer action:', error);
      res.status(500).json({
        message: "Failed to process transfer action",
        suggestion: "Please try again later"
      });
    }
  });

  // Execute approved transfer
  app.post("/api/transfer-requests/:id/execute", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { notes } = req.body;
      const user = req.user;

      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // Get transfer request with items
      const transferRequest = await db.query.transferRequests.findFirst({
        where: eq(transferRequests.id, parseInt(id)),
        with: {
          items: true,
          fromStore: true,
          toStore: true,
        },
      });

      if (!transferRequest) {
        return res.status(404).json({
          message: "Transfer request not found"
        });
      }

      if (transferRequest.status !== 'approved') {
        return res.status(400).json({
          message: "Only approved transfers can be executed",
          suggestion: "Transfer must be approved first"
        });
      }

      // Check if user has access to execute (can be from either store)
      const userAssignment = await db.query.userStoreAssignments.findFirst({
        where: eq(userStoreAssignments.userId, user.id),
      });

      if (userAssignment &&
        (transferRequest.fromStoreId !== null && userAssignment.storeId !== transferRequest.fromStoreId) &&
        (transferRequest.toStoreId !== null && userAssignment.storeId !== transferRequest.toStoreId)) {
        return res.status(403).json({
          message: "You don't have access to execute this transfer",
          suggestion: "Contact administrator for access"
        });
      }

      // Execute the transfer
      for (const item of transferRequest.items) {
        if (!item.approvedQuantity || item.approvedQuantity <= 0) {
          continue; // Skip items with no approved quantity
        }

        // Check source inventory again (double-check)
        const sourceInventory = await db.query.inventory.findFirst({
          where: and(
            eq(inventory.productId, item.productId),
            transferRequest.fromStoreId === null
              ? isNull(inventory.storeId)
              : eq(inventory.storeId, transferRequest.fromStoreId)
          ),
        });

        if (!sourceInventory || sourceInventory.quantity < item.approvedQuantity) {
          return res.status(400).json({
            message: `Insufficient stock in source store for product ${item.productId}`,
            suggestion: "Check inventory levels"
          });
        }

        // Deduct from source
        await applyStockChange(db, {
          inventoryId: sourceInventory.id,
          delta: -item.approvedQuantity,
          reason: 'transfer_out',
          productId: item.productId,
          storeId: transferRequest.fromStoreId ?? null,
          refType: 'transfer_request',
          refId: transferRequest.id,
          userId: user.id,
        });

        // Add to destination (create or update)
        const destInventory = await db.query.inventory.findFirst({
          where: and(
            eq(inventory.productId, item.productId),
            transferRequest.toStoreId === null
              ? isNull(inventory.storeId)
              : eq(inventory.storeId, transferRequest.toStoreId)
          ),
        });

        if (destInventory) {
          // Update existing
          await applyStockChange(db, {
            inventoryId: destInventory.id,
            delta: item.approvedQuantity,
            reason: 'transfer_in',
            productId: item.productId,
            storeId: transferRequest.toStoreId ?? null,
            refType: 'transfer_request',
            refId: transferRequest.id,
            userId: user.id,
          });

          // Record transfer history
          await db.insert(transferHistory).values({
            transferRequestId: transferRequest.id,
            fromInventoryId: sourceInventory.id,
            toInventoryId: destInventory.id,
            productId: item.productId,
            quantity: item.approvedQuantity,
            transferredByUserId: user.id,
            notes: notes || null,
          });
        } else {
          // Create new inventory in destination store
          // Type follows the destination store (a WAREHOUSE holds DC stock), not just whether
          // a store id is present - see server/inventory-type.ts.
          const inventoryType = inventoryTypeForStore(transferRequest.toStore?.type);
          const barcode = generateInventoryBarcode(inventoryType, item.productId.toString(), transferRequest.toStoreId);

          const [newDestInventory] = await db
            .insert(inventory)
            .values({
              productId: item.productId,
              storeId: transferRequest.toStoreId,
              quantity: item.approvedQuantity,
              inventoryType: inventoryType,
              barcode: barcode,
              location: `Transferred from ${transferRequest.fromStore?.name || 'DC (Distribution Center)'}`,
            })
            .returning();

          await recordOpeningStock(db, {
            inventoryId: newDestInventory.id,
            quantity: item.approvedQuantity,
            reason: 'transfer_in',
            productId: item.productId,
            storeId: transferRequest.toStoreId ?? null,
            refType: 'transfer_request',
            refId: transferRequest.id,
            userId: user.id,
          });

          // Record transfer history
          await db.insert(transferHistory).values({
            transferRequestId: transferRequest.id,
            fromInventoryId: sourceInventory.id,
            toInventoryId: newDestInventory.id,
            productId: item.productId,
            quantity: item.approvedQuantity,
            transferredByUserId: user.id,
            notes: notes || null,
          });
        }

        // Update transferred quantity in transfer request item
        await db
          .update(transferRequestItems)
          .set({
            transferredQuantity: item.approvedQuantity,
            updatedAt: new Date(),
          })
          .where(eq(transferRequestItems.id, item.id));
      }

      // Mark transfer as completed
      await db
        .update(transferRequests)
        .set({
          status: 'completed',
          updatedAt: new Date(),
        })
        .where(eq(transferRequests.id, parseInt(id)));

      // Log completion action
      await db.insert(transferActions).values({
        transferRequestId: parseInt(id),
        actionType: 'completed',
        actionData: {
          executedBy: user.username,
          notes: notes
        },
        performedByUserId: user.id,
      });

      res.json({
        message: "Transfer executed successfully",
      });
    } catch (error) {
      console.error('Error executing transfer:', error);
      res.status(500).json({
        message: "Failed to execute transfer",
        suggestion: "Please try again later"
      });
    }
  });

  // Cancel transfer request
  app.post("/api/transfer-requests/:id/cancel", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      const user = req.user;

      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const transferRequest = await db.query.transferRequests.findFirst({
        where: eq(transferRequests.id, parseInt(id)),
      });

      if (!transferRequest) {
        return res.status(404).json({
          message: "Transfer request not found"
        });
      }

      if (!['pending', 'approved'].includes(transferRequest.status)) {
        return res.status(400).json({
          message: "Only pending or approved transfers can be cancelled",
          suggestion: "Transfer status prevents cancellation"
        });
      }

      // Check if user has permission to cancel (requester or admin)
      const userAssignment = await db.query.userStoreAssignments.findFirst({
        where: eq(userStoreAssignments.userId, user.id),
      });

      if (transferRequest.requestedByUserId !== user.id &&
        (userAssignment &&
          (transferRequest.fromStoreId !== null && userAssignment.storeId !== transferRequest.fromStoreId) &&
          (transferRequest.toStoreId !== null && userAssignment.storeId !== transferRequest.toStoreId))) {
        return res.status(403).json({
          message: "You don't have permission to cancel this transfer",
          suggestion: "Only the requester or store users can cancel"
        });
      }

      // Cancel the transfer
      await db
        .update(transferRequests)
        .set({
          status: 'cancelled',
          updatedAt: new Date(),
        })
        .where(eq(transferRequests.id, parseInt(id)));

      // Log cancellation action
      await db.insert(transferActions).values({
        transferRequestId: parseInt(id),
        actionType: 'cancelled',
        actionData: {
          reason: reason || 'Cancelled by user',
          cancelledBy: user.username
        },
        performedByUserId: user.id,
      });

      res.json({
        message: "Transfer request cancelled successfully",
      });
    } catch (error) {
      console.error('Error cancelling transfer:', error);
      res.status(500).json({
        message: "Failed to cancel transfer",
        suggestion: "Please try again later"
      });
    }
  });

  // Get transfer history/analytics
  app.get("/api/transfer-history", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const {
        product_id,
        from_store_id,
        to_store_id,
        transferred_by,
        start_date,
        end_date,
        limit = '100',
        offset = '0'
      } = req.query as Record<string, string | undefined>;

      let whereConditions = [];

      // Filter by user's accessible stores
      const userAssignment = await db.query.userStoreAssignments.findFirst({
        where: eq(userStoreAssignments.userId, user.id),
      });

      if (userAssignment) {
        // Users can see transfers involving their stores
        const storeTransfers = await db
          .select({ id: transferRequests.id })
          .from(transferRequests)
          .where(
            or(
              eq(transferRequests.fromStoreId, userAssignment.storeId),
              eq(transferRequests.toStoreId, userAssignment.storeId)
            )
          );

        const transferIds = storeTransfers.map(t => t.id);
        if (transferIds.length > 0) {
          whereConditions.push(sql`${transferHistory.transferRequestId} IN ${transferIds}`);
        }
      }

      // Additional filters
      if (product_id) {
        whereConditions.push(eq(transferHistory.productId, parseInt(product_id)));
      }

      if (transferred_by) {
        whereConditions.push(eq(transferHistory.transferredByUserId, parseInt(transferred_by)));
      }

      if (start_date) {
        whereConditions.push(sql`${transferHistory.transferredAt} >= ${start_date}`);
      }

      if (end_date) {
        whereConditions.push(sql`${transferHistory.transferredAt} <= ${end_date}`);
      }

      const transferHistoryRecords = await db.query.transferHistory.findMany({
        where: whereConditions.length > 0 ? and(...whereConditions) : undefined,
        with: {
          transferRequest: {
            with: {
              fromStore: true,
              toStore: true,
            },
          },
          product: true,
          transferredByUser: true,
        },
        limit: parseInt(limit),
        offset: parseInt(offset),
        orderBy: [desc(transferHistory.transferredAt)],
      });

      res.json({
        transfers: transferHistoryRecords,
        total: transferHistoryRecords.length,
      });
    } catch (error) {
      console.error('Error fetching transfer history:', error);
      res.status(500).json({
        message: "Failed to fetch transfer history",
        suggestion: "Please try again later"
      });
    }
  });

  // Quick transfer between stores (for admins/DC staff)
  app.post("/api/transfers/quick-transfer", requireRole(['admin']), async (req, res) => {
    try {
      const { fromStoreId, toStoreId, productId, quantity, notes } = req.body;
      const user = req.user;

      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      if (!fromStoreId || !toStoreId || !productId || !quantity || quantity <= 0) {
        return res.status(400).json({
          message: "All fields are required and quantity must be positive",
          suggestion: "Provide complete transfer information"
        });
      }

      if (fromStoreId === toStoreId) {
        return res.status(400).json({
          message: "Cannot transfer to the same store",
          suggestion: "Select different source and destination stores"
        });
      }

      // Check source inventory
      const sourceInventory = await db.query.inventory.findFirst({
        where: and(
          eq(inventory.productId, productId),
          eq(inventory.storeId, fromStoreId)
        ),
      });

      if (!sourceInventory || sourceInventory.quantity < quantity) {
        return res.status(400).json({
          message: `Insufficient stock in source store. Available: ${sourceInventory?.quantity || 0}`,
          suggestion: "Check inventory or reduce quantity"
        });
      }

      // Execute quick transfer
      // Deduct from source. The ledger rows are written further down, once the transfer
      // record exists, so each movement can reference the document that caused it.
      const [sourceAfterDeduct] = await db
        .update(inventory)
        .set({
          quantity: sql`${inventory.quantity} - ${quantity}`,
          updatedAt: new Date(),
        })
        .where(eq(inventory.id, sourceInventory.id))
        .returning({ quantity: inventory.quantity });

      // Add to destination
      const destInventory = await db.query.inventory.findFirst({
        where: and(
          eq(inventory.productId, productId),
          toStoreId === null
            ? isNull(inventory.storeId)
            : eq(inventory.storeId, toStoreId)
        ),
      });

      let destInventoryId;
      let destQuantityAfter;
      if (destInventory) {
        const [destAfter] = await db
          .update(inventory)
          .set({
            quantity: sql`${inventory.quantity} + ${quantity}`,
            updatedAt: new Date(),
          })
          .where(eq(inventory.id, destInventory.id))
          .returning({ quantity: inventory.quantity });
        destInventoryId = destInventory.id;
        destQuantityAfter = destAfter.quantity;
      } else {
        // A warehouse destination holds DC stock; a retail destination holds STORE stock.
        const destinationStore = await db.query.stores.findFirst({
          where: eq(stores.id, toStoreId),
        });
        const inventoryType = inventoryTypeForStore(destinationStore?.type);
        const barcode = generateInventoryBarcode(inventoryType, productId.toString(), toStoreId);
        const [newDest] = await db
          .insert(inventory)
          .values({
            productId: productId,
            storeId: toStoreId,
            quantity: quantity,
            inventoryType: inventoryType,
            barcode: barcode,
            location: `Quick transfer from ${fromStoreId === null ? 'DC (Distribution Center)' : 'Store ' + fromStoreId}`,
          })
          .returning();
        destInventoryId = newDest.id;
        destQuantityAfter = newDest.quantity;
      }

      // Create a quick transfer record (without full request workflow)
      const transferNumber = generateTransferNumber('QTRF');

      const [quickTransfer] = await db
        .insert(transferRequests)
        .values({
          transferNumber,
          fromStoreId,
          toStoreId,
          requestedByUserId: user.id,
          status: 'completed',
          priority: 'high',
          notes: `Quick transfer: ${notes || 'No notes'}`,
        })
        .returning();

      await recordStockMovements(db, [
        {
          inventoryId: sourceInventory.id,
          delta: -quantity,
          quantityAfter: sourceAfterDeduct.quantity,
          reason: 'transfer_out',
          productId,
          storeId: fromStoreId ?? null,
          refType: 'transfer_request',
          refId: quickTransfer.id,
          userId: user.id,
        },
        {
          inventoryId: destInventoryId,
          delta: quantity,
          quantityAfter: destQuantityAfter,
          reason: 'transfer_in',
          productId,
          storeId: toStoreId ?? null,
          refType: 'transfer_request',
          refId: quickTransfer.id,
          userId: user.id,
        },
      ]);

      // Record the transfer
      await db.insert(transferHistory).values({
        transferRequestId: quickTransfer.id,
        fromInventoryId: sourceInventory.id,
        toInventoryId: destInventoryId,
        productId: productId,
        quantity: quantity,
        transferredByUserId: user.id,
        notes: notes || 'Quick transfer',
      });

      res.json({
        message: "Quick transfer completed successfully",
        transfer: {
          id: quickTransfer.id,
          transferNumber: quickTransfer.transferNumber,
          quantity: quantity,
        },
      });
    } catch (error) {
      console.error('Error executing quick transfer:', error);
      res.status(500).json({
        message: "Failed to execute quick transfer",
        suggestion: "Please try again later"
      });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
