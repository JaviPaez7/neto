import { deepEqual, equal, notEqual, throws } from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { Almacen } from "../../e2e/almacen";
import {
  LEGACY_KEY,
  adoptLegacy,
  changeEntry,
  discardEntry,
  getEntry,
  loadOutbox,
  onOutboxChange,
  queueCreate,
  queueDelete,
  queueEdit,
  queuedRecurrings,
  retryEntry,
  withOutbox,
  type CreateEntry,
} from "./outbox";
import type { NewTx, Store, Tx } from "./types";

const almacen = new Almacen();
Object.assign(globalThis, { localStorage: almacen });
beforeEach(() => almacen.clear());

const yo = { bookId: "libro1", userId: "lucia" };
const cafe: NewTx = {
  kind: "expense",
  amount: 2.5,
  section: "variable",
  category: "Comida",
  note: "Café",
  date: "2027-01-10",
};
const ahorro: NewTx = { ...cafe, kind: "saving", section: "ahorro", category: "Ahorro", note: "Ahorro" };
const vacio: Store = { v: 2, txs: [], recurrings: [], pots: [], budgets: [] };
const enviado = (id: string) => changeEntry(id, (now) => ({ ...now, attempts: 1 }));
const notas = () => loadOutbox().map((entry) => entry.tx.note);

describe("apuntar en la cola", () => {
  it("cada apunte va en su casilla y con el id que tendrá en el servidor", () => {
    const uno = queueCreate(yo, cafe);
    const dos = queueCreate(yo, { ...cafe, note: "Pan" });
    equal(almacen.length, 2);
    notEqual(uno.id, dos.id);
    equal(/^[a-z0-9]{15}$/.test(uno.id), true);
    deepEqual(getEntry(uno.id)?.tx, { ...cafe });
  });

  // Antes se tragaba el error y la app decía «Guardado».
  it("si no cabe en el móvil, lo dice", () => {
    almacen.sitio = 50;
    throws(() => queueCreate(yo, cafe));
    equal(loadOutbox().length, 0);
  });

  it("un fijo lleva dentro su repetición, con el mismo día e importe", () => {
    const { tx, rule } = queueCreate(yo, { ...cafe, note: "Alquiler", amount: 620 }, { repeat: true });
    equal(tx.recurringId, rule?.id);
    deepEqual(
      [rule?.name, rule?.amount, rule?.day, rule?.startMonth, rule?.active],
      ["Alquiler", 620, 10, "2027-01", true],
    );
  });

  it("el bote nuevo viaja con cada apunte que lo usa", () => {
    const primero = queueCreate(yo, ahorro, { newPot: { name: "Viaje", target: 1000 } });
    const segundo = queueCreate(yo, { ...ahorro, potId: primero.tx.potId });
    equal(primero.pot?.name, "Viaje");
    deepEqual(segundo.pot, primero.pot);
  });

  it("avisa de cada cambio", () => {
    let avisos = 0;
    const parar = onOutboxChange(() => (avisos += 1));
    const { id } = queueCreate(yo, cafe);
    queueDelete(yo, { id, ...cafe });
    parar();
    queueCreate(yo, cafe);
    equal(avisos, 2);
  });
});

