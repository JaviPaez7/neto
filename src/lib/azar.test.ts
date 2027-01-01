import { deepEqual, equal } from "node:assert/strict";
import { describe, it } from "node:test";
import { Almacen, tokenPara } from "../../e2e/almacen";
import { Servidor, type Registro } from "../../e2e/servidor";
import { loadBook, materializeMonth } from "./api";
import {
  contentOf,
  getEntry,
  loadOutbox,
  queueCreate,
  queueDelete,
  queueEdit,
  upsert,
  withOutbox,
  withSaved,
} from "./outbox";
import { pb } from "./pb";
import { drainOutbox } from "./sync";
import type { Store, Tx } from "./types";

/**
 * Recorridos al azar: apuntar, corregir, borrar, recargar y abrir un mes u otro,
 * con la red fallando de todas las formas posibles y el usuario tocando cosas
 * mientras hay envíos a medias. El libro es compartido: el otro móvil también
 * pone los fijos del mes, y la otra persona cambia la categoría de algún apunte.
 *
 * Pase lo que pase, al volver la cobertura el servidor tiene exactamente lo que
 * el usuario dejó: ni uno menos, ni uno de más, ni un importe cambiado. Lo de la
 * otra persona sigue como ella lo dejó. Y un fijo nunca sale en un mes nuevo con
 * un importe que no sea el que tiene puesto.
 */
const MES = "2027-01";
const SIGUIENTE = "2027-02";
const yo = { bookId: "casa", userId: "lucia" };
const almacen = new Almacen();

/** Números al azar que se pueden repetir: si falla el recorrido 37, falla siempre. */
function dados(semilla: number) {
  let n = semilla * 2654435761;
  const siguiente = () => {
    n = (n + 0x6d2b79f5) | 0;
    let t = Math.imul(n ^ (n >>> 15), 1 | n);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    siguiente,
    pasa: (probabilidad: number) => siguiente() < probabilidad,
    de: <T>(lista: T[]) => lista[Math.floor(siguiente() * lista.length)],
    hasta: (maximo: number) => 1 + Math.floor(siguiente() * maximo),
  };
}

