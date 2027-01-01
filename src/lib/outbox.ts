import { newId } from "./format";
import type { NewTx, Recurring, SavingPot, Store, Tx } from "./types";

/**
 * La cola: lo que se ha apuntado y el servidor aún no ha confirmado. Cada
 * apunte tiene su propia casilla en el almacén del navegador, y de ahí solo
 * sale cuando el servidor dice que lo tiene o cuando su dueño lo descarta.
 *
 * Antes era una lista entera en una sola clave. Quien la vaciaba se llevaba una
 * copia, y al terminar la guardaba encima de lo apuntado mientras tanto: ese
 * apunte se perdía. Con una casilla por apunte no hay copia que pisar, tampoco
 * entre dos pestañas abiertas a la vez.
 *
 * Aquí no se habla con el servidor: eso lo hace `sync.ts`.
 */
const PREFIX = "moneymanager.cola.";
const RECOVERED_KEY = "moneymanager.recuperados";

/** La cola de la versión anterior, una lista en una sola clave. */
export const LEGACY_KEY = "moneymanager.outbox";
const CACHE_PREFIX = "moneymanager.book.";

type Base = {
  /** El id del apunte, también en el servidor: lo pone el móvil. */
  id: string;
  bookId: string;
  /** Quién lo apuntó. Con otra cuenta abierta en el mismo móvil, ni se toca. */
  userId?: string;
  createdAt: number;
  /** Veces que ha salido hacia el servidor. Con cero, seguro que no lo tiene. */
  attempts: number;
  /** Sube con cada cambio: si se toca mientras se envía, falta mandar lo nuevo. */
  rev: number;
  /** El servidor no lo ha aceptado y espera a que su dueño decida. */
  rejected?: { reason: string; status?: number };
  /**
   * Solo lo que se ha corregido. Es lo único que se le cambia al servidor: lo
   * demás puede haberlo tocado la otra persona, y mandarlo todo lo desharía.
   */
  changes?: Partial<NewTx>;
  /** El bote al que va, si tampoco ha llegado: hay que crearlo antes. */
  pot?: SavingPot;
  /** «Cambiar también los meses siguientes»: lo que hay que tocar en su regla. */
  rulePatch?: RulePatch;
};

export type RulePatch = Pick<Recurring, "id" | "amount" | "name" | "section"> &
  Partial<Pick<Recurring, "day" | "startMonth">>;

/**
 * Un apunte nuevo. Lleva dentro el bote o la repetición que haya que crear
 * antes, para que todo lo que se hizo de una vez se guarde o se aparte junto.
 */
export type CreateEntry = Base & {
  action: "create";
  tx: NewTx;
  rule?: Recurring;
  /** Viene de la versión anterior, que mandaba los apuntes sin id. */
  legacy?: boolean;
};

export type UpdateEntry = Base & {
  action: "update";
  /** Entero, para enseñarlo si se aparta y por si hay que volver a crearlo. */
  tx: Partial<NewTx>;
  /** El mes del que sale un fijo al cambiarle la fecha: sin saltarlo, volvería. */
  leaves?: string;
};

export type DeleteEntry = Base & {
  action: "delete";
  tx: Partial<NewTx>;
  /** La repetición que nació con él, si no llegó a confirmarse: se va también. */
  rule?: Recurring;
};

export type OutboxEntry = CreateEntry | UpdateEntry | DeleteEntry;

/** Lo que el servidor ha confirmado de una entrada. */
export type Saved = { tx?: Tx; pot?: SavingPot; rule?: Recurring };

// ---------------------------------------------------------------- almacén

const listeners = new Set<() => void>();

