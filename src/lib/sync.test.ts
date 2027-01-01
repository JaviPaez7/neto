import { deepEqual, equal, match, rejects } from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { Almacen, tokenPara } from "../../e2e/almacen";
import { Servidor, type Registro } from "../../e2e/servidor";
import { loadBook, materializeMonth } from "./api";
import {
  LEGACY_KEY,
  adoptLegacy,
  discardEntry,
  getEntry,
  loadOutbox,
  loadRecovered,
  queueCreate,
  queueDelete,
  queueEdit,
  retryEntry,
  type Saved,
} from "./outbox";
import { pb } from "./pb";
import { drainOutbox } from "./sync";
import type { NewTx, Tx } from "./types";

const almacen = new Almacen();
let servidor: Servidor;

/** Lo que le pasa a cada petición por el camino. Por defecto, nada. */
type Camino = (peticion: string, llegar: () => Response) => Response | Promise<Response>;
let camino: Camino;
let peticiones: string[];

const sinRed = () => {
  throw new TypeError("Failed to fetch");
};
const error = (status: number) => new Response(JSON.stringify({ status, data: {} }), { status });

// Nada de esto sale a la red: el servidor es el inventado de `e2e/`.
pb.baseURL = "http://pb.neto.test";
Object.assign(globalThis, {
  localStorage: almacen,
  fetch: async (entrada: string, init: RequestInit) => {
    const url = new URL(entrada);
    const metodo = init.method ?? "GET";
    const coleccion = url.pathname.split("/")[3];
    const cuerpo = init.body ? (JSON.parse(String(init.body)) as Registro) : null;
    const peticion = `${metodo} ${coleccion} ${cuerpo?.note ?? cuerpo?.name ?? ""}`.trim();
    peticiones.push(peticion);
    return camino(peticion, () => {
      const token = (init.headers as Record<string, string>).Authorization ?? null;
      const { status, body } = servidor.contesta(metodo, url, cuerpo, token);
      return new Response(body ? JSON.stringify(body) : null, { status });
    });
  },
});

const entra = (id: string) => {
  const token = tokenPara(id);
  servidor.sesiones.set(token, id);
  pb.authStore.save(token, servidor.users.find((u) => u.id === id) as never);
};

beforeEach(() => {
  almacen.clear();
  servidor = new Servidor();
  servidor.pon("users", { id: "lucia", name: "Lucía" });
  servidor.pon("users", { id: "marcos", name: "Marcos" });
  servidor.pon("books", { id: "casa", name: "Casa", owner: "lucia", members: ["lucia", "marcos"] });
  entra("lucia");
  camino = (_, llegar) => llegar();
  peticiones = [];
});

const yo = { bookId: "casa", userId: "lucia" };
const cafe: NewTx = {
  kind: "expense",
  amount: 2.5,
  section: "variable",
  category: "Comida",
  note: "Café",
  date: "2027-01-10",
};
const pan = { ...cafe, note: "Pan", amount: 1.2 };
const ahorro: NewTx = { ...cafe, kind: "saving", section: "ahorro", category: "Ahorro", note: "Ahorro" };

const guardados: [string, Saved][] = [];
const apartados: string[] = [];
const enviar = () => {
  guardados.length = 0;
  apartados.length = 0;
  return drainOutbox({
    onSaved: (entry, saved) => guardados.push([entry.id, saved]),
    onRejected: (entry) => apartados.push(entry.tx.note ?? entry.id),
  });
};
const enServidor = () => servidor.txs.map((tx) => `${tx.note} ${tx.amount}`).sort();
const motivo = () => loadOutbox()[0]?.rejected?.reason ?? "";
/** Deja pasar todo menos la primera petición que case, que hace lo que se diga. */
const unaVez = (que: string, hacer: (llegar: () => Response) => Response | Promise<Response>) => {
  let hecho = false;
  camino = (peticion, llegar) => {
    if (hecho || !peticion.startsWith(que)) return llegar();
    hecho = true;
    return hacer(llegar);
  };
};
const perderRespuesta = (llegar: () => Response) => {
  llegar();
  return sinRed();
};

