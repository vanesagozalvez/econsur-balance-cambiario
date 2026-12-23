#!/usr/bin/env node
/**
 * Actualiza src/data/*.json desde la API del BCRA (/indicadorescambiarios/v1/sectores).
 * El Excel de data/ queda como respaldo y control: define las etiquetas canónicas
 * (para conservar los ids de series) y contra él se verifican los datos de la API.
 * Si algo no cierra, termina con error y NO toca los datos publicados.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const API = process.env.API_BASE || "https://api.bcra.gob.ar/indicadorescambiarios/v1";
const DATA = path.join(ROOT, "src", "data");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bcra-"));
const FORZAR = process.env.FORZAR === "1";
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (t) =>
  String(t ?? "").replace(/^\s*\d+\s*-\s*/, "").normalize("NFD").replace(/\p{M}/gu, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Muestra el motivo de la falla en el resumen de GitHub Actions.
process.on("uncaughtException", (e) => {
  console.log(`::error::${e.message}`);
  console.error(e);
  process.exit(1);
});

// Conceptos que la API nombra distinto que el Excel: nombre en la API -> nombre en el Excel.
const ALIAS = new Map(
  ["Ingresos", "Egresos"].map((t) => [
    norm(`Viajes y otros pagos con tarjeta - ${t}`),
    norm(`Consumos de bienes y servicios pagados con tarjetas y viajes - ${t}`),
  ])
);

async function get(ruta, intento = 1) {
  let res;
  try {
    res = await fetch(`${API}${ruta}`, { signal: AbortSignal.timeout(60_000) });
    if (res.ok) return await res.json();
  } catch (e) {
    if (intento >= 5) throw e;
  }
  if (intento >= 5 || res?.status === 400) throw new Error(`HTTP ${res?.status} en ${ruta}`);
  const retry = Number(res?.headers.get("retry-after")) || 2 ** intento;
  if (retry > 900) throw new Error(`API en mantenimiento (reintentar en ${retry}s)`);
  await espera(retry * 1000);
  return get(ruta, intento + 1);
}

function agregar(src, dir, env = {}) {
  execFileSync("node", [path.join(ROOT, "scripts", "aggregate.mjs"), ...(src ? [src] : [])], {
    env: { ...process.env, OUT_DIR: dir, ...env },
    stdio: "inherit",
  });
  return JSON.parse(fs.readFileSync(path.join(dir, "balance_cambiario.json"), "utf-8"));
}

// 1. Respaldo Excel: referencia de etiquetas y de valores.
const filasExcel = path.join(TMP, "excel.json");
const ref = agregar(null, path.join(TMP, "ref"), { FILAS_OUT: filasExcel });
const canon = new Map(); // nombre normalizado del movimiento -> [[E,F,G,H]]
const sectoresRef = new Map();
const vistos = new Set();
for (const [, , sector, , ...efgh] of JSON.parse(fs.readFileSync(filasExcel, "utf-8")).slice(1)) {
  sectoresRef.set(norm(sector), sector);
  const k = JSON.stringify(efgh);
  if (vistos.has(k)) continue;
  vistos.add(k);
  const hoja = norm(efgh[3] || efgh[2] || efgh[1]);
  canon.set(hoja, [...(canon.get(hoja) ?? []), efgh]);
}

// 2. API: maestro de sectores y un árbol por mes desde 2003.
const periodos = [];
const hoy = new Date();
for (let d = new Date(Date.UTC(2003, 0, 1)); d < Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth(), 1); d.setUTCMonth(d.getUTCMonth() + 1))
  periodos.push(d.toISOString().slice(0, 7));

const respuestas = new Array(periodos.length);
let sig = 0;
await Promise.all(
  Array.from({ length: 3 }, async () => {
    while (sig < periodos.length) {
      const i = sig++;
      respuestas[i] = await get(`/sectores?periodo=${periodos[i].replace("-", "")}`);
      await espera(150);
    }
  })
);

