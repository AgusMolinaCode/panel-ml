import { mlGet } from "./client";

/**
 * MercadoLibre Items API — lo mínimo para leer el peso declarado del paquete.
 * https://developers.mercadolibre.com.ar/es_ar/items-y-busquedas
 *
 * `GET /items/{item_id}` devuelve el peso en `attributes`:
 *   attributes[id=SELLER_PACKAGE_WEIGHT].values[0].struct = { number, unit: "g" }
 * (también SELLER_PACKAGE_HEIGHT/LENGTH/WIDTH en cm).
 * El recurso NO tiene `weight` ni `dimensions` de primer nivel (verificado).
 * El multi-get `GET /items?ids=` responde 410 Gone, así que se consulta de a un
 * item y el resultado se cachea en la tabla `item_weights`.
 */

export interface MlItemResponse {
  id?: string;
  title?: string;
  attributes?: Array<{
    id?: string;
    values?: Array<{ struct?: { number?: number; unit?: string } }>;
    value_name?: string;
  }>;
}

/** Convierte el struct { number, unit } de ML a kg (g → /1000; kg → tal cual). */
export function structToKg(
  struct: { number?: number; unit?: string } | null | undefined
): number | null {
  if (!struct || typeof struct.number !== "number" || !Number.isFinite(struct.number) || struct.number <= 0) {
    return null;
  }
  const unit = (struct.unit ?? "g").toLowerCase();
  return unit === "kg" ? struct.number : struct.number / 1000;
}

/** Extrae el peso del paquete (kg) de la respuesta de `GET /items/{id}`. */
export function extractPackageWeightKg(item: MlItemResponse | null | undefined): number | null {
  const attr = item?.attributes?.find((a) => a.id === "SELLER_PACKAGE_WEIGHT");
  return structToKg(attr?.values?.[0]?.struct);
}

/** Peso declarado del paquete del item (kg), o null si el item no lo tiene. */
export async function fetchItemPackageWeightKg(itemId: string): Promise<number | null> {
  const item = await mlGet<MlItemResponse>(`/items/${itemId}`);
  return extractPackageWeightKg(item);
}
