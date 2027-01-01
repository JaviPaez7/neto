import { useCallback, useEffect, useRef, useState } from "react";
import {
  loadOutbox,
  loadRecovered,
  onOutboxChange,
  withSaved,
  type OutboxEntry,
} from "./outbox";
import { drainOutbox, isMine } from "./sync";
import { changeCache, type Change } from "./useBookStore";

const mine = () => loadOutbox().filter(isMine);

const FIRST_WAIT = 5_000;
const LONGEST_WAIT = 60_000;

/**
 * La cola vista desde la pantalla: qué hay dentro y cuándo se manda. Se prueba
 * al abrir, al apuntar algo, al recuperar la conexión y al volver a la app. Si
 * aun así queda algo se insiste, cada vez más espaciado: con mala cobertura el
 * navegador cree que hay red y no avisa de nada.
 */
export function useOutbox({
  bookId,
  setStore,
  onRejected,
  onBack,
}: {
  bookId: string;
  setStore: (change: Change) => void;
  onRejected: (entry: OutboxEntry) => void;
  /** Ha vuelto la conexión: algo ha llegado después de no poder. */
  onBack: () => void;
}) {
  const [entries, setEntries] = useState(mine);
  const [recovered, setRecovered] = useState(loadRecovered);

  useEffect(() => {
    const reload = () => {
      setEntries(mine());
      setRecovered(loadRecovered());
    };
    reload();
    const stop = onOutboxChange(reload);
    window.addEventListener("storage", reload); // lo apuntado en otra pestaña
    return () => {
      stop();
      window.removeEventListener("storage", reload);
    };
  }, []);

  // Un envío puede terminar cuando ya se está mirando otro libro.
  const latest = useRef({ bookId, onRejected, onBack });
  useEffect(() => {
    latest.current = { bookId, onRejected, onBack };
  });

  const mounted = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const wait = useRef(FIRST_WAIT);
  const stuck = useRef(false);

  const sync = useCallback(async () => {
    clearTimeout(timer.current);
    const left = await drainOutbox({
      onSaved: (entry, saved) => {
        wait.current = FIRST_WAIT;
        if (stuck.current) latest.current.onBack();
        stuck.current = false;
        const change: Change = (store) => withSaved(store, entry, saved);
        if (!entry.bookId || entry.bookId === latest.current.bookId) setStore(change);
        else changeCache(entry.bookId, change);
      },
      onRejected: (entry) => latest.current.onRejected(entry),
    }).catch(() => 1); // al móvil no le queda sitio ni para anotar el intento
    clearTimeout(timer.current);
    if (left === 0 || !mounted.current) return;
    stuck.current = true;
    timer.current = setTimeout(sync, wait.current);
    wait.current = Math.min(wait.current * 2, LONGEST_WAIT);
  }, [setStore]);

  useEffect(() => {
    mounted.current = true;
    const now = () => {
      if (document.visibilityState !== "visible") return;
      wait.current = FIRST_WAIT;
      void sync();
    };
    now();
    window.addEventListener("online", now);
    document.addEventListener("visibilitychange", now);
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
      window.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", now);
    };
  }, [sync]);

  return { entries, recovered, sync };
}
