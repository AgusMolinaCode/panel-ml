/**
 * Backfill: re-sincroniza el detalle completo de los envíos que quedaron como
 * fila liviana (detail_synced = 0: solo status + tracking, sin shipping_items).
 * Así se recuperan `shipping_items[].dimensions` (con el peso del paquete en
 * gramos) que el modal usa para precargar el kg del producto.
 *
 * Uso: npx tsx scripts/backfill-shipment-details.ts [limite]
 * Idempotente: los envíos ya completos (detail_synced = 1) no se tocan.
 */
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

async function main(): Promise<void> {
  const limitArg = parseInt(process.argv[2] ?? "", 10);
  const limit = Number.isFinite(limitArg) && limitArg > 0 ? limitArg : 500;

  const { getShipmentIdsPendingDetail } = await import("../lib/db");
  const { syncShipmentsForOrder } = await import("../lib/ml/shipments");

  const pending = await getShipmentIdsPendingDetail(limit);
  console.log(`Envíos pendientes de detalle: ${pending.length}`);
  if (pending.length === 0) return;

  let ok = 0;
  let failed = 0;
  for (const row of pending) {
    try {
      await syncShipmentsForOrder(row.order_id);
      ok++;
    } catch (err) {
      failed++;
      console.error(
        `  order ${row.order_id}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if ((ok + failed) % 10 === 0) console.log(`  ${ok + failed}/${pending.length}`);
  }
  console.log(`Listo: ${ok} ok, ${failed} con error`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