describe("no se pierde nada", () => {
  it("manda la cola entera, por orden, y la vacía", async () => {
    queueCreate(yo, cafe);
    queueCreate(yo, ahorro, { newPot: { name: "Viaje", target: 1000 } });
    queueCreate(yo, { ...cafe, note: "Alquiler", amount: 620, section: "fijo" }, { repeat: true });
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Ahorro 2.5", "Alquiler 620", "Café 2.5"]);
    equal(servidor.pots[0].target, 1000);
    equal(servidor.txs.find((tx) => tx.note === "Ahorro")?.pot, servidor.pots[0].id);
    equal(servidor.txs.find((tx) => tx.note === "Alquiler")?.recurring, servidor.recurrings[0].id);
    equal(loadOutbox().length, 0);
  });

  // El fallo grave: la cola guardaba su copia al acabar y pisaba lo nuevo.
  it("lo que se apunta mientras se envía otro también llega", async () => {
    queueCreate(yo, cafe);
    unaVez("POST txs Café", (llegar) => {
      queueCreate(yo, pan);
      return llegar();
    });
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Café 2.5", "Pan 1.2"]);
  });

  it("sin red se queda todo, y dos fallos seguidos bastan para esperar", async () => {
    for (const note of ["Uno", "Dos", "Tres"]) queueCreate(yo, { ...cafe, note });
    camino = sinRed;
    equal(await enviar(), 3);
    equal(peticiones.length, 2);
    camino = (_, llegar) => llegar();
    equal(await enviar(), 0);
    equal(servidor.txs.length, 3);
  });

  it("si al volver la conexión falla el primero y llega el segundo, se repite en el acto", async () => {
    queueCreate(yo, { ...cafe, note: "Gimnasio" }, { repeat: true });
    queueCreate(yo, pan);
    unaVez("POST recurrings", sinRed);
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Gimnasio 2.5", "Pan 1.2"]);
  });

  it("una respuesta cortada a medias no confirma nada", async () => {
    queueCreate(yo, cafe);
    unaVez("POST txs", () => new Response('{"id":"caf', { status: 200 }));
    equal(await enviar(), 1);
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Café 2.5"]);
  });

  // El cliente la daría por buena y vacía, y se vería un libro sin movimientos.
  it("un libro que llega cortado no es un libro vacío", async () => {
    servidor.pon("txs", { book: "casa", ...cafe });
    unaVez("GET txs", () => new Response('{"items":[{"id":', { status: 200 }));
    await rejects(loadBook("casa"));
    equal((await loadBook("casa")).txs.length, 1);
  });

  it("con la sesión muerta no aparta ni borra nada: espera a que se vuelva a entrar", async () => {
    servidor.pon("txs", { id: "deantes", book: "casa", ...cafe });
    queueCreate(yo, pan);
    queueDelete(yo, { id: "deantes", ...cafe });
    servidor.sesiones.clear();
    await enviar();
    equal(pb.authStore.isValid, false);
    deepEqual(apartados, []);
    equal(loadOutbox().length, 2);

    entra("lucia");
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Pan 1.2"]);
  });

  it("salir de la cuenta a mitad de un envío no aparta nada", async () => {
    queueCreate(yo, cafe, { repeat: true });
    unaVez("POST recurrings", (llegar) => {
      const respuesta = llegar();
      pb.authStore.clear();
      return respuesta;
    });
    await enviar();
    deepEqual(apartados, []);
    entra("lucia");
    equal(await enviar(), 0);
    deepEqual([servidor.txs.length, servidor.recurrings.length], [1, 1]);
  });

  // Disco lleno, base ocupada: PocketBase contesta lo mismo que sin permiso.
  it("un fallo del servidor sin explicación, teniendo acceso, no es culpa del apunte", async () => {
    queueCreate(yo, cafe);
    unaVez("POST txs", () => error(400));
    equal(await enviar(), 1);
    deepEqual(apartados, []);
    equal(await enviar(), 0);
  });

  it("lo apuntado con otra cuenta en el mismo móvil se queda esperándola", async () => {
    queueCreate(yo, cafe);
    entra("marcos");
    await enviar();
    equal(servidor.txs.length, 0);
    entra("lucia");
    await enviar();
    equal(servidor.txs[0].createdBy, "lucia");
  });
});

