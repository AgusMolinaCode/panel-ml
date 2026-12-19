# Pricing — Panel ML: fórmulas de ganancia y deducciones

> Documento de referencia de cómo el panel calcula ganancias, costos y deducciones.
> **Fuente única de verdad en el código:** `lib/pricing.ts` (ganancia) y
> `lib/price.ts` (precio de publicación).
>
> Última actualización: **2026-12-19** (envío ML a $10.000; esquema dic-2026).

---

## 1. Conceptos base

| Término | Definición |
|---|---|
| **Bruto (P)** | Lo que pagó el comprador (`total_amount` de la orden). Incluye IVA. |
| **Neto** | `P ÷ 1,21` (solo en el esquema ago–nov 2026). Base sobre la que se miden algunas deducciones. |
| **FOB / costo** | Costo del producto en USD (dealer). Se guarda ya convertido a ARS en `order_costs.cost`. |
| **Importación** | Costo real de traer la mercadería: `kg × 30 USD × dólar`. |
| **Ganancia neta** | Lo que queda de bolsillo por orden después de TODAS las deducciones. |
| **Margen %** | Esquema dic-2026: `ganancia ÷ precio de venta`. Esquema ago–nov: `ganancia ÷ neto`. |

---

## 2. Eras: corte por fecha

```ts
IVA_ERA_START_MS  = new Date(2026, 7, 1)    // 1 ago 2026 00:00 local
DEC_MODEL_START_MS = new Date(2026, 11, 1)  // 1 dic 2026 00:00 local

isIvaEra(ms)    = ms >= IVA_ERA_START_MS
isDecModelEra(ms) = ms >= DEC_MODEL_START_MS
```

| Era | Fórmula | Función |
|---|---|---|
| **≥ 1 dic 2026** | Esquema nuevo (importación por kg, IVA 9%, IIBB 2,04%, comisión 19%) | `calculateOrderGainDec()` |
| **ago–nov 2026** | Fórmula IVA anterior (÷1,21, percepciones, derechos 21%, courier 18/kg, IIBB 0,25%) | `calculateOrderGain()` |
| **< 1 ago 2026** | Simple, como se cargaba manual — **NO SE TOCA** | `calculateOrderGainLegacy()` |

El selector automático es `gainForOrder(dateCreatedMs, input)`.

**Prioridad en TODOS los consumidores** (tabla, grilla mensual, `getMonthlyGains`):
1. Si hay `gain` manual guardada en `order_costs.gain` → se usa esa, siempre.
2. Si no → se calcula con la fórmula según la era.

---

## 3. Esquema vigente desde dic-2026 — `calculateOrderGainDec()`

```
ganancia = P
           − comisión ML           (sale_fee API, o ml_fee_pct guardado; fallback 19%)
           − IIBB 2,04%            (sobre P)
           − IVA 9%                (sobre P)
           − importación           (kg × 22 USD + dealer × 14,4%, en pesos)
           − costo producto        (FOB USD × dollar_rate, ya guardado en ARS)
           − envío ML              ($10.000 por defecto)
```

Sin derechos 21%, sin percepciones, sin courier 18 USD/kg y sin `÷ 1,21`.

### Constantes (`lib/pricing.ts`)

| Constante | Valor | Nota |
|---|---|---|
| `IMPORT_COST_PER_KG_USD` | 22 USD/kg | 5 facturas FORCOM: flete 10 + handling 5 + almacenaje ~2,5 + fijos ~4,5 (observado 19,20–25,51) |
| `IMPORT_COST_PCT_DEALER` | 14,4% | 4,4% real (tasa 3,3% + seguro 1,1%) + 10% de amortización de derechos (≈50% de un arancel del 20%, que a veces se cobra) |
| `DEC_IIBB_RATE` | 2,04% | Resumen de facturación ML dic-2026 |
| `DEC_IVA_NETO_RATE` | 9% | Fijo por decisión del dueño |
| `DEFAULT_ML_ENVIO_DEC` | **$10.000** | Envío ML a cargo del vendedor (decisión 2026-12-19) |
| `DEFAULT_ML_FEE_PCT` | 19% | Fallback de comisión cuando la API no trae `sale_fee` |
| `DOLLAR_BLUE_DEFAULT` | $1.650 ARS/USD | Fallback de cotización |

