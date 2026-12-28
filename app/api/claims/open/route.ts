import { NextResponse } from "next/server";
import { searchOpenClaims, type MlClaim } from "@/lib/ml/claims";
import { mlGet } from "@/lib/ml/client";
import { NotAuthenticatedError } from "@/lib/ml/auth";
import { getShipmentsOrderMap, getOrdersLiteByIds, type OrderLite } from "@/lib/db";

export interface OpenClaimOrder extends OrderLite {}

/**
 * GET /api/claims/open
 * Live list of currently-open ML claims for this seller. No date filter.
 */
export async function GET(): Promise<NextResponse> {
  try {
    const claims = await searchOpenClaims();
    const orderIds = await resolveOrderIds(claims);
    const ordersById = await getOrdersLiteByIds(orderIds);

    const orders: OpenClaimOrder[] = orderIds.map((id) => {
      const row = ordersById.get(id);
      if (row) return row;
      return {
        id,
        buyer_nickname: null,
        total_amount: 0,
        currency_id: "ARS",
        date_created: 0,
        items: [],
      };
    });

    return NextResponse.json({ orders, total: orders.length });
  } catch (err) {
    if (err instanceof NotAuthenticatedError) {
      return NextResponse.json({ error: err.message }, { status: 401 });
    }
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function resolveOrderIds(claims: MlClaim[]): Promise<number[]> {
  const orderIds = new Set<number>();
  const shipmentIds: number[] = [];
  const paymentIds: number[] = [];

  for (const claim of claims) {
    if (claim.resource === "order") {
      orderIds.add(claim.resource_id);
    } else if (claim.resource === "shipment") {
      shipmentIds.push(claim.resource_id);
    } else if (claim.resource === "payment") {
      paymentIds.push(claim.resource_id);
    } else {
      console.warn(`[claims] unmapped resource type: ${claim.resource} (claim ${claim.id})`);
    }
  }

  // Shipments: DB first, ML fallback. Pending orders often lack a synced shipment.
  if (shipmentIds.length > 0) {
    const map = await getShipmentsOrderMap(shipmentIds);
    for (const sid of shipmentIds) {
      if (map.has(sid)) {
        const oid = map.get(sid);
        if (oid) orderIds.add(oid);
      }
    }
    const missing = shipmentIds.filter((id) => !map.has(id));
    const resolved = await Promise.allSettled(
      missing.map(async (sid) => {
        const ship = await mlGet<{ order_id?: number }>(`/shipments/${sid}`);
        return ship?.order_id ?? null;
      })
    );
    for (const r of resolved) {
      if (r.status === "fulfilled" && r.value) orderIds.add(r.value);
    }
  }

  if (paymentIds.length > 0) {
    const resolved = await Promise.allSettled(
      paymentIds.map(async (pid) => {
        const pay = await mlGet<{ order_id?: number }>(`/payments/${pid}`);
        return pay?.order_id ?? null;
      })
    );
    for (const r of resolved) {
      if (r.status === "fulfilled" && r.value) orderIds.add(r.value);
    }
  }

  return Array.from(orderIds);
}
