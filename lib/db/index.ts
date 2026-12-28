import Database from "better-sqlite3";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { MlCredentials, Order, OrderItem, OrderPayment, OrderShipping, SyncLogEntry } from "./types";

/**
 * SQLite connection singleton (better-sqlite3, synchronous API).
 *
 * The exported functions are `async` to keep the exact same call-site contract
 * the app used with Supabase (everything `await`s them), but internally they run
 * synchronous SQL. For a single-user local tool this is ideal: zero network
 * latency, no cold starts, no per-request cost.
 *
 * Stashed on globalThis so Next.js hot-reload doesn't open multiple connections
 * and hit "database is locked".
 */

const GLOBAL_KEY = "__panel_ml_db__";

interface GlobalWithDb {
  [GLOBAL_KEY]?: Database.Database;
}

function resolveDbPath(): string {
  const fromEnv = process.env.DB_PATH;
  if (fromEnv && fromEnv.trim() !== "") return resolve(process.cwd(), fromEnv);
  return resolve(process.cwd(), "data/ml.db");
}

function runMigrations(db: Database.Database): void {
  const schemaPath = join(process.cwd(), "lib/db/schema.sql");
  if (!existsSync(schemaPath)) {
    throw new Error(`Schema file not found at ${schemaPath}`);
  }
  db.exec(readFileSync(schemaPath, "utf-8"));

  // Forward-only ALTER TABLE migrations for columns added after the initial schema.
  const ordersCols = db.prepare("PRAGMA table_info(orders)").all() as Array<{ name: string }>;
  const hasOrder = (c: string) => ordersCols.some((x) => x.name === c);
  if (!hasOrder("sale_fee")) db.exec("ALTER TABLE orders ADD COLUMN sale_fee REAL");
  if (!hasOrder("claim_status")) db.exec("ALTER TABLE orders ADD COLUMN claim_status TEXT");
  if (!hasOrder("tags_json")) db.exec("ALTER TABLE orders ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
  if (!hasOrder("listing_type_id")) db.exec("ALTER TABLE orders ADD COLUMN listing_type_id TEXT");

  const costCols = db.prepare("PRAGMA table_info(order_costs)").all() as Array<{ name: string }>;
  const hasCost = (c: string) => costCols.some((x) => x.name === c);
  const addCostCol = (name: string, def: string) => {
    if (!hasCost(name)) db.exec(`ALTER TABLE order_costs ADD COLUMN ${name} ${def}`);
  };
  addCostCol("logistic_mode", "TEXT NOT NULL DEFAULT 'iva'");
  addCostCol("weight_kg", "REAL");
  addCostCol("gain", "REAL");
  addCostCol("ml_envio", "REAL");
  addCostCol("ml_neto", "REAL");
  addCostCol("iibb", "REAL");
  addCostCol("dollar_rate", "REAL");
  addCostCol("row_color", "TEXT");
  addCostCol("manual_cost_input", "TEXT");
  addCostCol("manual_cost_currency", "TEXT");

  // shipments.detail_synced: las filas que ya tienen shipping_items se marcan
  // como sincronizadas; las livianas/placeholder quedan en 0 para el backfill.
  const shipCols = db.prepare("PRAGMA table_info(shipments)").all() as Array<{ name: string }>;
  if (!shipCols.some((x) => x.name === "detail_synced")) {
    db.exec("ALTER TABLE shipments ADD COLUMN detail_synced INTEGER NOT NULL DEFAULT 0");
    db.exec(
      `UPDATE shipments SET detail_synced = 1
        WHERE shipping_items_json IS NOT NULL AND shipping_items_json NOT IN ('null','[]')`
    );
  }
}

export function getDb(): Database.Database {
  const existing = (globalThis as unknown as GlobalWithDb)[GLOBAL_KEY];
  if (existing) return existing;

  const dbPath = resolveDbPath();
  mkdirSync(dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  runMigrations(db);

  (globalThis as unknown as GlobalWithDb)[GLOBAL_KEY] = db;
  return db;
}

/** Chunk an array into slices of `size`. Used to keep SQL IN(...) lists under the
 *  variable placeholder limit for large id sets. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ---------- Credentials ----------

export async function getCredentials(): Promise<MlCredentials | null> {
  const row = getDb().prepare("SELECT * FROM ml_credentials WHERE id = 1").get() as MlCredentials | undefined;
  return row ?? null;
}

export async function saveCredentials(creds: Omit<MlCredentials, "id" | "updated_at">): Promise<void> {
  getDb()
    .prepare(
      `INSERT INTO ml_credentials (
        id, user_id, nickname, email, access_token, refresh_token, expires_at, scope, token_type, updated_at
      ) VALUES (1, @user_id, @nickname, @email, @access_token, @refresh_token, @expires_at, @scope, @token_type, @updated_at)
      ON CONFLICT(id) DO UPDATE SET
        user_id = excluded.user_id, nickname = excluded.nickname, email = excluded.email,
        access_token = excluded.access_token, refresh_token = excluded.refresh_token,
        expires_at = excluded.expires_at, scope = excluded.scope, token_type = excluded.token_type,
        updated_at = excluded.updated_at`
    )
    .run({ ...creds, updated_at: Date.now() });
}

export async function clearCredentials(): Promise<void> {
  getDb().prepare("DELETE FROM ml_credentials WHERE id = 1").run();
}

// ---------- Orders ----------

interface RawOrderRow {
  id: number;
  status: string;
  status_detail: string | null;
  date_created: number;
  date_closed: number | null;
  last_updated: number | null;
  total_amount: number;
  currency_id: string;
  buyer_id: number | null;
  buyer_nickname: string | null;
  items_json: string;
  payments_json: string | null;
  shipping_json: string | null;
  tags_json: string;
  listing_type_id: string | null;
  sale_fee: number | null;
  claim_status: string | null;
  raw_json: string;
  synced_at: number;
}

function rowToOrder(row: RawOrderRow): Order {
  return {
    id: row.id,
    status: row.status,
    status_detail: row.status_detail ?? undefined,
    date_created: row.date_created,
    date_closed: row.date_closed,
    last_updated: row.last_updated ?? undefined,
    total_amount: row.total_amount,
    currency_id: row.currency_id,
    buyer_id: row.buyer_id ?? undefined,
    buyer_nickname: row.buyer_nickname ?? undefined,
    items: JSON.parse(row.items_json) as OrderItem[],
    payments: row.payments_json ? (JSON.parse(row.payments_json) as OrderPayment[]) : [],
    shipping: row.shipping_json ? (JSON.parse(row.shipping_json) as OrderShipping) : null,
    tags: row.tags_json ? (JSON.parse(row.tags_json) as string[]) : [],
    listing_type_id: row.listing_type_id ?? null,
    sale_fee: row.sale_fee ?? null,
    claim_status: (row.claim_status as "opened" | "closed" | null) ?? null,
    synced_at: row.synced_at,
  };
}

export async function upsertOrder(
  order: Omit<Order, "synced_at" | "claim_status"> & { claim_status?: "opened" | "closed" | null | undefined }
): Promise<void> {
  // Only touch claim_status when explicitly provided (so order syncs don't wipe a
  // claim status set by the dedicated claims sync).
  const includeClaim = order.claim_status !== undefined;
  const cols = [
    "id", "status", "status_detail", "date_created", "date_closed", "last_updated",
    "total_amount", "currency_id", "buyer_id", "buyer_nickname", "items_json",
    "payments_json", "shipping_json", "tags_json", "listing_type_id", "sale_fee",
    "raw_json", "synced_at",
  ];
  const params: Record<string, unknown> = {
    id: order.id,
    status: order.status,
    status_detail: order.status_detail ?? null,
    date_created: order.date_created,
    date_closed: order.date_closed ?? null,
    last_updated: order.last_updated ?? null,
    total_amount: order.total_amount,
    currency_id: order.currency_id,
    buyer_id: order.buyer_id ?? null,
    buyer_nickname: order.buyer_nickname ?? null,
    items_json: JSON.stringify(order.items),
    payments_json: order.payments.length > 0 ? JSON.stringify(order.payments) : null,
    shipping_json: order.shipping ? JSON.stringify(order.shipping) : null,
    tags_json: JSON.stringify(order.tags ?? []),
    listing_type_id: order.listing_type_id ?? null,
    sale_fee: order.sale_fee ?? null,
    raw_json: JSON.stringify(order),
    synced_at: Date.now(),
  };
  if (includeClaim) {
    cols.push("claim_status");
    params.claim_status = order.claim_status ?? null;
  }
  const setClause = cols
    .filter((c) => c !== "id")
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");

  getDb()
    .prepare(
      `INSERT INTO orders (${cols.join(", ")})
       VALUES (@${cols.join(", @")})
       ON CONFLICT(id) DO UPDATE SET ${setClause}`
    )
    .run(params);
}

export async function getRecentOrders(limit = 50): Promise<Order[]> {
  const rows = getDb()
    .prepare("SELECT * FROM orders ORDER BY date_created DESC LIMIT ?")
    .all(limit) as RawOrderRow[];
  return rows.map(rowToOrder);
}

export async function getLatestOrderDate(): Promise<number | null> {
  const row = getDb()
    .prepare("SELECT date_created FROM orders ORDER BY date_created DESC LIMIT 1")
    .get() as { date_created: number } | undefined;
  return row?.date_created ?? null;
}

export async function getOrderById(id: number): Promise<Order | null> {
  const row = getDb().prepare("SELECT * FROM orders WHERE id = ?").get(id) as RawOrderRow | undefined;
  return row ? rowToOrder(row) : null;
}

export async function updateOrderClaimStatus(orderId: number, claimStatus: "opened" | "closed" | null): Promise<void> {
  getDb().prepare("UPDATE orders SET claim_status = ? WHERE id = ?").run(claimStatus, orderId);
}

// ---------- Sync log ----------

export async function logSyncStart(jobName: string): Promise<number | null> {
  try {
    const info = getDb()
      .prepare("INSERT INTO sync_log (job_name, started_at, status, records_processed) VALUES (?, ?, 'running', 0)")
      .run(jobName, Date.now());
    return Number(info.lastInsertRowid);
  } catch {
    return null;
  }
}

export async function logSyncFinish(
  id: number | null,
  status: "success" | "error" | "partial",
  recordsProcessed = 0,
  errorMessage: string | null = null
): Promise<void> {
  if (id === null) return;
  try {
    getDb()
      .prepare("UPDATE sync_log SET finished_at = ?, status = ?, records_processed = ?, error_message = ? WHERE id = ?")
      .run(Date.now(), status, recordsProcessed, errorMessage, id);
  } catch {
    // Best-effort logging
  }
}

export async function getRecentSyncLogs(limit = 20): Promise<SyncLogEntry[]> {
  const rows = getDb()
    .prepare("SELECT * FROM sync_log ORDER BY started_at DESC LIMIT ?")
    .all(limit) as SyncLogEntry[];
  return rows;
}

// ---------- Order Costs ----------

export async function getOrderCost(orderId: number): Promise<import("./types").OrderCost | null> {
  const row = getDb().prepare("SELECT * FROM order_costs WHERE order_id = ?").get(orderId) as
    | import("./types").OrderCost
    | undefined;
  return row ?? null;
}

export async function getOrderCostsBulk(orderIds: number[]): Promise<Map<number, import("./types").OrderCost>> {
  const result = new Map<number, import("./types").OrderCost>();
  if (orderIds.length === 0) return result;
  const db = getDb();
  for (const part of chunk(orderIds, 500)) {
    const placeholders = part.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT * FROM order_costs WHERE order_id IN (${placeholders})`)
      .all(...part) as import("./types").OrderCost[];
    for (const row of rows) result.set(row.order_id, row);
  }
  return result;
}

export async function upsertOrderCost(
  orderId: number,
  cost: number,
  mlFeePct: number,
  notes: string | null,
  logisticMode: "iva" | "kilos" = "iva",
  weightKg: number | null = null,
  gain: number | null = null,
  mlEnvio: number | null = null,
  mlNeto: number | null = null,
  iibb: number | null = null,
  rowColor: string | null = null,
  manualCostInput: string | null = null,
  manualCostCurrency: string | null = null,
  dollarRate: number | null = null
): Promise<void> {
  getDb()
    .prepare(
      `INSERT INTO order_costs (
        order_id, cost, ml_fee_pct, notes, logistic_mode, weight_kg, gain, ml_envio,
        ml_neto, iibb, row_color, manual_cost_input, manual_cost_currency, dollar_rate, updated_at
      ) VALUES (
        @order_id, @cost, @ml_fee_pct, @notes, @logistic_mode, @weight_kg, @gain, @ml_envio,
        @ml_neto, @iibb, @row_color, @manual_cost_input, @manual_cost_currency, @dollar_rate, @updated_at
      )
      ON CONFLICT(order_id) DO UPDATE SET
        cost = excluded.cost, ml_fee_pct = excluded.ml_fee_pct, notes = excluded.notes,
        logistic_mode = excluded.logistic_mode, weight_kg = excluded.weight_kg, gain = excluded.gain,
        ml_envio = excluded.ml_envio, ml_neto = excluded.ml_neto, iibb = excluded.iibb,
        row_color = excluded.row_color, manual_cost_input = excluded.manual_cost_input,
        manual_cost_currency = excluded.manual_cost_currency, dollar_rate = excluded.dollar_rate,
        updated_at = excluded.updated_at`
    )
    .run({
      order_id: orderId,
      cost,
      ml_fee_pct: mlFeePct,
      notes,
      logistic_mode: logisticMode,
      weight_kg: weightKg,
      gain,
      ml_envio: mlEnvio,
      ml_neto: mlNeto,
      iibb,
      row_color: rowColor,
      manual_cost_input: manualCostInput,
      manual_cost_currency: manualCostCurrency,
      dollar_rate: dollarRate,
      updated_at: Date.now(),
    });
}

export async function deleteOrderCost(orderId: number): Promise<void> {
  getDb().prepare("DELETE FROM order_costs WHERE order_id = ?").run(orderId);
}

/** Clear the stored gain for an order (set gain=null) without deleting the cost record.
 *  Called when order status becomes non-revenue (cancelled). NOT used for claims anymore. */
export async function clearOrderGain(orderId: number): Promise<void> {
  getDb()
    .prepare("UPDATE order_costs SET gain = NULL, updated_at = ? WHERE order_id = ? AND gain IS NOT NULL")
    .run(Date.now(), orderId);
}

/** Clear gains for all orders that have an open or closed claim. Returns count cleared.
 *  NOTE: unused in the live app since claims now PRESERVE gain (excluded by flag). Kept for
 *  manual data-cleanup scripts. */
export async function clearGainsForOrdersWithClaims(): Promise<number> {
  const db = getDb();
  const ids = db.prepare("SELECT id FROM orders WHERE claim_status IS NOT NULL").all() as Array<{ id: number }>;
  if (ids.length === 0) return 0;
  const orderIds = ids.map((r) => r.id);
  let changes = 0;
  for (const part of chunk(orderIds, 500)) {
    const placeholders = part.map(() => "?").join(", ");
    const info = db
      .prepare(`UPDATE order_costs SET gain = NULL, updated_at = ? WHERE gain IS NOT NULL AND order_id IN (${placeholders})`)
      .run(Date.now(), ...part);
    changes += info.changes;
  }
  return changes;
}

// ---------- Monthly Expenses ----------

export async function getMonthlyExpenses(month: string): Promise<import("./types").MonthlyExpense[]> {
  const rows = getDb()
    .prepare("SELECT * FROM monthly_expenses WHERE month = ? ORDER BY created_at ASC")
    .all(month) as import("./types").MonthlyExpense[];
  return rows;
}

export async function upsertMonthlyExpense(expense: import("./types").MonthlyExpense): Promise<void> {
  getDb()
    .prepare(
      `INSERT INTO monthly_expenses (id, month, concepto, monto, created_at, updated_at)
       VALUES (@id, @month, @concepto, @monto, @created_at, @updated_at)
       ON CONFLICT(id) DO UPDATE SET
         month = excluded.month, concepto = excluded.concepto, monto = excluded.monto, updated_at = excluded.updated_at`
    )
    .run({
      id: expense.id,
      month: expense.month,
      concepto: expense.concepto,
      monto: expense.monto,
      created_at: expense.created_at ?? Date.now(),
      updated_at: Date.now(),
    });
}

export async function deleteMonthlyExpense(id: string): Promise<void> {
  getDb().prepare("DELETE FROM monthly_expenses WHERE id = ?").run(id);
}

// ---------- Repair Orders ----------

export async function getMonthlyRepairs(month: string): Promise<import("./types").RepairOrder[]> {
  const rows = getDb()
    .prepare("SELECT * FROM repairs WHERE month = ? ORDER BY date DESC")
    .all(month) as import("./types").RepairOrder[];
  return rows;
}

export async function upsertRepair(repair: import("./types").RepairOrder): Promise<void> {
  getDb()
    .prepare(
      `INSERT INTO repairs (id, month, date, description, amount, created_at, updated_at)
       VALUES (@id, @month, @date, @description, @amount, @created_at, @updated_at)
       ON CONFLICT(id) DO UPDATE SET
         month = excluded.month, date = excluded.date, description = excluded.description,
         amount = excluded.amount, updated_at = excluded.updated_at`
    )
    .run({
      id: repair.id,
      month: repair.month,
      date: repair.date,
      description: repair.description,
      amount: repair.amount,
      created_at: repair.created_at ?? Date.now(),
      updated_at: Date.now(),
    });
}

export async function deleteRepair(id: string): Promise<void> {
  getDb().prepare("DELETE FROM repairs WHERE id = ?").run(id);
}

// ---------- Shipments ----------

interface RawShipmentRow {
  id: number;
  order_id: number;
  status: string;
  substatus: string | null;
  logistic_type: string | null;
  mode: string | null;
  tracking_number: string | null;
  tracking_method: string | null;
  carrier: string | null;
  cost: number | null;
  cost_currency: string | null;
  receiver_address_json: string | null;
  shipping_items_json: string | null;
  shipping_option_json: string | null;
  handling_limit: number | null;
  date_created: number | null;
  date_first_printed: number | null;
  date_delivered: number | null;
  detail_synced: number | null;
  raw_json: string;
  synced_at: number;
}

function rowToShipment(row: RawShipmentRow): import("./types").Shipment {
  return {
    id: row.id,
    order_id: row.order_id,
    status: row.status,
    substatus: row.substatus,
    logistic_type: row.logistic_type,
    mode: row.mode,
    tracking_number: row.tracking_number,
    tracking_method: row.tracking_method,
    carrier: row.carrier,
    cost: row.cost,
    cost_currency: row.cost_currency,
    receiver_address: row.receiver_address_json ? JSON.parse(row.receiver_address_json) : null,
    shipping_items: row.shipping_items_json ? JSON.parse(row.shipping_items_json) : null,
    shipping_option: row.shipping_option_json ? JSON.parse(row.shipping_option_json) : null,
    handling_limit: row.handling_limit,
    date_created: row.date_created,
    date_first_printed: row.date_first_printed,
    date_delivered: row.date_delivered,
    detail_synced: row.detail_synced ?? 0,
    synced_at: row.synced_at,
  };
}

export async function upsertShipment(s: Omit<import("./types").Shipment, "synced_at">): Promise<void> {
  getDb()
    .prepare(
      `INSERT INTO shipments (
        id, order_id, status, substatus, logistic_type, mode, tracking_number, tracking_method,
        carrier, cost, cost_currency, receiver_address_json, shipping_items_json, shipping_option_json,
        handling_limit, date_created, date_first_printed, date_delivered, detail_synced, raw_json, synced_at
      ) VALUES (
        @id, @order_id, @status, @substatus, @logistic_type, @mode, @tracking_number, @tracking_method,
        @carrier, @cost, @cost_currency, @receiver_address_json, @shipping_items_json, @shipping_option_json,
        @handling_limit, @date_created, @date_first_printed, @date_delivered, @detail_synced, @raw_json, @synced_at
      )
      ON CONFLICT(id) DO UPDATE SET
        order_id = excluded.order_id, status = excluded.status, substatus = excluded.substatus,
        logistic_type = excluded.logistic_type, mode = excluded.mode, tracking_number = excluded.tracking_number,
        tracking_method = excluded.tracking_method, carrier = excluded.carrier, cost = excluded.cost,
        cost_currency = excluded.cost_currency, receiver_address_json = excluded.receiver_address_json,
        shipping_items_json = excluded.shipping_items_json, shipping_option_json = excluded.shipping_option_json,
        handling_limit = excluded.handling_limit, date_created = excluded.date_created,
        date_first_printed = excluded.date_first_printed, date_delivered = excluded.date_delivered,
        detail_synced = excluded.detail_synced, raw_json = excluded.raw_json, synced_at = excluded.synced_at`
    )
    .run({
      id: s.id,
      order_id: s.order_id,
      status: s.status,
      substatus: s.substatus,
      logistic_type: s.logistic_type,
      mode: s.mode,
      tracking_number: s.tracking_number,
      tracking_method: s.tracking_method,
      carrier: s.carrier,
      cost: s.cost,
      cost_currency: s.cost_currency,
      receiver_address_json: s.receiver_address ? JSON.stringify(s.receiver_address) : null,
      shipping_items_json: s.shipping_items ? JSON.stringify(s.shipping_items) : null,
      shipping_option_json: s.shipping_option ? JSON.stringify(s.shipping_option) : null,
      handling_limit: s.handling_limit,
      date_created: s.date_created,
      date_first_printed: s.date_first_printed,
      date_delivered: s.date_delivered,
      detail_synced: s.detail_synced ?? 1,
      raw_json: JSON.stringify(s),
      synced_at: Date.now(),
    });
}

export async function getShipmentById(id: number): Promise<import("./types").Shipment | null> {
  const row = getDb().prepare("SELECT * FROM shipments WHERE id = ?").get(id) as RawShipmentRow | undefined;
  return row ? rowToShipment(row) : null;
}

export async function getShipmentByOrderId(orderId: number): Promise<import("./types").Shipment | null> {
  const row = getDb()
    .prepare("SELECT * FROM shipments WHERE order_id = ? ORDER BY id DESC LIMIT 1")
    .get(orderId) as RawShipmentRow | undefined;
  return row ? rowToShipment(row) : null;
}

/** Filas de envío con detalle incompleto (placeholder sin shipping_items). */
export async function getShipmentIdsPendingDetail(limit = 100): Promise<Array<{ id: number; order_id: number }>> {
  return getDb()
    .prepare("SELECT id, order_id FROM shipments WHERE detail_synced = 0 ORDER BY id DESC LIMIT ?")
    .all(limit) as Array<{ id: number; order_id: number }>;
}

/**
 * Marca como sincronizado el detalle de los envíos de una orden (p. ej. cuando
 * ML responde 404: la orden no tiene envío y no hay nada más que traer).
 */
export async function markShipmentDetailSynced(orderId: number): Promise<void> {
  getDb()
    .prepare("UPDATE shipments SET detail_synced = 1, synced_at = ? WHERE order_id = ?")
    .run(Date.now(), orderId);
}

export async function getShipmentsBulk(
  orderIds: number[]
): Promise<Map<number, { status: string; tracking_number: string | null } | null>> {
  const result = new Map<number, { status: string; tracking_number: string | null } | null>();
  for (const id of orderIds) result.set(id, null);
  if (orderIds.length === 0) return result;
  const db = getDb();
  for (const part of chunk(orderIds, 500)) {
    const placeholders = part.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT order_id, status, tracking_number FROM shipments WHERE order_id IN (${placeholders})`)
      .all(...part) as Array<{ order_id: number; status: string; tracking_number: string | null }>;
    for (const row of rows) result.set(row.order_id, { status: row.status, tracking_number: row.tracking_number });
  }
  return result;
}

export async function updateShipmentStatus(id: number, status: string, trackingNumber: string | null): Promise<void> {
  getDb()
    .prepare("UPDATE shipments SET status = ?, tracking_number = ?, synced_at = ? WHERE id = ?")
    .run(status, trackingNumber, Date.now(), id);
}

// ---------- Aggregations for local sync (reemplazo de queries directas a Supabase) ----------

/** Ids para runSyncClaims: los que ya tienen flag + recientes sin reclamo. */
export async function getClaimSyncOrderIds(lookbackDays: number, recentLimit: number): Promise<number[]> {
  const db = getDb();
  const cutoff = Date.now() - lookbackDays * 86_400_000;
  const withClaim = db.prepare("SELECT id FROM orders WHERE claim_status IS NOT NULL").all() as Array<{ id: number }>;
  const recent = db
    .prepare(
      "SELECT id FROM orders WHERE date_created >= ? AND claim_status IS NULL ORDER BY date_created DESC LIMIT ?"
    )
    .all(cutoff, recentLimit) as Array<{ id: number }>;
  const ids = new Set<number>([...withClaim.map((r) => r.id), ...recent.map((r) => r.id)]);
  return Array.from(ids);
}

/** shipment id → order_id (solo los existentes en la tabla shipments). */
export async function getShipmentsOrderMap(shipmentIds: number[]): Promise<Map<number, number | null>> {
  const db = getDb();
  const result = new Map<number, number | null>();
  for (const part of chunk(shipmentIds, 500)) {
    const placeholders = part.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT id, order_id FROM shipments WHERE id IN (${placeholders})`)
      .all(...part) as Array<{ id: number; order_id: number | null }>;
    for (const r of rows) result.set(r.id, r.order_id ?? null);
  }
  return result;
}

export interface OrderLite {
  id: number;
  buyer_nickname: string | null;
  total_amount: number;
  currency_id: string;
  date_created: number;
  items: Array<{ title: string }>;
}

export async function getOrdersLiteByIds(ids: number[]): Promise<Map<number, OrderLite>> {
  const db = getDb();
  const result = new Map<number, OrderLite>();
  if (ids.length === 0) return result;
  for (const part of chunk(ids, 500)) {
    const placeholders = part.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT id, buyer_nickname, total_amount, currency_id, date_created, items_json
         FROM orders WHERE id IN (${placeholders})`
      )
      .all(...part) as Array<{
      id: number;
      buyer_nickname: string | null;
      total_amount: number;
      currency_id: string;
      date_created: number;
      items_json: string;
    }>;
    for (const row of rows) {
      let items: Array<{ title: string }> = [];
      try {
        items = JSON.parse(row.items_json) as Array<{ title: string }>;
      } catch {
        items = [];
      }
      result.set(row.id, {
        id: row.id,
        buyer_nickname: row.buyer_nickname,
        total_amount: row.total_amount,
        currency_id: row.currency_id,
        date_created: row.date_created,
        items,
      });
    }
  }
  return result;
}

export interface IvaOrderRow {
  id: number;
  date_created: number;
  total_amount: number;
  status: string;
  sale_fee: number | null;
}

export async function getOrdersForIvaSummary(fromMs: number, toMs: number): Promise<IvaOrderRow[]> {
  return getDb()
    .prepare(
      `SELECT id, date_created, total_amount, status, sale_fee FROM orders
       WHERE date_created >= ? AND date_created <= ?
         AND status IN ('paid','confirmed','partially_paid','delivered')
       ORDER BY date_created ASC`
    )
    .all(fromMs, toMs) as IvaOrderRow[];
}

/**
 * Órdenes revenue cuya información de envío está incompleta (para
 * syncShipmentsForPaidOrders): sin fila de shipment, o con una fila liviana
 * (detail_synced = 0, sin shipping_items) que quedó pendiente de backfill.
 */
export async function getPaidOrderIdsWithoutShipments(limit: number): Promise<number[]> {
  const rows = getDb()
    .prepare(
      `SELECT o.id FROM orders o
       LEFT JOIN shipments s ON s.order_id = o.id
       WHERE o.status IN ('paid','confirmed','partially_paid')
         AND (s.id IS NULL OR s.detail_synced = 0)
       ORDER BY o.date_created DESC
       LIMIT ?`
    )
    .all(limit) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

// ---------- Item weights cache (SELLER_PACKAGE_WEIGHT de ML) ----------

/** Pesos cacheados por item. La presencia de la clave indica que ya se consultó. */
export async function getItemWeightsCache(ids: string[]): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  if (ids.length === 0) return result;
  const db = getDb();
  for (const part of chunk(ids, 500)) {
    const placeholders = part.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT item_id, weight_kg FROM item_weights WHERE item_id IN (${placeholders})`)
      .all(...part) as Array<{ item_id: string; weight_kg: number | null }>;
    for (const r of rows) result.set(r.item_id, r.weight_kg);
  }
  return result;
}

