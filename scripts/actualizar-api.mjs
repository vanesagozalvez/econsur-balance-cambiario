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
const maestro = new Map(
  (await get("/sectores/maestro")).map((s) => [s.codigo, sectoresRef.get(norm(s.descripcion)) ?? s.descripcion])
);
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
      let efgh = [...(canon.get(norm(camino.at(-1))) ?? [])].sort((a, b) => puntaje(b) - puntaje(a))[0];
      if (!efgh) {
        fuera += Math.abs(n.monto);
        sinMapear.set(camino.join(" > "), (sinMapear.get(camino.join(" > ")) ?? 0) + n.monto);
        efgh = [0, 1, 2, 3].map((j) => camino[Math.min(j, camino.length - 1)]);
      }
      const sector = maestro.get(n.sector);
      if (!sector) throw new Error(`Sector ${n.sector} ausente en el maestro`);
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
