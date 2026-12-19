/**
 * Fuente única de verdad para el cálculo de ganancias del panel.
 *
 * Usado por: order-detail-modal, orders-table, monthly-gains-grid,
 * lib/db/queries (getMonthlyGains) y price-calculator.
 *
 * Hay tres esquemas según la fecha de la orden:
 *
 * 1) Desde dic-2026 (calculateOrderGainDec) — alineado con price.js del bot:
 *   ganancia = total
 *              − comisión ML 19%          (cargo por vender 14% + cuotas 5%)
 *              − IIBB 2,04%               (sobre el precio)
 *              − IVA fijo 9%              (sobre el precio; débito − crédito estimado)
 *              − importación              (kg × 30 USD × dólar)
 *              − costo producto (ARS, FOB USD × dólar)
 *              − envío ML (ARS)
 *   Sin derechos 21%, sin percepciones ni courier 18 USD/kg.
 *
 * 2) Ago–nov 2026 (calculateOrderGain) — modelo IVA anterior:
 *   neto_venta   = total / 1.21            (separamos el IVA débito → AFIP)
 *   ganancia     = neto_venta
 *                  − comisión ML           (sale_fee API, o % fallback = 19%)
 *                  − percepción IVA 1%     (sobre neto)
 *                  − percepción s/comisión 3%
 *                  − IIBB 0.25%            (sobre neto)
 *                  − derechos import 21%   (sobre FOB)
 *                  − costo producto (ARS)
 *                  − envío ML (ARS)
 *                  − courier (kg × USD/kg × dólar)
 *
 * 3) Antes de ago-2026 (calculateOrderGainLegacy) — fórmula simple manual.
 */

// ─── Constantes ──────────────────────────────────────────────────────────────

/** Dólar blue de referencia si no hay cotización en vivo (doc: ML_DOLLAR_BLUE) */
export const DOLLAR_BLUE_DEFAULT = 1650;

/** Costo courier por kg en USD (doc: SHIPPING_COST_PER_KG) — esquema ago–nov 2026 */
export const COURIER_USD_PER_KG = 18;

/** Comisión ML fallback cuando la API no trae sale_fee: 19% (default para compras nuevas) */
export const DEFAULT_ML_FEE_PCT = 19;

/** Envío ML por defecto a cargo del vendedor (ARS) — esquema ago–nov 2026 */
export const DEFAULT_ML_ENVIO = 8000;

export const IVA_RATE = 0.21;
export const PERCEPCION_IVA_RATE = 0.01;
export const PERCEPCION_COMISION_RATE = 0.03;
export const IIBB_RATE = 0.0025;
export const DERECHOS_IMPORT_RATE = 0.21;

// ─── Esquema dic-2026 ───────────────────────────────────────────────────────

/** Importación real por kg en USD (5 facturas FORCOM: 19,20–25,51 USD/kg) */
export const IMPORT_COST_PER_KG_USD = 22;

/**
 * Costo de importación como % del valor del repuesto: 4,4% real (tasa
 * estadística 3,3% + seguro 1,1%) + 10% de amortización de derechos (≈50% de
 * un arancel del 20%, que FORCOM cobra solo en algunos envíos).
 */
export const IMPORT_COST_PCT_DEALER = 0.144;

/** IIBB retenido por ML: 2,04% del precio (resumen de facturación dic-2026) */
export const DEC_IIBB_RATE = 0.0204;

/** IVA neto fijo: 9% del precio */
export const DEC_IVA_NETO_RATE = 0.09;

/** Envío ML a cargo del vendedor (ARS) — esquema dic-2026 */
export const DEFAULT_ML_ENVIO_DEC = 10000;

/**
 * Corte de eras: desde el 1 de agosto 2026 se trabaja con IVA y se usa la
 * fórmula completa (calculateOrderGain). Antes de esa fecha se usa la
 * fórmula simple (calculateOrderGainLegacy), como se venía cargando manual.
 */
export const IVA_ERA_START_MS = new Date(2026, 7, 1).getTime(); // 1 ago 2026 00:00 local

/**
 * Corte del esquema nuevo: desde el 1 de diciembre 2026 la ganancia se calcula
 * con importación por kilo (30 USD/kg), IVA fijo 9%, IIBB 2,04% y comisión 19%
 * (calculateOrderGainDec). Agosto–noviembre siguen con la fórmula anterior.
 */
export const DEC_MODEL_START_MS = new Date(2026, 11, 1).getTime(); // 1 dic 2026 00:00 local

/** true si la orden usa el esquema nuevo (>= 1 dic 2026) */
export function isDecModelEra(dateCreatedMs: number): boolean {
  return dateCreatedMs >= DEC_MODEL_START_MS;
}

