/**
 * Lógica de las herramientas MCP de Neto, alineada con el esquema real del
 * repo JaviPaez7/neto (infra/pb-schema.mjs + src/lib/types.ts, api.ts y
 * summary.ts, leídos el 2026-12-23):
 *
 * - books: name, code (código de invitación, NO se expone por MCP), owner,
 *   members. Regla: solo miembros.
 * - txs: book, kind ("income" | "expense" | "saving"), amount (número en
 *   EUROS con 2 decimales, siempre positivo; el signo lo da kind/out),
 *   section ("fijo" | "suscripcion" | "variable" | "ahorro"),
 *   category (texto libre, máx. 80), note (máx. 120),
 *   date ("YYYY-MM-DD" como texto), monthKey ("YYYY-MM"),
 *   out (solo ahorro: retirada del bote), recurring, pot, createdBy.
 *   Regla: solo miembros del libro.
 * - pots: book, name, target.
 * - Categorías variables de la app: Comida, Transporte, Hogar, Ocio,
 *   Salud, Otros (pero category es texto libre en el esquema).
 * - Resumen del mes (summary.ts): income, fixed (fijo), subs (suscripcion),
 *   variable, saved (ahorro neto de retiradas) y
 *   leftover = income - fixed - subs - variable - saved.
 */
import { createHash } from "node:crypto";
import { NetoError, PocketBaseClient, type PbRecord } from "./pocketbase.js";

export const KINDS = ["income", "expense", "saving"] as const;
export type Kind = (typeof KINDS)[number];

export const SECTIONS = ["fijo", "suscripcion", "variable", "ahorro"] as const;
export type Section = (typeof SECTIONS)[number];

export const VARIABLE_CATS = ["Comida", "Transporte", "Hogar", "Ocio", "Salud", "Otros"] as const;

const PB_ID = /^[a-z0-9]{15}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function assertBookId(bookId: string): string {
  if (!PB_ID.test(bookId)) {
    throw new NetoError(
      "book_id no parece un id de libro de Neto. Llama primero a list_books y usa el id que devuelva.",
    );
  }
  return bookId;
}

export function assertDate(date: string): string {
  if (!DATE_RE.test(date)) throw new NetoError(`date debe ser YYYY-MM-DD y llegó "${date}".`);
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new NetoError(`date "${date}" no es una fecha real del calendario.`);
  }
  return date;
}

export function assertMonth(month: string): string {
  if (!MONTH_RE.test(month)) throw new NetoError(`month debe ser YYYY-MM y llegó "${month}".`);
  return month;
}

