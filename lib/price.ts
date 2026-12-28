/**
 * Fuente única de verdad para el cálculo de precios de publicación en Mercado Libre.
 *
 * Hay DOS modelos de importación según la fecha (alineados con src/utils/price.js
 * del bot). Cuál aplica no es una preferencia: son dos formas de cobrar que no
 * se pueden mezclar en una misma publicación.
 *
 * 1) forcom22 (hasta el 27-dic-2026):
 *   - importación: kg × 22 USD + dealer × 14,4% (factura FORCOM + arancel amortizado)
 *   - IVA neto fijo 9% (débito − crédito de importación FORCOM)
 *
 * 2) courier37 (desde el 28-dic-2026):
 *   - importación: kg × 37 USD planos (sin factura, sin componente por valor)
 *   - IVA 10,5% (débito 21/121 con beneficio provincial del 50%, sin crédito
 *     de importación porque el courier no factura)
 *
 * Comunes a ambos modelos:
 *   - comisión ML 19% (14% cargo por vender + 5% cuotas)
 *   - IIBB 2,04% del precio
 *   - envío ML $10.000
 *   - margen 17% × 1,175 ≈ 19,98%
 *   - redondeo psicológico: múltiplo de 100 + 990
 */

// ─── Constantes comunes ──────────────────────────────────────────────────────

/** Multiplicador aplicado sobre el margen base */
export const MARGIN_MULTIPLIER = 1.175;

/** Margen base (17% × 1,175 ≈ 19,98%) */
export const BASE_MARGIN = 0.17;

/** Comisión ML: cargo por vender 14% + cuotas 5% */
export const ML_COMISION_RATE = 0.19;

/** IIBB retenido por ML: 2,04% del precio */
export const IIBB_RATE = 0.0204;

/** Envío de ML a cargo del vendedor (ARS fijo por orden) */
export const ENVIO_ML_ARS = 10000;

/** Conversión de libras a kilogramos */
export const LBS_TO_KG = 0.453592;

/** Redondeo psicológico: paso */
export const PSYCHOLOGICAL_STEP = 100;

/** Redondeo psicológico: pad final */
export const PSYCHOLOGICAL_PAD = 990;

// ─── Modelo forcom22 (hasta el 27-dic-2026) ──────────────────────────────────

/** Costo de importación por peso (USD/kg). Medido en 5 facturas FORCOM. */
export const IMPORT_COST_PER_KG_USD = 22;

/**
 * Costo de importación como % del precio del repuesto: 4,4% real (tasa
 * estadística 3,3% + seguro 1,1%) + 10% de amortización de derechos
 * (≈50% de un arancel del 20%, que a veces se cobra).
 */
export const IMPORT_COST_PCT_DEALER = 0.144;

/** IVA neto fijo: 9% del precio */
export const IVA_NETO_RATE = 0.09;

// ─── Modelo courier37 (desde el 28-dic-2026) ─────────────────────────────────

/** Courier: 37 USD/kg planos, sin componente por valor */
export const COURIER37_COST_PER_KG_USD = 37;

/** El courier no factura por valor: el 14,4% del dealer NO aplica */
export const COURIER37_COST_PCT_DEALER = 0;

/** IVA débito 21/121 con beneficio provincial del 50% → 10,5% del precio */
export const COURIER37_IVA_NETO_RATE = 0.105;

/** Fecha (inclusive) desde la que aplica el modelo courier37 (28-dic-2026 00:00 local). */
export const COURIER37_MODEL_START_MS = new Date(2026, 11, 28).getTime();

export type ModeloImportacion = "forcom22" | "courier37";

/** Modelo de importación vigente para una fecha dada (ms epoch). */
export function modeloDeImportacion(dateMs: number = Date.now()): ModeloImportacion {
  return dateMs >= COURIER37_MODEL_START_MS ? "courier37" : "forcom22";
}

export interface ConstantesPrecio {
  modelo: ModeloImportacion;
  importPorKgUSD: number;
  importPctDealer: number;
  ivaFrac: number;
  /** Lo que queda de cada peso publicado después de comisión, IIBB e IVA. */
  retained: number;
}

/** Constantes efectivas del modelo vigente para una fecha dada. */
export function constantesDePrecio(dateMs: number = Date.now()): ConstantesPrecio {
  const courier37 = modeloDeImportacion(dateMs) === "courier37";
  const importPorKgUSD = courier37 ? COURIER37_COST_PER_KG_USD : IMPORT_COST_PER_KG_USD;
  const importPctDealer = courier37 ? COURIER37_COST_PCT_DEALER : IMPORT_COST_PCT_DEALER;
  const ivaFrac = courier37 ? COURIER37_IVA_NETO_RATE : IVA_NETO_RATE;
  return {
    modelo: courier37 ? "courier37" : "forcom22",
    importPorKgUSD,
    importPctDealer,
    ivaFrac,
    retained: 1 - ML_COMISION_RATE - IIBB_RATE - ivaFrac,
  };
}

/**
 * Fracción retenida del modelo vigente al momento de cargar el módulo.
 * @deprecated Usar `constantesDePrecio(fecha).retained` o `mlResult.retained_fraction`.
 */
export const RETAINED = constantesDePrecio().retained;

// ─── Margen ──────────────────────────────────────────────────────────────────

