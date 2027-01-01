export type Kind = "income" | "expense" | "saving";
export type Section = "fijo" | "suscripcion" | "variable" | "ahorro";

export type Tx = {
  id: string;
  kind: Kind;
  amount: number;
  section: Section;
  category: string;
  note: string;
  date: string;
  recurringId?: string;
  potId?: string;
  createdById?: string;
  createdByName?: string;
  /** Solo en el ahorro: es una retirada del bote, no un ingreso a él. */
  out?: boolean;
  /** Aún no lo ha confirmado el servidor: solo está en este móvil. */
  pending?: boolean;
};

/** Un movimiento sin lo que le pone el servidor. */
export type NewTx = Omit<Tx, "id" | "createdById" | "createdByName" | "pending">;

export type Recurring = {
  id: string;
  kind: Kind;
  section: Section;
  name: string;
  amount: number;
  day: number;
  startMonth: string;
  active: boolean;
  skippedMonths: string[];
  potId?: string;
};

export type SavingPot = {
  id: string;
  name: string;
  target: number;
  /** Como en `Tx`: el bote va con un apunte que aún no ha salido del móvil. */
  pending?: boolean;
};

/**
 * Tope de gasto de una categoría. `from` es el mes desde el que vale: cambiar
 * el tope en septiembre no reescribe lo que había en agosto.
 */
export type Budget = {
  id: string;
  category: string;
  amount: number;
  from: string;
};

export type Store = {
  v: 2;
  txs: Tx[];
  recurrings: Recurring[];
  pots: SavingPot[];
  budgets: Budget[];
};

export const VARIABLE_CATS = [
  "Comida",
  "Transporte",
  "Hogar",
  "Ocio",
  "Salud",
  "Otros",
] as const;

export const SECTION_LABEL: Record<Section, string> = {
  fijo: "Fijos",
  suscripcion: "Suscripciones",
  variable: "Variables",
  ahorro: "Ahorro",
};

export const KIND_SECTION: Record<Kind, Section> = {
  income: "variable",
  expense: "variable",
  saving: "ahorro",
};

export type Book = {
  id: string;
  name: string;
  /** Código para invitar a alguien a este libro. */
  code: string;
  ownerId: string;
  memberIds: string[];
  memberNames: Record<string, string>;
};

/**
 * Lo que hay escrito en el formulario de apuntar, tal cual: los importes son
 * texto porque vienen de un input y aún no se han interpretado.
 */
export type EntryDraft = {
  kind: Kind;
  amount: string;
  note: string;
  date: string;
  section: Section;
  category: string;
  repeat: boolean;
  potId: string;
  newPotName: string;
  newPotTarget: string;
};
