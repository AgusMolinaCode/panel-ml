/**
 * Smoke test de la capa SQLite portada.
 * Compara contra los números conocidos de la era Supabase (preview del 27/9).
 * Usage: npx tsx scripts/smoke-sqlite.ts
 */
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

async function main(): Promise<void> {
  const { getCredentials, getOrderCostsBulk } = await import("../lib/db");
  const dbmod = await import("../lib/db");
  const { queryOrders, getOrderStats } = await import("../lib/db/queries");
  const { gainForOrder } = await import("../lib/pricing");

  console.log("1) Credenciales ML locales...");
  const creds = await getCredentials();
  if (!creds) throw new Error("SIN CREDENCIALES — el login ML quedaría roto");
  console.log(`   ✅ user_id=${creds.user_id} nickname=${creds.nickname} token_len=${creds.access_token.length}`);

  console.log("2) queryOrders septiembre (todos los statuses)...");
  const from = new Date(2026, 8, 1).getTime();
  const to = new Date(2026, 8, 30, 23, 59, 59, 999).getTime();
  const all = await queryOrders({ fromMs: from, toMs: to, limit: 500 });
  console.log(`   ✅ total=${all.total} (esperado ~154) orders[0].items=${all.orders[0]?.items.length}`);
  const allCosts = await dbmod.getOrderCostsBulk(all.orders.map((o) => o.id));
  console.log(`   ✅ costs bulk: ${allCosts.size} de ${all.orders.length}`);

  console.log("3) queryOrders revenue statuses (como el grid)...");
  const rev = await queryOrders({ fromMs: from, toMs: to, limit: 500, statuses: ["paid", "confirmed", "partially_paid"] });
  console.log(`   ✅ total=${rev.total} (esperado ~137)`);

  console.log("4) Simulación del MONTHLY GRID (lógica exacta del componente) sobre SQLite...");
  const costsData = await getOrderCostsBulk(rev.orders.map((o) => o.id));
  let septGain = 0;
  let counted = 0;
  let skippedClaims = 0;
  for (const order of rev.orders) {
    if (order.claim_status === "opened" || order.claim_status === "closed") { skippedClaims++; continue; }
    const cost = costsData.get(order.id);
    const gain = cost?.gain != null
      ? cost.gain
      : cost
      ? gainForOrder(order.date_created, {
          totalAmount: order.total_amount,
          saleFee: order.sale_fee,
          mlFeePct: cost.ml_fee_pct,
          costARS: cost.cost,
          mlEnvio: cost.ml_envio,
          weightKg: cost.weight_kg,
          dollarRate: cost.dollar_rate,
        })
      : null;
    if (gain != null) { septGain += gain; counted++; }
  }
  console.log(`   Ganancia sept (grid): $${septGain.toLocaleString("es-AR", { minimumFractionDigits: 2 })}`);
  console.log(`   (sumadas ${counted}, reclamos excluidos ${skippedClaims})`);
  console.log(`   ⚠️  Referencia Supabase 27-sep: $1.653.977,95 — debe coincidir (pudo moverse por ventas del 28-30)`);

  console.log("5) getOrderStats...");
  const stats = await getOrderStats({ fromMs: from, toMs: to });
  console.log(`   ✅ total=${stats.total} gross=${stats.grossSales.toLocaleString("es-AR")} revenue=${stats.totalRevenue.toLocaleString("es-AR")} ${stats.currency}`);
  console.log(`   statuses: ${stats.byStatus.map((s) => `${s.status}:${s.count}`).join(", ")}`);

  console.log("6) helpers nuevos de sync...");
  const claimIds = await dbmod.getClaimSyncOrderIds(90, 75);
  console.log(`   getClaimSyncOrderIds → ${claimIds.length} candidatos`);
  const shipMap = await dbmod.getShipmentsOrderMap([48005395305, 48069840850]);
  console.log(`   getShipmentsOrderMap → ${shipMap.size} encontrados (esperable 0-2)`);
  const noShip = await dbmod.getPaidOrderIdsWithoutShipments(10);
  console.log(`   pagadas sin envío → ${noShip.length} (≤10)`);
  const iva = await dbmod.getOrdersForIvaSummary(from, to);
  console.log(`   iva-summary rows → ${iva.length}`);

  console.log("\n7) escritura: logSyncStart/Finish (ida y vuelta, deja rastro)...");
  const id = await dbmod.logSyncStart("smoke-test");
  await dbmod.logSyncFinish(id, "success", 0, null);
  console.log(`   ✅ sync_log id=${id} escrito`);

  console.log("\nSMOKE OK — capa SQLite funcional.");
}

main().catch((err) => {
  console.error("\n❌ SMOKE FAIL:", err);
  process.exit(1);
});
