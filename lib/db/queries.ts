import { getDb } from './index'
import type { Order, OrderItem, OrderPayment, OrderShipping, Shipment } from './types'
import { gainForOrder } from '../pricing'

/**
 * Read-only query layer over the local SQLite DB.
 * Aggregations are done in JS with the SAME logic the Supabase version used,
 * to preserve exact behaviour (ART date bucketing, currency-by-top-revenue,
 * tag-based dispatch filtering, etc.). epoch-ms are stored as integers.
 */

export interface OrderStats {
  total: number
  totalRevenue: number // sum of paid/confirmed/partially_paid total_amount
  currency: string
  byStatus: Array<{ status: string; count: number; revenue: number }>
  byDay: Array<{ day: string; count: number; revenue: number }>
  avgDispatchTimeMs: number | null
  topBuyers: Array<{ buyer_id: number; buyer_nickname: string | null; count: number; total: number }>
  grossSales: number
  grossBreakdown: {
    processed: { count: number; revenue: number }
    pending: { count: number; revenue: number }
    pendingCancel: { count: number; revenue: number }
    cancelled: { count: number; revenue: number }
  }
}

interface DateRange {
  fromMs: number
  toMs: number
}

const statusRevenueStatuses = ['paid', 'confirmed', 'partially_paid'] as const

function statusIsRevenue(status: string): boolean {
  return (statusRevenueStatuses as readonly string[]).includes(status)
}