/** Hoy / este mes en la zona horaria configurada (Neto vive en Canarias). */
export function todayIn(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * El repo guarda euros con 2 decimales (parseAmount redondea a céntimos).
 * Aquí se valida igual y se suma en céntimos enteros para no arrastrar
 * errores de coma flotante en los resúmenes.
 */
export function amountToCents(amountEur: number): number {
  if (!Number.isFinite(amountEur) || amountEur <= 0) {
    throw new NetoError("amount_eur debe ser un número mayor que 0 (el signo lo pone kind).");
  }
  if (amountEur > 1_000_000) throw new NetoError("amount_eur es demasiado grande para un apunte de Neto.");
  const cents = Math.round(amountEur * 100);
  if (Math.abs(amountEur * 100 - cents) > 1e-6) {
    throw new NetoError("amount_eur admite como máximo 2 decimales (céntimos).");
  }
  return cents;
}

export const centsToEur = (cents: number): number => Math.round(cents) / 100;
const eurToCents = (eur: unknown): number => Math.round(Number(eur ?? 0) * 100);

function cleanText(value: string | undefined, max: number, field: string): string {
  const text = (value ?? "").trim();
  if (text.length > max) throw new NetoError(`${field} admite como máximo ${max} caracteres.`);
  return text;
}

/** Sección coherente con kind, igual que KIND_SECTION en la app. */
export function resolveSection(kind: Kind, section?: Section): Section {
  if (kind === "saving") {
    if (section && section !== "ahorro") {
      throw new NetoError('Un apunte de ahorro (kind="saving") va siempre a section="ahorro".');
    }
    return "ahorro";
  }
  if (kind === "income") {
    if (section && section !== "variable") {
      throw new NetoError('Un ingreso (kind="income") no lleva sección de gasto; déjala vacía o en "variable".');
    }
    return "variable";
  }
  const resolved = section ?? "variable";
  if (resolved === "ahorro") {
    throw new NetoError('Un gasto no va a section="ahorro"; para apartar dinero usa kind="saving".');
  }
  return resolved;
}

/**
 * Id determinista de PocketBase (15 chars [a-z0-9]) derivado de la
 * idempotency key. El esquema de txs no tiene campo de idempotencia, así
 * que se usa el propio id del registro: reintentar el mismo ticket con la
 * misma clave choca con el registro ya creado en vez de duplicarlo, sin
 * tocar el esquema. La clave se mezcla con libro y usuario para que dos
 * personas/libros no colisionen usando la misma clave.
 */
export function deterministicTxId(bookId: string, userId: string, idempotencyKey: string): string {
  const hash = createHash("sha256").update(`${bookId}:${userId}:${idempotencyKey}`).digest();
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "";
  for (let i = 0; i < 15; i += 1) id += alphabet[hash[i] % alphabet.length];
  return id;
}

function publicTx(record: PbRecord) {
  return {
    id: record.id,
    book_id: String(record.book ?? ""),
    kind: String(record.kind ?? ""),
    amount_eur: centsToEur(eurToCents(record.amount)),
    section: String(record.section ?? ""),
    category: String(record.category ?? ""),
    note: String(record.note ?? ""),
    date: String(record.date ?? ""),
    month: String(record.monthKey ?? String(record.date ?? "").slice(0, 7)),
    out: Boolean(record.out),
    pot_id: String(record.pot ?? "") || null,
    created_by: String(record.createdBy ?? "") || null,
    created: String(record.created ?? ""),
  };
}

export interface AddTransactionInput {
  book_id: string;
  kind: Kind;
  amount_eur: number;
  section?: Section;
  category?: string;
  note?: string;
  date?: string;
  pot_id?: string;
  out?: boolean;
  idempotency_key?: string;
}

export class NetoTools {
  constructor(
    private readonly pb: PocketBaseClient,
    private readonly timeZone: string = "Atlantic/Canary",
  ) {}

  async listBooks() {
    const me = await this.pb.currentUser();
    const result = await this.pb.list("books", { sort: "created", perPage: 200 });
    return {
      user: { id: me.id, name: me.name },
      // El primer libro lo crea la app al entrar por primera vez.
      ...(result.items.length === 0
        ? { hint: "Esta cuenta aún no tiene libros. Abre https://neto.javistudio.dev una vez con ella y se crea el primero." }
        : {}),
      books: result.items.map((book) => {
        const members = Array.isArray(book.members) ? (book.members as string[]) : [];
        return {
          id: book.id,
          name: String(book.name ?? ""),
          // OJO: el `code` del libro es la llave de invitación; no se expone.
          is_owner: String(book.owner ?? "") === me.id,
          member_count: members.length,
          shared: members.length > 1,
          created: String(book.created ?? ""),
        };
      }),
    };
  }

  async listPots(input: { book_id: string }) {
    const bookId = assertBookId(input.book_id);
    await this.pb.currentUser();
    const pots = await this.pb.listAll("pots", {
      filter: `book = "${bookId}"`,
      sort: "created",
    });
    return {
      book_id: bookId,
      pots: pots.map((pot) => ({
        id: pot.id,
        name: String(pot.name ?? ""),
        target_eur: centsToEur(eurToCents(pot.target)),
      })),
    };
  }

  async addTransaction(input: AddTransactionInput) {
    const bookId = assertBookId(input.book_id);
    const me = await this.pb.currentUser();
    const cents = amountToCents(input.amount_eur);
    const section = resolveSection(input.kind, input.section);
    const date = assertDate(input.date ?? todayIn(this.timeZone));
    const category =
      cleanText(input.category, 80, "category") ||
      (input.kind === "expense" && section === "variable" ? "Otros" : "");
    const note = cleanText(input.note, 120, "note");

    if (input.out && input.kind !== "saving") {
      throw new NetoError('out=true solo vale para retiradas de ahorro (kind="saving").');
    }
    const potId = input.pot_id?.trim() ?? "";
    if (potId && !PB_ID.test(potId)) {
      throw new NetoError("pot_id no parece un id de bote de Neto. Llama a list_pots para verlos.");
    }
    if (potId && input.kind !== "saving") {
      throw new NetoError('pot_id solo vale para apuntes de ahorro (kind="saving").');
    }

    const key = input.idempotency_key?.trim() ?? "";
    if (key && (key.length < 8 || key.length > 128)) {
      throw new NetoError("idempotency_key debe tener entre 8 y 128 caracteres.");
    }
    const deterministicId = key ? deterministicTxId(bookId, me.id, key) : null;

    if (deterministicId) {
      const existing = await this.findTx(deterministicId);
      if (existing) {
        if (String(existing.book ?? "") !== bookId) {
          throw new NetoError("Esa idempotency_key ya se usó en otro libro.");
        }
        return { created: false, deduplicated: true, transaction: publicTx(existing) };
      }
    }

    const body: Record<string, unknown> = {
      ...(deterministicId ? { id: deterministicId } : {}),
      book: bookId,
      kind: input.kind,
      amount: centsToEur(cents),
      section,
      category,
      note,
      date,
      monthKey: date.slice(0, 7),
      out: Boolean(input.out),
      recurring: "",
      pot: potId,
      createdBy: me.id,
    };

    try {
      const record = await this.pb.create("txs", body);
      return { created: true, deduplicated: false, transaction: publicTx(record) };
    } catch (err) {
      // Carrera: otro reintento creó el mismo apunte entre la comprobación
      // y la creación. Si el id determinista ya existe, es el mismo ticket.
      if (deterministicId && err instanceof NetoError && (err.status === 400 || err.status === 409)) {
        const existing = await this.findTx(deterministicId);
        if (existing && String(existing.book ?? "") === bookId) {
          return { created: false, deduplicated: true, transaction: publicTx(existing) };
        }
      }
      throw err;
    }
  }

  private async findTx(id: string): Promise<PbRecord | null> {
    try {
      return await this.pb.getOne("txs", id);
    } catch (err) {
      if (err instanceof NetoError && err.status === 404) return null;
      throw err;
    }
  }

  async listTransactions(input: {
    book_id: string;
    month?: string;
    kind?: Kind;
    section?: Section;
    limit?: number;
    page?: number;
  }) {
    const bookId = assertBookId(input.book_id);
    await this.pb.currentUser();
    const filters = [`book = "${bookId}"`];
    if (input.month) filters.push(`monthKey = "${assertMonth(input.month)}"`);
    if (input.kind) filters.push(`kind = "${input.kind}"`);
    if (input.section) filters.push(`section = "${input.section}"`);
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const page = Math.max(input.page ?? 1, 1);
    const result = await this.pb.list("txs", {
      filter: filters.join(" && "),
      sort: "-date,-created",
      page,
      perPage: limit,
    });
    return {
      book_id: bookId,
      page: result.page,
      per_page: result.perPage,
      total_items: result.totalItems,
      total_pages: result.totalPages,
      transactions: result.items.map(publicTx),
    };
  }

  /**
   * Recurrentes que tocan este mes y aún no tienen movimiento. La app los crea
   * al abrir el mes (`materializeMonth` en src/lib/api.ts); aquí solo se
   * cuentan, con el mismo criterio, porque un resumen no debe escribir nada.
   */
  private async pendingRecurring(bookId: string, month: string, txs: PbRecord[]) {
    const rules = await this.pb.listAll("recurrings", { filter: `book = "${bookId}" && active = true` });
    const done = new Set(txs.map((tx) => String(tx.recurring ?? "")).filter(Boolean));
    return rules
      .filter((rule) => {
        const skipped = Array.isArray(rule.skippedMonths) ? (rule.skippedMonths as string[]) : [];
        return String(rule.startMonth ?? "") <= month && !skipped.includes(month) && !done.has(rule.id);
      })
      .map((rule) => ({
        name: String(rule.name ?? ""),
        kind: String(rule.kind ?? ""),
        section: String(rule.section ?? ""),
        amount_eur: centsToEur(eurToCents(rule.amount)),
        day: Number(rule.day ?? 1),
      }));
  }

  async monthSummary(input: { book_id: string; month?: string }) {
    const bookId = assertBookId(input.book_id);
    await this.pb.currentUser();
    const month = assertMonth(input.month ?? todayIn(this.timeZone).slice(0, 7));
    const txs = await this.pb.listAll("txs", {
      filter: `book = "${bookId}" && monthKey = "${month}"`,
      sort: "-date,-created",
    });

    const pending = await this.pendingRecurring(bookId, month, txs);

    // Misma aritmética que src/lib/summary.ts, sumando en céntimos.
    let income = 0;
    let fixed = 0;
    let subs = 0;
    let variable = 0;
    let saved = 0;
    const byCategory = new Map<string, number>();
    for (const tx of txs) {
      const cents = eurToCents(tx.amount);
      if (tx.kind === "income") income += cents;
      else if (tx.kind === "saving") saved += tx.out ? -cents : cents;
      else if (tx.section === "fijo") fixed += cents;
      else if (tx.section === "suscripcion") subs += cents;
      else {
        variable += cents;
        const category = String(tx.category ?? "") || "Otros";
        byCategory.set(category, (byCategory.get(category) ?? 0) + cents);
      }
    }
    const spent = fixed + subs + variable;
    const leftover = income - spent - saved;
    // Un recurrente puede ser un ingreso (la nómina) o un gasto/ahorro.
    const pendingNet = pending.reduce(
      (sum, rule) => sum + (rule.kind === "income" ? 1 : -1) * eurToCents(rule.amount_eur),
      0,
    );
    return {
      book_id: bookId,
      month,
      currency: "EUR",
      transaction_count: txs.length,
      income_eur: centsToEur(income),
      fixed_eur: centsToEur(fixed),
      subscriptions_eur: centsToEur(subs),
      variable_eur: centsToEur(variable),
      saved_eur: centsToEur(saved),
      spent_eur: centsToEur(spent),
      // Lo que te queda: ingresos - fijos - suscripciones - variables - ahorro.
      leftover_eur: centsToEur(leftover),
      pending_recurring: pending,
      leftover_after_pending_eur: centsToEur(leftover + pendingNet),
      variable_by_category: [...byCategory.entries()]
        .map(([category, cents]) => ({ category, amount_eur: centsToEur(cents) }))
        .sort((a, b) => b.amount_eur - a.amount_eur),
    };
  }
}