// El sector 0 es "Todos los sectores": se separa para no duplicar importes y sirve de control.
const neto = (nodos) => nodos.reduce((t, n) => t + (n.monto || 0) + neto(n.hijos ?? []), 0);
const descuadres = [];
// Copia sin modificar del sector 0, para el diagnóstico.
const crudoTotal = respuestas.map((resp) =>
  structuredClone([resp].flat().flatMap((r) => r?.Sectores ?? []).filter((n) => Number(n.sector) === 0))
);
// Si un nodo trae el subtotal de sus hijos (en vez del monto directo), se anula para no contarlo dos veces.
let subtotales = 0;
const depurar = (n) => {
  const hijos = n.hijos ?? [];
  const suma = hijos.reduce((t, h) => t + (h.monto || 0), 0);
  hijos.forEach(depurar);
  if (n.monto && suma && Math.abs(n.monto - suma) <= Math.max(1000, Math.abs(suma) * 1e-6)) {
    n.monto = 0;
    subtotales++;
  }
};
respuestas.forEach((resp) => [resp].flat().flatMap((r) => r?.Sectores ?? []).forEach(depurar));
console.log(`Nodos con subtotal anulados: ${subtotales}`);
respuestas.forEach((resp, i) => {
  const partes = [resp].flat().filter((r) => r?.Sectores);
  const nodos = partes.flatMap((r) => r.Sectores);
  const total = nodos.filter((n) => Number(n.sector) === 0);
  partes.forEach((r) => (r.Sectores = r.Sectores.filter((n) => Number(n.sector) !== 0)));
  const dif = neto(total) - neto(nodos.filter((n) => Number(n.sector) !== 0));
  if (total.length && Math.abs(dif) > 25e6) descuadres.push(`${periodos[i]}: ${(dif / 1e6).toFixed(0)} M USD`);
});
if (descuadres.length)
  console.warn(`⚠️ El total (sector 0) difiere de la suma de sectores en ${descuadres.length} meses:`, descuadres.slice(-12));

// Nombres de sector: maestro de la API; si falla, se deducen comparando montos con el Excel.
let maestro;
try {
  maestro = new Map(
    (await get("/sectores/maestro")).map((s) => [s.codigo, sectoresRef.get(norm(s.descripcion)) ?? s.descripcion])
  );
  if (!maestro.size) throw new Error("respuesta vacía");
} catch (e) {
  console.warn(`⚠️ Maestro de sectores no disponible (${e.message}). Se identifican por montos.`);
  maestro = deducirSectores();
}

function deducirSectores() {
  const meses = periodos.filter((p, i) => ref.meses.includes(p) && [respuestas[i]].flat()[0]?.Sectores?.length).slice(-12);
  if (!meses.length) throw new Error("No hay meses comunes para identificar los sectores");
  // firma de cada sector: neto y bruto de cada mes
  const firma = (mapa, clave, mes, monto) => {
    const v = mapa.get(clave) ?? mapa.set(clave, new Array(meses.length * 2).fill(0)).get(clave);
    v[2 * meses.indexOf(mes)] += monto;
    v[2 * meses.indexOf(mes) + 1] += Math.abs(monto);
  };
  const hojas = new Map();
  for (const [, mes, sector, monto, ...efgh] of JSON.parse(fs.readFileSync(filasExcel, "utf-8")).slice(1)) {
    if (!meses.includes(mes)) continue;
    const k = JSON.stringify([sector, mes, efgh]);
    hojas.set(k, (hojas.get(k) ?? 0) + Number(monto || 0));
  }
  const excel = new Map();
  for (const [k, monto] of hojas) {
    const [sector, mes] = JSON.parse(k);
    firma(excel, sector, mes, monto);
  }
  const api = new Map();
  for (const mes of meses) {
    const recorrer = (n) => {
      firma(api, n.sector, mes, n.monto || 0);
      (n.hijos ?? []).forEach(recorrer);
    };
    [respuestas[periodos.indexOf(mes)]].flat().flatMap((r) => r.Sectores).forEach(recorrer);
  }
  const res = new Map();
  const usados = new Set();
  const pendientes = [];
  for (const [codigo, a] of api) {
    const escala = a.reduce((t, x) => t + Math.abs(x), 0);
    if (!escala) continue;
    const [nombre, error] = [...excel]
      .map(([s, b]) => [s, a.reduce((t, x, i) => t + Math.abs(x - b[i]), 0) / escala])
      .sort((x, y) => x[1] - y[1])[0];
    if (error > 0.05 || usados.has(nombre)) {
      pendientes.push(`${codigo} (más parecido: ${nombre}, diferencia ${(100 * error).toFixed(1)}%)`);
      continue;
    }
    usados.add(nombre);
    res.set(codigo, nombre);
  }
  if (pendientes.length) diagnosticar(meses.at(-1));
  if (pendientes.length) throw new Error(`Sectores sin identificar: ${pendientes.join("; ")}`);
  console.log("Sectores identificados:", Object.fromEntries(res));
  return res;
}