export async function getOrderStats(range: DateRange): Promise<OrderStats> {
  const { fromMs, toMs } = range

  interface Row {
    id: number
    status: string
    total_amount: number
    currency_id: string
    date_created: number
    date_closed: number | null
    buyer_id: number | null
    buyer_nickname: string | null
  }

  const rows = getDb()
    .prepare(
      `SELECT id, status, total_amount, currency_id, date_created, date_closed, buyer_id, buyer_nickname
       FROM orders WHERE date_created >= ? AND date_created <= ?`
    )
    .all(fromMs, toMs) as Row[]

  // Headline total
  const total = rows.length

  // Revenue row (currency by top revenue)
  let totalRevenue = 0
  let currency = 'ARS'
  const currencyMap = new Map<string, number>()
  for (const row of rows) {
    if (!statusIsRevenue(row.status)) continue
    currencyMap.set(row.currency_id, (currencyMap.get(row.currency_id) ?? 0) + row.total_amount)
  }
  const sortedCurrency = Array.from(currencyMap.entries()).sort((a, b) => b[1] - a[1])
  if (sortedCurrency.length > 0) {
    currency = sortedCurrency[0][0]
    totalRevenue = sortedCurrency[0][1]
  }

  // By status
  const byStatusMap = new Map<string, { count: number; revenue: number }>()
  for (const row of rows) {
    const cur = byStatusMap.get(row.status) ?? { count: 0, revenue: 0 }
    byStatusMap.set(row.status, { count: cur.count + 1, revenue: cur.revenue + row.total_amount })
  }
  const byStatus = Array.from(byStatusMap.entries())
    .map(([status, data]) => ({ status, ...data }))
    .sort((a, b) => b.count - a.count)

  // By day (ART, UTC-3)
  const byDayMap = new Map<string, { count: number; revenue: number }>()
  for (const row of rows) {
    const date = new Date(row.date_created)
    date.setHours(date.getHours() - 3)
    const day = date.toISOString().split('T')[0]
    const cur = byDayMap.get(day) ?? { count: 0, revenue: 0 }
    byDayMap.set(day, { count: cur.count + 1, revenue: cur.revenue + (statusIsRevenue(row.status) ? row.total_amount : 0) })
  }
  const byDay = Array.from(byDayMap.entries())
    .map(([day, data]) => ({ day, ...data }))
    .sort((a, b) => a.day.localeCompare(b.day))

  // Avg dispatch time (revenue status, date_closed set)
  let avgDispatchTimeMs: number | null = null
  let totalDispatch = 0
  let dispatchCount = 0
  for (const row of rows) {
    if (row.date_closed && statusIsRevenue(row.status)) {
      totalDispatch += row.date_closed - row.date_created
      dispatchCount++
    }
  }
  avgDispatchTimeMs = dispatchCount > 0 ? totalDispatch / dispatchCount : null

  // Top buyers
  const buyersMap = new Map<number, { buyer_nickname: string | null; count: number; total: number }>()
  for (const row of rows) {
    if (row.buyer_id == null) continue
    const cur = buyersMap.get(row.buyer_id) ?? { buyer_nickname: row.buyer_nickname, count: 0, total: 0 }
    buyersMap.set(row.buyer_id, { buyer_nickname: row.buyer_nickname, count: cur.count + 1, total: cur.total + row.total_amount })
  }
  const topBuyers = Array.from(buyersMap.entries())
    .map(([buyer_id, data]) => ({ buyer_id, ...data }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 10)

  // Gross sales breakdown
  const sumStatuses = (statuses: string[]) => {
    let count = 0
    let revenue = 0
    for (const row of rows) {
      if (statuses.includes(row.status)) {
        count++
        revenue += row.total_amount
      }
    }
    return { count, revenue }
  }
  const processedRow = sumStatuses(['paid', 'confirmed', 'partially_paid', 'delivered'])
  const pendingRow = sumStatuses(['payment_required', 'payment_in_process'])
  const pendingCancelRow = sumStatuses(['pending_cancel'])
  const cancelledRow = sumStatuses(['cancelled', 'invalid'])

  const grossSales = processedRow.revenue + pendingRow.revenue + pendingCancelRow.revenue + cancelledRow.revenue

  return {
    total,
    totalRevenue,
    currency,
    byStatus,
    byDay,
    avgDispatchTimeMs,
    topBuyers,
    grossSales,
    grossBreakdown: {
      processed: processedRow,
      pending: pendingRow,
      pendingCancel: pendingCancelRow,
      cancelled: cancelledRow,
    },
  }
}

export interface OrdersQueryOptions {
  fromMs?: number
  toMs?: number
  statuses?: string[]
  claimStatus?: 'opened' | 'closed' | null
  search?: string
  limit?: number
  offset?: number
  sortBy?: 'date_created' | 'total_amount' | 'status' | 'id'
  sortDir?: 'asc' | 'desc'
}

export interface OrdersResult {
  orders: Order[]
  total: number
  limit: number
  offset: number
}

interface RawOrderRow {
  id: number
  status: string
  status_detail: string | null
  date_created: number
  date_closed: number | null
  last_updated: number | null
  total_amount: number
  currency_id: string
  buyer_id: number | null
  buyer_nickname: string | null
  items_json: string
  payments_json: string | null
  shipping_json: string | null
  tags_json: string
  listing_type_id: string | null
  sale_fee: number | null
  claim_status: string | null
  raw_json: string
  synced_at: number
}

function mapRawOrder(row: RawOrderRow): Order {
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
    claim_status: (row.claim_status as 'opened' | 'closed' | null) ?? null,
    synced_at: row.synced_at,
  }
}

const SORTABLE: Record<string, string> = {
  date_created: 'date_created',
  total_amount: 'total_amount',
  status: 'status',
  id: 'id',
}

