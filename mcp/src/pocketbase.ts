/**
 * Cliente mínimo de PocketBase para Neto.
 *
 * Multiusuario de verdad: cada petición MCP trae el Bearer token de ESE
 * usuario y aquí se usa tal cual como token de PocketBase contra
 * api-neto.javistudio.dev. No hay token compartido, no se guardan
 * contraseñas y no se usa ninguna cuenta de servicio: las reglas de
 * PocketBase (`book.members.id ?= @request.auth.id` en txs/pots/etc. y
 * `members.id ?= @request.auth.id` en books) deciden qué puede ver y
 * escribir cada quien. Si el token es de la hermana de Javi, solo ve sus
 * libros; si es de Javi, solo los suyos (y los compartidos con él).
 */

export type FetchFn = typeof fetch;

export class NetoError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "NetoError";
  }
}

export interface PbRecord {
  id: string;
  [key: string]: unknown;
}

export interface PbList<T extends PbRecord = PbRecord> {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: T[];
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
}

export interface SessionEvents {
  onRenewed?: (token: string) => void;
  onRejected?: () => void;
}

export class PocketBaseClient {
  private user: AuthUser | null = null;
  private token: string;

  constructor(
    private readonly baseUrl: string,
    userToken: string,
    private readonly fetchFn: FetchFn = fetch,
    /** Para guardar la sesión renovada, o cortar la conexión si ya no vale. */
    private readonly session: SessionEvents = {},
  ) {
    this.token = userToken;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          "content-type": "application/json",
          // PocketBase acepta el token de usuario en Authorization. Se manda
          // sin prefijo para no depender de la versión que acepte "Bearer".
          authorization: this.token,
          ...(init.headers ?? {}),
        },
      });
    } catch (err) {
      throw new NetoError(
        `Sin conexión con PocketBase de Neto (${this.baseUrl}): ${(err as Error).message}`,
        502,
      );
    }
    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!res.ok) {
      throw new NetoError(pocketBaseMessage(res.status, body), res.status, body);
    }
    return body as T;
  }

  /**
   * Valida el token y devuelve el usuario. Importante: con un token
   * inválido, PocketBase trata la petición como invitado y los listados
   * vuelven vacíos en vez de dar 401 (las reglas filtran). Sin este paso,
   * "token caducado" y "no tienes libros" se verían igual.
   */
  async currentUser(): Promise<AuthUser> {
    if (this.user) return this.user;
    let data: { token: string; record: PbRecord };
    try {
      data = await this.request("/api/collections/users/auth-refresh", { method: "POST", body: "{}" });
    } catch (err) {
      if (err instanceof NetoError && err.status === 401) this.session.onRejected?.();
      throw err;
    }
    if (data.token) {
      this.token = data.token;
      this.session.onRenewed?.(data.token);
    }
    const record = data.record ?? {};
    this.user = {
      id: String(record.id ?? ""),
      name: String(record.name ?? ""),
      email: String(record.email ?? ""),
    };
    if (!this.user.id) throw new NetoError("PocketBase no devolvió el usuario del token.", 401);
    return this.user;
  }

  async list<T extends PbRecord = PbRecord>(
    collection: string,
    params: Record<string, string | number> = {},
  ): Promise<PbList<T>> {
    const qs = new URLSearchParams(
      Object.entries(params).map(([k, v]): [string, string] => [k, String(v)]),
    ).toString();
    return this.request<PbList<T>>(`/api/collections/${collection}/records?${qs}`);
  }

  /** Todas las páginas de un listado (para el resumen del mes). */
  async listAll<T extends PbRecord = PbRecord>(
    collection: string,
    params: Record<string, string | number> = {},
    maxItems = 5000,
  ): Promise<T[]> {
    const items: T[] = [];
    let page = 1;
    for (;;) {
      const result = await this.list<T>(collection, { ...params, page, perPage: 500 });
      items.push(...result.items);
      if (items.length >= result.totalItems || result.items.length === 0) break;
      if (items.length >= maxItems) break;
      page += 1;
    }
    return items;
  }

  async getOne<T extends PbRecord = PbRecord>(collection: string, id: string): Promise<T> {
    return this.request<T>(`/api/collections/${collection}/records/${encodeURIComponent(id)}`);
  }

  async create<T extends PbRecord = PbRecord>(
    collection: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    return this.request<T>(`/api/collections/${collection}/records`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }
}

function pocketBaseMessage(status: number, body: unknown): string {
  const data = (body as { data?: Record<string, { message?: string }> } | null)?.data;
  const fieldErrors = data
    ? Object.entries(data)
        .map(([field, e]) => `${field}: ${e?.message ?? "no válido"}`)
        .join("; ")
    : "";
  if (status === 401) return "El token de Neto no vale o ha caducado. Vuelve a conectar tu cuenta de Neto.";
  if (status === 403) return "Tu cuenta de Neto no tiene acceso a eso.";
  if (status === 404) return "No existe o tu cuenta de Neto no tiene acceso a eso.";
  if (status === 429) {
    return "Neto ha recibido demasiadas peticiones seguidas. Espera 10 segundos y repite esta llamada con la misma idempotency_key.";
  }
  if (status === 400) return `PocketBase rechazó los datos${fieldErrors ? `: ${fieldErrors}` : "."}`;
  return `PocketBase respondió ${status}${fieldErrors ? `: ${fieldErrors}` : ""}.`;
}