Constantes del esquema ago–nov 2026 (histórico, no se tocan):
`IVA_RATE 0.21`, `PERCEPCION_IVA_RATE 0.01`, `PERCEPCION_COMISION_RATE 0.03`,
`IIBB_RATE 0.0025`, `DERECHOS_IMPORT_RATE 0.21`, `COURIER_USD_PER_KG 18`,
`DEFAULT_ML_ENVIO $8.000`.

### Por qué el IVA es un 9% fijo

El IVA de verdad es **débito de la venta (21/121) menos crédito de importación
(21% del CIF)**. El crédito depende de cada carga y a veces los repuestos no
pagan IVA, así que no va en la fórmula. Medido sobre productos del catálogo da
6,7% (estator Kawasaki) · 8,7% (estator TTR250) · 9,4% (caliper Wolverine) →
se fijó **9%** como aproximación simple y estable.

---

## 4. Fórmula ago–nov 2026 — `calculateOrderGain()` (histórico, no se toca)

```
neto     = P ÷ 1.21
ganancia = neto
           − comisión ML           (sale_fee API o % fallback)
           − percepción IVA 1%     (sobre neto)
           − percepción s/comisión 3%
           − IIBB 0.25%            (sobre neto)
           − derechos import 21%   (sobre FOB)
           − costo producto
           − envío ML
           − courier (kg × 18 USD × dólar)
```

---

## 5. Fórmula legacy (pre-agosto) — NO MODIFICAR

```
gain = total − saleFee(o 19% del bruto) − envío − IIBB(0.25% del BRUTO) − costo
```

Sin IVA, cuotas, percepciones, derechos ni courier.

---

## 6. Cotización del dólar — `dollar_rate` persistido

**Problema resuelto (2026-08-05):** el modal calculaba con el dólar cargado pero
no lo persistía; la tabla recalculaba con el fallback 1.650 → diferencias.

**Solución:** columna `order_costs.dollar_rate REAL` (migración automática
`ALTER TABLE` en `lib/db/index.ts`).

| Flujo | Comportamiento |
|---|---|
| Modal abre orden sin costo | Dólar = blue API (`dolarapi.com/v1/dolares/cripto`), fallback 1.650 |
| Modal abre orden guardada | Dólar = `dollar_rate` guardado (reabre con los mismos números) |
| Modal guarda | Persiste `dollar_rate` junto al resto |
| Tabla / grilla / `getMonthlyGains` | Recalculan con `dollarRate: cost.dollar_rate`; `NULL` → fallback 1.650 |

---

## 7. NETO ML — `calcMlNeto()`

Lo que liquida Mercado Libre (columna "NETO ML" de la tabla):

```
NETO ML = total − comisión − envío ML − IIBB
```

El IIBB depende de la era: 2,04% del bruto desde dic-2026; 0,25% del neto en
ago–nov 2026. `calcMlNeto` y `calcIibb` reciben `dateCreatedMs` para el corte.

---

## 8. Modos de carga en el modal (`order-detail-modal.tsx`)

| Modo | Qué se ingresa | Qué se guarda |
|---|---|---|
| Normal (null) | FOB USD, fee %, envío, peso, dólar | `cost`(ARS), `gain = null` → tabla recalcula |
| Costo manual (`manual`) | Costo en USD directo | `manual_cost_input`, `gain = null` |
| Ganancia manual (`manualGain`) | Ganancia final en ARS | `gain = valor` → **prioriza siempre** |

Al guardar también se persisten: `ml_fee_pct`, `ml_envio`, `weight_kg`, `iibb`
(`calcIibb(total, date)`), `ml_neto` (`calcMlNeto(..., date)`), `dollar_rate`.