export async function upsertItemWeights(entries: Array<{ itemId: string; weightKg: number | null }>): Promise<void> {
  if (entries.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO item_weights (item_id, weight_kg, synced_at) VALUES (?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET weight_kg = excluded.weight_kg, synced_at = excluded.synced_at`
  );
  const now = Date.now();
  const tx = db.transaction((list: Array<{ itemId: string; weightKg: number | null }>) => {
    for (const e of list) stmt.run(e.itemId, e.weightKg, now);
  });
  tx(entries);
}

// ---------- Visits ----------

export async function upsertItemVisit(itemId: string, date: string, total: number): Promise<void> {
  getDb()
    .prepare(
      `INSERT INTO item_visits (item_id, date, total, synced_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(item_id, date) DO UPDATE SET total = excluded.total, synced_at = excluded.synced_at`
    )
    .run(itemId, date, total, Date.now());
}

export async function upsertUserVisits(visits: Array<{ date: string; total: number }>): Promise<number> {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO item_visits (item_id, date, total, synced_at) VALUES ('__user__', @date, @total, @synced_at)
     ON CONFLICT(item_id, date) DO UPDATE SET total = excluded.total, synced_at = excluded.synced_at`
  );
  const now = Date.now();
  const tx = db.transaction((list: Array<{ date: string; total: number }>) => {
    for (const v of list) stmt.run({ date: v.date, total: v.total, synced_at: now });
  });
  tx(visits);
  return visits.length;
}