describe("cambiar y borrar lo que aún no ha salido", () => {
  it("corregirlo cambia lo que se va a mandar, y su repetición", () => {
    const { id } = queueCreate(yo, { ...cafe, amount: 62 }, { repeat: true });
    queueEdit(yo, { id, ...cafe }, { amount: 620, date: "2027-01-12" });
    const entry = getEntry(id) as CreateEntry;
    equal(entry.action, "create");
    deepEqual([entry.tx.amount, entry.rule?.amount, entry.rule?.day], [620, 620, 12]);
    equal(entry.changes, undefined);
  });

  it("si ya había salido, consta qué se corrigió después", () => {
    const { id } = queueCreate(yo, cafe);
    enviado(id);
    queueEdit(yo, { id, ...cafe }, { ...cafe, amount: 3 });
    queueEdit(yo, { id, ...cafe, amount: 3 }, { ...cafe, amount: 3, category: "Ocio" });
    deepEqual(getEntry(id)?.changes, { amount: 3, category: "Ocio" });
  });

  it("de uno ya guardado solo se manda lo que cambia, y si no cambia nada, nada", () => {
    const tx: Tx = { id: "guardado", ...cafe };
    queueEdit(yo, tx, { ...cafe });
    equal(loadOutbox().length, 0);
    queueEdit(yo, tx, { ...cafe, category: "Ocio" });
    deepEqual(getEntry("guardado")?.changes, { category: "Ocio" });
  });

  // La pantalla ya enseña su importe; no haberlo tocado no lo convierte en mío.
  it("al corregir otra vez, lo que cambió la otra persona no cuenta como mío", () => {
    queueEdit(yo, { id: "guardado", ...cafe }, { category: "Ocio" });
    const conLoSuyo = { ...cafe, category: "Ocio", amount: 55 };
    queueEdit(yo, { id: "guardado", ...conLoSuyo }, { ...conLoSuyo, note: "Cena" });
    deepEqual(getEntry("guardado")?.changes, { category: "Ocio", note: "Cena" });
  });

  it("borrarlo lo quita; si ya había salido, hay que borrarlo también allí", () => {
    const nuevo = queueCreate(yo, cafe);
    queueDelete(yo, { id: nuevo.id, ...cafe });
    equal(getEntry(nuevo.id), null);

    const salido = queueCreate(yo, cafe);
    enviado(salido.id);
    queueDelete(yo, { id: salido.id, ...cafe });
    equal(getEntry(salido.id)?.action, "delete");
  });

  it("dos cambios seguidos se quedan en el último", () => {
    const tx: Tx = { id: "guardado", ...cafe };
    queueEdit(yo, tx, { amount: 20 });
    queueEdit(yo, tx, { amount: 30 });
    const [entry, ...otros] = loadOutbox();
    deepEqual([entry.action, entry.tx.amount, otros.length], ["update", 30, 0]);
  });

  it("«los meses siguientes» guarda lo que se dijo entonces", () => {
    const tx: Tx = { id: "guardado", ...cafe, recurringId: "regla" };
    queueEdit(yo, tx, { amount: 700 }, { nextMonths: true });
    queueEdit(yo, tx, { amount: 650 });
    const entry = loadOutbox()[0];
    deepEqual([entry.tx.amount, entry.rulePatch?.amount], [650, 700]);
  });

  it("un cambio que va a un bote nuevo lleva el bote", () => {
    const { pot } = queueCreate(yo, ahorro, { newPot: { name: "Viaje", target: 0 } });
    queueEdit(yo, { id: "guardado", ...ahorro, potId: "piso" }, { potId: pot?.id });
    deepEqual(getEntry("guardado")?.pot, pot);
  });

  it("no resucita lo que otra pestaña ya quitó", () => {
    changeEntry("nadie", (now) => ({ ...now, attempts: 5 }));
    equal(loadOutbox().length, 0);
  });
});

describe("lo apartado", () => {
  const aparta = (id: string, status = 400) =>
    changeEntry(id, (now) => ({ ...now, rejected: { reason: "Porque sí", status } }));

  it("corregirlo o reintentarlo lo devuelve a la cola", () => {
    const { id } = queueCreate(yo, cafe);
    aparta(id);
    queueEdit(yo, { id, ...cafe }, { amount: 3 });
    equal(getEntry(id)?.rejected, undefined);
    aparta(id);
    retryEntry(id);
    equal(getEntry(id)?.rejected, undefined);
  });

  it("descartar un apunte que pudo llegar lo borra también en el servidor", () => {
    const { id } = queueCreate(yo, cafe);
    enviado(id);
    aparta(id);
    discardEntry(id);
    equal(getEntry(id)?.action, "delete");
  });

  // El recibo de ese mes que tenga el servidor es otro, el bueno.
  it("descartar un fijo que no traía su repetición no toca el del servidor", () => {
    const { id } = queueCreate(yo, { ...cafe, recurringId: "regla" });
    enviado(id);
    aparta(id);
    discardEntry(id);
    equal(getEntry(id)?.tx.recurringId, undefined);
  });

  it("descartar un cambio deja el apunte como estaba", () => {
    queueEdit(yo, { id: "guardado", ...cafe }, { amount: 3 });
    aparta("guardado");
    discardEntry("guardado");
    equal(getEntry("guardado"), null);
  });

  it("insistir en cambiar algo que han borrado es volver a apuntarlo", () => {
    queueEdit(yo, { id: "guardado", ...cafe }, { amount: 3 });
    aparta("guardado", 404);
    retryEntry("guardado");
    deepEqual([getEntry("guardado")?.action, getEntry("guardado")?.tx.amount], ["create", 3]);
  });
});

