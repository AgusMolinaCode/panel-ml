/**
 * Fuente única de verdad para el cálculo de precios de publicación en Mercado Libre.
 *
 * Modelo desde dic-2026 (alineado con src/utils/price.js del bot):
 *   - importación: kg × 30 USD
 *   - comisión ML 19% (14% cargo por vender + 5% cuotas)
 *   - IIBB 2,04% del precio
 *   - IVA neto fijo 9% del precio
 *   - envío ML 8.290
 *   - margen 17% × 1,175 ≈ 19,98%
 *   - redondeo psicológico: múltiplo de 100 + 990
 */

// ─── Constantes ──────────────────────────────────────────────────────────────

/** Multiplicador aplicado sobre el margen base */
export const MARGIN_MULTIPLIER = 1.175;

/** Margen base (17% × 1,175 ≈ 19,98%) */
export const BASE_MARGIN = 0.17;

/** Costo de importación por peso (USD/kg). Medido en 5 facturas FORCOM. */
export const IMPORT_COST_PER_KG_USD = 22;

/**
 * Costo de importación como % del precio del repuesto: 4,4% real (tasa
 * estadística 3,3% + seguro 1,1%) + 10% de amortización de derechos
 * (≈50% de un arancel del 20%, que a veces se cobra).
 */
export const IMPORT_COST_PCT_DEALER = 0.144;

/** Comisión ML: cargo por vender 14% + cuotas 5% */
export const ML_COMISION_RATE = 0.19;

/** IIBB retenido por ML: 2,04% del precio */
export const IIBB_RATE = 0.0204;

/** IVA neto fijo: 9% del precio */
export const IVA_NETO_RATE = 0.09;

/** Envío de ML a cargo del vendedor (ARS fijo por orden) */
export const ENVIO_ML_ARS = 10000;

/** Conversión de libras a kilogramos */
export const LBS_TO_KG = 0.453592;

/** Redondeo psicológico: paso */
export const PSYCHOLOGICAL_STEP = 100;

/** Redondeo psicológico: pad final */
export const PSYCHOLOGICAL_PAD = 990;

/** Lo que queda de cada peso publicado después de comisión, IIBB e IVA. */
export const RETAINED = 1 - ML_COMISION_RATE - IIBB_RATE - IVA_NETO_RATE;

// ─── Margen ──────────────────────────────────────────────────────────────────

/** Margen aplicado (plano: 17% × 1,175 ≈ 19,98%). */
export function getMarginByPrice(_dealerPrice?: number): number {
  return BASE_MARGIN * MARGIN_MULTIPLIER;
}

// ─── Tipos de breakdown ──────────────────────────────────────────────────────

export interface MLPriceBreakdown {
  dealer_price_usd: number;
  weight_kg: number;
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
  round: boolean
): MLPriceBreakdown {
  const margin = getMarginByPrice(dealerPrice);
  const weightKg = (weightLbs || 0) * LBS_TO_KG;

  // Costo real puesto en Argentina: dealer + importación (peso + valor)
  const importPesoUSD = weightKg * IMPORT_COST_PER_KG_USD;
  const importValorUSD = dealerPrice * IMPORT_COST_PCT_DEALER;
  const importUSD = importPesoUSD + importValorUSD;
  const costoTotalUSD = dealerPrice + importUSD;
  const costoConGananciaUSD = costoTotalUSD * (1 + margin);
  const netoDeseadoARS = costoConGananciaUSD * dollarRate;

  // neto = precio × RETAINED − envío ML
  let finalPriceARS = (netoDeseadoARS + ENVIO_ML_ARS) / RETAINED;

  if (round) {
    const rounded = Math.round(finalPriceARS);
    finalPriceARS =
      Math.ceil(rounded / PSYCHOLOGICAL_STEP) * PSYCHOLOGICAL_STEP + PSYCHOLOGICAL_PAD;
  }

  const finalPrice = Math.round(finalPriceARS);

  // Deducciones sobre el precio final publicado
  const ivaNetoARS = Math.round(finalPrice * IVA_NETO_RATE);
  const comisionMLARS = Math.round(finalPrice * ML_COMISION_RATE);
  const iibbARS = Math.round(finalPrice * IIBB_RATE);

  const netoFinalARS = finalPrice - comisionMLARS - iibbARS - ivaNetoARS - ENVIO_ML_ARS;
  const costoTotalARS = Math.round(costoTotalUSD * dollarRate);

  return {
    dealer_price_usd: dealerPrice,
    weight_kg: weightKg,
    import_cost_usd: Math.round(importUSD * 100) / 100,
    import_cost_peso_usd: Math.round(importPesoUSD * 100) / 100,
    import_cost_valor_usd: Math.round(importValorUSD * 100) / 100,
    costo_total_usd: Math.round(costoTotalUSD * 100) / 100,
    margin_applied_pct: Math.round(margin * 10000) / 100,
    costo_con_ganancia_usd: Math.round(costoConGananciaUSD * 100) / 100,
    dollar_rate: dollarRate,
    final_price_ars: finalPrice,
    retained_fraction: Math.round(RETAINED * 10000) / 10000,
    iva_neto_ars: ivaNetoARS,
    comision_ml_ars: comisionMLARS,
    iibb_ars: iibbARS,
    envio_ml_ars: ENVIO_ML_ARS,
    costo_total_ars: costoTotalARS,
    neto_final_ars: netoFinalARS,
  };
}

// ─── API pública ─────────────────────────────────────────────────────────────

/** Precio ML sin redondeo psicológico. */
export function calculateMLPrice(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number
): number {
  return breakdownMLPrice(dealerPrice, weightLbs, dollarRate).final_price_ars;
}

/** Precio ML con redondeo psicológico (múltiplo de 100 + 990). */
export function priceWithMLMonthlyFee(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number
): number {
  return breakdownMLMonthlyFee(dealerPrice, weightLbs, dollarRate).final_price_ars;
}

/** Breakdown completo del precio ML sin redondeo. */
export function breakdownMLPrice(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number
): MLPriceBreakdown {
  return calculateBreakdown(dealerPrice, weightLbs, dollarRate, false);
}

/** Breakdown completo del precio ML con redondeo psicológico. */
export function breakdownMLMonthlyFee(
  dealerPrice: number,
  weightLbs: number,
  dollarRate: number
): MLPriceBreakdown {
  return calculateBreakdown(dealerPrice, weightLbs, dollarRate, true);
}
