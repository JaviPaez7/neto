import { useCallback, useEffect, useRef, useState } from "react";
import type { RecordSubscription, RecordModel } from "pocketbase";
import { pb } from "./pb";
import { friendlyError, loadBook, materializeMonth } from "./api";
import { upsert } from "./outbox";
import type { Store, Tx } from "./types";

/** Un cambio sobre el libro, sin más efecto que lo que devuelve. */
export type Change = (store: Store) => Store;

type Held = { bookId: string | null; store: Store; fresh: boolean };

const emptyStore = (): Store => ({ v: 2, txs: [], recurrings: [], pots: [], budgets: [] });

const cacheKey = (bookId: string) => `moneymanager.book.${bookId}`;

function readCache(bookId: string): Store | null {
  try {
    const raw = localStorage.getItem(cacheKey(bookId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Store;
    // La caché puede venir de una versión anterior, sin los campos nuevos.
    if (parsed && Array.isArray(parsed.txs)) {
      return {
        ...parsed,
        recurrings: parsed.recurrings || [],
        pots: parsed.pots || [],
        budgets: parsed.budgets || [],
      };
    }
  } catch {
    /* caché corrupta: se ignora y se tira del servidor */
  }
  return null;
}

function writeCache(bookId: string, store: Store) {
  try {
    localStorage.setItem(cacheKey(bookId), JSON.stringify(store));
  } catch {
    /* sin sitio no hay copia para abrir sin red, pero la app sigue */
  }
}

/** Pone al día la copia de un libro que no es el que se está mirando. */
export function changeCache(bookId: string, change: Change) {
  const cached = readCache(bookId);
  if (cached) writeCache(bookId, change(cached));
}

const withTxs =
  (created: Tx[]): Change =>
  (store) => ({ ...store, txs: created.reduce((txs, tx) => upsert(txs, tx), store.txs) });

/**
 * Estado de un libro: pinta al instante desde la caché local, se pone al día
 * con el servidor y se queda escuchando cambios para que lo que apunte el
 * otro aparezca sin recargar.
 */
export function useBookStore(bookId: string | null, month: string) {
  // El libro que se tiene en la mano va con su nombre: al pasar de uno a otro,
  // durante un momento sigue siendo el de antes. Y se sabe si es la copia de
  // este móvil o lo que ha dicho el servidor.
  const [held, setHeld] = useState<Held>({ bookId: null, store: emptyStore(), fresh: false });
  const { store } = held;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Lo que se guarda mientras llega una copia del servidor. Esa copia es de
  // antes, y ponerla tal cual haría desaparecer lo recién apuntado: al llegar
  // se le vuelve a aplicar encima.
  const meanwhile = useRef(new Set<Change[]>());
  const setStore = useCallback((change: Change) => {
    meanwhile.current.forEach((changes) => changes.push(change));
    setHeld((now) => ({ ...now, store: change(now.store) }));
  }, []);

  const openBook = useRef(bookId);
  const asked = useRef(0);
  const shown = useRef(0);

  const refresh = useCallback(async () => {
    if (!bookId) return;
    const turn = ++asked.current;
    const changes: Change[] = [];
    meanwhile.current.add(changes);
    try {
      const fromServer = await loadBook(bookId);
      // Llega tarde: se está mirando otro libro o ya hay una copia más nueva.
      if (openBook.current !== bookId || turn < shown.current) return;
      shown.current = turn;
      const now = changes.reduce((current, change) => change(current), fromServer);
      setHeld({ bookId, store: now, fresh: true });
      setError(null);
    } catch (err) {
      // Sin conexión ya lo dice su propio aviso.
      if (openBook.current === bookId && navigator.onLine) setError(friendlyError(err));
    } finally {
      meanwhile.current.delete(changes);
    }
  }, [bookId]);

  useEffect(() => {
    openBook.current = bookId;
    const cached = bookId ? readCache(bookId) : null;
    setHeld({ bookId, store: cached || emptyStore(), fresh: false });
    setLoading(Boolean(bookId) && !cached);
    void refresh().then(() => {
      if (openBook.current === bookId) setLoading(false);
    });
  }, [bookId, refresh]);

  // Los fijos y suscripciones del mes que se está mirando se crean en el
  // servidor, no solo en esta pantalla. Se mira al cambiar de mes y cada vez que
  // cambian las reglas; si no falta ninguno no se pide nada.
  const { recurrings } = store;
  useEffect(() => {
    if (!bookId || held.bookId !== bookId || !held.fresh) return;
    materializeMonth(bookId, store, month)
      .then((created) => {
        if (openBook.current === bookId && created.length > 0) setStore(withTxs(created));
      })
      .catch((err) => {
        if (openBook.current === bookId && navigator.onLine) setError(friendlyError(err));
      });
    // `store` a propósito fuera: cambia en cada apunte y relanzaría esto.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month, bookId, held.bookId, held.fresh, recurrings]);

  useEffect(() => {
    if (held.bookId) writeCache(held.bookId, held.store);
  }, [held]);

  // Cambios del otro miembro del libro, en vivo.
  useEffect(() => {
    if (!bookId) return;
    const filter = pb.filter("book = {:book}", { book: bookId });
    let soon: ReturnType<typeof setTimeout>;
    const onChange = (event: RecordSubscription<RecordModel>) => {
      if (event.record?.book !== bookId) return;
      // Al vaciarse una cola llega un aviso por apunte: con una copia basta.
      clearTimeout(soon);
      soon = setTimeout(refresh, 200);
    };
    const subs = ["txs", "recurrings", "pots", "budgets"].map((name) =>
      pb
        .collection(name)
        .subscribe("*", onChange, { filter })
        .catch(() => () => {}), // sin red no hay avisos en vivo, y no pasa nada
    );
    return () => {
      clearTimeout(soon);
      Promise.all(subs).then((unsubs) => unsubs.forEach((off) => off()));
    };
  }, [bookId, refresh]);

  return { store, setStore, loading, error, setError, refresh };
}
