import assert from "node:assert/strict";
import { test } from "node:test";
import { PocketBaseClient } from "../src/pocketbase.js";
import { NetoTools, deterministicTxId } from "../src/tools.js";
import { BOOK_A, BOOK_B, BOOK_SHARED, POT_A, USER_A, createMockPocketBase } from "./mock-pocketbase.js";

function toolsFor(token: string) {
  const mock = createMockPocketBase();
  const pb = new PocketBaseClient("https://pb.example.test", token, mock.fetchFn);
  return { mock, tools: new NetoTools(pb, "Atlantic/Canary") };
}

test("list_books: cada usuario solo ve sus libros y nunca el código de invitación", async () => {
  const { tools } = toolsFor("token-a");
  const result = await tools.listBooks();
  assert.deepEqual(result.books.map((b) => b.id), [BOOK_A, BOOK_SHARED]);
  assert.equal(result.books[0].is_owner, true);
  assert.equal(result.books[1].shared, true);
  assert.ok(!JSON.stringify(result).includes("SECRET"), "el código del libro no debe salir por MCP");

  const hermana = toolsFor("token-b").tools;
  const suyos = await hermana.listBooks();
  assert.deepEqual(suyos.books.map((b) => b.id), [BOOK_B, BOOK_SHARED]);
});

test("token inválido: error de autenticación, no una lista vacía", async () => {
  const { tools } = toolsFor("token-caducado");
  await assert.rejects(() => tools.listBooks(), /no vale o ha caducado/);
});

test("add_transaction: gasto de ticket con monthKey, categoría y autor", async () => {
  const { mock, tools } = toolsFor("token-a");
  const result = await tools.addTransaction({
    book_id: BOOK_A,
    kind: "expense",
    amount_eur: 23.45,
    section: "variable",
    category: "Comida",
    note: "Mercadona",
    date: "2026-12-23",
    idempotency_key: "ticket-mercadona-2026-12-23-linea-1",
  });
  assert.equal(result.created, true);
  assert.equal(result.transaction.amount_eur, 23.45);
  assert.equal(result.transaction.month, "2026-12");
  assert.equal(result.transaction.created_by, USER_A.id);
  const stored = mock.txs.find((t) => t.id === result.transaction.id);
  assert.equal(stored?.monthKey, "2026-12");
  assert.equal(stored?.amount, 23.45);
});

test("add_transaction: reintentar con la misma idempotency_key no duplica", async () => {
  const { mock, tools } = toolsFor("token-a");
  const input = {
    book_id: BOOK_A,
    kind: "expense" as const,
    amount_eur: 9.99,
    category: "Ocio",
    note: "Cine",
    date: "2026-12-23",
    idempotency_key: "ticket-cine-2026-12-23",
  };
  const first = await tools.addTransaction(input);
  const before = mock.txs.length;
  const second = await tools.addTransaction(input);
  assert.equal(second.created, false);
  assert.equal(second.deduplicated, true);
  assert.equal(second.transaction.id, first.transaction.id);
  assert.equal(mock.txs.length, before);
  assert.match(first.transaction.id, /^[a-z0-9]{15}$/);
  assert.equal(first.transaction.id, deterministicTxId(BOOK_A, USER_A.id, input.idempotency_key));
});

test("add_transaction: no se puede apuntar en el libro de otra persona", async () => {
  const { tools } = toolsFor("token-a");
  await assert.rejects(
    () => tools.addTransaction({ book_id: BOOK_B, kind: "expense", amount_eur: 1, date: "2026-12-23" }),
    /rechazó|acceso/,
  );
});

test("validación: importes, fechas y secciones incoherentes se rechazan", async () => {
  const { tools } = toolsFor("token-a");
  await assert.rejects(
    () => tools.addTransaction({ book_id: BOOK_A, kind: "expense", amount_eur: 1.234, date: "2026-12-23" }),
    /2 decimales/,
  );
  await assert.rejects(
    () => tools.addTransaction({ book_id: BOOK_A, kind: "expense", amount_eur: -5, date: "2026-12-23" }),
    /mayor que 0/,
  );
  await assert.rejects(
    () => tools.addTransaction({ book_id: BOOK_A, kind: "expense", amount_eur: 5, date: "2026-02-30" }),
    /no es una fecha real/,
  );
  await assert.rejects(
    () => tools.addTransaction({ book_id: BOOK_A, kind: "expense", amount_eur: 5, section: "ahorro", date: "2026-12-23" }),
    /kind="saving"/,
  );
  await assert.rejects(
    () => tools.addTransaction({ book_id: "no-es-un-id", kind: "expense", amount_eur: 5 }),
    /list_books/,
  );
});

test("ahorro con bote y retirada", async () => {
  const { tools } = toolsFor("token-a");
  const pots = await tools.listPots({ book_id: BOOK_A });
  assert.deepEqual(pots.pots, [{ id: POT_A, name: "Viaje", target_eur: 500 }]);
  const result = await tools.addTransaction({
    book_id: BOOK_A,
    kind: "saving",
    amount_eur: 50,
    pot_id: POT_A,
    note: "Para el viaje",
    date: "2026-12-23",
  });
  assert.equal(result.transaction.section, "ahorro");
  assert.equal(result.transaction.pot_id, POT_A);
});

test("list_transactions: filtra por mes y no mezcla libros ajenos", async () => {
  const { tools } = toolsFor("token-a");
  const result = await tools.listTransactions({ book_id: BOOK_A, month: "2026-12" });
  assert.equal(result.total_items, 6);
  assert.ok(result.transactions.every((t) => t.book_id === BOOK_A));
  const gastos = await tools.listTransactions({ book_id: BOOK_A, month: "2026-12", kind: "expense" });
  assert.equal(gastos.total_items, 3);
});

test("month_summary: misma aritmética que la portada de Neto", async () => {
  const { tools } = toolsFor("token-a");
  const summary = await tools.monthSummary({ book_id: BOOK_A, month: "2026-12" });
  assert.equal(summary.income_eur, 1500);
  assert.equal(summary.fixed_eur, 600);
  assert.equal(summary.subscriptions_eur, 12.99);
  assert.equal(summary.variable_eur, 23.45);
  assert.equal(summary.saved_eur, 70); // 100 apartados - 30 retirados
  assert.equal(summary.spent_eur, 636.44);
  assert.equal(summary.leftover_eur, 793.56); // 1500 - 636.44 - 70
  assert.deepEqual(summary.variable_by_category, [{ category: "Comida", amount_eur: 23.45 }]);
  // El recurrente que la app aún no ha apuntado; ni saltados, ni parados, ni futuros.
  assert.deepEqual(summary.pending_recurring, [
    { name: "Internet", kind: "expense", section: "fijo", amount_eur: 30.5, day: 31 },
  ]);
  assert.equal(summary.leftover_after_pending_eur, 763.06);
});
