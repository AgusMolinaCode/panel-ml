import { getItemWeightsCache, getOrderById, getShipmentByOrderId, upsertItemWeights } from "./db";
import { MercadoLibreApiError } from "./ml/client";
import { fetchItemPackageWeightKg } from "./ml/items";

/**
 * Peso (kg) de la venta para precargar el input del modal de costos.
 *
 * Fuentes, en orden:
 *  1) `shipments.shipping_items_json` → `shipping_items[].dimensions` (formato
 *     "ancho x alto x largo,peso_en_gramos", ej. "18.0x12.0x8.0,400.0"). Sale
 *     de `GET /shipments/{id}` (o `GET /orders/{id}/shipments`), que el sync ya
 *     guarda en la DB local: 0 llamadas a ML.
 *  2) Fallback: peso declarado del paquete por item → atributo
 *     `SELLER_PACKAGE_WEIGHT` de `GET /items/{item_id}` (cacheado en
 *     `item_weights`). Sirve cuando no hay envío sincronizado (pickup, etc.).
 *
 * Para órdenes con varios items se suma weight × quantity.
 */

export interface SaleWeight {
  weightKg: number;
  source: "shipment" | "items";
}

function roundKg(kg: number): number {
  return Math.round(kg * 1000) / 1000;
}

/** Parsea el peso (gramos) de `shipping_items[].dimensions` ("18.0x12.0x8.0,400.0"). */
export function parseShipmentDimensionsWeightG(dimensions: unknown): number | null {
  if (typeof dimensions !== "string") return null;
  const parts = dimensions.split(",");
  if (parts.length < 2) return null;
  const weight = parseFloat(parts[1]);
  return Number.isFinite(weight) && weight > 0 ? weight : null;
}

/** Suma los pesos (kg) de todos los `shipping_items` de un envío. */
export function shipmentItemsWeightKg(shippingItems: unknown): number | null {
  if (!Array.isArray(shippingItems)) return null;
  let grams = 0;
  let found = false;
  for (const raw of shippingItems) {
    const item = raw as { dimensions?: unknown; quantity?: unknown };
    const weightG = parseShipmentDimensionsWeightG(item?.dimensions);
    if (weightG == null) continue;
    const qty = Number(item?.quantity);
    grams += weightG * (Number.isFinite(qty) && qty > 0 ? qty : 1);
    found = true;
  }
  return found ? grams / 1000 : null;
}

/** Peso (kg) de la venta: shipements primero, items de ML como fallback. */
export async function resolveSaleWeightKg(orderId: number): Promise<SaleWeight | null> {
  const order = await getOrderById(orderId);
  if (!order) return null;

  const shipment = await getShipmentByOrderId(orderId);
  const fromShipment = shipment ? shipmentItemsWeightKg(shipment.shipping_items) : null;
  if (fromShipment != null) {
    return { weightKg: roundKg(fromShipment), source: "shipment" };
  }

  const items = order.items ?? [];
  if (items.length === 0) return null;

  const ids = Array.from(new Set(items.map((i) => i.id).filter((id): id is string => !!id)));
  if (ids.length === 0) return null;

  const cache = await getItemWeightsCache(ids);
  const missing = ids.filter((id) => !cache.has(id));
  if (missing.length > 0) {
    const fresh: Array<{ itemId: string; weightKg: number | null }> = [];
    for (const id of missing) {
      try {
        const weightKg = await fetchItemPackageWeightKg(id);
        cache.set(id, weightKg);
        fresh.push({ itemId: id, weightKg });
      } catch (err) {
        // 404 = item inexistente: se cachea null. Otros errores (red, 5xx) no se cachean.
        if (err instanceof MercadoLibreApiError && err.status === 404) {
          cache.set(id, null);
          fresh.push({ itemId: id, weightKg: null });
        }
      }
    }
    await upsertItemWeights(fresh);
  }

  let kg = 0;
  let found = false;
  for (const item of items) {
    if (!item.id) continue;
    const weightKg = cache.get(item.id);
    if (weightKg == null) continue;
    kg += weightKg * (item.quantity > 0 ? item.quantity : 1);
    found = true;
  }
  return found ? { weightKg: roundKg(kg), source: "items" } : null;
}
