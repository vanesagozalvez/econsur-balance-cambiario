"use client";

import { useState } from "react";
import PlotlyChart from "@/components/PlotlyChart";
import { FUENTE } from "@/lib/chartStyle";
import { formatMes, getMeses } from "@/lib/data";
import { getValoresSectorConcepto, listaSectores } from "@/lib/sectoresData";
import raw from "@/data/balance_cambiario_sectores.json";

const nodos = (raw as unknown as { nodos: Record<string, { nivel: string; cuenta: string }> }).nodos;
const CUENTAS = ["Cuenta Corriente", "Cuenta Capital", "Cuenta Financiera"];
const PERIODOS = [
  { id: "1", label: "Último mes" },
  { id: "3", label: "Últimos 3 meses" },
  { id: "ytd", label: "Acumulado anual" },
  { id: "12", label: "Últimos 12 meses" },
];
// Sectores que se muestran por separado; el resto se agrupa en "Otros".
const MAX_SUMAN = 6;
const MAX_RESTAN = 11;
const COLOR = { suma: "#2E86AB", resta: "#D97706", saldo: "#1F3864" };

const num = (v: number) => Math.round(v).toLocaleString("es-AR").replace("-", "−");
const conSigno = (v: number) => (Math.round(v) > 0 ? "+" : "") + num(v);
const corto = (n: string) => n.replace(/\s*\(.*?\)/g, "");

function agrupar(items: { nombre: string; valor: number }[], max: number, etiqueta: string) {
  if (items.length <= max + 1) return { filas: items, resto: [] as string[] };
  const resto = items.slice(max);
  return {
    filas: [...items.slice(0, max), { nombre: `${etiqueta} (${resto.length})`, valor: resto.reduce((t, s) => t + s.valor, 0) }],
    resto: resto.map((s) => s.nombre),
  };
}

export default function CascadaPage() {
  const [cuenta, setCuenta] = useState(CUENTAS[0]);
  const [periodo, setPeriodo] = useState("ytd");

  const meses = getMeses();
  const fin = meses[meses.length - 1];
  const n = periodo === "ytd" ? Number(fin.slice(5)) : Number(periodo);
  const rango = n === 1 ? formatMes(fin) : `${formatMes(meses[meses.length - n])} – ${formatMes(fin)}`;
  const idCuenta = Object.keys(nodos).find((id) => nodos[id].nivel === "cuenta" && nodos[id].cuenta === cuenta) ?? "";

  const datos = listaSectores()
    .map((s) => ({
      nombre: corto(s.nombre),
      valor: getValoresSectorConcepto(s.id, idCuenta).slice(-n).reduce((t, v) => t + v, 0),
    }))
    .filter((s) => Math.abs(s.valor) >= 0.5);
  const positivos = datos.filter((s) => s.valor > 0).sort((a, b) => b.valor - a.valor);
  const negativos = datos.filter((s) => s.valor < 0).sort((a, b) => a.valor - b.valor);
  const totalSuma = positivos.reduce((t, s) => t + s.valor, 0);
  const totalResta = negativos.reduce((t, s) => t + s.valor, 0);
  const saldo = totalSuma + totalResta;
  const suman = agrupar(positivos, MAX_SUMAN, "Otros que suman");
  const restan = agrupar(negativos, MAX_RESTAN, "Otros que restan");

  let acumulado = 0;
  const filas = [...suman.filas, ...restan.filas].map((f) => {
    const desde = acumulado;
    acumulado += f.valor;
    return { ...f, desde, hasta: acumulado, color: f.valor > 0 ? COLOR.suma : COLOR.resta, texto: conSigno(f.valor) };
  });
  filas.push({ nombre: "Saldo", valor: saldo, desde: 0, hasta: saldo, color: COLOR.saldo, texto: `<b>${num(saldo)}</b>` });

  const extremos = filas.flatMap((f) => [f.desde, f.hasta]);
  const min = Math.min(0, ...extremos);
  const max = Math.max(0, ...extremos);
  const aire = (max - min || 1) * 0.16;

  const botones = (opciones: { id: string; label: string }[], activo: string, elegir: (v: string) => void) => (
    <div className="flex flex-wrap gap-1">
      {opciones.map((o) => (
        <button
          key={o.id}
          onClick={() => elegir(o.id)}
          aria-pressed={activo === o.id}
          className={`rounded-md border px-3 py-1.5 text-sm ${
            activo === o.id
              ? "border-institucional-navy bg-institucional-navy text-white"
              : "border-institucional-border bg-white text-institucional-textsec hover:text-institucional-navy"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {botones(CUENTAS.map((c) => ({ id: c, label: c })), cuenta, setCuenta)}
        {botones(PERIODOS, periodo, setPeriodo)}
      </div>
      <div className="rounded-lg border border-institucional-border bg-white p-4 shadow-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-bold text-institucional-navy">{cuenta} cambiaria, {rango}</h1>
            <p className="text-sm text-institucional-textsec">Dólares que sumó y restó cada sector, en millones de USD</p>
            <p className="mt-1 text-sm font-bold">
              <span style={{ color: COLOR.suma }}>Suman {conSigno(totalSuma)}</span>
              <span className="ml-4" style={{ color: COLOR.resta }}>Restan {num(totalResta)}</span>
            </p>
          </div>
          <div className="text-right">
            <div className="text-3xl font-bold text-institucional-navy">{conSigno(saldo)}</div>
            <div className="text-xs text-institucional-textsec">{saldo >= 0 ? "superávit" : "déficit"} del período</div>
          </div>
        </div>
        <div style={{ height: filas.length * 30 + 70 }}>
          <PlotlyChart
            data={[
              {
                type: "bar",
                orientation: "h",
                y: filas.map((f) => f.nombre),
                x: filas.map((f) => Math.abs(f.hasta - f.desde)),
                base: filas.map((f) => Math.min(f.desde, f.hasta)),
                marker: { color: filas.map((f) => f.color) },
                text: filas.map((f) => f.texto),
                textposition: "outside",
                cliponaxis: false,
                hovertext: filas.map((f) => `${f.nombre}: ${conSigno(f.valor)} M USD`),
                hoverinfo: "text",
              } as any,
            ]}
            layout={{
              font: { family: FUENTE, size: 12, color: "#1F2937" },
              margin: { l: 10, r: 20, t: 30, b: 30 },
              paper_bgcolor: "#FFFFFF",
              plot_bgcolor: "#FFFFFF",
              showlegend: false,
              bargap: 0.25,
              xaxis: { range: [min - aire, max + aire], gridcolor: "#E5E7EB", zerolinecolor: "#6B7280", fixedrange: true },
              yaxis: { autorange: "reversed", automargin: true, fixedrange: true },
              // Conectores entre barras consecutivas.
              shapes: filas.slice(0, -2).map((f, i) => ({
                type: "line", x0: f.hasta, x1: f.hasta, y0: i, y1: i + 1,
                line: { color: "#A6A6A6", width: 1, dash: "dot" },
              })),
            }}
            config={{ toImageButtonOptions: { format: "png", scale: 2, filename: `cascada_${cuenta}_${fin}`.replace(/ /g, "-") } }}
          />
        </div>
        <div className="mt-2 space-y-1 text-xs text-institucional-textsec">
          {suman.resto.length > 0 && <p>Otros que suman: {suman.resto.join(", ")}.</p>}
          {restan.resto.length > 0 && <p>Otros que restan: {restan.resto.join(", ")}.</p>}
          <p>Fuente: BCRA. Dato a {formatMes(fin)}.</p>
        </div>
      </div>
    </div>
  );
}