/** true si la orden pertenece a la era IVA (>= 1 ago 2026) */
export function isIvaEra(dateCreatedMs: number): boolean {
  return dateCreatedMs >= IVA_ERA_START_MS;
}

// ─── Tipos ───────────────────────────────────────────────────────────────────

export interface GainInput {
  /** Total cobrado al comprador (bruto, con IVA) */
  totalAmount: number;
  /** Comisión real de ML desde la API (si existe, tiene prioridad) */
  saleFee?: number | null;
  /** % de comisión fallback si no hay saleFee (default: DEFAULT_ML_FEE_PCT) */
  mlFeePct?: number | null;
  /** Costo del producto en ARS */
  costARS: number;
  /** Envío ML a cargo del vendedor (ARS). null/undefined → DEFAULT_ML_ENVIO */
  mlEnvio?: number | null;
  /** Peso en kg para el courier */
  weightKg?: number | null;
  /** Cotización dólar. null/undefined → DOLLAR_BLUE_DEFAULT */
  dollarRate?: number | null;
}

export interface GainBreakdown {
  totalAmount: number;
  netSalePrice: number;
  ivaDebit: number;
  mlFeeAmount: number;
  percepcionIva: number;
  percepcionComision: number;
  iibb: number;
  derechosImport: number;
  costARS: number;
  mlEnvio: number;
  courierCostUSD: number;
  courierCostARS: number;
  dollarRate: number;
  gain: number;
  /** Margen sobre el precio neto de venta */
  marginPct: number;
}

/** Desglose del esquema vigente desde dic-2026 */
export interface DecGainBreakdown {
  totalAmount: number;
  mlFeeAmount: number;
  iibb: number;
  ivaNeto: number;
  importCostUSD: number;
  importCostPesoUSD: number;
  importCostValorUSD: number;
  importCostARS: number;
  weightKg: number;
  costARS: number;
  mlEnvio: number;
  dollarRate: number;
  gain: number;
  /** Margen sobre el precio de venta (bruto) */
  marginPct: number;
}

// ─── Cálculos ────────────────────────────────────────────────────────────────

/** Precio neto sin IVA (bruto ÷ 1.21) */
export function netOfIVA(totalAmount: number): number {
  return totalAmount / (1 + IVA_RATE);
}

/**
 * IIBB: 0,25% sobre el neto (esquema ago–nov 2026) o 2,04% del precio
 * (esquema dic-2026). Sin fecha se mantiene el cálculo anterior.
 */
export function calcIibb(totalAmount: number, dateCreatedMs?: number): number {
  if (dateCreatedMs != null && isDecModelEra(dateCreatedMs)) {
    return totalAmount * DEC_IIBB_RATE;
  }
  return netOfIVA(totalAmount) * IIBB_RATE;
}

/**
 * NETO ML: lo que liquida Mercado Libre por la orden.
 * total − comisión − envío − IIBB
 */
export function calcMlNeto(
  totalAmount: number,
  saleFee: number | null | undefined,
  mlFeePct: number | null | undefined,
  mlEnvio: number | null | undefined,
  dateCreatedMs?: number
): number {
  const fee = resolveMlFee(totalAmount, saleFee, mlFeePct);
  const envio = mlEnvio ?? 0;
  return totalAmount - fee - envio - calcIibb(totalAmount, dateCreatedMs);
}

function resolveMlFee(
  totalAmount: number,
  saleFee: number | null | undefined,
  mlFeePct: number | null | undefined
): number {
  if (saleFee != null) return saleFee;
  const pct = mlFeePct ?? DEFAULT_ML_FEE_PCT;
  return totalAmount * (pct / 100);
}

/** Ganancia neta de una orden descontando TODOS los componentes. */
export function calculateOrderGain(input: GainInput): GainBreakdown {
  const dollar = input.dollarRate && input.dollarRate > 0 ? input.dollarRate : DOLLAR_BLUE_DEFAULT;
  const totalAmount = input.totalAmount;
  const netSalePrice = netOfIVA(totalAmount);

  const mlFeeAmount = resolveMlFee(totalAmount, input.saleFee, input.mlFeePct);
  const percepcionIva = netSalePrice * PERCEPCION_IVA_RATE;
  const percepcionComision = mlFeeAmount * PERCEPCION_COMISION_RATE;
  const iibb = netSalePrice * IIBB_RATE;
  // Derechos de importación: 21% sobre el FOB (costo del producto), NO sobre
  // el neto de venta. Alineado con la fórmula de publicación (price.js) y con
  // la realidad aduanera: los derechos se calculan sobre el valor FOB/CIF.
  // costARS = FOB_USD × dólar, así que costARS × 21% = derechos en ARS.
  const derechosImport = input.costARS * DERECHOS_IMPORT_RATE;
  const mlEnvio = input.mlEnvio ?? DEFAULT_ML_ENVIO;
  const courierCostUSD = (input.weightKg ?? 0) * COURIER_USD_PER_KG;
  const courierCostARS = courierCostUSD * dollar;

  const gain =
    netSalePrice -
    mlFeeAmount -
    percepcionIva -
    percepcionComision -
    iibb -
    derechosImport -
    input.costARS -
    mlEnvio -
    courierCostARS;

  return {
    totalAmount,
    netSalePrice,
    ivaDebit: totalAmount - netSalePrice,
    mlFeeAmount,
    percepcionIva,
    percepcionComision,
    iibb,
    derechosImport,
    costARS: input.costARS,
    mlEnvio,
    courierCostUSD,
    courierCostARS,
    dollarRate: dollar,
    gain,
    marginPct: netSalePrice > 0 ? (gain / netSalePrice) * 100 : 0,
  };
}