describe("queuedRecurrings: los fijos que no hay que poner al abrir un mes", () => {
  const recibo: Tx = { id: "enero", ...cafe, recurringId: "regla" };

  it("el que ya tiene el suyo en la cola, en su mes y en ninguno más", () => {
    queueDelete(yo, recibo);
    equal(queuedRecurrings("2027-01").has("regla"), true);
    equal(queuedRecurrings("2027-02").has("regla"), false);
  });

  // Saldría en febrero con el alquiler viejo.
  it("el que tiene su regla pendiente de cambiar, en ningún mes", () => {
    queueEdit(yo, recibo, { amount: 650 }, { nextMonths: true });
    equal(queuedRecurrings("2027-02").has("regla"), true);
  });

  it("el que se está borrando entero, tampoco", () => {
    const { id, tx, rule } = queueCreate(yo, cafe, { repeat: true });
    enviado(id);
    queueDelete(yo, { id, ...tx });
    equal(queuedRecurrings("2027-02").has(rule?.id), true);
  });
});

describe("withOutbox: el libro tal como se enseña", () => {
  const guardado: Tx = { id: "guardado", ...cafe, note: "Cine" };
  const libro: Store = { ...vacio, txs: [guardado] };
  const ver = (store = libro) => withOutbox(store, loadOutbox(), "libro1").txs;

  it("enseña lo pendiente, marcado", () => {
    queueCreate(yo, cafe);
    deepEqual(
      ver().map((tx) => [tx.note, Boolean(tx.pending)]),
      [
        ["Café", true],
        ["Cine", false],
      ],
    );
  });

  it("no lo repite si el servidor ya lo tiene", () => {
    const { id } = queueCreate(yo, cafe);
    equal(ver({ ...vacio, txs: [{ id, ...cafe }] }).length, 1);
  });

  // Lo habrá puesto el otro móvil al abrir el mes, antes de que llegara este.
  it("un fijo no sale dos veces aunque el servidor lo tenga con otro id", () => {
    const { tx } = queueCreate(yo, { ...cafe, note: "Alquiler" }, { repeat: true });
    const suyo: Tx = { ...tx, id: "delotromovil", date: "2027-01-01" };
    const delMesAnterior: Tx = { ...suyo, id: "diciembre", date: "2026-12-01" };
    deepEqual(
      ver({ ...vacio, txs: [suyo, delMesAnterior] }).map((row) => Boolean(row.pending)),
      [true, false],
    );
  });

  it("aplica los cambios y los borrados que faltan por mandar", () => {
    queueEdit(yo, guardado, { amount: 9 });
    equal(ver()[0].amount, 9);
    queueDelete(yo, guardado);
    equal(ver().length, 0);
  });

  it("lo apartado y lo de otro libro no cuentan", () => {
    const { id } = queueCreate(yo, cafe);
    changeEntry(id, (now) => ({ ...now, rejected: { reason: "" } }));
    queueCreate({ bookId: "libro2" }, cafe);
    deepEqual(ver(), [guardado]);
  });

  it("el bote que viene de camino ya se puede elegir", () => {
    queueCreate(yo, ahorro, { newPot: { name: "Viaje", target: 0 } });
    deepEqual(
      withOutbox(vacio, loadOutbox(), "libro1").pots.map((p) => [p.name, p.pending]),
      [["Viaje", true]],
    );
  });
});

