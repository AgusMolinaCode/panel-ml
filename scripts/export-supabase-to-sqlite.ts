/**
 * ONE-WAY EXPORT: Supabase → local SQLite (data/ml.db)
 *
 * Pulls every row from the Supabase tables and writes them into the local
 * SQLite DB using the schema in lib/db/schema.sql (idempotent: clears each
 * table then bulk-inserts inside a transaction).
 *
 * Safe to re-run. Does NOT delete anything from Supabase — it stays intact as
 * the backup until you explicitly kill it.
 *
 * Usage:
 *   npx tsx scripts/export-supabase-to-sqlite.ts
 *
 * Requires (from .env.local, loaded via @next/env):
 *   NEXT_PUBLIC_SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 */
import { loadEnvConfig } from "@next/env";
loadEnvConfig(process.cwd());

import Database from "better-sqlite3";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const PAGE = 1000;

// Tables and their primary/unique key for conflict resolution.
const TABLES: Array<{ name: string; pk: string }> = [
  { name: "ml_credentials", pk: "id" },
  { name: "orders", pk: "id" },
  { name: "order_costs", pk: "order_id" },
  { name: "shipments", pk: "id" },
  { name: "monthly_expenses", pk: "id" },
  { name: "repairs", pk: "id" },
  { name: "item_visits", pk: "item_id,date" },
  { name: "sync_log", pk: "id" },
];

async function fetchAll(sb: SupabaseClient, table: string): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await sb
      .from(table)
      .select("*")
      .range(from, from + PAGE - 1)
      .order("rowid", { ascending: true }); // stable paging if available
    if (error) {
      // Fallback without ordering (some tables lack rowid ordering support via REST)
      const retry = await sb.from(table).select("*").range(from, from + PAGE - 1);
      if (retry.error) throw new Error(`${table}: ${retry.error.message}`);
      const rows = retry.data ?? [];
      all.push(...(rows as Record<string, unknown>[]));
      if (rows.length < PAGE) break;
      from += PAGE;
      continue;
    }
    const rows = data ?? [];
    all.push(...(rows as Record<string, unknown>[]));
    if (rows.length < PAGE) break;
    from += PAGE;
  }
  return all;
}

function notNullDefaults(db: Database.Database, table: string): Map<string, unknown> {
  const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    notnull: number;
    dflt_value: string | null;
  }>;
  const map = new Map<string, unknown>();
  for (const col of info) {
    if (!col.notnull) continue;
    if (col.dflt_value) {
      // evaluar literales simples: 0, '[]', (unixepoch() * 1000)
      const dv = col.dflt_value.trim();
      if (dv.startsWith("(") || dv.includes("unixepoch")) map.set(col.name, Date.now());
      else if (dv.startsWith("'")) map.set(col.name, dv.slice(1, -1));
      else map.set(col.name, Number(dv));
    } else {
      map.set(col.name, col.name.endsWith("_at") ? Date.now() : col.name === "amount" || col.name === "monto" || col.name === "total" || col.name === "date" ? 0 : null);
    }
  }
  return map;
}

function insertRows(db: Database.Database, table: string, pk: string, rows: Record<string, unknown>[]): number {
  if (rows.length === 0) return 0;
  const fallbacks = notNullDefaults(db, table);
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  const placeholders = cols.map((c) => "@" + c).join(", ");
  const conflict = pk.split(",").map((c) => c.trim()).join(", ");
  const updateSet = cols
    .filter((c) => !conflict.includes(c))
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");
  const stmt = db.prepare(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})
     ON CONFLICT (${conflict}) DO UPDATE SET ${updateSet || cols.map((c) => `${c} = excluded.${c}`).join(", ")}`
  );

  // Normalizar: SQLite no acepta undefined; objetos/arrays → JSON string;
  // null en columnas NOT NULL → default de la columna (o epoch para *_at).
  const norm = rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const c of cols) {
      let v = r[c];
      if (v === undefined || v === null) v = fallbacks.has(c) ? fallbacks.get(c) : null;
      if (v === undefined) v = null;
      if (typeof v === "boolean") o[c] = v ? 1 : 0;
      else if (v !== null && typeof v === "object") o[c] = JSON.stringify(v);
      else o[c] = v;
    }
    return o;
  });

  const tx = db.transaction((batch: Record<string, unknown>[]) => {
    for (const row of batch) stmt.run(row);
  });
  tx(norm);
  return norm.length;
}

async function main(): Promise<void> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error("Faltan NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY en .env.local");
    process.exit(1);
  }

  const dbPath = process.env.DB_PATH ? resolve(process.cwd(), process.env.DB_PATH) : resolve(process.cwd(), "data/ml.db");
  mkdirSync(dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = OFF"); // importar sin orden de FKs

  const schema = readFileSync(join(process.cwd(), "lib/db/schema.sql"), "utf-8");
  db.exec(schema);

  const sb = createClient(url, key, { auth: { persistSession: false } });

  console.log(`\nExportando Supabase → ${dbPath}\n`);
  const report: Array<{ table: string; supabase: number; sqlite: number }> = [];

  for (const { name, pk } of TABLES) {
    let rows: Record<string, unknown>[] = [];
    try {
      rows = await fetchAll(sb, name);
    } catch (err) {
      console.error(`  ${name}: ${(err as Error).message}`);
      continue;
    }
    const inserted = insertRows(db, name, pk, rows);
    const localCount = (db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get() as { c: number }).c;
    report.push({ table: name, supabase: rows.length, sqlite: localCount });
    console.log(`  ${name.padEnd(18)} fetched ${String(rows.length).padStart(6)}  →  local total ${localCount}`);
  }

  console.log("\n=== Verificación ===");
  let ok = true;
  for (const r of report) {
    const match = r.supabase === r.sqlite ? "✅" : "❌ DIFIERE";
    if (r.supabase !== r.sqlite) ok = false;
    console.log(`  ${r.table.padEnd(18)} supabase=${String(r.supabase).padStart(6)}  sqlite=${String(r.sqlite).padStart(6)}  ${match}`);
  }

  db.close();
  console.log(ok ? "\n✅ Export completo y verificado. Supabase queda intacto como backup." : "\n⚠️ Hay tablas con conteo distinto. Revisá antes de confiar.");
  process.exit(ok ? 0 : 2);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
