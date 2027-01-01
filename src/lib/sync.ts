import {
  canSeeBook,
  createPot,
  createRecurring,
  createTx,
  deleteTx,
  findRecurringTx,
  getTx,
  isDuplicate,
  monthOf,
  skipMonth,
  statusOf,
  updateRecurring,
  updateTx,
  withLimit,
} from "./api";
import {
  addRecovered,
  changeEntry,
  changesBetween,
  contentOf,
  getEntry,
  isLegacyId,
  loadOutbox,
  type CreateEntry,
  type DeleteEntry,
  type OutboxEntry,
  type Saved,
  type UpdateEntry,
} from "./outbox";
import { pb } from "./pb";
import { esSesionMuerta } from "./session";
import type { NewTx, Recurring } from "./types";

/**
 * Manda la cola al servidor, de una en una y empezando por lo más antiguo.
 * Cada respuesta tiene su salida:
 *
 * - Guardado: sale de la cola.
 * - Rechazado: se aparta, con su motivo, y se sigue con lo demás.
 * - Sin red, servidor caído o demasiadas peticiones: se queda como estaba y se
 *   prueba otra vez más tarde.
 * - Sin sesión: no se toca nada hasta que su dueño vuelva a entrar.
 */

export type DrainCallbacks = {
  onSaved: (entry: OutboxEntry, saved: Saved) => void;
  onRejected: (entry: OutboxEntry) => void;
};

/** Lo de otra cuenta que se haya abierto en este móvil se queda esperándola. */
export const isMine = (entry: OutboxEntry) =>
  !entry.userId || entry.userId === pb.authStore.record?.id;

const pending = () => loadOutbox().filter((entry) => isMine(entry) && !entry.rejected);

let running: Promise<number> | null = null;

/** Devuelve cuántos se han quedado sin enviar, sin contar los apartados. */
export function drainOutbox(callbacks: DrainCallbacks): Promise<number> {
  running ??= inTurn(() => drain(callbacks))
    .then(() => pending().length)
    .finally(() => {
      running = null;
    });
  return running;
}

/**
 * Con dos pestañas abiertas, la cola la vacía una cada vez: si no, un borrado
 * hecho en esta podría adelantar al alta que la otra tiene a medias, y lo
 * borrado volvería. Si la otra no suelta el turno (el móvil la ha dormido), se
 * sigue sin ella.
 */
async function inTurn(work: () => Promise<void>) {
  if (!navigator.locks || !AbortSignal.timeout) return work();
  let started = false;
  const signal = AbortSignal.timeout(25_000);
  try {
    await navigator.locks.request("neto.cola", { signal }, () => {
      started = true;
      return work();
    });
  } catch (error) {
    if (started) throw error;
    await work();
  }
}

async function drain(callbacks: DrainCallbacks) {
  // Con qué versión se ha intentado ya cada uno en esta vuelta.
  const tried = new Map<string, number>();
  const failed: string[] = [];
  let secondChance = true;
  let failures = 0;
  // Dos fallos seguidos: no hay red o el servidor está caído, y se deja para
  // luego. Con uno solo se prueba el siguiente, por si la pega es de ese.
  while (failures < 2) {
    if (!pb.authStore.isValid) return;
    // Se lee la cola en cada paso: lo apuntado mientras tanto entra en la vuelta.
    // Los menos intentados van delante: uno que falle siempre no tapa a los demás.
    const [entry] = pending()
      .filter((e) => tried.get(e.id) !== e.rev)
      .sort((a, b) => a.attempts - b.attempts);
    if (!entry) {
      // Al volver la conexión, lo primero que sale suele fallar. Si lo de detrás
      // ha llegado es que hay red: se repite ya, sin esperar a la próxima vuelta.
      if (failures > 0 || failed.length === 0 || !secondChance) return;
      secondChance = false;
      failed.forEach((id) => tried.delete(id));
      continue;
    }
    tried.set(entry.id, entry.rev);
    // Se anota antes de salir: si la app se cierra a medias, consta que salió.
    changeEntry(entry.id, (now) => ({ ...now, attempts: now.attempts + 1 }));

    const outcome = await attempt(entry, callbacks);
    if (outcome === "signed-out") return;
    if (outcome === "later") failed.push(entry.id);
    failures = outcome === "later" ? failures + 1 : 0;
  }
}

