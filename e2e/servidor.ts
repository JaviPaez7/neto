/**
 * Un PocketBase inventado, en memoria, para probar sin servidor y sin datos de
 * nadie. Contesta como el de verdad en lo que le importa a la cola, manías
 * incluidas; se contrastó petición a petición con un PocketBase 0.39.5 vacío
 * cargado con `infra/pb-schema.mjs`:
 *
 * - Sin sesión no da 401: atiende como si no hubiera nadie. Crear da un 400 sin
 *   motivo, cambiar y borrar un 404, y listar una lista vacía.
 * - Primero mira los permisos, luego los campos y al final lo que no se puede
 *   repetir. Por eso un apunte repetido puede quejarse del bote, o del fijo, y
 *   no del id.
 */
export type Registro = { id: string; [campo: string]: unknown };
export type Respuesta = { status: number; body: unknown };
type Motivos = Record<string, { code: string; message: string }>;

const COLECCIONES = ["books", "txs", "recurrings", "pots", "budgets"] as const;
export type Coleccion = (typeof COLECCIONES)[number];

const ahora = () => new Date().toISOString().replace("T", " ");

const nuevoId = () =>
  Array.from({ length: 15 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");

const mal = (status: number, data: Motivos = {}): Respuesta => ({
  status,
  body: { status, message: "Something went wrong.", data },
});

export class Servidor {
  users: Registro[] = [];
  books: Registro[] = [];
  txs: Registro[] = [];
  recurrings: Registro[] = [];
  pots: Registro[] = [];
  budgets: Registro[] = [];
  /** De quién es cada sesión abierta. */
  sesiones = new Map<string, string>();

  /** Mete algo directamente, como si llevara ahí desde antes. */
  pon(coleccion: Coleccion | "users", datos: Partial<Registro>): Registro {
    const registro = { created: ahora(), updated: ahora(), ...datos, id: datos.id ?? nuevoId() };
    this[coleccion].push(registro);
    return registro;
  }

  /** Lo que respondería a una petición. El token es el de la cabecera. */
  contesta(metodo: string, url: URL, cuerpo: Partial<Registro> | null, token: string | null): Respuesta {
    const yo = this.users.find((u) => u.id === this.sesiones.get(token ?? ""));
    if (url.pathname === "/api/collections/users/auth-refresh") {
      return yo ? { status: 200, body: { token, record: yo } } : mal(401);
    }
    const ruta = /^\/api\/collections\/(\w+)\/records(?:\/(\w+))?$/.exec(url.pathname);
    const coleccion = COLECCIONES.find((c) => c === ruta?.[1]);
    if (!ruta || !coleccion) return mal(404);

    if (metodo === "POST") return this.crear(coleccion, cuerpo ?? {}, yo);
    const visibles = this[coleccion].filter((r) => this.esMio(coleccion, r, yo));
    if (!ruta[2]) return { status: 200, body: this.listar(coleccion, visibles, url.searchParams) };

    const registro = visibles.find((r) => r.id === ruta[2]);
    if (!registro) return mal(404);
    if (metodo === "DELETE") {
      this[coleccion] = this[coleccion].filter((r) => r !== registro);
      if (coleccion === "pots") this.txs.forEach((tx) => tx.pot === registro.id && (tx.pot = ""));
      return { status: 204, body: null };
    }
    if (metodo === "PATCH") {
      const motivos = this.validar(coleccion, { ...registro, ...cuerpo }, registro);
      if (motivos) return mal(400, motivos);
      Object.assign(registro, cuerpo, { updated: ahora() });
    }
    return { status: 200, body: this.conAutor(coleccion, registro) };
  }

  private crear(coleccion: Coleccion, cuerpo: Partial<Registro>, yo?: Registro): Respuesta {
    if (!this.esMio(coleccion, cuerpo, yo)) return mal(400);
    const registro = { ...cuerpo, id: cuerpo.id || nuevoId() };
    const motivos = this.validar(coleccion, registro);
    if (motivos) return mal(400, motivos);
    return { status: 200, body: this.conAutor(coleccion, this.pon(coleccion, registro)) };
  }

  private esMio(coleccion: Coleccion, registro: Partial<Registro>, yo?: Registro) {
    const libro =
      coleccion === "books" ? registro : this.books.find((b) => b.id === registro.book);
    return Boolean(yo && (libro?.members as string[] | undefined)?.includes(yo.id));
  }

  private validar(coleccion: Coleccion, r: Registro, antes?: Registro): Motivos | null {
    const motivos: Motivos = {};
    const pega = (campo: string, code: string) => (motivos[campo] = { code, message: code });
    const texto = (campo: string, max: number, obligatorio = false) => {
      const valor = String(r[campo] ?? "");
      if (obligatorio && !valor) pega(campo, "validation_required");
      else if (valor.length > max) pega(campo, "validation_max_text_constraint");
    };
    const forma = (campo: string, patron: RegExp, max: number) => {
      texto(campo, max, true);
      if (!motivos[campo] && !patron.test(String(r[campo]))) pega(campo, "validation_invalid_format");
    };
    const relacion = (campo: string, destino: Registro[]) => {
      if (r[campo] && !destino.some((d) => d.id === r[campo])) {
        pega(campo, "validation_missing_rel_records");
      }
    };
    const importe = (campo: string) => {
      if (!r[campo]) pega(campo, "validation_required");
      else if ((r[campo] as number) < 0) pega(campo, "validation_min_number_constraint");
    };

    forma("id", /^[a-z0-9]+$/, 15);
    if (coleccion === "txs") {
      importe("amount");
      texto("category", 80);
      texto("note", 120);
      forma("date", /^\d{4}-\d{2}-\d{2}$/, 10);
      forma("monthKey", /^\d{4}-\d{2}$/, 7);
      relacion("recurring", this.recurrings);
      relacion("pot", this.pots);
    } else if (coleccion === "recurrings") {
      importe("amount");
      texto("name", 80, true);
      texto("startMonth", 7, true);
      relacion("pot", this.pots);
    } else if (coleccion === "pots") {
      texto("name", 60, true);
    }
    if (Object.keys(motivos).length > 0) return motivos;

    const otros = this[coleccion].filter((o) => o !== antes);
    const mismoFijo = (o: Registro) => o.recurring === r.recurring && o.monthKey === r.monthKey;
    if (coleccion === "txs" && r.recurring && otros.some(mismoFijo)) {
      pega("recurring", "validation_not_unique");
      pega("monthKey", "validation_not_unique");
    } else if (otros.some((o) => o.id === r.id)) {
      pega("id", "validation_not_unique");
    }
    return Object.keys(motivos).length > 0 ? motivos : null;
  }

  private listar(coleccion: Coleccion, registros: Registro[], query: URLSearchParams) {
    const condiciones = (query.get("filter") ?? "")
      .split("&&")
      .map((trozo) => /^\s*(\w+)\s*=\s*(["']?)(.*?)\2\s*$/.exec(trozo))
      .filter((trozo) => trozo !== null)
      .map(([, campo, , valor]) => ({ campo, valor }));
    const [, menos, campo] = /^(-?)(\w+)$/.exec(query.get("sort") ?? "") ?? [];
    const items = registros
      .filter((r) => condiciones.every((c) => String(r[c.campo] ?? "") === c.valor))
      .sort((a, b) => (campo ? String(a[campo]).localeCompare(String(b[campo])) * (menos ? -1 : 1) : 0))
      .map((r) => this.conAutor(coleccion, r));
    return { page: 1, perPage: 1000, totalItems: items.length, totalPages: 1, items };
  }

  /** Lo que se pide con `expand`: quién apuntó un movimiento y quién está en un libro. */
  private conAutor(coleccion: Coleccion, registro: Registro) {
    const persona = (id: unknown) => this.users.find((u) => u.id === id);
    if (coleccion === "txs") return { ...registro, expand: { createdBy: persona(registro.createdBy) } };
    if (coleccion !== "books") return registro;
    return { ...registro, expand: { members: (registro.members as string[]).map(persona) } };
  }
}