describe("un rechazo no bloquea a los demás", () => {
  it("se aparta con su motivo y sigue con el siguiente", async () => {
    queueCreate(yo, { ...ahorro, potId: "botequenoexiste" });
    queueCreate(yo, pan);
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Pan 1.2"]);
    deepEqual(apartados, ["Ahorro"]);
    match(motivo(), /bote/);

    // Y no se vuelve a intentar solo.
    peticiones = [];
    await enviar();
    deepEqual(peticiones, []);
  });

  it("corregido, sale", async () => {
    const { id } = queueCreate(yo, { ...ahorro, potId: "botequenoexiste" });
    await enviar();
    servidor.pon("pots", { id: "viaje", book: "casa", name: "Viaje" });
    queueEdit(yo, { id, ...ahorro }, { potId: "viaje" });
    equal(await enviar(), 0);
    equal(servidor.txs[0].pot, "viaje");
  });

  it("un cambio a un bote que aún no ha llegado lo crea antes", async () => {
    servidor.pon("txs", { id: "deantes", book: "casa", ...ahorro, monthKey: "2027-01" });
    const { pot } = queueCreate(yo, ahorro, { newPot: { name: "Viaje", target: 0 } });
    camino = sinRed;
    await enviar();
    queueEdit(yo, { id: "deantes", ...ahorro }, { potId: pot?.id });
    camino = (_, llegar) => llegar();
    equal(await enviar(), 0);
    deepEqual(apartados, []);
    deepEqual(servidor.txs.map((tx) => tx.pot), [pot?.id, pot?.id]);
    equal(servidor.pots.length, 1);
  });

  it("si te han sacado del libro, lo dice", async () => {
    queueCreate({ ...yo, bookId: "deotros" }, cafe);
    await enviar();
    match(motivo(), /acceso/);
  });

  it("borrar algo que la otra persona ya borró no es un problema", async () => {
    queueDelete(yo, { id: "yaborrado", ...cafe });
    queueCreate(yo, pan);
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Pan 1.2"]);
    deepEqual(apartados, []);
  });

  it("cambiar algo que han borrado se avisa, y reintentarlo lo recupera", async () => {
    queueEdit(yo, { id: "yaborrado", ...cafe }, { amount: 3 });
    await enviar();
    match(motivo(), /borrado/);
    retryEntry("yaborrado");
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Café 3"]);
  });

  it("un servidor que falla con uno no impide mandar los demás", async () => {
    queueCreate(yo, cafe);
    queueCreate(yo, pan);
    camino = (peticion, llegar) => (peticion === "POST txs Café" ? error(500) : llegar());
    equal(await enviar(), 1);
    deepEqual(enServidor(), ["Pan 1.2"]);
    deepEqual(apartados, []);
  });

  it("ni aunque falle siempre con los dos primeros", async () => {
    for (const note of ["Uno", "Dos", "Tres"]) queueCreate(yo, { ...cafe, note });
    camino = (peticion, llegar) => (/POST txs (Uno|Dos)/.test(peticion) ? error(500) : llegar());
    await enviar();
    equal(await enviar(), 2);
    deepEqual(enServidor(), ["Tres 2.5"]);
  });

  // El límite de altas seguidas del servidor: a una cola larga le toca seguro.
  it("que pidan ir más despacio no es un rechazo", async () => {
    queueCreate(yo, cafe);
    camino = (peticion, llegar) => (peticion.startsWith("POST txs") ? error(429) : llegar());
    equal(await enviar(), 1);
    equal(motivo(), "");
  });
});

