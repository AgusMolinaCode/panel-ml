"use client";

import * as React from "react";
import { Calculator, Loader2, Save, Trash2, TrendingUp, TrendingDown, Copy, Check } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog";
import { Badge, statusToTone } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { Table, THead, TBody, TR, TH, TD } from "./ui/table";
import { formatMoney, formatDateTime, translateStatus, skuForClipboard } from "@/lib/format";
import type { Order, OrderItem, OrderPayment, OrderShipping, OrderCost } from "@/lib/db/types";
import {
  COURIER37_IMPORT_COST_PER_KG_USD,
  COURIER_USD_PER_KG,
  DEFAULT_ML_ENVIO,
  DEFAULT_ML_ENVIO_DEC,
  DEFAULT_ML_FEE_PCT,
  DOLLAR_BLUE_DEFAULT,
  IMPORT_COST_PCT_DEALER,
  IMPORT_COST_PER_KG_USD,
  calcIibb,
  calcMlNeto,
  calculateOrderGain,
  calculateOrderGainCourier37,
  calculateOrderGainDec,
  isCourier37Era,
  isDecModelEra,
} from "@/lib/pricing";
import { cn } from "@/lib/utils";

interface Props {
  order: Order | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function OrderDetailModal({ order, open, onOpenChange }: Props) {
  const [costData, setCostData] = React.useState<OrderCost | null>(null);
  const [loadingCost, setLoadingCost] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [costInput, setCostInput] = React.useState("0");
  const [feeInput, setFeeInput] = React.useState(String(DEFAULT_ML_FEE_PCT));
  
  const [mlEnvioInput, setMlEnvioInput] = React.useState(String(DEFAULT_ML_ENVIO));
  const [weightKgInput, setWeightKgInput] = React.useState("0.1");
  // Peso (kg) que viene de la venta (shipment o item de ML): precarga el input
  // cuando la orden todavía no tiene costo guardado.
  const [saleWeightKg, setSaleWeightKg] = React.useState<number | null>(null);
  const [dollarOfficialInput, setDollarOfficialInput] = React.useState(String(DOLLAR_BLUE_DEFAULT));
  const [gainInput, setGainInput] = React.useState("");
  const [manualCostInput, setManualCostInput] = React.useState("");
  const [costError, setCostError] = React.useState<string | null>(null);
  const [copiedSku, setCopiedSku] = React.useState(false);
  const [costMode, setCostMode] = React.useState<"product" | "manual" | "manualGain" | null>(null);

  // Cotización dólar cacheada (casa "cripto" de dolarapi → dólar cripto venta,
  // ~1644 hoy; antes se usaba blue venta + 50 ≈ 1615). Se pide una sola vez por
  // sesión del modal y se usa tanto para el input como para convertir el costo
  // guardado → sin race condition. dolarapi devuelve un ARRAY de casas.
  const dollarPromiseRef = React.useRef<Promise<number> | null>(null);
  function fetchDollarRate(): Promise<number> {
    if (!dollarPromiseRef.current) {
      dollarPromiseRef.current = fetch("https://dolarapi.com/v1/dolares")
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error("dollar api"))))
        .then((data: Array<{ casa?: string; venta?: number }>) => {
          const cripto = Array.isArray(data) ? data.find((d) => d.casa === "cripto") : undefined;
          const rate = cripto?.venta;
          if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
            throw new Error("cripto no disponible");
          }
          return rate;
        })
        .catch(() => DOLLAR_BLUE_DEFAULT);
    }
    return dollarPromiseRef.current;
  }

  React.useEffect(() => {
    let cancelled = false;
    void fetchDollarRate().then((rate) => {
      if (!cancelled) setDollarOfficialInput(String(rate));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  React.useEffect(() => {
    if (!order || !open) {
      setCostData(null);
      setGainInput("");
      setManualCostInput("");
      setCostInput("0");
      setCostMode(null);
      setSaleWeightKg(null);
      return;
    }
    let cancelled = false;
    const modernEra = isDecModelEra(order.date_created) || isCourier37Era(order.date_created);
    setLoadingCost(true);
    setCostError(null);
    (async () => {
      try {
        // Esperamos la cotización ANTES de convertir el costo ARS → USD.
        // Si hay un dólar guardado para esta orden, tiene prioridad: así el
        // breakdown reabre con exactamente los mismos números con que se guardó.
        const liveDollar = await fetchDollarRate();
        const res = await fetch(`/api/orders/${order.id}/cost`);
        const data = (await res.json()) as {
          cost: OrderCost | null;
          saleWeightKg?: number | null;
        };
        if (cancelled) return;
        const dollar = data.cost?.dollar_rate != null && data.cost.dollar_rate > 0
          ? data.cost.dollar_rate
          : liveDollar;
        setCostData(data.cost);
        setSaleWeightKg(data.saleWeightKg ?? null);
        setDollarOfficialInput(String(dollar));
        setCostInput(data.cost ? String(data.cost.cost / dollar) : "0");
        setFeeInput(data.cost ? String(data.cost.ml_fee_pct) : String(DEFAULT_ML_FEE_PCT));
        setGainInput("");
        setMlEnvioInput(
          data.cost?.ml_envio != null
            ? String(data.cost.ml_envio)
            : String(modernEra ? DEFAULT_ML_ENVIO_DEC : DEFAULT_ML_ENVIO)
        );
        // Peso guardado > peso de la venta (precargado) > 0.1 por defecto.
        setWeightKgInput(
          data.cost?.weight_kg != null
            ? String(data.cost.weight_kg)
            : data.saleWeightKg != null
            ? String(data.saleWeightKg)
            : "0.1"
        );
        setManualCostInput(data.cost?.manual_cost_input ?? "");
        if ((data.cost?.manual_cost_input ?? "") !== "") {
          setCostMode("manual");
        } else if (data.cost?.gain != null) {
          setCostMode("manualGain");
          setGainInput(String(data.cost.gain));
        } else {
          setCostMode(null);
        }
      } catch (err) {
        if (!cancelled) {
          setCostError(err instanceof Error ? err.message : "Error");
        }
      } finally {
        if (!cancelled) setLoadingCost(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [order, open]);

  if (!order) return null;

  const totalItems = order.items.reduce((sum, i) => sum + i.quantity, 0);
  const createdAt = formatDateTime(order.date_created);
  const closedAt = order.date_closed ? formatDateTime(order.date_closed) : "—";
  const dispatchMs =
    order.date_closed != null ? order.date_closed - order.date_created : null;
  const dispatchLabel =
    dispatchMs != null
      ? dispatchMs < 60_000
        ? `${Math.round(dispatchMs / 1000)}s`
        : dispatchMs < 3_600_000
        ? `${Math.round(dispatchMs / 60_000)} min`
        : dispatchMs < 86_400_000
        ? `${(dispatchMs / 3_600_000).toFixed(1)} h`
        : `${(dispatchMs / 86_400_000).toFixed(1)} días`
      : "—";

  const costRaw = parseFloat(costInput) || 0;
  const feePct = parseFloat(feeInput) || 0;
  const mlEnvio = parseFloat(mlEnvioInput) || 0;
  const weightKg = parseFloat(weightKgInput) || 0;
  const dollarOfficial = parseFloat(dollarOfficialInput) || DOLLAR_BLUE_DEFAULT;

  const saleFeeFromApi = order.sale_fee ?? null;
  const totalAmount = order.total_amount;
  const decEra = isDecModelEra(order.date_created);
  const courierEra = isCourier37Era(order.date_created);

  // Costos en ARS
  const productCostARS = costRaw * dollarOfficial;
  const manualCostRaw = parseFloat(manualCostInput) || 0;
  const manualCostARS = manualCostRaw * dollarOfficial;
  const activeCostARS = costMode === "manual" ? manualCostARS : productCostARS;

  const gainInputs = {
    totalAmount,
    saleFee: saleFeeFromApi,
    mlFeePct: feePct,
    costARS: activeCostARS,
    mlEnvio,
    weightKg,
    dollarRate: dollarOfficial,
  };

  // Desde ene-2027: courier 37 USD/kg (IVA 10,5%, sin componente por valor).
  // Dic-2026: forcom22 (IVA 9%, kg × 22 + dealer × 14,4%).
  // Ago–nov 2026: modelo IVA anterior (sin cambios).
  const courierBreakdown = courierEra ? calculateOrderGainCourier37(gainInputs) : null;
  const decBreakdown = decEra ? calculateOrderGainDec(gainInputs) : null;
  const modernBreakdown = courierBreakdown ?? decBreakdown;
  const legacyBreakdown =
    !decEra && !courierEra ? calculateOrderGain(gainInputs) : null;

  const gain =
    costMode === "manualGain"
      ? parseFloat(gainInput) || 0
      : modernBreakdown
      ? modernBreakdown.gain
      : legacyBreakdown!.gain;

  // Margen: esquemas modernos sobre el precio de venta; anterior sobre el neto (÷ 1.21)
  const marginBase = modernBreakdown ? totalAmount : legacyBreakdown?.netSalePrice ?? 0;
  const marginPct = marginBase > 0 ? (gain / marginBase) * 100 : 0;

  const importCostHint = courierEra
    ? `Ingresá el valor dealer/FOB en USD. La importación (${COURIER37_IMPORT_COST_PER_KG_USD} USD/kg) se suma aparte en el cálculo.`
    : decEra
    ? `Ingresá el valor dealer/FOB en USD. La importación (${IMPORT_COST_PER_KG_USD} USD/kg) se suma aparte en el cálculo.`
    : "Ingresá el valor FOB en USD sin IVA (el IVA de importación computa como Crédito Fiscal y no incrementa el costo).";
  const weightHint = courierEra
    ? `Importación: ${COURIER37_IMPORT_COST_PER_KG_USD} USD/kg × ${formatMoney(dollarOfficial, "ARS")}/USD = ${formatMoney(COURIER37_IMPORT_COST_PER_KG_USD * dollarOfficial, "ARS")}/kg (sin componente por valor)`
    : decEra
    ? `Importación: ${IMPORT_COST_PER_KG_USD} USD/kg × ${formatMoney(dollarOfficial, "ARS")}/USD = ${formatMoney(IMPORT_COST_PER_KG_USD * dollarOfficial, "ARS")}/kg (más ${(IMPORT_COST_PCT_DEALER * 100).toFixed(1)}% del valor del repuesto)`
    : `${COURIER_USD_PER_KG} USD/kg × ${formatMoney(dollarOfficial, "ARS")}/USD = ${formatMoney(COURIER_USD_PER_KG * dollarOfficial, "ARS")}/kg`;

  async function handleSave(): Promise<void> {
    if (!order) return;
    setSaving(true);
    setCostError(null);
    try {
      const mlNeto = calcMlNeto(totalAmount, saleFeeFromApi, feePct, mlEnvio, order.date_created);
      const gainToSave = (() => {
        if (costMode === "manualGain") return parseFloat(gainInput) || 0;
        // Guardamos la MISMA ganancia que muestra el cálculo en vivo (todos los descuentos)
        if (costMode === "manual") return manualCostRaw > 0 ? gain : null;
        return undefined;
      })();

      const body: Record<string, unknown> = {
        cost: costMode === "manual" ? manualCostARS : productCostARS,
        ml_fee_pct: feePct,
        ml_envio: mlEnvio,
        weight_kg: weightKg > 0 ? weightKg : null,
        iibb: calcIibb(totalAmount, order.date_created),
        ml_neto: mlNeto,
        dollar_rate: dollarOfficial,
      };
      if (costMode === null) {
        body.gain = null;
        body.manual_cost_input = null;
        body.manual_cost_currency = null;
      } else if (costMode === "manualGain") {
        body.gain = gainToSave;
        body.manual_cost_input = null;
        body.manual_cost_currency = "USD";
      } else if (costMode === "manual") {
        body.gain = null;
        body.manual_cost_input = manualCostInput || null;
        body.manual_cost_currency = "USD";
      }

      const res = await fetch(`/api/orders/${order.id}/cost`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { success?: boolean; cost?: OrderCost; error?: string };
      if (!res.ok || !data.success) {
        setCostError(data.error ?? `Error ${res.status}`);
        return;
      }
      const saved = data.cost ?? null;
      setCostData(saved);
      setCostInput(saved ? String(saved.cost / dollarOfficial) : "0");
      setFeeInput(saved ? String(saved.ml_fee_pct) : String(DEFAULT_ML_FEE_PCT));
      setGainInput(saved?.gain != null ? String(saved.gain) : "");
      setMlEnvioInput(saved?.ml_envio != null ? String(saved.ml_envio) : "");
      setWeightKgInput(saved?.weight_kg != null ? String(saved.weight_kg) : "");
      setManualCostInput(saved?.manual_cost_input ?? "");
      if (saved?.gain != null) {
        setCostMode("manualGain");
      } else if ((saved?.manual_cost_input ?? "") !== "") {
        setCostMode("manual");
      } else {
        setCostMode(null);
      }
      window.dispatchEvent(new CustomEvent("panel-ml:gains-changed", { detail: saved }));
      onOpenChange(false);
    } catch (err) {
      setCostError(err instanceof Error ? err.message : "Error");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (!order) return;
    if (!confirm("¿Borrar el costo y notas de esta orden?")) return;
    setSaving(true);
    try {
      await fetch(`/api/orders/${order.id}/cost`, { method: "DELETE" });
      setCostData(null);
      setCostInput("0");
      setFeeInput(String(DEFAULT_ML_FEE_PCT));
      setMlEnvioInput(
        String(
          isDecModelEra(order.date_created) || isCourier37Era(order.date_created)
            ? DEFAULT_ML_ENVIO_DEC
            : DEFAULT_ML_ENVIO
        )
      );
      setWeightKgInput(saleWeightKg != null ? String(saleWeightKg) : "0.1");
      setGainInput("");
      setManualCostInput("");
      setCostMode(null);
      window.dispatchEvent(new CustomEvent("panel-ml:gains-changed", { detail: order.id }));
    } catch (err) {
      setCostError(err instanceof Error ? err.message : "Error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 flex-wrap">
            <span>Orden #{order.id}</span>
            <Badge tone={statusToTone(order.status)} dot>
              {translateStatus(order.status)}
            </Badge>
            {order.items[0]?.seller_sku && (
              <span className="flex items-center gap-1">
                <span className="font-mono text-xs text-muted-foreground">
                  SKU: {order.items.map((i) => i.seller_sku).filter(Boolean).join(", ")}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    // Se copia sin prefijos RM-/EB-/NI-
                    const skus = (order.items.map((i) => i.seller_sku).filter(Boolean) as string[]).map(skuForClipboard).join(", ");
                    void navigator.clipboard.writeText(skus).then(() => {
                      setCopiedSku(true);
                      setTimeout(() => setCopiedSku(false), 1500);
                    });
                  }}
                  className="text-muted-foreground/40 hover:text-muted-foreground transition-colors"
                  title="Copiar SKU"
                >
                  {copiedSku ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
                </button>
              </span>
            )}
            {order.claim_status === "opened" && (
              <Badge tone="danger">Reclamo abierto</Badge>
            )}
            {order.claim_status === "closed" && (
              <Badge tone="warning">Reclamo cerrado</Badge>
            )}
            {order.status_detail && (
              <span className="text-xs font-normal text-muted-foreground">
                · {order.status_detail}
              </span>
            )}
          </DialogTitle>
          <DialogDescription>
            Creada el {createdAt}
            {order.date_closed != null && ` · Cerrada el ${closedAt}`}
            {" · "}Despacho: {dispatchLabel}
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Summary label="Total" value={formatMoney(order.total_amount, order.currency_id)} />
          <Summary label="Items" value={`${totalItems} (${order.items.length} SKUs)`} />
          <Summary label="Comprador" value={order.buyer_nickname ?? `#${order.buyer_id}`} />
        </div>

        <div className="rounded-xl border border-border bg-card-elevated overflow-hidden">
          <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Calculator className="h-3.5 w-3.5" />
              </div>
              <h4 className="text-sm font-semibold">Tu costo y ganancia</h4>
            </div>
            {costData && (
              <span className="text-xs text-muted-foreground">
                Guardado: {formatDateTime(costData.updated_at)}
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">Costo FOB del producto (USD neto)</label>
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center rounded-md border border-border bg-muted px-3 py-1.5 text-sm font-medium text-muted-foreground">USD</span>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={costInput}
                    onFocus={() => {
                      // El 0 de default se va solo al empezar a tipear
                      if (costInput === "0") setCostInput("");
                    }}
                    onChange={(e) => {
                      if (e.target.value === "" || e.target.value === "0") {
                        setCostMode(null);
                        setCostInput(e.target.value);
                        setManualCostInput("");
                        setGainInput("");
                      } else {
                        setCostMode(null);
                        setCostInput(e.target.value);
                        setManualCostInput("");
                        setGainInput("");
                      }
                    }}
                    disabled={costMode !== null && costMode !== "product"}
                    placeholder="0"
                    className="flex h-9 w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                  />
                </div>
                <p className="text-[10px] text-muted-foreground">
                  {importCostHint}
                </p>
              </div>
              <NumberField
                label="Costo de Envío ML (ARS)"
                value={mlEnvioInput}
                onChange={setMlEnvioInput}
                placeholder="0"
                suffix="ARS"
              />
              <NumberField
                label="Peso del producto (Kg)"
                value={weightKgInput}
                onChange={setWeightKgInput}
                placeholder="0"
                suffix="kg"
                hint={
                  costData?.weight_kg == null && saleWeightKg != null
                    ? `Precargado de la venta · ${weightHint}`
                    : weightHint
                }
              />
              <NumberField
                label="Precio del Dólar (ARS)"
                value={dollarOfficialInput}
                onChange={setDollarOfficialInput}
                placeholder={String(DOLLAR_BLUE_DEFAULT)}
                suffix="ARS/USD"
              />
              <NumberField
                label="Comisión ML"
                value={feeInput}
                onChange={setFeeInput}
                placeholder={String(DEFAULT_ML_FEE_PCT)}
                suffix="%"
                hint={
                  saleFeeFromApi != null
                    ? `Sale fee API: ${formatMoney(saleFeeFromApi, order.currency_id)} (usado)`
                    : undefined
                }
              />

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">
                  Costo FOB del producto (USD neto)
                </label>
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center rounded-md border border-border bg-muted px-3 py-1.5 text-sm font-medium text-muted-foreground">USD</span>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={manualCostInput}
                    onChange={(e) => {
                      if (e.target.value === "") {
                        setCostMode(null);
                        setManualCostInput("");
                        setCostInput("0");
                        setGainInput("");
                      } else {
                        setCostMode("manual");
                        setManualCostInput(e.target.value);
                        setCostInput("0");
                        setGainInput("");
                      }
                    }}
                    disabled={costMode !== null && costMode !== "manual"}
                    placeholder="NETO ML - este valor = Ganancia"
                    className="flex h-9 w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                  />
                </div>
                <p className="text-[10px] text-muted-foreground">
                  {importCostHint}
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">
                  Ganancia manual (opcional)
                </label>
                <input
                  type="number"
                  step="any"
                  value={gainInput}
                  onChange={(e) => {
                    if (e.target.value === "") {
                      setCostMode(null);
                      setGainInput("");
                      setCostInput("0");
                      setManualCostInput("");
                    } else {
                      setCostMode("manualGain");
                      setGainInput(e.target.value);
                      setCostInput("0");
                      setManualCostInput("");
                    }
                  }}
                  disabled={costMode !== null && costMode !== "manualGain"}
                  placeholder={costMode !== null ? "Ganancia fija" : "Ganancia que quieras"}
                  className="flex h-9 w-full rounded-md border border-border bg-background px-3 py-1.5 pr-12 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                />
                <p className="text-[10px] text-muted-foreground">
                  {costMode !== "manualGain" ? "Completá uno de los campos de arriba" : "Se usa este valor como ganancia fija"}
                </p>
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <Button onClick={handleSave} loading={saving} size="sm">
                  <Save className="h-3.5 w-3.5" />
                  Guardar
                </Button>
                {costData && (
                  <Button onClick={handleDelete} loading={saving} size="sm" variant="ghost">
                    <Trash2 className="h-3.5 w-3.5" />
                    Borrar
                  </Button>
                )}
              </div>

              {costError && (
                <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                  {costError}
                </div>
              )}
              {loadingCost && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" /> Cargando costo guardado…
                </div>
              )}
            </div>

            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
              <div className="flex items-center justify-between">
                <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  Cálculo en vivo
                </div>
                {(decEra || courierEra) && (
                  <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                    {courierEra ? "Esquema ene-2027 · courier 37" : "Esquema dic-2026"}
                  </span>
                )}
              </div>

              {modernBreakdown ? (
                <BreakdownDec
                  era={courierEra ? "courier37" : "forcom22"}
                  totalAmount={totalAmount}
                  mlFeeAmount={modernBreakdown.mlFeeAmount}
                  iibb={modernBreakdown.iibb}
                  ivaNeto={modernBreakdown.ivaNeto}
                  importCostUSD={modernBreakdown.importCostUSD}
                  importCostPesoUSD={modernBreakdown.importCostPesoUSD}
                  importCostValorUSD={modernBreakdown.importCostValorUSD}
                  importCostARS={modernBreakdown.importCostARS}
                  costNet={activeCostARS}
                  mlEnvio={modernBreakdown.mlEnvio}
                  weightKg={weightKg}
                  dollarRate={dollarOfficial}
                  gain={gain}
                  marginPct={marginPct}
                  currency={order.currency_id}
                  saleFeeFromApi={saleFeeFromApi}
                />
              ) : legacyBreakdown ? (
                <Breakdown
                  totalAmount={totalAmount}
                  netSalePrice={legacyBreakdown.netSalePrice}
                  ivaDebit={totalAmount - legacyBreakdown.netSalePrice}
                  costNet={activeCostARS}
                  mlFeeAmount={legacyBreakdown.mlFeeAmount}
                  percepcion1={legacyBreakdown.percepcionIva}
                  percepcion3={legacyBreakdown.percepcionComision}
                  iibb={legacyBreakdown.iibb}
                  importRights18={legacyBreakdown.derechosImport}
                  mlEnvio={legacyBreakdown.mlEnvio}
                  courierCostUSD={legacyBreakdown.courierCostUSD}
                  courierCostARS={legacyBreakdown.courierCostARS}
                  weightKg={weightKg}
                  gain={gain}
                  marginPct={marginPct}
                  currency={order.currency_id}
                  saleFeeFromApi={saleFeeFromApi}
                />
              ) : null}
            </div>
          </div>
        </div>

          <div className="space-y-2">
          <h4 className="text-sm font-semibold">Items</h4>
          <Table>
            <THead>
              <TR>
                <TH>SKU</TH>
                <TH>Título</TH>
                <TH className="text-right">Cant.</TH>
                <TH className="text-right">Unitario</TH>
                <TH className="text-right">Subtotal</TH>
              </TR>
            </THead>
            <TBody>
              {order.items.map((item, i) => (
                <ItemRow key={i} item={item} currency={order.currency_id} />
              ))}
            </TBody>
          </Table>
        </div>

        {order.payments.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-sm font-semibold">Pagos</h4>
            <div className="space-y-1.5 text-sm">
              {order.payments.map((p, i) => (
                <PaymentRow key={i} payment={p} currency={order.currency_id} />
              ))}
            </div>
          </div>
        )}

        <ShippingSection shipping={order.shipping} />
      </DialogContent>
    </Dialog>
  );
}

function Breakdown({
  totalAmount,
  netSalePrice,
  ivaDebit,
  costNet,
  mlFeeAmount,
  percepcion1,
  percepcion3,
  iibb,
  importRights18,
  mlEnvio,
  courierCostUSD,
  courierCostARS,
  weightKg,
  gain,
  marginPct,
  currency,
  saleFeeFromApi,
}: {
  totalAmount: number;
  netSalePrice: number;
  ivaDebit: number;
  costNet: number;
  mlFeeAmount: number;
  percepcion1: number;
  percepcion3: number;
  iibb: number;
  importRights18: number;
  mlEnvio: number;
  courierCostUSD: number;
  courierCostARS: number;
  weightKg: number;
  gain: number;
  marginPct: number;
  currency: string;
  saleFeeFromApi: number | null;
}) {
  return (
    <>
      <Row label="Precio de venta" value={formatMoney(totalAmount, currency)} />
      <Row label="Precio neto (÷ 1.21)" value={formatMoney(netSalePrice, currency)} muted />
      <Row label="IVA Débito (21%)" value={formatMoney(ivaDebit, currency)} muted hint="Lo cobraste al buyer — pasa a AFIP" />
      <div className="my-1.5 border-t border-border/60" />
      {saleFeeFromApi != null ? (
        <Row label="Comisión ML" value={`− ${formatMoney(mlFeeAmount, currency)}`} muted hint="sale_fee API" />
      ) : (
        <Row label="Comisión ML" value={`− ${formatMoney(mlFeeAmount, currency)}`} muted />
      )}
      <Row label="Percepción IVA (1%)" value={`− ${formatMoney(percepcion1, currency)}`} muted />
      <Row label="Percepción s/comisión (3%)" value={`− ${formatMoney(percepcion3, currency)}`} muted />
      <Row label="IIBB (0.25%)" value={`− ${formatMoney(iibb, currency)}`} muted />
      <Row label="Derechos de Importación (21% s/FOB)" value={`− ${formatMoney(importRights18, currency)}`} muted />
      <Row label="Costo producto" value={`− ${formatMoney(costNet, currency)}`} muted />
      <Row label="Envío ML" value={`− ${formatMoney(mlEnvio, currency)}`} muted />
      <Row
        label="Costo Courier (ARS)"
        value={`− ${formatMoney(courierCostARS, currency)}`}
        muted
        hint={`(${weightKg.toFixed(2)} kg × ${courierCostUSD.toFixed(2)} USD)`}
      />
      <div className="my-2 border-t border-border/60" />
      <Row
        label="Ganancia neta"
        value={formatMoney(gain, currency)}
        strong
        tone={gain >= 0 ? "success" : "danger"}
        icon={gain >= 0 ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
      />
      <Row
        label="Margen %"
        value={`${marginPct.toFixed(1)}%`}
        tone={marginPct >= 30 ? "success" : marginPct >= 10 ? "warning" : "danger"}
        small
      />
    </>
  );
}

function BreakdownDec({
  era,
  totalAmount,
  mlFeeAmount,
  iibb,
  ivaNeto,
  importCostUSD,
  importCostPesoUSD,
  importCostValorUSD,
  importCostARS,
  costNet,
  mlEnvio,
  weightKg,
  dollarRate,
  gain,
  marginPct,
  currency,
  saleFeeFromApi,
}: {
  era: "forcom22" | "courier37";
  totalAmount: number;
  mlFeeAmount: number;
  iibb: number;
  ivaNeto: number;
  importCostUSD: number;
  importCostPesoUSD: number;
  importCostValorUSD: number;
  importCostARS: number;
  costNet: number;
  mlEnvio: number;
  weightKg: number;
  dollarRate: number;
  gain: number;
  marginPct: number;
  currency: string;
  saleFeeFromApi: number | null;
}) {
  const isCourier = era === "courier37";
  return (
    <>
      <Row label="Precio de venta" value={formatMoney(totalAmount, currency)} />
      <div className="my-1.5 border-t border-border/60" />
      {saleFeeFromApi != null ? (
        <Row label="Comisión ML" value={`− ${formatMoney(mlFeeAmount, currency)}`} muted hint="sale_fee API" />
      ) : (
        <Row label="Comisión ML (19%)" value={`− ${formatMoney(mlFeeAmount, currency)}`} muted />
      )}
      <Row label="IIBB (2,04%)" value={`− ${formatMoney(iibb, currency)}`} muted />
      <Row
        label={isCourier ? "IVA (10,5%)" : "IVA (9%)"}
        value={`− ${formatMoney(ivaNeto, currency)}`}
        muted
        hint={
          isCourier
            ? "Débito 21/121 × 50% (beneficio provincial), sin crédito de importación"
            : "IVA neto fijo (débito − crédito estimado)"
        }
      />
      <Row
        label={
          isCourier
            ? `Importación (${COURIER37_IMPORT_COST_PER_KG_USD} USD/kg)`
            : `Importación (${IMPORT_COST_PER_KG_USD} USD/kg + ${(IMPORT_COST_PCT_DEALER * 100).toFixed(1)}% del dealer)`
        }
        value={`− ${formatMoney(importCostARS, currency)}`}
        muted
        hint={
          isCourier
            ? `(${weightKg.toFixed(2)} kg × USD ${importCostPesoUSD.toFixed(2)} × ${formatMoney(dollarRate, "ARS")}/USD)`
            : `(${weightKg.toFixed(2)} kg × USD ${importCostPesoUSD.toFixed(2)} + USD ${importCostValorUSD.toFixed(2)} del valor × ${formatMoney(dollarRate, "ARS")}/USD)`
        }
      />
      <Row label="Costo producto" value={`− ${formatMoney(costNet, currency)}`} muted />
      <Row label="Envío ML" value={`− ${formatMoney(mlEnvio, currency)}`} muted />
      <div className="my-2 border-t border-border/60" />
      <Row
        label="Ganancia neta"
        value={formatMoney(gain, currency)}
        strong
        tone={gain >= 0 ? "success" : "danger"}
        icon={gain >= 0 ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
      />
      <Row
        label="Margen %"
        value={`${marginPct.toFixed(1)}%`}
        tone={marginPct >= 30 ? "success" : marginPct >= 10 ? "warning" : "danger"}
        small
      />
    </>
  );
}

function ItemRow({ item, currency }: { item: OrderItem; currency: string }) {
  const subtotal = item.unit_price * item.quantity;
  return (
    <TR>
      <TD>
        {item.seller_sku ? (
          <span className="font-mono text-xs text-muted-foreground">{item.seller_sku}</span>
        ) : (
          <span className="text-xs text-muted-foreground/40">—</span>
        )}
      </TD>
      <TD>
        <div className="font-medium">{item.title}</div>
        {item.variation_attributes && item.variation_attributes.length > 0 && (
          <div className="mt-0.5 text-xs text-muted-foreground">
            {item.variation_attributes.map((v) => v.value_name).join(" · ")}
          </div>
        )}
      </TD>
      <TD className="text-right tabular-nums">{item.quantity}</TD>
      <TD className="text-right tabular-nums">{formatMoney(item.unit_price, currency)}</TD>
      <TD className="text-right font-medium tabular-nums">{formatMoney(subtotal, currency)}</TD>
    </TR>
  );
}

function PaymentRow({ payment, currency }: { payment: OrderPayment; currency: string }) {
  return (
    <div className="flex items-center justify-between rounded-md border border-border bg-muted/30 px-3 py-2">
      <div className="flex items-center gap-2">
        <Badge tone={payment.status === "approved" ? "success" : "warning"}>
          {payment.status ?? "—"}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {payment.payment_method_id ?? "—"}{" "}
          {payment.payment_type_id ? `· ${payment.payment_type_id}` : ""}
        </span>
        {payment.date_approved && (
          <span className="text-xs text-muted-foreground">
            · {formatDateTime(Date.parse(payment.date_approved))}
          </span>
        )}
      </div>
      <span className="font-medium tabular-nums">
        {payment.transaction_amount != null
          ? formatMoney(payment.transaction_amount, payment.currency_id ?? currency)
          : "—"}
      </span>
    </div>
  );
}

function ShippingSection({ shipping }: { shipping: OrderShipping | null }) {
  if (!shipping) return null;
  return (
    <div className="space-y-2">
      <h4 className="text-sm font-semibold">Envío</h4>
      <div className="grid grid-cols-2 gap-3 rounded-md border border-border bg-muted/30 px-3 py-2 text-sm">
        <Field label="ID" value={shipping.id?.toString() ?? "—"} mono />
        <Field label="Estado" value={shipping.status ?? "—"} />
        <Field label="Logística" value={shipping.logistic_type ?? "—"} />
        <Field label="Tracking" value={shipping.tracking_number ?? "—"} mono />
      </div>
    </div>
  );
}

function Summary({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border bg-card-elevated px-3 py-2">
      <div className="text-xs uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}

function Field({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <div className="text-xs uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className={`mt-0.5 ${mono ? "font-mono text-xs" : ""} break-all`}>{value}</div>
    </div>
  );
}

function NumberField({
  label,
  value,
  onChange,
  placeholder,
  suffix,
  hint,
  prefix,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  suffix?: string;
  hint?: string;
  prefix?: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium text-muted-foreground">{label}</label>
      <div className="relative">
        {prefix && (
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
            {prefix}
          </span>
        )}
        <input
          type="number"
          step="any"
          min="0"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className={`flex h-9 w-full rounded-md border border-border bg-background py-1.5 pr-12 text-sm shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${prefix ? "pl-8" : "pl-3"}`}
        />
        {suffix && (
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
            {suffix}
          </span>
        )}
      </div>
      {hint && <p className="text-[10px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

function Row({
  label,
  value,
  muted = false,
  strong = false,
  small = false,
  tone,
  icon,
  hint,
}: {
  label: string;
  value: string;
  muted?: boolean;
  strong?: boolean;
  small?: boolean;
  tone?: "success" | "warning" | "danger";
  icon?: React.ReactNode;
  hint?: string;
}) {
  const toneClass = cn(
    tone === "success" && "text-success",
    tone === "warning" && "text-warning",
    tone === "danger" && "text-destructive"
  );
  return (
    <div className="flex items-center justify-between gap-2 text-sm">
      <span className={cn("flex flex-col gap-0.5", muted && "text-muted-foreground")}>
        <span className="flex items-center gap-1.5">
          {icon}
          {label}
        </span>
        {hint && <span className="text-[10px] text-muted-foreground/70">{hint}</span>}
      </span>
      <span
        className={cn(
          "tabular-nums whitespace-nowrap",
          small ? "text-xs" : strong ? "text-base font-bold" : "font-medium",
          toneClass
        )}
      >
        {value}
      </span>
    </div>
  );
}