async function recorrido(semilla: number) {
  const azar = dados(semilla);
  // Ni los ids ni la hora pueden cambiar de una vez a otra.
  const ids = dados(-semilla);
  let hora = Date.UTC(2027, 0, 10);
  Date.now = () => (hora += 1000);
  Object.assign(crypto, {
    getRandomValues: (bytes: Uint8Array) => bytes.map(() => ids.siguiente() * 256),
  });
  const servidor = new Servidor();
  almacen.clear();
  servidor.pon("users", { id: "lucia", name: "Lucía" });
  servidor.pon("books", { id: "casa", name: "Casa", owner: "lucia", members: ["lucia"] });
  servidor.sesiones.set(tokenPara("lucia"), "lucia");
  pb.baseURL = "http://pb.neto.test";
  pb.authStore.save(tokenPara("lucia"), servidor.users[0] as never);

  let fallos = 0.35;
  let tocando = true;
  const diario: string[] = [];
  /** Lo que el usuario cree que tiene: el nombre de cada apunte y su importe. */
  const esperado = new Map<string, number>();
  const reglas = new Map<string, number>();
  /** La categoría que le ha puesto la otra persona. */
  const suyas = new Map<string, string>();
  const contexto = () => `recorrido ${semilla}\n${diario.join("\n")}`;
  let store: Store = { v: 2, txs: [], recurrings: [], pots: [], budgets: [] };
  let cuantos = 0;
  let toques = 0;

  const usuario = () => {
    toques += 1;
    const filas = withOutbox(store, loadOutbox(), "casa").txs.filter((tx) => tx.date.startsWith(MES));
    if (filas.length === 0 || azar.pasa(0.45)) {
      const note = `n${(cuantos += 1)}`;
      const amount = azar.hasta(900);
      const fijo = azar.pasa(0.4);
      queueCreate(yo, { kind: "expense", section: fijo ? "fijo" : "variable", category: "Otros", note, amount, date: `${MES}-10` }, { repeat: fijo });
      esperado.set(note, amount);
      if (fijo) reglas.set(note, amount);
      diario.push(`apunta ${note} ${amount}${fijo ? " fijo" : ""}`);
      return;
    }
    const tx = azar.de(filas);
    if (azar.pasa(0.6)) {
      const amount = azar.hasta(900);
      // Mientras no se ha confirmado, corregir un fijo corrige también su regla.
      const sinConfirmar = getEntry(tx.id)?.action === "create";
      const nextMonths = !sinConfirmar && azar.pasa(0.4);
      if ((sinConfirmar || nextMonths) && reglas.has(tx.note)) reglas.set(tx.note, amount);
      // Como el formulario: manda todos los campos, los haya tocado o no.
      queueEdit(yo, tx, { ...contentOf(tx), amount }, { nextMonths });
      esperado.set(tx.note, amount);
      diario.push(`corrige ${tx.note} a ${amount}${nextMonths ? " y los siguientes" : ""}`);
    } else {
      if (getEntry(tx.id)?.action === "create") reglas.delete(tx.note);
      queueDelete(yo, tx);
      esperado.delete(tx.note);
      diario.push(`borra ${tx.note}`);
    }
  };

  /** La otra persona abre la app: su móvil pone los fijos que le faltan al mes. */
  const otroMovil = () => {
    for (const regla of servidor.recurrings) {
      const puesto = servidor.txs.some((tx) => tx.recurring === regla.id && tx.monthKey === MES);
      if (puesto || !regla.active || (regla.skippedMonths as string[]).includes(MES)) continue;
      const { id: recurring, name: note, kind, section, amount } = regla;
      servidor.pon("txs", { book: "casa", recurring, note, kind, section, amount, category: note, date: `${MES}-10`, monthKey: MES });
      diario.push(`el otro móvil pone ${note} ${amount}`);
    }
  };

  /** La otra persona cambia la categoría de algo que ya está en el servidor. */
  const otraPersona = () => {
    if (servidor.txs.length === 0) return;
    const tx = azar.de(servidor.txs);
    tx.category = `suya${diario.length}`;
    if (tx.monthKey === MES) suyas.set(String(tx.note), tx.category as string);
    diario.push(`la otra persona pone ${tx.note} en ${tx.category}`);
  };

  Object.assign(globalThis, {
    localStorage: almacen,
    fetch: async (entrada: string, init: RequestInit) => {
      const url = new URL(entrada);
      const metodo = init.method ?? "GET";
      const nombre = `${metodo} ${url.pathname.split("/")[3]}`;
      const cuerpo = init.body ? (JSON.parse(String(init.body)) as Registro) : null;
      const llegar = () => {
        const token = (init.headers as Record<string, string>).Authorization;
        const { status, body } = servidor.contesta(metodo, url, structuredClone(cuerpo), token);
        return new Response(body ? JSON.stringify(body) : null, { status });
      };
      if (tocando && azar.pasa(0.25)) usuario(); // justo antes de que llegue
      if (tocando && azar.pasa(0.1)) otroMovil();
      if (tocando && azar.pasa(0.08)) otraPersona();
      const falla = azar.pasa(fallos) ? azar.de(["no sale", "sin respuesta", "500", "429", "cortada"]) : "";
      diario.push(`   ${nombre} ${cuerpo?.note ?? cuerpo?.name ?? ""} ${falla}`);
      if (falla === "no sale") throw new TypeError("Failed to fetch");
      if (falla === "500" || falla === "429") return new Response("{}", { status: Number(falla) });
      const respuesta = llegar();
      if (tocando && azar.pasa(0.25)) usuario(); // ya guardado, antes de que conteste
      if (falla === "sin respuesta") throw new TypeError("Failed to fetch");
      if (falla === "cortada") return new Response('{"id":"', { status: respuesta.status });
      return respuesta;
    },
  });

  const enviar = () =>
    drainOutbox({
      onSaved: (entry, saved) => (store = withSaved(store, entry, saved)),
      onRejected: (entry) => diario.push(`APARTADO ${entry.tx.note} ${entry.rejected?.reason}`),
    });
  /** Volver a abrir la app en un mes: se lee el libro y se ponen los fijos que falten. */
  const abrir = async (mes: string) => {
    const antes = toques;
    let puestos: Tx[];
    try {
      store = await loadBook("casa");
      puestos = await materializeMonth("casa", store, mes);
    } catch {
      return; // sin red se sigue con lo que había
    }
    store = { ...store, txs: puestos.reduce((txs, tx) => upsert(txs, tx), store.txs) };
    diario.push(`abre ${mes}: pone ${puestos.map((tx) => `${tx.note} ${tx.amount}`).join(", ")}`);
    if (toques > antes) return; // lo ha cambiado justo mientras se ponían
    for (const tx of puestos) equal(tx.amount, reglas.get(tx.note), contexto());
  };

  for (let paso = 0; paso < 12; paso += 1) {
    usuario();
    await enviar();
    if (azar.pasa(0.3)) await abrir(azar.pasa(0.6) ? MES : SIGUIENTE);
  }
  tocando = false;
  fallos = 0;
  await enviar();
  await abrir(MES);

  const resumen = (filas: object[]) =>
    (filas as Partial<Registro>[]).map((f) => `${f.note ?? f.name} ${f.amount}`).sort();
  const quiere = [...esperado].map(([note, amount]) => `${note} ${amount}`).sort();
  const deMes = (filas: object[], mes: string) =>
    (filas as Partial<Registro>[]).filter((f) => String(f.date).startsWith(mes));
  deepEqual(resumen(deMes(servidor.txs, MES)), quiere, contexto());
  deepEqual(resumen(deMes(store.txs, MES)), quiere, contexto());
  deepEqual(
    resumen(servidor.recurrings.filter((regla) => regla.active)),
    [...reglas].map(([name, amount]) => `${name} ${amount}`).sort(),
    contexto(),
  );
  for (const tx of deMes(servidor.txs, MES)) {
    const suya = suyas.get(String(tx.note));
    if (suya) equal(tx.category, suya, contexto());
  }
  equal(loadOutbox().length, 0, contexto());
}

// Con pocos basta para el día a día. Para buscar a fondo: RECORRIDOS=1-5000 npm test
const [desde, hasta] = (process.env.RECORRIDOS ?? "1-40").split("-").map(Number);

describe("recorridos al azar con la red fallando", () => {
  it("el servidor acaba con lo que el usuario dejó", async () => {
    for (let semilla = desde; semilla <= hasta; semilla += 1) await recorrido(semilla);
  });
});