describe("repetir un envío no duplica", () => {
  it("el servidor lo guardó y la respuesta se perdió", async () => {
    queueCreate(yo, cafe);
    unaVez("POST txs", perderRespuesta);
    equal(await enviar(), 1);
    equal(servidor.txs.length, 1);
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Café 2.5"]);
    equal(guardados[0][1].tx?.id, servidor.txs[0].id);
  });

  // PocketBase aquí no se queja del id, sino de que el fijo ya está en ese mes.
  it("tampoco un fijo, ni su repetición, ni un bote nuevo", async () => {
    queueCreate(yo, { ...cafe, note: "Alquiler" }, { repeat: true });
    queueCreate(yo, ahorro, { newPot: { name: "Viaje", target: 0 } });
    const perdidas = new Set<string>();
    camino = (peticion, llegar) => {
      if (!peticion.startsWith("POST") || perdidas.has(peticion)) return llegar();
      perdidas.add(peticion);
      return perderRespuesta(llegar);
    };
    for (let vuelta = 0; vuelta < 5; vuelta += 1) await enviar();
    equal(loadOutbox().length, 0);
    deepEqual(enServidor(), ["Ahorro 2.5", "Alquiler 2.5"]);
    deepEqual([servidor.recurrings.length, servidor.pots.length], [1, 1]);
  });

  it("si mientras tanto borraron el bote, sigue sabiendo que ya estaba", async () => {
    servidor.pon("pots", { id: "viaje", book: "casa", name: "Viaje" });
    queueCreate(yo, { ...ahorro, potId: "viaje" });
    unaVez("POST txs", perderRespuesta);
    await enviar();
    servidor.pots = [];
    equal(await enviar(), 0);
    equal(servidor.txs.length, 1);
    deepEqual(apartados, []);
  });

  it("no pisa lo que la otra persona corrigió entre medias", async () => {
    queueCreate(yo, cafe);
    unaVez("POST txs", perderRespuesta);
    await enviar();
    servidor.txs[0].amount = 2.8;
    await enviar();
    deepEqual(enServidor(), ["Café 2.8"]);
  });
});

describe("lo que corrige la otra persona se respeta", () => {
  it("cambiar la categoría no deshace su importe", async () => {
    servidor.pon("txs", { id: "cena", book: "casa", ...cafe, amount: 50, monthKey: "2027-01" });
    const enPantalla = { id: "cena", ...cafe, amount: 50 };
    queueEdit(yo, enPantalla, { ...cafe, amount: 50, category: "Ocio" });
    servidor.txs[0].amount = 55;
    await enviar();
    deepEqual([servidor.txs[0].amount, servidor.txs[0].category], [55, "Ocio"]);
  });

  it("tampoco si el apunte era mío y su respuesta se había perdido", async () => {
    const { id } = queueCreate(yo, cafe);
    unaVez("POST txs", perderRespuesta);
    await enviar();
    servidor.txs[0].amount = 2.8;
    queueEdit(yo, { id, ...cafe }, { category: "Ocio" });
    await enviar();
    deepEqual([servidor.txs[0].amount, servidor.txs[0].category], [2.8, "Ocio"]);
  });
});

describe("cambiar algo que está de camino", () => {
  const alVuelo = (hacer: () => void) =>
    unaVez("POST txs", (llegar) => {
      hacer();
      return llegar();
    });

  it("corregirlo mientras se envía deja el importe bueno, también en su repetición", async () => {
    const { id } = queueCreate(yo, { ...cafe, amount: 62 }, { repeat: true });
    alVuelo(() => queueEdit(yo, { id, ...cafe }, { amount: 620 }));
    equal(await enviar(), 0);
    deepEqual([servidor.txs[0].amount, servidor.recurrings[0].amount], [620, 620]);
  });

  it("corregirlo después de perder la respuesta, también", async () => {
    const { id } = queueCreate(yo, { ...cafe, amount: 62 }, { repeat: true });
    unaVez("POST txs", perderRespuesta);
    await enviar();
    queueEdit(yo, { id, ...cafe }, { amount: 620 });
    equal(await enviar(), 0);
    deepEqual([servidor.txs.length, servidor.txs[0].amount], [1, 620]);
    equal(servidor.recurrings[0].amount, 620);
  });

  // Si no, el mes que viene saldría sola: y quien lo borró ya lo ha vuelto a apuntar bien.
  it("un fijo borrado antes de confirmarse no deja viva su repetición", async () => {
    const { id, tx } = queueCreate(yo, { ...cafe, note: "Alquiler" }, { repeat: true });
    camino = (peticion, llegar) => (peticion.startsWith("POST txs") ? sinRed() : llegar());
    await enviar();
    equal(servidor.recurrings[0].active, true);
    queueDelete(yo, { id, ...tx });
    equal(await enviar(), 0);
    deepEqual([servidor.txs.length, servidor.recurrings[0].active], [0, false]);
  });

  it("borrarlo mientras se envía lo borra de verdad", async () => {
    const { id } = queueCreate(yo, cafe);
    alVuelo(() => queueDelete(yo, { id, ...cafe }));
    equal(await enviar(), 0);
    equal(servidor.txs.length, 0);
  });
});