El modal muestra un desglose distinto según la era:
- **dic-2026**: precio de venta → comisión 19% → IIBB 2,04% → IVA 9% →
  importación (30 USD/kg) → costo → envío → ganancia / margen (badge
  "Esquema dic-2026").
- **ago–nov 2026**: precio neto (÷1,21) → IVA débito → percepciones → IIBB
  0,25% → derechos 21% s/FOB → costo → envío → courier.

---

## 9. Ejemplo verificado — orden #2000020218126278 (14-dic-2026)

P = $121.690 · FOB USD 11 (costo $19.340,09) · 0,1 kg · dólar 1.758,19 · fee 19% · envío $10.000

| Línea | Cálculo | Valor |
|---|---|---|
| Comisión ML | 121.690 × 0,19 | −$23.121,10 |
| IIBB 2,04% | 121.690 × 0,0204 | −$2.482,48 |
| IVA 9% | 121.690 × 0,09 | −$10.952,10 |
| Importación | 0,1 kg × 30 × 1.758,19 | −$5.274,57 |
| Costo producto | 11 × 1.758,19 | −$19.340,09 |
| Envío ML | fijo | −$10.000,00 |
| **Ganancia neta** | | **$50.519,66** |
| **Margen** | 50.519,66 ÷ 121.690 | **41,5%** |

> Con el modelo ago–nov la misma orden daba $40.932,14 (subestimaba: descontaba
> el IVA débito completo, percepciones, derechos 21% y courier 18/kg).

---

## 10. Consumidores de las fórmulas (mantener sincronizados)

| Archivo | Uso |
|---|---|
| `lib/pricing.ts` | **Fuente única de verdad** de la ganancia — no duplicar lógica fuera de acá |
| `lib/price.ts` | Precio de publicación (lado inverso, alineado con `price.js` del bot) |
| `components/order-detail-modal.tsx` | Breakdown en vivo + guardado de costos |
| `components/orders-table.tsx` | Columna Ganancia y NETO ML |
| `components/monthly-gains-grid.tsx` | Ganancias agregadas por mes (cliente) |
| `lib/db/queries.ts` → `getMonthlyGains()` | Ganancias por mes (servidor) |
| `components/price-calculator.tsx` | Calculadora de precio de publicación |
| `app/api/orders/[id]/cost/route.ts` | GET/POST/DELETE de costos por orden |
| `scripts/update-dec-2026-envio.ts` | Migración de envío ML a $10.000 en diciembre 2026 |

---

## 11. Relación con la fórmula de publicación (`lib/price.ts`)

Publicar y medir deben modelar la MISMA realidad. Desde dic-2026:

| Concepto | Publicación (`lib/price.ts`) | Medición dic-2026 (`lib/pricing.ts`) |
|---|---|---|
| Importación | kg × 22 + dealer × 14,4% | kg × 22 + dealer × 14,4% (en pesos) |
| Comisión ML | 19% del precio | sale_fee real o 19% fallback |
| IIBB | 2,04% del precio | 2,04% del bruto |
| IVA | 9% del precio (fijo) | 9% del bruto (fijo) |
| Envío ML | $10.000 (suma antes de dividir) | $10.000 (resta del neto) |
| Margen | 19,98% sobre el costo | se mide, no se impone |
| Redondeo | múltiplo de 100 + 990 | — |

### Fórmula de publicación

```
costo_total_usd     = dealer + kg × 22 + dealer × 0.144
costo_con_ganancia  = costo_total_usd × (1 + 0.17 × 1.175)

retained            = 1 − 0.19 − 0.0204 − 0.09 = 0.6996

precio_base_ars     = (costo_con_ganancia × dólar + 10.000) / retained
precio_final_ars    = ceil(precio_base_ars / 100) × 100 + 990
```

> El envío NO va dentro de `retained`: se suma antes de dividir, así el precio
> final cubre el envío y el margen queda intacto.