/** Margen aplicado (plano: 17% × 1,175 ≈ 19,98%). */
export function getMarginByPrice(_dealerPrice?: number): number {
  return BASE_MARGIN * MARGIN_MULTIPLIER;
}

// ─── Tipos de breakdown ──────────────────────────────────────────────────────

export interface MLPriceBreakdown {
  dealer_price_usd: number;
  weight_kg: number;
  /** Modelo de importación aplicado (forcom22 | courier37) y sus constantes. */
  modelo_importacion: ModeloImportacion;
  import_por_kg_usd: number;
  import_pct_dealer: number;
  iva_frac: number;
  import_cost_usd: number;
  import_cost_peso_usd: number;
  import_cost_valor_usd: number;
  costo_total_usd: number;
  margin_applied_pct: number;
  costo_con_ganancia_usd: number;
  dollar_rate: number;
  final_price_ars: number;
  retained_fraction: number;
  iva_neto_ars: number;
  comision_ml_ars: number;
  iibb_ars: number;
  envio_ml_ars: number;
  costo_total_ars: number;
  neto_final_ars: number;
}

// ─── Cálculo interno ─────────────────────────────────────────────────────────

function calculateBreakdown(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number,
  round: boolean,
  dateMs: number = Date.now()
): MLPriceBreakdown {
  const margin = getMarginByPrice(dealerPrice);
  const weightKg = (weightLbs || 0) * LBS_TO_KG;
  const consts = constantesDePrecio(dateMs);

  // Costo real puesto en Argentina: dealer + importación (según el modelo vigente)
  const importPesoUSD = weightKg * consts.importPorKgUSD;
  const importValorUSD = dealerPrice * consts.importPctDealer;
  const importUSD = importPesoUSD + importValorUSD;
  const costoTotalUSD = dealerPrice + importUSD;
  const costoConGananciaUSD = costoTotalUSD * (1 + margin);
  const netoDeseadoARS = costoConGananciaUSD * dollarRate;

  // neto = precio × retained − envío ML
  let finalPriceARS = (netoDeseadoARS + ENVIO_ML_ARS) / consts.retained;

  if (round) {
    const rounded = Math.round(finalPriceARS);
    finalPriceARS =
      Math.ceil(rounded / PSYCHOLOGICAL_STEP) * PSYCHOLOGICAL_STEP + PSYCHOLOGICAL_PAD;
  }

  const finalPrice = Math.round(finalPriceARS);

  // Deducciones sobre el precio final publicado
  const ivaNetoARS = Math.round(finalPrice * consts.ivaFrac);
  const comisionMLARS = Math.round(finalPrice * ML_COMISION_RATE);
  const iibbARS = Math.round(finalPrice * IIBB_RATE);

  const netoFinalARS = finalPrice - comisionMLARS - iibbARS - ivaNetoARS - ENVIO_ML_ARS;
  const costoTotalARS = Math.round(costoTotalUSD * dollarRate);

  return {
    dealer_price_usd: dealerPrice,
    weight_kg: weightKg,
    modelo_importacion: consts.modelo,
    import_por_kg_usd: consts.importPorKgUSD,
    import_pct_dealer: consts.importPctDealer,
    iva_frac: consts.ivaFrac,
    import_cost_usd: Math.round(importUSD * 100) / 100,
    import_cost_peso_usd: Math.round(importPesoUSD * 100) / 100,
    import_cost_valor_usd: Math.round(importValorUSD * 100) / 100,
    costo_total_usd: Math.round(costoTotalUSD * 100) / 100,
    margin_applied_pct: Math.round(margin * 10000) / 100,
    costo_con_ganancia_usd: Math.round(costoConGananciaUSD * 100) / 100,
    dollar_rate: dollarRate,
    final_price_ars: finalPrice,
    retained_fraction: Math.round(consts.retained * 10000) / 10000,
    iva_neto_ars: ivaNetoARS,
    comision_ml_ars: comisionMLARS,
    iibb_ars: iibbARS,
    envio_ml_ars: ENVIO_ML_ARS,
    costo_total_ars: costoTotalARS,
    neto_final_ars: netoFinalARS,
  };
}

// ─── API pública ─────────────────────────────────────────────────────────────

/** Precio ML sin redondeo psicológico. `dateMs` define el modelo (default: hoy). */
export function calculateMLPrice(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number,
  dateMs?: number
): number {
  return breakdownMLPrice(dealerPrice, weightLbs, dollarRate, dateMs).final_price_ars;
}

/** Precio ML con redondeo psicológico (múltiplo de 100 + 990). */
export function priceWithMLMonthlyFee(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number,
  dateMs?: number
): number {
  return breakdownMLMonthlyFee(dealerPrice, weightLbs, dollarRate, dateMs).final_price_ars;
}

/** Breakdown completo del precio ML sin redondeo. */
export function breakdownMLPrice(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number,
  dateMs?: number
): MLPriceBreakdown {
  return calculateBreakdown(dealerPrice, weightLbs, dollarRate, false, dateMs);
}

/** Breakdown completo del precio ML con redondeo psicológico. */
export function breakdownMLMonthlyFee(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number,
  dateMs?: number
): MLPriceBreakdown {
  return calculateBreakdown(dealerPrice, weightLbs, dollarRate, true, dateMs);
}
