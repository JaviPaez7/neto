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
  // Usuarios "registrados" en PocketBase: A y B ya tienen cuenta Neto.
  const registeredUsers = new Map([[USER_A.email, USER_A], [USER_B.email, USER_B]]);
  const googleAccounts: Record<string, { email: string; name: string }> = {
    "google-code-a": { email: USER_A.email, name: USER_A.name },
    // La hermana ya tiene cuenta Neto: su Google coincide con su email.
    "google-code-b": { email: USER_B.email, name: USER_B.name },
    "google-code-nueva": { email: "nueva@example.com", name: "Nueva" },
  };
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
  const recurrings: Row[] = [
    { id: "rec000000000001", book: BOOK_A, kind: "expense", section: "fijo", name: "Internet", amount: 30.5, day: 31, startMonth: "2026-10", active: true, skippedMonths: null },
    { id: "rec000000000002", book: BOOK_A, kind: "expense", section: "fijo", name: "Saltado", amount: 10, day: 1, startMonth: "2026-10", active: true, skippedMonths: ["2026-12"] },
    { id: "rec000000000003", book: BOOK_A, kind: "expense", section: "fijo", name: "Aún no empieza", amount: 10, day: 1, startMonth: "2027-01", active: true, skippedMonths: [] },
    { id: "rec000000000004", book: BOOK_A, kind: "expense", section: "fijo", name: "Parado", amount: 10, day: 1, startMonth: "2026-10", active: false, skippedMonths: [] },
  ];
  let counter = 100;
  /** Lo que cambian los tests: Google apagado, una entrada lenta, y qué se mandó al entrar. */
  const login = {
    googleEnabled: true,
    forwardedFor: [] as Array<string | undefined>,
    /** La próxima entrada no contesta hasta que esto se cumpla. */
    holdNext: undefined as Promise<void> | undefined,
  };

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
    // --- Entrada con Google vía PocketBase (sin token previo) ---
    if (url.pathname === "/api/collections/users/auth-methods" && method === "GET") {
      if (!login.googleEnabled) return json(200, { password: { enabled: true }, oauth2: { enabled: false, providers: [] } });
      return json(200, {
        password: { enabled: true },
        oauth2: {
          enabled: true,
          providers: [{
            name: "google", displayName: "Google",
            authURL: "https://accounts.google.com/o/oauth2/v2/auth?client_id=mock-client&response_type=code&scope=openid%20email%20profile&code_challenge=mock&code_challenge_method=S256&redirect_uri=",
            codeVerifier: "mock-google-verifier", codeChallenge: "mock", codeChallengeMethod: "S256",
          }],
        },
      });
    }
    if (url.pathname === "/api/collections/users/auth-with-password" && method === "POST") {
      login.forwardedFor.push(headers["x-forwarded-for"]);
      const held = login.holdNext;
      login.holdNext = undefined;
      await held;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
      if (body.password === "demasiados") return json(429, { message: "Too Many Requests." });
      if (body.password === "caido") return json(500, { message: "Something went wrong." });
      const known = registeredUsers.get(body.identity);
      if (!known || body.password !== `clave de ${known.name} +&ñ`) return json(400, { message: "Failed to authenticate." });
      return json(200, { token: known.id === USER_A.id ? "token-a" : "token-b", record: known });
    }
    if (url.pathname === "/api/collections/users/auth-with-oauth2" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
      const google = googleAccounts[body.code];
      if (body.provider !== "google" || !google || body.codeVerifier !== "mock-google-verifier" || !body.redirectUrl) {
        return json(400, { message: "Failed to authenticate." });
      }
      const existing = registeredUsers.get(google.email);
      if (existing) {
        // Enlazado automático de PocketBase por email coincidente.
        const token = existing.id === USER_A.id ? "token-a" : "token-b";
        return json(200, { token, record: existing, meta: { isNew: false, email: google.email, name: google.name } });
      }
      // Sin cuenta previa, PocketBase crea el alta (esto es lo que el MCP
      // debe frenar si la persona dijo que ya tenía cuenta).
      const created = { id: "usernew00000000", name: google.name, email: google.email };
      registeredUsers.set(google.email, created);
      usersByToken.set("token-new", created);
      return json(200, { token: "token-new", record: created, meta: { isNew: true, email: google.email, name: google.name } });
    }

    const user = usersByToken.get(headers.authorization ?? "");
    if (!user) return json(401, { message: "The request requires valid record authorization token." });

    const deleteUser = /^\/api\/collections\/users\/records\/(\w+)$/.exec(url.pathname);
    if (deleteUser && method === "DELETE") {
      if (deleteUser[1] !== user.id) return json(404, { message: "Not found." });
      registeredUsers.delete(user.email);
      usersByToken.delete(headers.authorization ?? "");
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/api/collections/users/auth-refresh" && method === "POST") {
      // Como PocketBase: cada renovación da un token nuevo y el viejo sigue
      // valiendo hasta que caduca.
      const renewed = `${user.id}-renovado`;
      usersByToken.set(renewed, user);
      return json(200, { token: renewed, record: user });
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
    if (collection === "recurrings" && method === "GET") {
      const book = filterValue("book");
      return list(recurrings.filter((r) => r.active && r.book === book && isMember(user.id, String(r.book))), url);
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

  return { fetchFn, txs, books, recurrings, registeredUsers, usersByToken, login };
}