/** Avisa cuando cambia la cola. Devuelve cómo dejar de escuchar. */
export function onOutboxChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function keysWith(prefix: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

export function getEntry(id: string): OutboxEntry | null {
  return readJson(PREFIX + id) as OutboxEntry | null;
}

/** Todo lo que hay en la cola, lo más antiguo primero. */
export function loadOutbox(): OutboxEntry[] {
  return keysWith(PREFIX)
    .map((key) => readJson(key) as OutboxEntry | null)
    .filter((entry) => entry !== null)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Si no cabe, `setItem` lanza y el error sube: decir «Guardado» sin haberlo
 * escrito es justo lo que no puede pasar.
 */
function write(entry: OutboxEntry) {
  localStorage.setItem(PREFIX + entry.id, JSON.stringify(entry));
  listeners.forEach((listener) => listener());
}

function remove(id: string) {
  localStorage.removeItem(PREFIX + id);
  listeners.forEach((listener) => listener());
}

/**
 * Cambia una entrada partiendo de lo que haya escrito ahora mismo, no de una
 * copia. Si ya no está, no la resucita; si `change` devuelve `null`, la quita, y
 * si le cambia el id, la muda de casilla.
 */
export function changeEntry(id: string, change: (now: OutboxEntry) => OutboxEntry | null) {
  const now = getEntry(id);
  if (!now) return;
  const next = change(now);
  if (next) write(next);
  if (next?.id !== id) remove(id);
}

// ------------------------------------------------------------ operaciones

type Owner = { bookId: string; userId?: string };

const fresh = ({ bookId, userId }: Owner) => ({
  bookId,
  userId,
  createdAt: Date.now(),
  attempts: 0,
  rev: 0,
});

/** De un movimiento, solo lo que se le manda al servidor. */
export const contentOf = (tx: Partial<Tx>) => {
  const { kind, amount, section, category, note, date, recurringId, potId, out } = tx;
  const content = { kind, amount, section, category, note, date, recurringId, potId, out };
  const known = Object.entries(content).filter(([, value]) => value !== undefined);
  return Object.fromEntries(known) as NewTx;
};

/** Qué campos cambian de una versión a otra, con su valor nuevo. */
export function changesBetween(before: Partial<NewTx>, after: Partial<NewTx>): Partial<NewTx> {
  const fields = ["amount", "note", "date", "section", "category", "potId"] as const;
  const changed = fields.filter((field) => (before[field] ?? "") !== (after[field] ?? ""));
  return Object.fromEntries(changed.map((field) => [field, after[field] ?? ""]));
}

const monthOf = (date = "") => date.slice(0, 7);

/** La repetición que le toca a un apunte: mismo nombre, importe y día. */
function ruleFor(tx: NewTx, id: string): Recurring {
  return {
    id,
    kind: tx.kind,
    section: tx.section,
    name: tx.note,
    amount: tx.amount,
    day: Number(tx.date.slice(8, 10)),
    startMonth: tx.date.slice(0, 7),
    active: true,
    skippedMonths: [],
    potId: tx.potId,
  };
}

/**
 * Apunta algo nuevo. Lanza si no se ha podido escribir en el móvil.
 *
 * Un bote que aún no ha llegado al servidor viaja con cada apunte que lo usa:
 * si el primero se borra o se aparta, el segundo no se queda sin él.
 */
export function queueCreate(
  owner: Owner,
  data: NewTx,
  { repeat = false, newPot }: { repeat?: boolean; newPot?: Omit<SavingPot, "id"> } = {},
): CreateEntry {
  const pot = newPot ? { ...newPot, id: newId() } : pendingPot(data.potId);
  const rule = repeat ? ruleFor(data, newId()) : undefined;
  const tx = { ...data, potId: pot?.id ?? data.potId, recurringId: rule?.id ?? data.recurringId };
  const entry: CreateEntry = { ...fresh(owner), id: newId(), action: "create", tx, pot, rule };
  write(entry);
  return entry;
}

const pendingPot = (potId?: string) =>
  potId ? loadOutbox().find((entry) => entry.pot?.id === potId)?.pot : undefined;

/**
 * Cambia un apunte, esté ya en el servidor o no. Sirve también para corregir
 * uno apartado, que con esto vuelve a la cola. `tx` es el apunte tal como se
 * está viendo: lo que no se haya tocado sobre eso no es un cambio.
 */
export function queueEdit(
  owner: Owner,
  tx: Pick<Tx, "id"> & Partial<Tx>,
  changes: Partial<NewTx>,
  { nextMonths = false }: { nextMonths?: boolean } = {},
) {
  const saved = getEntry(tx.id);
  const now = saved && revived(saved);
  const before = { ...now?.tx, ...contentOf(tx) };
  const next = { ...before, ...changes };
  const changed = changesBetween(before, next);
  const changeRule = nextMonths && tx.recurringId;
  // Guardar sin haber tocado nada no manda nada.
  if (!now && !changeRule && Object.keys(changed).length === 0) return;

  const common = {
    tx: next,
    pot: pendingPot(next.potId),
    rulePatch: changeRule
      ? { id: changeRule, amount: next.amount, name: next.note, section: next.section }
      : now?.rulePatch,
    rejected: undefined,
    rev: (now?.rev ?? 0) + 1,
  };
  if (now?.action === "create") {
    write({
      ...now,
      ...common,
      // La repetición aún no existe: nace ya con lo corregido.
      rule: now.rule && ruleFor(next, now.rule.id),
      // Si ya había salido, el servidor puede tener lo de antes.
      changes: now.attempts > 0 ? { ...now.changes, ...changed } : undefined,
    });
    return;
  }
  // Un fijo que se cambia de mes deja un hueco en el suyo, y la app lo volvería
  // a poner. Cuenta el mes que tiene en el servidor, aunque se mueva dos veces.
  const from = (now?.action === "update" && now.leaves) || monthOf(before.date);
  const moved = Boolean(tx.recurringId) && from !== monthOf(next.date);
  write({
    ...(now ?? { ...fresh(owner), id: tx.id }),
    ...common,
    action: "update",
    changes: { ...now?.changes, ...changed },
    leaves: moved ? from : undefined,
  });
}

/** Cambiar algo que otra persona ha borrado no lleva a nada: hay que volver a crearlo. */
function revived(entry: OutboxEntry): OutboxEntry {
  const gone = entry.action === "update" && entry.rejected?.status === 404;
  return gone ? { ...entry, action: "create", tx: entry.tx as NewTx } : entry;
}

/** Borra un apunte. Si no ha salido nunca de aquí, basta con quitarlo. */
export function queueDelete(owner: Owner, tx: Pick<Tx, "id"> & Partial<Tx>) {
  const now = getEntry(tx.id);
  if (now?.action === "create" && now.attempts === 0) {
    remove(tx.id);
    return;
  }
  write({
    ...fresh(owner),
    id: tx.id,
    action: "delete",
    tx: { ...contentOf(tx), ...now?.tx },
    rule: now?.action === "create" ? now.rule : undefined,
    rulePatch: now?.rulePatch,
    rev: (now?.rev ?? 0) + 1,
  });
}

/** Vuelve a intentar uno apartado, tal cual está. */
export function retryEntry(id: string) {
  changeEntry(id, (now) => {
    const again = { ...revived(now), rejected: undefined, rev: now.rev + 1 };
    // Quien lo reintenta ya ha visto que había otro igual: es que son dos.
    return again.action === "create" ? { ...again, legacy: undefined } : again;
  });
}

/** Descarta uno apartado. Si era un cambio o un borrado, el apunte se queda como estaba. */
export function discardEntry(id: string) {
  changeEntry(id, (now) => {
    if (now.action !== "create" || now.attempts === 0) return null;
    // Aunque lo haya rechazado, un intento anterior pudo llegar: se borra allí.
    // Pero solo él. Si su repetición no nació con él, el recibo de ese mes que
    // tenga el servidor es otro, el bueno, y no se toca.
    const tx = now.rule ? now.tx : { ...now.tx, recurringId: undefined };
    return { ...now, tx, action: "delete", rejected: undefined, rev: now.rev + 1 };
  });
}

/**
 * Los fijos que no hay que poner al abrir un mes. Los que ya tienen el suyo en
 * la cola, para crearse o para borrarse; y, en cualquier mes, aquellos cuya
 * regla está pendiente de cambiar: saldrían con el importe viejo.
 */
export function queuedRecurrings(month: string) {
  const ids = loadOutbox().flatMap((entry) => {
    const own = entry.tx.date?.startsWith(month) ? entry.tx.recurringId : undefined;
    if (entry.rejected) return [own];
    return [own, entry.rulePatch?.id, entry.action === "update" ? undefined : entry.rule?.id];
  });
  return new Set(ids);
}

// ---------------------------------------------------------------- pantalla

export const upsert = <T extends { id: string }>(rows: T[], row: T): T[] =>
  rows.some((r) => r.id === row.id) ? rows.map((r) => (r.id === row.id ? row : r)) : [row, ...rows];

/**
 * Si un movimiento es el de esta entrada. Un fijo solo cabe una vez al mes, así
 * que el de su mes es él aunque tenga otro id: lo habrá puesto otro móvil al
 * abrir ese mes, antes de que llegara el de aquí.
 */
function isSame(tx: Tx, { id, tx: queued }: OutboxEntry) {
  if (tx.id === id) return true;
  const sameRule = Boolean(tx.recurringId) && tx.recurringId === queued.recurringId;
  return sameRule && monthOf(tx.date) === monthOf(queued.date);
}

/**
 * El libro tal como se enseña: lo que dice el servidor con la cola encima. Lo
 * apartado no entra, porque no está guardado: contarlo en el saldo sería volver
 * a decir que sí.
 */
export function withOutbox(store: Store, entries: OutboxEntry[], bookId: string): Store {
  let { txs, pots } = store;
  for (const entry of entries) {
    if (entry.rejected || (entry.bookId && entry.bookId !== bookId)) continue;
    if (entry.action === "delete") {
      txs = txs.filter((tx) => !isSame(tx, entry));
      continue;
    }
    const current = txs.find((tx) => tx.id === entry.id || (entry.action === "create" && isSame(tx, entry)));
    if (!current && entry.action === "update") continue;
    const mine = entry.action === "create" ? entry.tx : entry.changes;
    const row = { ...current, ...mine, id: entry.id, pending: true } as Tx;
    txs = current ? txs.map((tx) => (tx === current ? row : tx)) : [row, ...txs];
    const { pot } = entry;
    if (pot && !pots.some((p) => p.id === pot.id)) pots = [...pots, { ...pot, pending: true }];
  }
  return { ...store, txs, pots };
}

/** El libro del servidor, con lo que acaba de confirmar. */
export function withSaved(store: Store, entry: OutboxEntry, { tx, pot, rule }: Saved): Store {
  const txs = tx ? upsert(store.txs, tx) : store.txs;
  return {
    ...store,
    txs: entry.action === "delete" ? txs.filter((row) => !isSame(row, entry)) : txs,
    pots: pot ? [...store.pots.filter((p) => p.id !== pot.id), pot] : store.pots,
    recurrings: rule ? upsert(store.recurrings, rule) : store.recurrings,
  };
}

// --------------------------------------------- lo de la versión anterior

type LegacyItem = {
  id: string;
  createdAt: number;
  type: "createTx" | "updateTx" | "deleteTx";
  bookId: string;
  payload: NewTx;
  tempId: string;
  txId: string;
  patch: Partial<NewTx>;
};

/**
 * El id que le toca a algo que tenía uno provisional del navegador (un uuid).
 * Sale siempre el mismo, así que recogerlo dos veces no lo duplica.
 */
const legacyId = (tempId: string) => tempId.replace(/-/g, "").slice(-15);

/** Los ids que salen de ahí. Uno del servidor solo es así cinco veces de cada millón. */
export const isLegacyId = (id: string) => /^[0-9a-f]{15}$/.test(id);

/**
 * Recoge lo que dejó atascado la versión anterior y lo pasa a la cola nueva.
 * Son apuntes que solo existen en ese móvil, así que lo viejo no se borra hasta
 * releer lo nuevo y ver que está. Mira en dos sitios: su cola, y la copia de
 * cada libro, donde quedaban con id «opt_…» los que la cola perdió.
 */
export function adoptLegacy() {
  const parsed = readJson(LEGACY_KEY);
  const items = (Array.isArray(parsed) ? parsed : []) as LegacyItem[];
  const caches = keysWith(CACHE_PREFIX)
    .map((key) => ({ key, bookId: key.slice(CACHE_PREFIX.length), store: readJson(key) as Store }))
    .filter(({ store }) => Array.isArray(store?.txs));

  const create = (tempId: string, bookId: string, createdAt: number, data: NewTx): CreateEntry => {
    // Un bote creado sin conexión solo está, con su id provisional, en la copia.
    const pot = caches
      .find((cache) => cache.bookId === bookId)
      ?.store.pots?.find((p) => p.id === data.potId && p.id.length > 15);
    // El formulario de entonces no soltaba el bote al pasar de Ahorro a Gasto.
    const potId = data.kind === "saving" ? (pot ? legacyId(pot.id) : data.potId) : undefined;
    return {
      ...fresh({ bookId }),
      id: legacyId(tempId),
      createdAt,
      action: "create",
      legacy: true,
      tx: { ...data, potId },
      pot: pot && potId ? { ...pot, id: potId } : undefined,
    };
  };

  const adopted: OutboxEntry[] = [];
  const notUnderstood: unknown[] = [];
  for (const item of items) {
    const createdAt = item?.createdAt ?? 0;
    if (item?.type === "createTx" && item.tempId && item.payload) {
      adopted.push(create(item.tempId, item.bookId, createdAt, item.payload));
    } else if (item?.type === "deleteTx" && item.txId) {
      adopted.push({ ...fresh({ bookId: "" }), id: item.txId, createdAt, action: "delete", tx: {} });
    } else if (item?.type === "updateTx" && item.txId && item.patch) {
      const change = { action: "update", tx: item.patch, changes: item.patch } as const;
      adopted.push({ ...fresh({ bookId: "" }), id: item.txId, createdAt, ...change });
    } else {
      notUnderstood.push(item);
    }
  }
  const queued = new Set(adopted.map((entry) => entry.id));
  for (const { bookId, store } of caches) {
    for (const tx of store.txs.filter((t) => t.id.startsWith("opt_"))) {
      if (queued.has(legacyId(tx.id))) continue;
      adopted.push(create(tx.id, bookId, 0, contentOf(tx)));
    }
  }
  if (adopted.length === 0) return;

  for (const entry of adopted) if (!getEntry(entry.id)) write(entry);
  if (!adopted.every((entry) => getEntry(entry.id))) return;

  if (notUnderstood.length > 0) localStorage.setItem(LEGACY_KEY, JSON.stringify(notUnderstood));
  else localStorage.removeItem(LEGACY_KEY);
  for (const { key, store } of caches) {
    const txs = store.txs.filter((tx) => !tx.id.startsWith("opt_"));
    if (txs.length < store.txs.length) localStorage.setItem(key, JSON.stringify({ ...store, txs }));
  }
}

/** Los atascados que ya han llegado, para contárselo a su dueño una vez. */
export const loadRecovered = () => (readJson(RECOVERED_KEY) as Tx[] | null) ?? [];

export function addRecovered(tx: Tx) {
  try {
    localStorage.setItem(RECOVERED_KEY, JSON.stringify(upsert(loadRecovered(), tx)));
  } catch {
    /* es solo el aviso: el apunte ya está en el servidor */
  }
}

export function clearRecovered() {
  localStorage.removeItem(RECOVERED_KEY);
  listeners.forEach((listener) => listener());
}