export async function queryOrders(opts: OrdersQueryOptions = {}): Promise<OrdersResult> {
  const db = getDb()
  const where: string[] = []
  const params: unknown[] = []

  if (opts.fromMs !== undefined) {
    where.push('date_created >= ?')
    params.push(opts.fromMs)
  }
  if (opts.toMs !== undefined) {
    where.push('date_created <= ?')
    params.push(opts.toMs)
  }
  if (opts.statuses && opts.statuses.length > 0) {
    where.push(`status IN (${opts.statuses.map(() => '?').join(', ')})`)
    params.push(...opts.statuses)
  }
  if (opts.claimStatus !== undefined) {
    if (opts.claimStatus === null) where.push('claim_status IS NULL')
    else {
      where.push('claim_status = ?')
      params.push(opts.claimStatus)
    }
  }
  if (opts.search) {
    const s = opts.search.trim()
    if (s.length > 0) {
      if (/^\d+$/.test(s)) {
        where.push('(id = ? OR buyer_nickname LIKE ?)')
        params.push(parseInt(s, 10), `%${s}%`)
      } else {
        where.push('buyer_nickname LIKE ?')
        params.push(`%${s}%`)
      }
    }
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const limit = Math.min(opts.limit ?? 50, 500)
  const offset = Math.max(opts.offset ?? 0, 0)
  const sortCol = SORTABLE[opts.sortBy ?? 'date_created'] ?? 'date_created'
  const dir = opts.sortDir === 'asc' ? 'ASC' : 'DESC'

  const total = (db.prepare(`SELECT COUNT(*) AS c FROM orders ${whereSql}`).get(...params) as { c: number }).c
  const rows = db
    .prepare(`SELECT * FROM orders ${whereSql} ORDER BY ${sortCol} ${dir} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as RawOrderRow[]

  return { orders: rows.map(mapRawOrder), total, limit, offset }
}

// ---------- Shipments queries ----------

export interface ShipmentWithOrder extends Shipment {
  buyer_nickname: string | null
  buyer_id: number | null
  total_amount: number
  currency_id: string
  date_order_created: number
  items_summary: string
  tags: string[]
  listing_type_id: string | null
}

export async function getShipmentsToDispatch(): Promise<ShipmentWithOrder[]> {
  interface Row {
    id: number
    order_id: number
    status: string
    substatus: string | null
    logistic_type: string | null
    mode: string | null
    tracking_number: string | null
    tracking_method: string | null
    carrier: string | null
    cost: number | null
    cost_currency: string | null
    receiver_address_json: string | null
    shipping_items_json: string | null
    shipping_option_json: string | null
    handling_limit: number | null
    date_created: number | null
    date_first_printed: number | null
    date_delivered: number | null
    synced_at: number
    buyer_nickname: string | null
    buyer_id: number | null
    o_total_amount: number
    currency_id: string
    date_order_created: number
    items_json: string
    tags_json: string
    listing_type_id: string | null
  }

  const rows = getDb()
    .prepare(
      `SELECT s.*,
              o.buyer_nickname, o.buyer_id,
              o.total_amount AS o_total_amount, o.currency_id,
              o.date_created AS date_order_created, o.items_json, o.tags_json, o.listing_type_id
       FROM shipments s
       JOIN orders o ON o.id = s.order_id
       WHERE s.status NOT IN ('cancelled','closed','not_delivered')
       ORDER BY o.date_created DESC`
    )
    .all() as Row[]

  const result: ShipmentWithOrder[] = []

  for (const row of rows) {
    let tags: string[] = []
    try {
      tags = row.tags_json ? JSON.parse(row.tags_json) : []
    } catch {
      tags = []
    }

    const hasPaid = tags.includes('paid')
    const hasNotDelivered = tags.includes('not_delivered')
    const hasDelivered = tags.includes('delivered')
    const hasNotPaid = tags.includes('not_paid')
    const hasFraudRisk = tags.includes('fraud_risk_detected')
    const hasCancelled = tags.includes('cancelled')

    if (!hasPaid || !hasNotDelivered || hasDelivered || hasNotPaid || hasFraudRisk || hasCancelled) {
      continue
    }

    let items: OrderItem[] = []
    try {
      items = row.items_json ? JSON.parse(row.items_json) : []
    } catch {
      items = []
    }

    result.push({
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
      synced_at: row.synced_at,
      buyer_nickname: row.buyer_nickname,
      buyer_id: row.buyer_id,
      total_amount: row.o_total_amount,
      currency_id: row.currency_id,
      date_order_created: row.date_order_created,
      items_summary: items.map((i) => `${i.quantity}× ${i.title}`).join(', '),
      tags,
      listing_type_id: row.listing_type_id ?? null,
    })
  }

  return result
}

// ---------- Visits queries ----------

export interface VisitDay {
  date: string
  total: number
}

export interface VisitSummary {
  totalLast30: number
  dailyAvg: number
  bestDay: VisitDay | null
  worstDay: VisitDay | null
  days: VisitDay[]
}

export async function getUserVisitSummary(days = 30): Promise<VisitSummary> {
  const rows = getDb()
    .prepare(
      `SELECT date, total FROM item_visits WHERE item_id = '__user__' ORDER BY date DESC LIMIT ?`
    )
    .all(days) as VisitDay[]

  const chronological = [...rows].reverse()
  const total = chronological.reduce((sum, d) => sum + d.total, 0)
  const dailyAvg = chronological.length > 0 ? total / chronological.length : 0
  const sorted = [...chronological].sort((a, b) => b.total - a.total)
  const bestDay = sorted[0] && sorted[0].total > 0 ? sorted[0] : null
  const worstDay =
    sorted[sorted.length - 1] && sorted[sorted.length - 1].total > 0 ? sorted[sorted.length - 1] : null

  return { totalLast30: total, dailyAvg, bestDay, worstDay, days: chronological }
}

// ---------- Intent (payment_required / payment_in_process) ----------

export interface IntentOrder {
  id: number
  status: string
  date_created: number
  total_amount: number
  currency_id: string
  buyer_nickname: string | null
  buyer_id: number | null
  items_summary: string
}

export async function getIntentOrders(): Promise<IntentOrder[]> {
  const rows = getDb()
    .prepare(
      `SELECT id, status, date_created, total_amount, currency_id, buyer_nickname, buyer_id, items_json
       FROM orders WHERE status IN ('payment_required','payment_in_process')
       ORDER BY date_created DESC LIMIT 50`
    )
    .all() as Array<{
    id: number
    status: string
    date_created: number
    total_amount: number
    currency_id: string
    buyer_nickname: string | null
    buyer_id: number | null
    items_json: string
  }>

  return rows.map((r) => {
    const items: OrderItem[] = JSON.parse(r.items_json)
    return {
      id: r.id,
      status: r.status,
      date_created: r.date_created,
      total_amount: r.total_amount,
      currency_id: r.currency_id,
      buyer_nickname: r.buyer_nickname,
      buyer_id: r.buyer_id,
      items_summary: items.map((i) => `${i.quantity}× ${i.title}`).join(', '),
    }
  })
}

export interface MonthlyGain {
  month: string
  orderCount: number
  totalSales: number
  totalCosts: number
  totalGain: number
}

export async function getMonthlyGains(fromMs: number, toMs: number): Promise<MonthlyGain[]> {
  interface Row {
    id: number
    date_created: number
    total_amount: number
    sale_fee: number | null
    status: string
    oc_order_id: number | null
    cost: number | null
    logistic_mode: string | null
    weight_kg: number | null
    ml_fee_pct: number | null
    stored_gain: number | null
    ml_envio: number | null
    dollar_rate: number | null
  }

  const rows = getDb()
    .prepare(
      `SELECT o.id, o.date_created, o.total_amount, o.sale_fee, o.status,
              oc.order_id AS oc_order_id, oc.cost, oc.logistic_mode, oc.weight_kg,
              oc.ml_fee_pct, oc.gain AS stored_gain, oc.ml_envio, oc.dollar_rate
       FROM orders o
       LEFT JOIN order_costs oc ON oc.order_id = o.id
       WHERE o.date_created >= ? AND o.date_created <= ?
         AND o.status IN ('paid','confirmed','partially_paid','delivered')`
    )
    .all(fromMs, toMs) as Row[]

  const monthMap = new Map<string, MonthlyGain>()

  for (const row of rows) {
    const date = new Date(row.date_created)
    date.setHours(date.getHours() - 3)
    const month = date.toISOString().substring(0, 7)

    if (!monthMap.has(month)) {
      monthMap.set(month, { month, orderCount: 0, totalSales: 0, totalCosts: 0, totalGain: 0 })
    }

    const hasCost = row.oc_order_id != null && (row.cost != null || row.stored_gain != null)
    if (!hasCost) continue

    const m = monthMap.get(month)!
    const orderGain =
      row.stored_gain != null
        ? row.stored_gain
        : gainForOrder(row.date_created, {
            totalAmount: row.total_amount,
            saleFee: row.sale_fee,
            mlFeePct: row.ml_fee_pct,
            costARS: row.cost ?? 0,
            mlEnvio: row.ml_envio,
            weightKg: row.weight_kg,
            dollarRate: row.dollar_rate,
          })

    m.orderCount++
    m.totalSales += row.total_amount
    m.totalCosts += row.cost ?? 0
    m.totalGain += orderGain
  }

  return Array.from(monthMap.values()).sort((a, b) => b.month.localeCompare(a.month))
}
