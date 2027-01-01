import { useCallback, useState } from "react";
import {
  createBook,
  createPot,
  deleteBook,
  deleteBudget,
  deletePot,
  friendlyError,
  setBudget,
  updatePot,
  updateRecurring,
} from "./api";
import { currentMonth, parseAmount, parseTarget, today } from "./format";
import { queueCreate, queueDelete, queueEdit } from "./outbox";
import type { Book, EntryDraft, NewTx, Section, Store, Tx } from "./types";
import { KIND_SECTION, SECTION_LABEL } from "./types";
import type { Change } from "./useBookStore";

/**
 * Todo lo que se cambia en un libro, en un sitio. Hay dos maneras:
 *
 * - Los movimientos (apuntar, corregir, borrar, sacar de un bote) van a la cola
 *   del móvil y de ahí al servidor cuando se pueda. No esperan a nadie: la app
 *   se usa de pie, en la calle y con mala cobertura.
 * - Lo demás (botes, topes, libros) va directo y necesita conexión.
 *
 * Los errores no suben: se convierten en el mensaje de la cinta y la acción
 * devuelve `null`, así que quien llama solo tiene que mirar si hubo resultado.
 */
export function useBookActions({
  bookId,
  userId,
  month,
  store,
  setStore,
  setError,
  sync,
}: {
  bookId: string;
  userId: string;
  month: string;
  store: Store;
  setStore: (change: Change) => void;
  setError: (message: string | null) => void;
  /** Manda la cola al servidor, si se puede. */
  sync: () => void;
}) {
  const [busy, setBusy] = useState(false);

  const run = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | null> => {
      setBusy(true);
      setError(null);
      try {
        return await fn();
      } catch (err) {
        setError(friendlyError(err));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [setError],
  );

  /** La fecha con la que nace un apunte del mes que se está mirando. */
  const defaultDate = useCallback(
    () => (month === currentMonth() ? today() : `${month}-01`),
    [month],
  );

  /**
   * Escribe algo en la cola y la pone en marcha. Si no cabe en el móvil se dice
   * y no se da por hecho: el formulario se queda con lo escrito.
   */
  function queue<T>(write: () => T): T | null {
    try {
      const written = write();
      setError(null);
      sync();
      return written;
    } catch {
      setError("No he podido guardarlo: a este móvil no le queda sitio. Libera un poco y reinténtalo.");
      return null;
    }
  }

  /**
   * Un apunte del formulario. Puede acabar creando tres cosas: el bote nuevo
   * si se pidió uno, la regla que lo repetirá cada mes y el movimiento. Van
   * juntas en la cola, así que sin conexión tampoco se queda ninguna atrás.
   * Devuelve el bote usado para que el formulario lo deje seleccionado.
   */
  function addEntry(form: EntryDraft) {
    if (!bookId) {
      setError("Tu libro todavía no ha llegado. Inténtalo otra vez cuando haya conexión.");
      return null;
    }
    const amount = parseAmount(form.amount);
    if (amount == null) return null;

    const saving = form.kind === "saving";
    const potName = saving ? form.newPotName.trim() : "";
    const target = potName ? parseTarget(form.newPotTarget) : 0;
    if (target == null) return null;
    if (saving && !potName && !form.potId) return null;

    const section: Section = saving
      ? "ahorro"
      : form.kind === "income"
        ? KIND_SECTION.income
        : form.section;
    const note = form.note.trim() || (form.kind === "income" ? "Ingreso" : SECTION_LABEL[section]);
    const tx: NewTx = {
      kind: form.kind,
      amount,
      section,
      category: form.kind === "expense" && section === "variable" ? form.category : note,
      note,
      date: form.date,
      potId: (saving && !potName && form.potId) || undefined,
    };

    const entry = queue(() =>
      queueCreate({ bookId, userId }, tx, {
        repeat: form.repeat && !saving,
        newPot: potName ? { name: potName, target } : undefined,
      }),
    );
    return entry && { tx: entry.tx, potId: entry.tx.potId || "" };
  }

  function saveEdit(tx: Tx, cambios: Partial<NewTx>, tambienLosProximos: boolean) {
    return queue(() => {
      queueEdit({ bookId, userId }, tx, cambios, { nextMonths: tambienLosProximos });
      return true;
    });
  }

  /**
   * Confirma un borrado que la pantalla ya había quitado (borrado diferido con
   * deshacer). Si es de un fijo, ese mes se salta para que no vuelva a salir.
   */
  function removeTx(tx: Tx) {
    queue(() => queueDelete({ bookId, userId }, tx));
  }

  async function stopRecurring(ruleId: string) {
    return run(async () => {
      const updated = await updateRecurring(ruleId, { active: false });
      setStore((prev) => ({
        ...prev,
        recurrings: prev.recurrings.map((r) => (r.id === updated.id ? updated : r)),
      }));
      return true;
    });
  }

  async function potCreate(name: string, target: number) {
    if (!bookId) return null;
    return run(async () => {
      const pot = await createPot(bookId, name, target);
      setStore((prev) => ({ ...prev, pots: [...prev.pots, pot] }));
      return pot;
    });
  }

  function potWithdraw(potId: string, importe: number, nota: string) {
    if (!bookId) return null;
    return queue(() =>
      queueCreate({ bookId, userId }, {
        kind: "saving",
        amount: importe,
        section: "ahorro",
        category: nota,
        note: nota,
        date: defaultDate(),
        potId,
        out: true,
      }),
    );
  }

  async function potRename(potId: string, name: string) {
    return run(async () => {
      const pot = await updatePot(potId, { name });
      setStore((prev) => ({ ...prev, pots: prev.pots.map((p) => (p.id === pot.id ? pot : p)) }));
      return pot;
    });
  }

  async function potDelete(potId: string) {
    return run(async () => {
      await deletePot(potId);
      setStore((prev) => ({
        ...prev,
        pots: prev.pots.filter((p) => p.id !== potId),
        // Los movimientos se quedan; solo pierden el bote al que apuntaban.
        txs: prev.txs.map((t) => (t.potId === potId ? { ...t, potId: undefined } : t)),
      }));
      return true;
    });
  }

  async function setCap(category: string, amount: number) {
    if (!bookId) return null;
    return run(async () => {
      const tope = await setBudget(bookId, category, amount, month, store.budgets);
      setStore((prev) => ({
        ...prev,
        budgets: prev.budgets.some((b) => b.id === tope.id)
          ? prev.budgets.map((b) => (b.id === tope.id ? tope : b))
          : [...prev.budgets, tope],
      }));
      return tope;
    });
  }

  async function removeCap(budgetId: string) {
    return run(async () => {
      await deleteBudget(budgetId);
      setStore((prev) => ({ ...prev, budgets: prev.budgets.filter((b) => b.id !== budgetId) }));
      return true;
    });
  }

  /**
   * Borrar el libro que se está mirando. Devuelve con qué libros queda la
   * cuenta: sin ninguno no habría dónde apuntar, así que se repone el personal.
   */
  async function removeBook(book: Book, books: Book[]) {
    return run(async () => {
      await deleteBook(book.id);
      let otros = books.filter((b) => b.id !== book.id);
      if (otros.length === 0) otros = [await createBook("Mis cuentas")];
      return otros;
    });
  }

  return {
    busy,
    run,
    addEntry,
    saveEdit,
    removeTx,
    stopRecurring,
    potCreate,
    potWithdraw,
    potRename,
    potDelete,
    setCap,
    removeCap,
    removeBook,
  };
}