async function attempt(entry: OutboxEntry, { onSaved, onRejected }: DrainCallbacks) {
  try {
    const saved = await send(entry);
    if (entry.action === "create" && entry.legacy && saved.tx?.id === entry.id) {
      addRecovered(saved.tx);
    }
    onSaved(entry, saved);
    changeEntry(entry.id, (now) => {
      if (now.rev === entry.rev) return null;
      // Se ha tocado mientras se enviaba: lo guardado es lo de antes, y lo nuevo
      // sale en el paso siguiente, sobre el apunte que tenga el servidor.
      if (now.action !== "create" || entry.action !== "create") return now;
      return {
        ...now,
        id: saved.tx?.id ?? now.id,
        action: "update",
        changes: changesBetween(entry.tx, now.tx),
        rulePatch: now.rule ?? now.rulePatch,
      };
    });
    return "done";
  } catch (error) {
    // Ha salido de la cuenta a mitad del envío: el apunte no tiene la culpa.
    if (!pb.authStore.isValid) return "signed-out";
    try {
      if (isTemporary(error)) return "later";
      if (!hasReason(error)) {
        if (!(await sessionAlive())) return "signed-out";
        // Con sesión y con acceso al libro, un 400 sin motivo es un fallo del
        // servidor (disco lleno, base ocupada). Ya se le pasará.
        if (statusOf(error) === 400 && (await canSeeBook(entry.bookId))) return "later";
      }
    } catch {
      return "later";
    }
    const rejected = { reason: reasonFor(error, entry), status: statusOf(error) };
    const found = error instanceof Hold ? error.tx : undefined;
    // Si se ha tocado mientras tanto, lo rechazado es lo de antes: se prueba con lo nuevo.
    changeEntry(entry.id, (now) =>
      now.rev === entry.rev ? { ...now, ...(found && { tx: found }), rejected } : now,
    );
    const now = getEntry(entry.id);
    if (now?.rejected) onRejected(now);
    return "done";
  }
}

function send(entry: OutboxEntry): Promise<Saved> {
  if (entry.action === "create") return sendCreate(entry);
  if (entry.action === "update") return sendUpdate(entry);
  return sendDelete(entry);
}

async function sendCreate(entry: CreateEntry): Promise<Saved> {
  const { id, bookId, tx: wanted, changes } = entry;
  if (entry.legacy && (await hasTwin(entry))) {
    throw new Hold(
      "Ya hay otro igual ese día, y puede que sea este mismo. Si son dos, dale a Reintentar; si no, bórralo.",
    );
  }

  const pot = await sendPot(entry);
  let rule = entry.rule && (await createRecurring(bookId, entry.rule, entry.rule.id));
  // Si ya estaba de un intento anterior y luego se corrigió, allí sigue lo viejo.
  if (rule && entry.rule && changes && differs(rule, entry.rule)) rule = await patchRule(entry.rule);

  let tx = null;
  try {
    tx = await createTx(bookId, wanted, id);
  } catch (error) {
    // Un fijo solo cabe una vez al mes. Si el hueco está ocupado es que ya lo
    // puso la app al abrir ese mes: está apuntado, aunque sea con otro id.
    if (wanted.recurringId && isDuplicate(error)) {
      tx = await findRecurringTx(wanted.recurringId, monthOf(wanted.date));
    }
    if (!tx) throw error;
  }
  // Si ya estaba, se le cambia lo corregido desde que salió y nada más.
  if (changes && Object.keys(changesBetween(tx, { ...tx, ...changes })).length > 0) {
    tx = await updateTx(tx.id, changes);
  }
  if (entry.rulePatch) rule = await patchRule(entry.rulePatch);
  return { tx, pot, rule };
}

async function sendUpdate(entry: UpdateEntry): Promise<Saved> {
  const { id, tx: wanted, changes = {}, leaves, rulePatch } = entry;
  const pot = await sendPot(entry);
  // Antes de sacar un fijo de su mes, ese mes se salta: si no, volvería a salir.
  let rule = leaves && wanted.recurringId ? await skipMonth(wanted.recurringId, leaves) : null;
  const tx = Object.keys(changes).length > 0 ? await updateTx(id, changes) : undefined;
  if (rulePatch) rule = await patchRule(rulePatch);
  return { tx, pot, rule: rule ?? undefined };
}

/** El bote que aún no estaba en el servidor, si el apunte va a uno así. */
const sendPot = async ({ bookId, pot }: OutboxEntry) =>
  pot && (await createPot(bookId, pot.name, pot.target, pot.id));

