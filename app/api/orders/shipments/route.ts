import { NextRequest, NextResponse } from "next/server";
import { mlGet, MercadoLibreApiError } from "@/lib/ml/client";
import { NotAuthenticatedError } from "@/lib/ml/auth";
import { getShipmentsBulk, upsertShipment } from "@/lib/db";
import { mapShipment, type MlShipmentResponse } from "@/lib/ml/shipments";

const SENT_STATUSES = ["delivered", "shipped", "ready_to_ship"];
const PENDING_STATUSES = ["pending", "handling", "cancelled", "not_delivered"];

function parseDate(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * GET /api/orders/shipments?ids=1,2,3
 * Hybrid: checks DB first, then calls ML API only for orders that are
 * missing or not-yet-sent. Newly-sent statuses are upserted to DB.
 * Returns { orderId: { status, tracking_number } | null }.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const idsParam = new URL(req.url).searchParams.get("ids");
    if (!idsParam) {
      return NextResponse.json({ error: "Missing ids param" }, { status: 400 });
    }
    const ids = idsParam.split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => !Number.isNaN(n));
    if (ids.length === 0) {
      return NextResponse.json({ error: "Invalid ids" }, { status: 400 });
    }

    const dbMap = await getShipmentsBulk(ids);
    const result: Record<number, { status: string; tracking_number: string | null } | null> = {};
    const toCheckWithMl: number[] = [];

    for (const id of ids) {
      const cached = dbMap.get(id);
      if (cached && SENT_STATUSES.includes(cached.status)) {
        result[id] = { status: cached.status, tracking_number: cached.tracking_number };
      } else if (cached && PENDING_STATUSES.includes(cached.status)) {
        result[id] = { status: cached.status, tracking_number: cached.tracking_number };
        toCheckWithMl.push(id);
      } else {
        toCheckWithMl.push(id);
      }
    }

    for (const orderId of toCheckWithMl) {
      try {
        const list = await mlGet<Array<{ id: number }> | MlShipmentResponse>(
          `/orders/${orderId}/shipments`
        );
        const refs = Array.isArray(list) ? list : [list];
        if (refs.length === 0 || refs[0] === null) {
          result[orderId] = null;
          continue;
        }
        const ref = refs[0];
        const refId =
          typeof ref === "object" && "id" in ref ? (ref as { id?: number }).id : undefined;
        // /orders/{id}/shipments devuelve el objeto completo del envío (incluye
        // shipping_items con el peso del paquete). Si viniera sólo { id }, se
        // pide el detalle a /shipments/{id}. Se guarda completo (detail_synced=1)
        // para no dejar la fila liviana sin shipping_items.
        const detail: MlShipmentResponse | null =
          typeof ref === "object" && "status" in ref
            ? (ref as MlShipmentResponse)
            : refId
            ? await mlGet<MlShipmentResponse>(`/shipments/${refId}`)
            : null;
        if (!detail) {
          result[orderId] = null;
          continue;
        }
        const status = detail.status;
        const tracking_number = detail.tracking_number ?? null;
        result[orderId] = { status, tracking_number };

        if (SENT_STATUSES.includes(status) && typeof detail.id === "number") {
          await upsertShipment(mapShipment(detail, orderId));
        }
      } catch (err) {
        if (err instanceof NotAuthenticatedError) {
          return NextResponse.json({ error: err.message }, { status: 401 });
        }
        if (err instanceof MercadoLibreApiError && err.status === 404) {
          result[orderId] = null;
          continue;
        }
        console.error(`[api/shipments] order ${orderId} failed:`, err);
        result[orderId] = null;
      }
    }

    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
