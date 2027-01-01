export function uid() {
  return crypto.randomUUID();
}

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

/**
 * Un id como los de PocketBase, puesto por el móvil. Sabiendo el id antes de
 * mandar nada, repetir un envío no crea otro apunte: el servidor ya lo tiene.
 */
export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(15));
  return Array.from(bytes, (b) => ID_CHARS[b % ID_CHARS.length]).join("");
}

export function today() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function currentMonth() {
  return today().slice(0, 7);
}

/** La fecha con la que nace un apunte del mes que se está mirando. */
export function defaultDate(month: string) {
  return month === currentMonth() ? today() : `${month}-01`;
}

export function formatEUR(n: number) {
  return new Intl.NumberFormat("es-ES", {
    style: "currency",
    currency: "EUR",
  }).format(n);
}

export function monthLabel(month: string) {
  const label = new Intl.DateTimeFormat("es-ES", {
    month: "long",
    year: "numeric",
  }).format(new Date(`${month}-01T12:00:00`));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function shiftMonth(month: string, delta: number) {
  const [y, m] = month.split("-").map(Number);
  const date = new Date(y, m - 1 + delta, 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

export function daysInMonth(month: string) {
  const [y, m] = month.split("-").map(Number);
  return new Date(y, m, 0).getDate();
}

export function clampDay(month: string, day: number) {
  return Math.min(Math.max(1, day), daysInMonth(month));
}

/**
 * Lo escrito en un importe, en euros con céntimos, o `null` si no se entiende.
 *
 * Aquí la coma son los decimales y el punto los miles: «1.250» son mil
 * doscientos cincuenta. Pero en el teclado del móvil mucha gente pone el punto
 * para los céntimos («12.50»), así que un punto solo separa miles si deja
 * grupos de tres cifras. Lo que no encaja se rechaza entero: quitar lo que
 * sobra y quedarse con el resto convertía «12+5» en 125 €.
 *
 * «1,250» tampoco se adivina. Pueden ser 1,25 € o, con el teclado del iPhone,
 * que no tiene punto, alguien intentando poner mil doscientos cincuenta.
 */
export function parseAmount(raw: string) {
  const text = raw
    .trim()
    .replace(/^€|(€|eur|euros?)$/i, "")
    .trim()
    .replace(/['’´`]/g, ",");

  let plain: string;
  if (/^[1-9]\d{0,2},\d{3}$/.test(text)) return null;
  if (/^[1-9]\d{0,2}([.\s]\d{3})+(,\d*)?$/.test(text)) {
    plain = text.replace(/[.\s]/g, "").replace(",", "."); // 1.250 · 1 250 · 1.250,50
  } else if (/^[1-9]\d{0,2}((,\d{3})+\.\d*|(,\d{3}){2,})$/.test(text)) {
    plain = text.replace(/,/g, ""); // 1,250.50: pegado de una web inglesa
  } else if (/^(\d+[.,]?\d*|[.,]\d+)$/.test(text)) {
    plain = text.replace(",", "."); // 40 · 12,5 · 12.50
  } else {
    return null;
  }

  // Primero se redondea y luego se mira: «0,001» no llega a un céntimo.
  const value = Math.round(Number(plain) * 100) / 100;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** La meta de un bote es opcional: vacía o cero es «sin meta», no un error. */
export function parseTarget(raw: string) {
  return /^[\s0.,€]*$/.test(raw) ? 0 : parseAmount(raw);
}

export function moneyDate(date: string) {
  return new Intl.DateTimeFormat("es-ES", {
    day: "numeric",
    month: "short",
  }).format(new Date(`${date}T12:00:00`));
}

/** Importe que resta. Sin el menos delante cuando no hay nada que restar. */
export function formatOut(n: number) {
  return n > 0 ? `−${formatEUR(n)}` : formatEUR(n);
}

/** El importe de un movimiento con su signo: lo que entra suma y lo demás resta. */
export function signedEUR(tx: { kind?: string; out?: boolean; amount?: number }) {
  const sign = tx.kind === "income" || tx.out ? "+" : "−";
  return sign + formatEUR(tx.amount ?? 0);
}

/** "sept 2026": para tablas donde el mes largo se parte en dos líneas. */
export function monthShort(month: string) {
  const label = new Intl.DateTimeFormat("es-ES", {
    month: "short",
    year: "numeric",
  }).format(new Date(`${month}-01T12:00:00`));
  return label.replace(".", "");
}