async function sendDelete(entry: DeleteEntry): Promise<Saved> {
  const { tx } = entry;
  // La cola antigua solo guardaba el id, y el borrado puede ser de hace meses:
  // mientras estuvo atascado el apunte siguió a la vista, y quizá se lo quedó.
  if (!tx.date) {
    const saved = await getTx(entry.id);
    if (saved) {
      throw new Hold(
        "Lo borraste hace tiempo y aquel borrado no llegó a salir. Reintentar lo borra de verdad.",
        contentOf(saved),
      );
    }
  }
  // Primero se salta el mes y después se borra. Al revés, si se corta en medio,
  // el recibo volvería a salir la próxima vez que se abra ese mes.
  const month = monthOf(tx.date ?? "");
  let rule = tx.recurringId ? await skipMonth(tx.recurringId, month) : null;
  // Un fijo borrado antes de confirmarse no deja nada detrás: si su repetición
  // ya había llegado, el mes que viene saldría sola.
  if (rule && entry.rule) rule = await updateRecurring(rule.id, { active: false });
  if (entry.rulePatch) rule = await patchRule(entry.rulePatch);
  try {
    await deleteTx(entry.id);
  } catch (error) {
    // Ya no estaba: lo borró otra persona, o un intento que se quedó sin respuesta.
    if (statusOf(error) !== 404 || !(await sessionAlive())) throw error;
    // Salvo que sea un fijo y lo haya puesto otro móvil, con otro id.
    const same = rule && (await findRecurringTx(rule.id, month));
    if (same) await deleteTx(same.id);
  }
  return { rule: rule ?? undefined };
}

const differs = (a: Recurring, b: Recurring) =>
  (["amount", "name", "section", "day", "startMonth"] as const).some((field) => a[field] !== b[field]);

function patchRule({ id, amount, name, section, day, startMonth }: Partial<Recurring> & { id: string }) {
  return updateRecurring(id, { amount, name, section, day, startMonth });
}

/**
 * La versión anterior mandaba los apuntes sin id. Si uno llegó y lo que se
 * perdió fue la respuesta, el servidor ya lo tiene con otro id y no hay manera
 * de saber si es el mismo. Habiendo uno igual no se decide por nadie: se aparta.
 *
 * Los fijos no hace falta mirarlos, que solo caben una vez al mes.
 */
async function hasTwin({ bookId, tx, createdAt }: CreateEntry) {
  if (tx.recurringId) return false;
  const { items } = await pb.collection("txs").getList(1, 50, {
    filter: pb.filter(
      "book = {:book} && date = {:date} && kind = {:kind} && amount = {:amount} && createdBy = {:me}",
      { book: bookId, date: tx.date, kind: tx.kind, amount: tx.amount, me: pb.authStore.record!.id },
    ),
    ...withLimit(),
  });
  return items.some(
    (row) =>
      row.note === tx.note &&
      Boolean(row.out) === Boolean(tx.out) &&
      // Otro de la cola antigua que acaba de llegar es otro apunte, no este.
      !isLegacyId(row.id) &&
      // Uno de antes de apuntarlo tampoco, con cinco minutos por si el reloj baila.
      Date.parse(String(row.created).replace(" ", "T")) > createdAt - 5 * 60_000,
  );
}

/** Algo que apartamos nosotros, sin que lo haya rechazado el servidor. */
class Hold extends Error {
  /** Lo que se ha sabido del apunte al ir a enviarlo, para enseñarlo. */
  tx?: NewTx;
  constructor(reason: string, tx?: NewTx) {
    super(reason);
    this.tx = tx;
  }
}

function isTemporary(error: unknown) {
  const status = statusOf(error);
  if (status === undefined) return false;
  return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
}

const reasonsIn = (error: unknown) =>
  (error as { response?: { data?: Record<string, unknown> } })?.response?.data ?? {};

const hasReason = (error: unknown) =>
  statusOf(error) === undefined || Object.keys(reasonsIn(error)).length > 0;

/**
 * Sin sesión, PocketBase no contesta 401: atiende como si no hubiera nadie, con
 * un 400 sin motivo al crear y un 404 al cambiar o borrar. Antes de creerse una
 * respuesta así se comprueba que la sesión sigue viva. Si no, se apartarían
 * apuntes buenos, o se daría por borrado lo que nadie ha tocado.
 */
async function sessionAlive() {
  if (!pb.authStore.isValid) return false;
  try {
    await pb.collection("users").authRefresh(withLimit());
    return true;
  } catch (error) {
    if (!esSesionMuerta(error)) throw error;
    pb.authStore.clear();
    return false;
  }
}

/** Por qué no se ha podido guardar, dicho para quien lo apuntó. */
function reasonFor(error: unknown, entry: OutboxEntry): string {
  if (error instanceof Hold) return error.message;
  const reasons = reasonsIn(error);
  if ("pot" in reasons) return "Ese bote ya no existe. Elige otro.";
  if ("recurring" in reasons) return "Ese fijo ya está apuntado en ese mes.";
  if ("amount" in reasons) return "El importe no vale.";
  if ("date" in reasons || "monthKey" in reasons) return "La fecha no vale.";
  if ("note" in reasons || "category" in reasons || "name" in reasons) {
    return "El nombre es demasiado largo.";
  }
  if (entry.action === "update" && statusOf(error) === 404) {
    return "Alguien lo ha borrado mientras tanto. Si lo reintentas, se vuelve a apuntar.";
  }
  if (!hasReason(error)) return "No tienes acceso a ese libro.";
  return "El servidor no lo ha aceptado.";
}
