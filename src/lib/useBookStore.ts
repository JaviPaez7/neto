import { useCallback, useEffect, useRef, useState } from "react";
import type { RecordSubscription, RecordModel } from "pocketbase";
import { pb } from "./pb";
import { friendlyError, loadBook, materializeMonth } from "./api";
import { upsert } from "./outbox";
import type { Store, Tx } from "./types";

/** Un cambio sobre el libro, sin más efecto que lo que devuelve. */
export type Change = (store: Store) => Store;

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
  const [store, setWholeStore] = useState<Store>(emptyStore);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Lo que se guarda mientras llega una copia del servidor. Esa copia es de
  // antes, y ponerla tal cual haría desaparecer lo recién apuntado: al llegar
  // se le vuelve a aplicar encima.
  const meanwhile = useRef(new Set<Change[]>());
  const setStore = useCallback((change: Change) => {
    meanwhile.current.forEach((changes) => changes.push(change));
    setWholeStore(change);
  }, []);

  const openBook = useRef(bookId);
  const asked = useRef(0);
  const shown = useRef(0);

  const refresh = useCallback(async () => {
    if (!bookId) return null;
    const turn = ++asked.current;
    const changes: Change[] = [];
    meanwhile.current.add(changes);
    try {
      const fresh = await loadBook(bookId);
      // Llega tarde: se está mirando otro libro o ya hay una copia más nueva.
      if (openBook.current !== bookId || turn < shown.current) return null;
      shown.current = turn;
      const now = changes.reduce((current, change) => change(current), fresh);
      setWholeStore(now);
      setError(null);
      return now;
    } catch (err) {
      // Sin conexión ya lo dice su propio aviso.
      if (openBook.current === bookId && navigator.onLine) setError(friendlyError(err));
      return null;
    } finally {
      meanwhile.current.delete(changes);
    }
  }, [bookId]);

  useEffect(() => {
    openBook.current = bookId;
    if (!bookId) {
      setWholeStore(emptyStore());
      setLoading(false);
      return;
    }
    let alive = true;
    const cached = readCache(bookId);
    setWholeStore(cached || emptyStore());
    setLoading(!cached);

    (async () => {
      const fresh = await refresh();
      if (!alive || !fresh) {
        if (alive) setLoading(false);
        return;
      }
      setLoading(false);
      // Los fijos y suscripciones del mes que se está mirando se crean en el
      // servidor, no solo en esta pantalla.
      try {
        const created = await materializeMonth(bookId, fresh, month);
        if (alive && created.length > 0) setStore(withTxs(created));
      } catch (err) {
        if (alive && navigator.onLine) setError(friendlyError(err));
      }
    })();

    return () => {
      alive = false;
    };
    // `month` a propósito fuera: al cambiar de mes se materializa en su efecto.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, refresh]);

  // Al moverse por los meses, rellenar los recurrentes del mes visitado.
  useEffect(() => {
    if (!bookId || loading) return;
    let alive = true;
    (async () => {
      try {
        const created = await materializeMonth(bookId, store, month);
        if (alive && created.length > 0) setStore(withTxs(created));
      } catch (err) {
        if (alive && navigator.onLine) setError(friendlyError(err));
      }
    })();
    return () => {
      alive = false;
    };
    // Solo cuando cambia el mes: `store` cambia en cada apunte y relanzaría esto.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month, bookId, loading]);

  useEffect(() => {
    writeCache(bookId || "none", store);
  }, [store, bookId]);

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
