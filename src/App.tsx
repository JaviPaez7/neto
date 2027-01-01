import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./App.css";
import Balance from "./Balance";
import BookBar from "./BookBar";
import Budgets from "./Budgets";
import Composer from "./Composer";
import History from "./History";
import Login from "./Login";
import Movements from "./Movements";
import Password from "./Password";
import Pots from "./Pots";
import Recuperados from "./Recuperados";
import Recuperar from "./Recuperar";
import SinGuardar from "./SinGuardar";
import Snack from "./Snack";
import TopBar from "./TopBar";
import { createBook, friendlyError, joinBook, listBooks } from "./lib/api";
import { currentMonth, formatEUR } from "./lib/format";
import { dismissLocalStore, pendingLocalStore, uploadLocalStore } from "./lib/migrate";
import { clearRecovered, discardEntry, retryEntry, withOutbox } from "./lib/outbox";
import { currentUser, pb, type AuthUser } from "./lib/pb";
import { esSesionMuerta } from "./lib/session";
import { tokenDeRecuperacion } from "./lib/recuperacion";
import { monthBreakdown } from "./lib/summary";
import { useComposer } from "./lib/useComposer";
import { useSnack } from "./lib/useSnack";
import type { Book, EntryDraft, Tx } from "./lib/types";
import { useBookActions } from "./lib/useBookActions";
import { useBookStore } from "./lib/useBookStore";
import { useOutbox } from "./lib/useOutbox";
import { useToday } from "./lib/useToday";

const BOOK_KEY = "moneymanager.libro";

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(currentUser);
  const [comprobando, setComprobando] = useState(() => pb.authStore.isValid);
  // Se lee una sola vez, al arrancar: quien viene del enlace del correo va a
  // esa pantalla y a ninguna otra, tenga o no una sesión guardada.
  const [recuperacion] = useState(() => tokenDeRecuperacion(window.location.hash));

  useEffect(() => pb.authStore.onChange(() => setUser(currentUser())), []);

  // La sesión guardada en el navegador puede no valer ya: el token dura cinco
  // días, y además la contraseña puede haber cambiado o la cuenta desaparecido.
  // PocketBase no responde 401 en ese caso: atiende la petición como si no
  // hubiera nadie, así que la app se quedaba dentro, enseñando ceros y un error
  // del que no se sale. Se comprueba al arrancar.
  useEffect(() => {
    // Caducada por su cuenta: lo dice el propio token sin preguntar a nadie, y
    // un token caducado no se refresca. Se tira, y a la pantalla de entrada.
    if (!pb.authStore.isValid) {
      if (pb.authStore.record) pb.authStore.clear();
      return;
    }
    pb.collection("users")
      .authRefresh()
      .catch((err) => {
        if (esSesionMuerta(err)) pb.authStore.clear();
      })
      .finally(() => setComprobando(false));
  }, []);

  if (recuperacion) return <Recuperar token={recuperacion} />;

  if (comprobando) {
    return (
      <div className="gate">
        <p className="loading">Abriendo…</p>
      </div>
    );
  }

  if (!user) return <Login onIn={() => setUser(currentUser())} />;
  return <Money user={user} />;
}

/**
 * La pantalla de dentro. Aquí solo vive lo que comparten varias secciones —qué
 * libro y qué mes se están mirando— y el reparto entre ellas; el estado de cada
 * trozo (el formulario, los botes, la edición) se queda en su componente.
 */
