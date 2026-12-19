/**
 * update-dec-2026-envio.ts
 *
 * El envío ML pasó de $8.000 (default viejo) a $10.000 en el esquema
 * dic-2026 (decisión del dueño: 2026-12-19). Los avisos de diciembre tenían
 * el default 8.000 guardado en order_costs.ml_envio → hay que actualizarlo
 * para que la ganancia se calcule con 10.000.
 *
 * También recalcula los campos derivados que quedaban con el modelo viejo:
 *   iibb    = total × 2,04%
 *   ml_neto = total − comisión − envío − IIBB
 *
 * Idempotente: sólo toca órdenes desde el 1-dic-2026.
 * NO toca los meses anteriores (ago–nov 2026) ni las ganancias manuales.
 *
 * Uso: npx tsx scripts/update-dec-2026-envio.ts [--dry]
 */

import Database from "better-sqlite3";
import { DEC_IIBB_RATE, DEFAULT_ML_ENVIO_DEC, DEFAULT_ML_FEE_PCT } from "../lib/pricing";

const DRY = process.argv.includes("--dry");
const DEC_START = new Date(2026, 11, 1).getTime(); // 1 dic 2026 00:00 local
const OLD_ENVIO_DEFAULT = 8000;

const db = new Database("data/ml.db");
db.pragma("journal_mode = WAL");

const rows = db
  .prepare(
    `SELECT o.id AS order_id, o.total_amount, o.sale_fee, o.currency_id,
            oc.ml_envio, oc.ml_fee_pct, oc.iibb, oc.ml_neto
       FROM orders o
       JOIN order_costs oc ON oc.order_id = o.id
      WHERE o.date_created >= ?`
  )
  .all(DEC_START) as Array<{
    order_id: number;
    total_amount: number;
    sale_fee: number | null;
    currency_id: string;
    ml_envio: number | null;
    ml_fee_pct: number | null;
    iibb: number | null;
    ml_neto: number | null;
  }>;

let envioUpdated = 0;
let derivedUpdated = 0;

const update = db.prepare(
  `UPDATE order_costs
      SET ml_envio = ?, iibb = ?, ml_neto = ?
    WHERE order_id = ?`
);

for (const r of rows) {
  const envio = r.ml_envio == null || r.ml_envio === OLD_ENVIO_DEFAULT ? DEFAULT_ML_ENVIO_DEC : r.ml_envio;
  const feePct = r.ml_fee_pct ?? DEFAULT_ML_FEE_PCT;
  const fee = r.sale_fee ?? (r.total_amount * feePct) / 100;
  const iibb = Math.round(r.total_amount * DEC_IIBB_RATE * 100) / 100;
  const mlNeto = Math.round((r.total_amount - fee - envio - iibb) * 100) / 100;

  const changedEnvio = envio !== r.ml_envio;
  const changedDerived = iibb !== r.iibb || mlNeto !== r.ml_neto;
  if (!changedEnvio && !changedDerived) continue;

  if (changedEnvio) envioUpdated++;
  if (changedDerived) derivedUpdated++;

  if (!DRY) update.run(envio, iibb, mlNeto, r.order_id);
}

console.log(
  `${DRY ? "[dry] " : ""}diciembre-2026: ${rows.length} órdenes con costo · ` +
    `${envioUpdated} con envío actualizado a $${DEFAULT_ML_ENVIO_DEC} · ` +
    `${derivedUpdated} con IIBB/ML neto recalculados`
);

db.close();
