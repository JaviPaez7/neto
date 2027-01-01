import { HOY, LIBRO, YO } from "./neto";
import type { Servidor } from "./servidor";

const MES = HOY.slice(0, 7);
const MESES = ["2026-10", "2026-11", "2026-12", MES];

type Apunte = { note: string; amount: number; date: string; [campo: string]: unknown };

/** Un gasto variable normal, con lo que haga falta cambiado. */
export const apunte = (datos: Apunte) => ({
  book: LIBRO,
  kind: "expense",
  section: "variable",
  category: "Comida",
  out: false,
  recurring: "",
  pot: "",
  createdBy: YO,
  monthKey: datos.date.slice(0, 7),
  ...datos,
});

/**
 * Un libro como el de cualquiera: compartido, con sus fijos, sus botes y sus
 * topes, algún nombre largo y algún importe de cuatro cifras.
 */
export function libroCorriente(servidor: Servidor) {
  const otro = servidor.pon("users", { id: "usuariaprueba02", name: "Marcos" });
  servidor.books[0].name = "Casa y gastos comunes del piso";
  servidor.books[0].members = [YO, otro.id];

  const fijos = [
    ["income", "variable", "Nómina", 1850.4, 28],
    ["expense", "fijo", "Alquiler", 1250.5, 1],
    ["expense", "fijo", "Seguro del coche", 41.5, 5],
    ["expense", "suscripcion", "Netflix", 13.99, 12],
  ] as const;
  const viaje = servidor.pon("pots", { book: LIBRO, name: "Viaje a Lisboa", target: 1800 });
  servidor.pon("pots", { book: LIBRO, name: "Entrada del piso y todo lo que venga después", target: 20000 });
  servidor.pon("budgets", { book: LIBRO, category: "Comida", amount: 300, from: MESES[0] });
  servidor.pon("budgets", { book: LIBRO, category: "Ocio", amount: 60, from: MESES[0] });

  const reglas = fijos.map(([kind, section, name, amount, day]) =>
    servidor.pon("recurrings", {
      book: LIBRO, kind, section, name, amount, day,
      startMonth: MESES[0], active: true, skippedMonths: [], pot: "", createdBy: YO,
    }),
  );
  for (const mes of MESES) {
    for (const r of reglas) {
      const date = `${mes}-${String(r.day).padStart(2, "0")}`;
      const { kind, section, name, amount } = r;
      servidor.pon("txs", apunte({ kind, section, category: name, note: String(name), amount: Number(amount), date, recurring: r.id }));
    }
    servidor.pon("txs", apunte({ note: "Mercadona", amount: 62.35, date: `${mes}-04` }));
    servidor.pon("txs", apunte({ note: "Cena de cumpleaños en el restaurante de la esquina", amount: 127.35, category: "Ocio", date: `${mes}-09`, createdBy: otro.id }));
    servidor.pon("txs", apunte({ kind: "saving", section: "ahorro", note: "Viaje a Lisboa", category: "Ahorro", amount: 150, date: `${mes}-10`, pot: viaje.id }));
  }
}