const reglaDeLaLuz = {
  id: "regla",
  book: "casa",
  name: "Luz",
  amount: 40,
  startMonth: "2026-10",
  skippedMonths: [],
};

describe("el otro móvil pone el fijo del mes antes de que llegue el mío", () => {
  /** La repetición llega, el apunte no, y la otra persona abre ese mes. */
  const aMedias = async () => {
    const { id, tx } = queueCreate(yo, { ...cafe, note: "Alquiler" }, { repeat: true });
    camino = (peticion, llegar) => (peticion.startsWith("POST txs") ? sinRed() : llegar());
    await enviar();
    const recurring = servidor.recurrings[0].id;
    servidor.pon("txs", { id: "suyo", book: "casa", ...cafe, note: "Alquiler", recurring, monthKey: "2027-01" });
    camino = (_, llegar) => llegar();
    return { id, ...tx };
  };

  it("no lo repite", async () => {
    await aMedias();
    equal(await enviar(), 0);
    deepEqual(servidor.txs.map((tx) => tx.id), ["suyo"]);
  });

  it("si lo corrijo mientras se envía, el cambio va al suyo", async () => {
    const mio = await aMedias();
    unaVez("POST txs", (llegar) => {
      queueEdit(yo, mio, { amount: 620 });
      return llegar();
    });
    equal(await enviar(), 0);
    deepEqual([servidor.txs.length, servidor.txs[0].amount], [1, 620]);
    equal(servidor.recurrings[0].amount, 620);
  });

  it("si lo borro, se va el suyo y no vuelve el mes que viene", async () => {
    queueDelete(yo, await aMedias());
    equal(await enviar(), 0);
    deepEqual([servidor.txs.length, servidor.recurrings[0].active], [0, false]);
  });
});

describe("los fijos", () => {
  const recibo = (): Tx => {
    servidor.pon("recurrings", reglaDeLaLuz);
    servidor.pon("txs", { id: "recibo", book: "casa", ...cafe, recurring: "regla", monthKey: "2027-01" });
    return { id: "recibo", ...cafe, recurringId: "regla" };
  };

  // Al revés, si se corta a la mitad, el recibo volvería a salir al abrir el mes.
  it("al borrar un recibo, primero se salta el mes y luego se borra", async () => {
    queueDelete(yo, recibo());
    unaVez("DELETE txs", sinRed);
    await enviar();
    deepEqual(servidor.recurrings[0].skippedMonths, ["2027-01"]);
    equal(servidor.txs.length, 1);
    await enviar();
    equal(servidor.txs.length, 0);
  });

  it("«los meses siguientes» cambia también la regla", async () => {
    queueEdit(yo, recibo(), { amount: 45, note: "Luz" }, { nextMonths: true });
    equal(await enviar(), 0);
    deepEqual([servidor.txs[0].amount, servidor.recurrings[0].amount], [45, 45]);
  });

  // Si no, al reabrir enero la app lo volvería a poner y saldría en los dos meses.
  it("pasar un recibo a otro mes no deja que vuelva a salir en el suyo", async () => {
    queueEdit(yo, recibo(), { date: "2027-02-01" });
    equal(await enviar(), 0);
    deepEqual(servidor.txs.map((tx) => tx.monthKey), ["2027-02"]);
    deepEqual(servidor.recurrings[0].skippedMonths, ["2027-01"]);
  });

  it("recuperar un recibo borrado que otro móvil ya ha repuesto le pone mi importe", async () => {
    queueEdit(yo, recibo(), { amount: 650 });
    servidor.txs[0].id = "repuesto";
    await enviar();
    match(motivo(), /borrado/);
    retryEntry("recibo");
    equal(await enviar(), 0);
    deepEqual(servidor.txs.map((tx) => [tx.id, tx.amount]), [["repuesto", 650]]);
  });

  // La copia del móvil puede ser de hace días.
  it("uno parado o saltado desde otro sitio no vuelve a salir al abrir el mes", async () => {
    servidor.pon("recurrings", { ...reglaDeLaLuz, kind: "expense", section: "fijo", day: 1, active: true });
    const copia = await loadBook("casa");
    servidor.recurrings[0].active = false;
    deepEqual(await materializeMonth("casa", copia, "2027-01"), []);
    Object.assign(servidor.recurrings[0], { active: true, skippedMonths: ["2027-01"] });
    deepEqual(await materializeMonth("casa", copia, "2027-01"), []);
    equal(servidor.txs.length, 0);
    equal((await materializeMonth("casa", copia, "2027-02")).length, 1);
  });

  it("si la app ya lo había puesto al abrir el mes, no lo repite ni lo aparta", async () => {
    const tx = recibo();
    queueCreate(yo, { ...cafe, recurringId: tx.recurringId });
    equal(await enviar(), 0);
    equal(servidor.txs.length, 1);
    equal(guardados[0][1].tx?.id, "recibo");
  });
});