function diagnosticar(mes) {
  const m = (v) => (v / 1e6).toFixed(2);
  console.log(`\n===== DIAGNÓSTICO ${mes}: árbol del sector 0 según la API (nivel | código | descripción | M USD) =====`);
  const ver = (n, nivel) => {
    console.log(`${nivel} | ${n.codigo} | ${n["descripción"] ?? n.descripcion} | ${m(n.monto || 0)}`);
    (n.hijos ?? []).forEach((h) => ver(h, nivel + 1));
  };
  crudoTotal[periodos.indexOf(mes)].forEach((n) => ver(n, 0));
  console.log(`===== DIAGNÓSTICO ${mes}: total según el Excel (Cuenta > Subcuenta > Grupo > Concepto | M USD) =====`);
  const tot = new Map();
  for (const [, mm, , monto, ...efgh] of JSON.parse(fs.readFileSync(filasExcel, "utf-8")).slice(1)) {
    if (mm !== mes) continue;
    const k = efgh.join(" > ");
    tot.set(k, (tot.get(k) ?? 0) + Number(monto || 0));
  }
  for (const [k, v] of [...tot].sort()) console.log(`${k} | ${m(v)}`);
  console.log("===== FIN DIAGNÓSTICO =====\n");
}

const filas = [["anexo", "mes", "sector", "monto"]];
const sinMapear = new Map();
let total = 0, fuera = 0, vacio = null;
respuestas.forEach((resp, i) => {
  const nodos = [resp].flat().flatMap((r) => r?.Sectores ?? []);
  if (!nodos.length) return void (vacio ??= periodos[i]);
  if (vacio) throw new Error(`Hueco en la serie: la API no devolvió ${vacio}`);
  const recorrer = (n, ruta) => {
    const camino = [...ruta, n["descripción"] ?? n.descripcion];
    if (n.monto) {
      total += Math.abs(n.monto);
      const previos = new Set(camino.map(norm));
      const puntaje = (c) => c.filter((x) => previos.has(norm(x))).length;
      let efgh = [...(canon.get(ALIAS.get(norm(camino.at(-1))) ?? norm(camino.at(-1))) ?? [])].sort((a, b) => puntaje(b) - puntaje(a))[0];
      if (!efgh) {
        fuera += Math.abs(n.monto);
        sinMapear.set(camino.join(" > "), (sinMapear.get(camino.join(" > ")) ?? 0) + n.monto);
        efgh = [0, 1, 2, 3].map((j) => camino[Math.min(j, camino.length - 1)]);
      }
      const sector = maestro.get(n.sector);
      if (!sector) throw new Error(`Sector ${n.sector} sin nombre identificado`);
      filas.push(["API", periodos[i], sector, n.monto, ...efgh]);
    }
    (n.hijos ?? []).forEach((h) => recorrer(h, camino));
  };
  nodos.forEach((n) => recorrer(n, []));
});
if (sinMapear.size) console.warn("⚠️ Conceptos sin equivalente en el Excel:", [...sinMapear.keys()].slice(0, 30));

// 3. Agregar y verificar antes de publicar.
const filasApi = path.join(TMP, "api.json");
fs.writeFileSync(filasApi, JSON.stringify(filas));
const salida = path.join(TMP, "out");
const nuevo = agregar(filasApi, salida, { FUENTE: "API de Estadísticas Cambiarias", FILAS_OUT: "" });

const errores = [];
if (!total || fuera / total > 0.001) errores.push(`Montos sin mapear: ${((100 * fuera) / (total || 1)).toFixed(2)}%`);
const publicado = JSON.parse(fs.readFileSync(path.join(DATA, "balance_cambiario.json"), "utf-8"));
if (!(nuevo.meses.at(-1) >= publicado.meses.at(-1))) errores.push("La API termina antes que los datos ya publicados");
const comunes = ref.meses.filter((m) => nuevo.meses.includes(m)).slice(-6);
if (!comunes.length) errores.push("No hay meses comunes con el Excel");
for (const [id, valores] of Object.entries(ref.series)) {
  for (const mes of comunes) {
    const a = valores[ref.meses.indexOf(mes)];
    const b = nuevo.series[id]?.[nuevo.meses.indexOf(mes)] ?? 0;
    if (Math.abs(a - b) > Math.max(25, Math.abs(a) * 0.02)) errores.push(`${id} ${mes}: Excel ${a} / API ${b}`);
  }
}
if (errores.length) {
  console.log(`::error::Verificación: ${errores.slice(0, 5).join(" | ")}`);
  console.error("❌ Verificación:\n  " + errores.slice(0, 30).join("\n  "));
  if (!FORZAR) process.exit(1);
}

// 4. Publicar solo si cambió algo (evita commits vacíos).
const huella = (dir) => {
  const { generadoEl, ...core } = JSON.parse(fs.readFileSync(path.join(dir, "balance_cambiario.json"), "utf-8"));
  return JSON.stringify(core) + fs.readFileSync(path.join(dir, "balance_cambiario_sectores.json"), "utf-8");
};
if (huella(DATA) === huella(salida)) console.log("✅ Sin novedades.");
else {
  for (const f of ["balance_cambiario.json", "balance_cambiario_sectores.json"])
    fs.copyFileSync(path.join(salida, f), path.join(DATA, f));
  console.log(`✅ Datos actualizados hasta ${nuevo.meses.at(-1)}`);
}
