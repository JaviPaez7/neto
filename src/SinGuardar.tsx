import { useState } from "react";
import EditTx from "./EditTx";
import { colorDe, inicial } from "./lib/avatar";
import { moneyDate, signedEUR } from "./lib/format";
import type { OutboxEntry } from "./lib/outbox";
import type { Book, NewTx, SavingPot, Tx } from "./lib/types";

const QUE_ERA = { create: "", update: "Cambio en ", delete: "Borrado de " };

/**
 * Lo que el servidor no ha aceptado, con su motivo y lo que se puede hacer. Va
 * arriba del todo y no en la lista de movimientos porque no está guardado: ni
 * cuenta en el saldo ni lo ve nadie más.
 */
export default function SinGuardar({
  entries,
  books,
  bookId,
  pots,
  onOpenBook,
  onFix,
  onRetry,
  onDiscard,
}: {
  entries: OutboxEntry[];
  books: Book[];
  bookId: string;
  pots: SavingPot[];
  onOpenBook: (bookId: string) => void;
  onFix: (entry: OutboxEntry, cambios: Partial<NewTx>) => unknown;
  onRetry: (id: string) => void;
  onDiscard: (id: string) => void;
}) {
  const [corrigiendo, setCorrigiendo] = useState<string | null>(null);
  if (entries.length === 0) return null;
  const uno = entries.length === 1;

  return (
    <section className="unsaved" role="alert">
      <h2>{uno ? "1 apunte sin guardar" : `${entries.length} apuntes sin guardar`}</h2>
      <p className="hint">
        {uno
          ? "El servidor no lo ha aceptado. Solo está en este móvil y no cuenta en tu saldo."
          : "El servidor no los ha aceptado. Solo están en este móvil y no cuentan en tu saldo."}
      </p>
      <ul>
        {entries.map((entry) => {
          const { id, action, tx } = entry;
          const nombre = tx.note || tx.category || "un apunte";
          const libro = books.find((b) => b.id === entry.bookId);
          return (
            <li key={id}>
              <span className="av" style={{ background: colorDe(nombre) }} aria-hidden>
                {inicial(nombre)}
              </span>
              <strong>
                {QUE_ERA[action]}
                {nombre}
              </strong>
              {tx.amount != null && <em>{signedEUR(tx)}</em>}
              <span className="unsaved-why">
                {tx.date && `${moneyDate(tx.date)} · `}
                {libro && entry.bookId !== bookId && `${libro.name} · `}
                {entry.rejected?.reason}
              </span>
              {corrigiendo === id && entry.bookId === bookId ? (
                <EditTx
                  tx={{ ...tx, id } as Tx}
                  pots={pots}
                  busy={false}
                  onSave={(cambios) => {
                    if (onFix(entry, cambios)) setCorrigiendo(null);
                  }}
                  onCancel={() => setCorrigiendo(null)}
                />
              ) : (
                <div className="unsaved-actions">
                  {action !== "delete" && libro && (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => {
                        // Los botes que se ofrecen son los del libro abierto.
                        onOpenBook(libro.id);
                        setCorrigiendo(id);
                      }}
                    >
                      Corregir
                    </button>
                  )}
                  <button type="button" className="ghost small" onClick={() => onRetry(id)}>
                    Reintentar
                  </button>
                  <button
                    type="button"
                    className="text-btn danger"
                    onClick={() => {
                      const aviso = `¿Borro «${nombre}»? Solo está en este móvil y no se puede recuperar.`;
                      if (action !== "create" || confirm(aviso)) onDiscard(id);
                    }}
                  >
                    {action === "create" ? "Borrar" : "Dejarlo como estaba"}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