describe("lo atascado con la versión anterior", () => {
  const deja = (...payloads: NewTx[]) => {
    const items = payloads.map((payload, n) => ({
      id: `item${n}`,
      type: "createTx",
      bookId: "casa",
      payload,
      tempId: `opt_1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4b${10 + n}`,
      createdAt: Date.now() - 60_000,
    }));
    almacen.setItem(LEGACY_KEY, JSON.stringify(items));
    adoptLegacy();
  };

  it("llega, y queda anotado para contárselo a su dueño", async () => {
    deja(cafe, pan);
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Café 2.5", "Pan 1.2"]);
    deepEqual(loadRecovered().map((tx) => tx.note).sort(), ["Café", "Pan"]);
  });

  it("dos iguales de verdad llegan los dos", async () => {
    deja(cafe, cafe);
    equal(await enviar(), 0);
    equal(servidor.txs.length, 2);
  });

  // Entonces se mandaban sin id: si llegó y se perdió la respuesta, no hay forma
  // de saber si es el mismo. Decide su dueño.
  it("si ya hay otro igual en el servidor, pregunta antes de repetirlo", async () => {
    servidor.pon("txs", { book: "casa", ...cafe, createdBy: "lucia" });
    deja(cafe, pan);
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Café 2.5", "Pan 1.2"]);
    match(motivo(), /otro igual/);

    retryEntry(loadOutbox()[0].id);
    equal(await enviar(), 0);
    deepEqual(enServidor(), ["Café 2.5", "Café 2.5", "Pan 1.2"]);
  });

  it("uno igual de otra persona, o de antes, no cuenta", async () => {
    servidor.pon("txs", { book: "casa", ...cafe, createdBy: "marcos" });
    servidor.pon("txs", { book: "casa", ...cafe, createdBy: "lucia", created: "2026-12-01 10:00:00.000Z" });
    deja(cafe);
    equal(await enviar(), 0);
    equal(servidor.txs.length, 3);
  });

  const borradoAntiguo = async () => {
    servidor.pon("recurrings", reglaDeLaLuz);
    servidor.pon("txs", { id: "recibo", book: "casa", ...cafe, recurring: "regla" });
    const borrado = { id: "item", type: "deleteTx", txId: "recibo", createdAt: 1 };
    almacen.setItem(LEGACY_KEY, JSON.stringify([borrado]));
    adoptLegacy();
    await enviar();
  };

  // Mientras estuvo atascado el apunte siguió a la vista, y quizá se lo quedó.
  it("un borrado de hace meses no se hace por su cuenta: se pregunta, diciendo cuál es", async () => {
    await borradoAntiguo();
    equal(servidor.txs.length, 1);
    deepEqual(apartados, ["Café"]);
    match(motivo(), /borraste hace tiempo/);
    discardEntry("recibo");
    await enviar();
    equal(servidor.txs.length, 1);
  });

  it("si dice que sí, se borra y su mes no vuelve", async () => {
    await borradoAntiguo();
    retryEntry("recibo");
    equal(await enviar(), 0);
    equal(servidor.txs.length, 0);
    deepEqual(servidor.recurrings[0].skippedMonths, ["2027-01"]);
    equal(getEntry("recibo"), null);
  });
});