// ─── Esquema dic-2026 (alineado con price.js del bot) ────────────────────────

/**
 * Ganancia de una orden con el esquema vigente desde el 1 de diciembre 2026:
 *   total − comisión ML (19% o sale_fee) − IIBB (2,04%) − IVA (9%)
 *         − importación (kg × 30 USD × dólar) − costo producto − envío ML
 */
export function calculateOrderGainDec(input: GainInput): DecGainBreakdown {
  const dollar = input.dollarRate && input.dollarRate > 0 ? input.dollarRate : DOLLAR_BLUE_DEFAULT;
  const totalAmount = input.totalAmount;

  const mlFeeAmount = resolveMlFee(totalAmount, input.saleFee, input.mlFeePct);
  const iibb = totalAmount * DEC_IIBB_RATE;
  const ivaNeto = totalAmount * DEC_IVA_NETO_RATE;

  const weightKg = input.weightKg ?? 0;
  // Importación = peso (22 USD/kg) + valor (14,4% del FOB), igual que el
  // modelo de publicación (lib/price.ts) y que price.js del bot.
  // costARS viene en pesos → el FOB en USD es costARS ÷ dólar.
  const dealerUSD = input.costARS / dollar;
  const importCostPesoUSD = weightKg * IMPORT_COST_PER_KG_USD;
  const importCostValorUSD = dealerUSD * IMPORT_COST_PCT_DEALER;
  const importCostUSD = importCostPesoUSD + importCostValorUSD;
  const importCostARS = importCostUSD * dollar;

  const mlEnvio = input.mlEnvio ?? DEFAULT_ML_ENVIO_DEC;

  const gain =
    totalAmount -
    mlFeeAmount -
    iibb -
    ivaNeto -
    importCostARS -
    input.costARS -
    mlEnvio;

  return {
    totalAmount,
    mlFeeAmount,
    iibb,
    ivaNeto,
    importCostUSD,
    importCostPesoUSD,
    importCostValorUSD,
    importCostARS,
    weightKg,
    costARS: input.costARS,
    mlEnvio,
    dollarRate: dollar,
    gain,
    marginPct: totalAmount > 0 ? (gain / totalAmount) * 100 : 0,
  };
}

// ─── Fórmula legacy (órdenes anteriores al 1 ago 2026) ───────────────────────

export interface LegacyGainInput {
  totalAmount: number;
  saleFee?: number | null;
  costARS: number;
  mlEnvio?: number | null;
}

/**
 * Fórmula simple pre-agosto 2026 (como se venía calculando manualmente):
 *   ganancia = total − comisión (sale_fee o 19%) − envío − IIBB 0.25% bruto − costo
 * Sin IVA, cuotas, percepciones, derechos ni courier.
 */
export function calculateOrderGainLegacy(input: LegacyGainInput): number {
  const saleFee = input.saleFee ?? input.totalAmount * 0.19;
  const envio = input.mlEnvio ?? 0;
  const iibb = input.totalAmount * 0.0025;
  return input.totalAmount - saleFee - envio - iibb - input.costARS;
}

/**
 * Atajo: elige la fórmula según la fecha de la orden.
 * La ganancia manual (stored) siempre tiene prioridad en los callers.
 */
export function gainForOrder(
  dateCreatedMs: number,
  input: GainInput
): number {
  if (isDecModelEra(dateCreatedMs)) {
    return calculateOrderGainDec(input).gain;
  }
  if (isIvaEra(dateCreatedMs)) {
    return calculateOrderGain(input).gain;
  }
  return calculateOrderGainLegacy({
    totalAmount: input.totalAmount,
    saleFee: input.saleFee,
    costARS: input.costARS,
    mlEnvio: input.mlEnvio,
  });
}