function Money({ user }: { user: AuthUser }) {
  const [books, setBooks] = useState<Book[]>([]);
  const [bookId, setBookId] = useState(() => localStorage.getItem(BOOK_KEY) || "");
  const [booting, setBooting] = useState(true);
  const [month, setMonth] = useState(currentMonth);
  const [legacy, setLegacy] = useState(pendingLocalStore);
  const [pwOpen, setPwOpen] = useState(false);
  const [editando, setEditando] = useState<string | null>(null);
  const [sinRed, setSinRed] = useState(() => !navigator.onLine);

  const snacks = useSnack();
  const { store, setStore, loading, error, setError, refresh } = useBookStore(bookId || null, month);

  // Los libros a los que tengo acceso. Si no hay ninguno, el personal se crea
  // solo para no recibir a nadie con una pantalla vacía. De uno en uno: dos a la
  // vez verían la lista vacía y crearían dos.
  const listando = useRef(false);
  const cargarLibros = useCallback(async () => {
    if (listando.current) return;
    listando.current = true;
    try {
      let list = await listBooks();
      if (list.length === 0) {
        // Ojo: sin sesión válida el servidor no protesta al listar, devuelve
        // la lista vacía. Si la sesión se murió con la app abierta, «no hay
        // libros» es mentira y crear uno aquí solo consigue el 400 de la
        // regla y un «Los datos no son válidos» encima de sus cuentas.
        if (!pb.authStore.isValid) {
          pb.authStore.clear();
          return;
        }
        list = [await createBook("Mis cuentas")];
      }
      setBooks(list);
      setBookId((prev) => (list.some((b) => b.id === prev) ? prev : list[0].id));
    } catch (err) {
      if (navigator.onLine) setError(friendlyError(err));
    } finally {
      listando.current = false;
      setBooting(false);
    }
  }, [setError]);

  useEffect(() => {
    void cargarLibros();
  }, [cargarLibros]);

  // Al volver la conexión se relee todo: los libros, si al abrir no llegaron, y
  // lo que se haya apuntado en este desde otro móvil.
  const alVolver = useCallback(() => {
    void cargarLibros();
    void refresh();
  }, [cargarLibros, refresh]);

  const { entries, recovered, sync } = useOutbox({
    bookId,
    setStore,
    onRejected: ({ tx }) => {
      // Pisar una cinta con «Deshacer» daría ese borrado por bueno. El apunte
      // apartado ya se ve arriba.
      if (snacks.snack?.actionLabel) return;
      snacks.queue({ msg: `Sin guardar · ${tx.note || tx.category || "un apunte"}. Mira arriba` });
    },
    onBack: alVolver,
  });
  const acciones = useBookActions({
    bookId,
    userId: user.id,
    month,
    store,
    setStore,
    setError,
    sync,
  });
  // Si la app sigue abierta al cambiar de mes y se estaba mirando el actual, se
  // pasa al nuevo. Quien mira otro mes se queda donde está.
  const hoy = useToday();
  const mesEnCurso = useRef(month);
  useEffect(() => {
    const anterior = mesEnCurso.current;
    mesEnCurso.current = currentMonth();
    setMonth((mirando) => (mirando === anterior ? currentMonth() : mirando));
  }, [hoy]);
  const composer = useComposer(month, hoy);

  // Borrar con red debajo: la fila se esconde al momento, pero el borrado no
  // entra en la cola hasta que la cinta caduca. "Deshacer" solo tiene que
  // volver a enseñarla, porque aún no ha pasado nada.
  const [escondidos, setEscondidos] = useState<string[]>([]);
  function borrarMovimiento(tx: Tx) {
    const ensenar = () => setEscondidos((prev) => prev.filter((id) => id !== tx.id));
    setEscondidos((prev) => [...prev, tx.id]);
    snacks.queue({
      msg: `Borrado · ${tx.note || tx.category}`,
      actionLabel: "Deshacer",
      onUndo: ensenar,
      onCommit: () => {
        acciones.removeTx(tx);
        ensenar();
      },
    });
  }

  function apuntar(form: EntryDraft) {
    const hecho = acciones.addEntry(form);
    // Guardar ya no se queda mudo: se confirma dónde está la vista.
    if (hecho) {
      const donde = sinRed ? "Guardado en el móvil" : "Guardado";
      snacks.queue({ msg: `${donde} · ${hecho.tx.note} · ${formatEUR(hecho.tx.amount)}` });
    }
    return hecho;
  }

  // Lo que se enseña: lo que dice el servidor, con lo que aún no ha salido de
  // este móvil encima.
  const vista = useMemo(() => {
    const libro = withOutbox(store, entries, bookId);
    return { ...libro, txs: libro.txs.filter((tx) => !escondidos.includes(tx.id)) };
  }, [store, entries, bookId, escondidos]);

  useEffect(() => {
    if (bookId) localStorage.setItem(BOOK_KEY, bookId);
  }, [bookId]);

  // Sin cobertura la app abre igual y enseña lo último que vio. Lo que se apunta
  // espera en la cola y sale solo al volver la conexión (`useOutbox`).
  useEffect(() => {
    const cambio = () => {
      setSinRed(!navigator.onLine);
      if (navigator.onLine) alVolver();
    };
    window.addEventListener("online", cambio);
    window.addEventListener("offline", cambio);
    return () => {
      window.removeEventListener("online", cambio);
      window.removeEventListener("offline", cambio);
    };
  }, [alVolver]);

  const mes = useMemo(() => monthBreakdown(vista.txs, month), [vista.txs, month]);
  const book = books.find((b) => b.id === bookId);
  const shared = (book?.memberIds.length || 0) > 1;

  async function subirLoViejo() {
    if (!legacy || !bookId) return;
    const count = await acciones.run(() => uploadLocalStore(bookId, legacy));
    if (count != null) {
      setLegacy(null);
      window.location.reload();
    }
  }

  async function borrarLibro() {
    if (!book) return;
    const otros = await acciones.removeBook(book, books);
    if (!otros) return;
    setBooks(otros);
    setBookId(otros[0].id);
  }

  if (booting) {
    return (
      <div className="gate">
        <p className="loading">Abriendo tus cuentas…</p>
      </div>
    );
  }

  const activeRecurring = vista.recurrings.filter((rule) => rule.active).map((rule) => rule.id);

  // Un libro recién nacido no tiene nada: ni movimientos, ni fijos, ni botes,
  // ni topes. En ese caso la pantalla se reduce al saldo y al formulario, sin
  // la pila de tarjetas vacías. Un mes vacío de un libro con historia sí
  // enseña la lista: ahí el "aún no hay nada este mes" sí dice algo.
  const libroNuevo =
    vista.txs.length === 0 &&
    vista.recurrings.length === 0 &&
    vista.pots.length === 0 &&
    vista.budgets.length === 0;

  return (
    <div className="shell">
      <TopBar
        user={user}
        month={month}
        onMonth={setMonth}
        pwOpen={pwOpen}
        onTogglePassword={() => setPwOpen(!pwOpen)}
      />

      <BookBar
        books={books}
        bookId={bookId}
        meId={user.id}
        onPick={setBookId}
        onCreate={async (name) => {
          const created = await acciones.run(() => createBook(name));
          if (created) {
            setBooks((prev) => [...prev, created]);
            setBookId(created.id);
          }
        }}
        onJoin={async (code) => {
          const entrado = await acciones.run(() => joinBook(code));
          if (!entrado) return false;
          setBooks((prev) =>
            prev.some((b) => b.id === entrado.id)
              ? prev.map((b) => (b.id === entrado.id ? entrado : b))
              : [...prev, entrado],
          );
          setBookId(entrado.id);
          return true;
        }}
        onBookChange={(updated) =>
          setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b)))
        }
        onDelete={borrarLibro}
        onError={setError}
      />

      {pwOpen && (
        <div className="bookbar">
          <Password userId={user.id} onClose={() => setPwOpen(false)} />
        </div>
      )}

      {sinRed && (
        <p className="banner offline" role="status">
          Modo sin conexión. Puedes seguir apuntando gastos con normalidad; se guardarán en tu dispositivo y se sincronizarán al recuperar cobertura.
        </p>
      )}

      {error && (
        <p className="banner error" role="status">
          {error}
        </p>
      )}

      <SinGuardar
        entries={entries.filter((entry) => entry.rejected)}
        books={books}
        bookId={bookId}
        pots={vista.pots}
        onOpenBook={setBookId}
        onFix={(entry, cambios) => acciones.saveEdit({ ...entry.tx, id: entry.id } as Tx, cambios, false)}
        onRetry={(id) => {
          retryEntry(id);
          void sync();
        }}
        onDiscard={(id) => {
          discardEntry(id);
          void sync();
        }}
      />

      <Recuperados txs={recovered} onClose={clearRecovered} />

      {legacy && (
        <div className="banner">
          <span>
            Hay {legacy.txs.length} movimientos guardados solo en este navegador.
            {book ? ` ¿Los subo a «${book.name}»?` : ""}
          </span>
          <span className="banner-actions">
            <button type="button" className="ghost small" onClick={subirLoViejo} disabled={acciones.busy}>
              Subirlos
            </button>
            <button
              type="button"
              className="text-btn"
              onClick={() => {
                dismissLocalStore();
                setLegacy(null);
              }}
            >
              No hace falta
            </button>
          </span>
        </div>
      )}

      {loading ? (
        <p className="loading">Cargando el libro…</p>
      ) : libroNuevo ? (
        <div className="desk-grid">
          <div className="desk-col desk-col-side">
            <Balance month={month} mes={mes} />
            <Composer
              composer={composer}
              pots={vista.pots}
              busy={acciones.busy}
              onSubmit={apuntar}
            />
          </div>
          <div className="desk-col desk-col-main">
            <section className="first-run">
              <p>
                Apunta tu primer ingreso o gasto aquí al lado. Los fijos y las suscripciones se
                quedan solos para los próximos meses, así que el mes que viene empieza casi escrito.
              </p>
            </section>
          </div>
        </div>
      ) : (
        <div className="desk-grid">
          <div className="desk-col desk-col-side">
            <Balance month={month} mes={mes} />
            <Composer
              composer={composer}
              pots={vista.pots}
              busy={acciones.busy}
              onSubmit={apuntar}
            />
            <Budgets
              budgets={vista.budgets}
              txs={vista.txs}
              month={month}
              busy={acciones.busy}
              onSet={acciones.setCap}
              onRemove={acciones.removeCap}
            />
          </div>

          <div className="desk-col desk-col-main">
            <Movements
              month={month}
              rows={mes.txs}
              spent={mes.spent}
              recurrings={vista.recurrings}
              activeRecurring={activeRecurring}
              pots={vista.pots}
              shared={shared}
              busy={acciones.busy}
              editando={editando}
              onEdit={setEditando}
              onSave={acciones.saveEdit}
              onRemove={borrarMovimiento}
              onStop={acciones.stopRecurring}
            />

            <History txs={vista.txs} onPickMonth={setMonth} />

            <Pots
              pots={vista.pots}
              txs={vista.txs}
              savingTotal={mes.savingTotal}
              busy={acciones.busy}
              onCreate={async (name, target) => {
                // El bote recién creado queda elegido en el formulario: quien
                // lo crea es porque va a meterle algo ahora mismo.
                const pot = await acciones.potCreate(name, target);
                if (pot) composer.patch({ potId: pot.id, kind: "saving", section: "ahorro" });
              }}
              onWithdraw={acciones.potWithdraw}
              onRename={acciones.potRename}
              onDelete={acciones.potDelete}
              onError={setError}
            />
          </div>
        </div>
      )}

      <Snack snack={snacks.snack} onUndo={snacks.undo} onClose={snacks.flush} />

      <footer>
        <p>Neto · JaviStudio</p>
      </footer>
    </div>
  );
}
