/**
 * PocketBase falso en memoria para tests. Imita lo justo de la API REST y,
 * lo importante, las reglas de Neto: cada token es un usuario y solo ve los
 * libros de los que es miembro. Nada de esto toca api-neto real.
 */
import type { FetchFn } from "../src/pocketbase.js";

export const USER_A = { id: "useraaaaaaaaaaa", name: "Javi", email: "javi@example.com" };
export const USER_B = { id: "userbbbbbbbbbbb", name: "Hermana", email: "hermana@example.com" };
export const BOOK_A = "bookaaaaaaaaaaa";
export const BOOK_B = "bookbbbbbbbbbbb";
export const BOOK_SHARED = "bookshared00000";
export const POT_A = "potaaaaaaaaaaaa";

interface Row {
  id: string;
  [key: string]: unknown;
}

export function createMockPocketBase() {
  const usersByToken = new Map([
    ["token-a", USER_A],
    ["token-b", USER_B],
  ]);
  const books: Row[] = [
    { id: BOOK_A, name: "Personal Javi", code: "SECRET1", owner: USER_A.id, members: [USER_A.id], created: "2026-01-01 00:00:00.000Z" },
    { id: BOOK_B, name: "Personal hermana", code: "SECRET2", owner: USER_B.id, members: [USER_B.id], created: "2026-01-02 00:00:00.000Z" },
    { id: BOOK_SHARED, name: "Casa compartida", code: "SECRET3", owner: USER_A.id, members: [USER_A.id, USER_B.id], created: "2026-01-03 00:00:00.000Z" },
  ];
  const pots: Row[] = [{ id: POT_A, book: BOOK_A, name: "Viaje", target: 500, created: "2026-01-01 00:00:00.000Z" }];
  const txs: Row[] = [
    tx("tx0000000000001", BOOK_A, "income", 1500, "variable", "", "Nómina", "2026-12-01"),
    tx("tx0000000000002", BOOK_A, "expense", 600, "fijo", "Alquiler", "", "2026-12-02"),
    tx("tx0000000000003", BOOK_A, "expense", 12.99, "suscripcion", "Música", "", "2026-12-03"),
    tx("tx0000000000004", BOOK_A, "expense", 23.45, "variable", "Comida", "Mercadona", "2026-12-04"),
    tx("tx0000000000005", BOOK_A, "saving", 100, "ahorro", "", "Apartado", "2026-12-05"),
    { ...tx("tx0000000000006", BOOK_A, "saving", 30, "ahorro", "", "Retirada", "2026-12-06"), out: true },
    tx("tx0000000000007", BOOK_B, "expense", 999, "variable", "Comida", "De la hermana", "2026-12-04"),
  ];
  let counter = 100;

  function tx(id: string, book: string, kind: string, amount: number, section: string, category: string, note: string, date: string): Row {
    return {
      id, book, kind, amount, section, category, note, date,
      monthKey: date.slice(0, 7), out: false, recurring: "", pot: "",
      createdBy: USER_A.id, created: `${date} 10:00:00.000Z`,
    };
  }

  const isMember = (userId: string, bookId: string) =>
    books.some((b) => b.id === bookId && (b.members as string[]).includes(userId));

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const list = (items: Row[], url: URL) => {
    const page = Number(url.searchParams.get("page") ?? 1);
    const perPage = Number(url.searchParams.get("perPage") ?? 30);
    const start = (page - 1) * perPage;
    return json(200, {
      page, perPage,
      totalItems: items.length,
      totalPages: Math.max(1, Math.ceil(items.length / perPage)),
      items: items.slice(start, start + perPage),
    });
  };

  const fetchFn: FetchFn = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const user = usersByToken.get(headers.authorization ?? "");
    if (!user) return json(401, { message: "The request requires valid record authorization token." });

    if (url.pathname === "/api/collections/users/auth-refresh" && method === "POST") {
      return json(200, { token: headers.authorization, record: user });
    }

    const match = /^\/api\/collections\/(\w+)\/records(?:\/(\w+))?$/.exec(url.pathname);
    if (!match) return json(404, { message: "Not found." });
    const [, collection, id] = match;
    const filter = url.searchParams.get("filter") ?? "";
    const filterValue = (field: string) => new RegExp(`${field} = "([^"]*)"`).exec(filter)?.[1];

    if (collection === "books" && method === "GET" && !id) {
      return list(books.filter((b) => (b.members as string[]).includes(user.id)), url);
    }
    if (collection === "pots" && method === "GET") {
      const book = filterValue("book");
      return list(pots.filter((p) => p.book === book && isMember(user.id, String(p.book))), url);
    }
    if (collection === "txs" && method === "GET" && id) {
      const row = txs.find((t) => t.id === id);
      if (!row || !isMember(user.id, String(row.book))) return json(404, { message: "Not found." });
      return json(200, row);
    }
    if (collection === "txs" && method === "GET") {
      let rows = txs.filter((t) => isMember(user.id, String(t.book)));
      for (const field of ["book", "monthKey", "kind", "section"]) {
        const value = filterValue(field);
        if (value) rows = rows.filter((t) => String(t[field]) === value);
      }
      rows = [...rows].sort((a, b) => String(b.date).localeCompare(String(a.date)));
      return list(rows, url);
    }
    if (collection === "txs" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Row;
      if (!isMember(user.id, String(body.book))) {
        return json(400, { message: "Failed to create record.", data: { book: { code: "validation_missing_rel_records", message: "Failed to find all relation records with the provided ids." } } });
      }
      if (body.id && txs.some((t) => t.id === body.id)) {
        return json(400, { message: "Failed to create record.", data: { id: { code: "validation_not_unique", message: "Value must be unique." } } });
      }
      counter += 1;
      const row: Row = {
        ...body,
        id: String(body.id ?? `tx${String(counter).padStart(13, "0")}`),
        created: "2026-12-23 12:00:00.000Z",
      };
      txs.push(row);
      return json(200, row);
    }
    return json(404, { message: "Not found." });
  };

  return { fetchFn, txs, books };
}
