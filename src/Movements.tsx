import EditTx from "./EditTx";
import { IconPencil, IconRepeat, IconTrash } from "./icons";
import { colorDe, inicial } from "./lib/avatar";
import { formatEUR, moneyDate, monthLabel, signedEUR } from "./lib/format";
import type { NewTx, Recurring, SavingPot, Tx } from "./lib/types";
import { SECTION_LABEL } from "./lib/types";

/** El histórico del mes abierto, con la edición en el sitio de cada línea. */
export default function Movements({
  month,
  rows,
  spent,
  recurrings,
  activeRecurring,
  pots,
  shared,
  busy,
  editando,
  onEdit,
  onSave,
  onRemove,
  onStop,
}: {
  month: string;
  rows: Tx[];
  spent: number;
  recurrings: Recurring[];
  activeRecurring: string[];
  pots: SavingPot[];
  shared: boolean;
  busy: boolean;
  editando: string | null;
  onEdit: (id: string | null) => void;
  onSave: (tx: Tx, cambios: Partial<NewTx>, proximos: boolean) => unknown;
  onRemove: (tx: Tx) => void;
  onStop: (id: string) => void;
}) {
  return (
    <section className="movements">
      <h2>Movimientos de {monthLabel(month)}</h2>
      {rows.length === 0 ? (
        <p className="empty">
          Este mes está vacío. Apunta un ingreso o un fijo y se quedará para el siguiente.
        </p>
      ) : (
        <ul className="tx-list">
          {rows.map((tx) =>
            editando === tx.id ? (
              <li key={tx.id} className="editing">
                <EditTx
                  tx={tx}
                  rule={recurrings.find((r) => r.id === tx.recurringId)}
                  pots={pots}
                  busy={busy}
                  onSave={(cambios, proximos) => {
                    if (onSave(tx, cambios, proximos)) onEdit(null);
                  }}
                  onStop={() => onStop(tx.recurringId!)}
                  onCancel={() => onEdit(null)}
                />
              </li>
            ) : (
              <li key={tx.id}>
                <span className="av" style={{ background: colorDe(tx.note || tx.category) }} aria-hidden>
                  {inicial(tx.note || tx.category)}
                </span>
                <strong className="tx-name">{tx.note || tx.category}</strong>
                <span className="tx-meta">
                  {moneyDate(tx.date)}
                  {tx.kind === "income"
                    ? " · Ingreso"
                    : tx.out
                      ? " · Sacado del ahorro"
                      : ` · ${SECTION_LABEL[tx.section]}`}
                  {tx.kind === "expense" && tx.section === "variable" && tx.category
                    ? ` · ${tx.category}`
                    : ""}
                  {shared && tx.createdByName ? ` · ${tx.createdByName}` : ""}
                  {tx.recurringId && (
                    <span className="badge">
                      <IconRepeat size={13} /> cada mes
                    </span>
                  )}
                  {tx.pending && <span className="badge pending">Sin enviar</span>}
                </span>
                <em className={`tx-amount ${tx.kind === "income" || tx.out ? "pos" : "neg"}`}>
                  {signedEUR(tx)}
                </em>
                <div className="tx-actions">
                  {tx.recurringId && activeRecurring.includes(tx.recurringId) && (
                    <button type="button" className="text-btn" onClick={() => onStop(tx.recurringId!)}>
                      Dejar de repetir
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Editar ${tx.note || tx.category}`}
                    onClick={() => onEdit(tx.id)}
                  >
                    <IconPencil size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Eliminar ${tx.note || tx.category}`}
                    onClick={() => onRemove(tx)}
                  >
                    <IconTrash size={15} />
                  </button>
                </div>
              </li>
            ),
          )}
        </ul>
      )}
      {spent > 0 && <p className="footnote">Gastado este mes: {formatEUR(spent)}.</p>}
    </section>
  );
}