describe("adoptLegacy: la cola de la versión anterior", () => {
  const uuid = (n: number) => `1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4b${String(n).padStart(2, "0")}`;
  const viejo = (n: number, payload: NewTx) => ({
    id: uuid(50 + n),
    type: "createTx",
    bookId: "libro1",
    payload,
    tempId: `opt_${uuid(n)}`,
    createdAt: 1000 + n,
  });
  const guarda = (clave: string, valor: unknown) => almacen.setItem(clave, JSON.stringify(valor));

  it("recupera los apuntes y los borrados, en su orden", () => {
    guarda(LEGACY_KEY, [
      viejo(1, cafe),
      { id: uuid(90), type: "deleteTx", txId: "borrado00000001", createdAt: 1002 },
      viejo(3, { ...cafe, note: "Pan" }),
    ]);
    adoptLegacy();
    deepEqual(
      loadOutbox().map((entry) => [entry.action, entry.tx.note]),
      [
        ["create", "Café"],
        ["delete", undefined],
        ["create", "Pan"],
      ],
    );
    equal(loadOutbox().every((entry) => /^[a-z0-9]{15}$/.test(entry.id)), true);
    equal(almacen.getItem(LEGACY_KEY), null);
  });

  it("recogerlos dos veces no los duplica", () => {
    guarda(LEGACY_KEY, [viejo(1, cafe)]);
    adoptLegacy();
    const [antes] = loadOutbox();
    enviado(antes.id);
    guarda(LEGACY_KEY, [viejo(1, cafe)]);
    adoptLegacy();
    deepEqual(loadOutbox(), [{ ...antes, attempts: 1 }]);
  });

  it("si no cabe la copia, no borra la cola vieja", () => {
    guarda(LEGACY_KEY, [viejo(1, cafe), viejo(2, cafe)]);
    const antes = almacen.getItem(LEGACY_KEY);
    almacen.sitio = antes!.length + 400;
    throws(() => adoptLegacy());
    equal(almacen.getItem(LEGACY_KEY), antes);

    almacen.sitio = Infinity;
    adoptLegacy();
    equal(loadOutbox().length, 2);
  });

  it("lo que no entiende lo deja donde está", () => {
    guarda(LEGACY_KEY, [{ id: "x", type: "otraCosa" }, viejo(1, cafe)]);
    adoptLegacy();
    equal(loadOutbox().length, 1);
    deepEqual(JSON.parse(almacen.getItem(LEGACY_KEY)!), [{ id: "x", type: "otraCosa" }]);

    almacen.clear();
    almacen.setItem(LEGACY_KEY, "{esto no es json");
    adoptLegacy();
    equal(almacen.getItem(LEGACY_KEY), "{esto no es json");
  });

  // La cola vieja perdía el segundo apunte, pero seguía en la copia del libro
  // hasta la siguiente vez que se abría con red.
  it("rescata de la copia del libro los que la cola perdió", () => {
    guarda(LEGACY_KEY, [viejo(1, cafe)]);
    guarda("moneymanager.book.libro1", {
      ...vacio,
      txs: [
        { id: `opt_${uuid(2)}`, ...cafe, note: "Perdido", createdByName: "Lucía" },
        { id: `opt_${uuid(1)}`, ...cafe },
        { id: "guardado0000001", ...cafe, note: "Cine" },
      ],
    });
    adoptLegacy();
    deepEqual(notas().sort(), ["Café", "Perdido"]);
    const copia = JSON.parse(almacen.getItem("moneymanager.book.libro1")!) as Store;
    deepEqual(copia.txs.map((tx) => tx.note), ["Cine"]);
  });

  // El formulario de entonces no lo soltaba al pasar de Ahorro a Gasto.
  it("le quita a un gasto el bote que no le toca", () => {
    guarda(LEGACY_KEY, [viejo(1, { ...cafe, potId: "boteborrado0001" })]);
    adoptLegacy();
    equal(loadOutbox()[0].tx.potId, undefined);
  });

  it("recupera también el bote que se creó sin conexión", () => {
    const local = uuid(7);
    guarda(LEGACY_KEY, [viejo(1, { ...ahorro, potId: local })]);
    guarda("moneymanager.book.libro1", {
      ...vacio,
      pots: [{ id: local, name: "Viaje", target: 800 }],
    });
    adoptLegacy();
    const entry = loadOutbox()[0] as CreateEntry;
    deepEqual([entry.pot?.name, entry.pot?.target], ["Viaje", 800]);
    equal(entry.tx.potId, entry.pot?.id);
    equal(entry.pot?.id.length, 15);
  });
});
