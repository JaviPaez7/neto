import { moneyDate, signedEUR } from "./lib/format";
import type { Tx } from "./lib/types";

/**
 * Apuntes que la versión anterior dejó atascados en este móvil y que acaban de
 * llegar. Aparecen de golpe en meses pasados y cambian saldos, así que se dice
 * cuáles son en vez de que su dueño se los encuentre.
 */
export default function Recuperados({ txs, onClose }: { txs: Tx[]; onClose: () => void }) {
  if (txs.length === 0) return null;
  const uno = txs.length === 1;
  // Entonces, al apuntar un fijo sin conexión se perdía su repetición.
  const sinRepetir = txs.some((tx) => /fijo|suscripcion/.test(tx.section) && !tx.recurringId);
  return (
    <div className="banner recovered" role="status">
      <details>
        <summary>
          {uno
            ? "Neto ha guardado 1 apunte que se había quedado en este móvil"
            : `Neto ha guardado ${txs.length} apuntes que se habían quedado en este móvil`}
        </summary>
        <ul className="ledger-rows">
          {[...txs]
            .sort((a, b) => b.date.localeCompare(a.date))
            .map((tx) => (
              <li key={tx.id}>
                <span>
                  {moneyDate(tx.date)} · {tx.note || tx.category}
                </span>
                <em>{signedEUR(tx)}</em>
              </li>
            ))}
        </ul>
        <p className="hint">
          Mira que el importe esté bien y que no haya ninguno repetido.
          {sinRepetir &&
            " Los fijos que se apuntaron sin conexión no se repiten solos: si quieres que vuelvan cada mes, apúntalos otra vez este mes."}
        </p>
      </details>
      <button type="button" className="ghost small" onClick={onClose}>
        Entendido
      </button>
    </div>
  );
}
