/**
 * Authorization server OAuth 2.1 del MCP de Neto. Se entra con el correo y la
 * contraseña de Neto y, si PocketBase lo tiene encendido, con Google.
 *
 * Correo y contraseña: la persona los escribe en la página de este servidor,
 * que los pasa una sola vez a `POST .../auth-with-password` y se queda con el
 * token de PocketBase, igual que con Google. La contraseña no se guarda ni se
 * registra, y al cliente (Muse) no le llega nunca.
 *
 * Arquitectura (verificada en el repo JaviPaez7/neto el 2026-12-23):
 * - La app Neto ya entra con email/contraseña y trae botón de Google
 *   (`src/Login.tsx`): usa `pb.collection("users").authWithOAuth2({provider:
 *   "google"})` y el botón solo aparece si PocketBase tiene el proveedor
 *   Google activado. `infra/pb-schema.mjs` no configura proveedores OAuth2,
 *   así que activarlo (client id/secret de Google) es un paso de admin en
 *   PocketBase, no código de este repo.
 * - Por eso aquí NO hay un cliente Google propio ni GOOGLE_CLIENT_SECRET:
 *   el puente limpio es el flujo manual de PocketBase. Este servidor pide
 *   `GET /api/collections/users/auth-methods`, manda a la persona a la
 *   authURL de Google de PocketBase con nuestro callback como redirect_uri,
 *   y al volver canjea el código en `POST .../auth-with-oauth2`. PocketBase
 *   verifica el id_token de Google, enlaza con la cuenta Neto existente si
 *   el email verificado coincide (comportamiento documentado de PocketBase)
 *   y devuelve el token de PocketBase de ESA persona.
 * - Ese token de PocketBase se guarda CIFRADO en servidor (AES-256-GCM,
 *   clave por entorno) dentro del grant OAuth. Al cliente Muse solo llegan
 *   access tokens cortos (JWT HS256, 15 min, audiencia = recurso MCP,
 *   scopes neto:read/neto:write) y un refresh token rotativo revocable.
 * - Cuenta existente vs alta nueva: antes de Google la persona declara si
 *   ya tiene cuenta Neto (por defecto) o si quiere crear una nueva. Si dijo
 *   "ya tengo cuenta" pero PocketBase devuelve meta.isNew (ese Google no
 *   coincidía con ninguna cuenta y PocketBase creó un alta vacía), se borra
 *   ese usuario recién creado si no tiene libros y se devuelve un error
 *   claro. Nunca se crea una cuenta ni libros duplicados en silencio.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FetchFn } from "./pocketbase.js";

export const SCOPES = ["neto:read", "neto:write"] as const;
export type Scope = (typeof SCOPES)[number];

export interface OAuthConfig {
  /** Base pública, p. ej. https://mcp-neto.javistudio.dev (sin barra final). */
  publicBaseUrl: string;
  pocketBaseUrl: string;
  fetchFn?: FetchFn;
  /** Clave de cifrado del token de PocketBase en reposo (base64/hex de 32 bytes o frase). */
  encryptionKey: string;
  /** Clave HMAC para firmar access tokens JWT. */
  signingKey: string;
  /** Ruta del almacén JSON persistente; vacío = solo memoria (tests/local). */
  storePath?: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
}

interface Client {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  created_at: number;
}
interface PendingAuth {
  id: string;
  client_id: string;
  redirect_uri: string;
  state?: string;
  code_challenge: string;
  scopes: Scope[];
  resource: string;
  intent?: "existing" | "new";
  google_state?: string;
  google_code_verifier?: string;
  user?: { id: string; name: string; email: string; is_new: boolean };
  pb_token_enc?: string;
  csrf?: string;
  expires_at: number;
}
interface AuthCode {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scopes: Scope[];
  resource: string;
  grant_id: string;
  expires_at: number;
}
interface Grant {
  id: string;
  client_id: string;
  user: { id: string; name: string; email: string };
  scopes: Scope[];
  resource: string;
  pb_token_enc: string;
  /** Cuándo se guardó pb_token_enc por última vez (segundos). */
  pb_token_at?: number;
  refresh_hash: string;
  refresh_expires_at: number;
  revoked: boolean;
  created_at: number;
}
interface StoreShape {
  clients: Record<string, Client>;
  grants: Record<string, Grant>;
  revoked_jtis: Record<string, number>;
}

const b64url = (buf: Buffer) => buf.toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const randomToken = (bytes = 32) => b64url(randomBytes(bytes));
const nowSec = () => Math.floor(Date.now() / 1000);

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function parseEncryptionKey(raw: string): Buffer {
  const trimmed = raw.trim();
  for (const enc of ["base64", "hex"] as const) {
    try {
      const buf = Buffer.from(trimmed, enc);
      if (buf.length === 32 && buf.toString(enc).replace(/=+$/, "") === trimmed.replace(/=+$/, "")) return buf;
    } catch { /* sigue */ }
  }
  // Frase cualquiera: se deriva una clave de 32 bytes. En producción mejor
  // generar 32 bytes aleatorios en base64 (ver README).
  return createHash("sha256").update(trimmed).digest();
}

export class OAuthError extends Error {
  constructor(
    readonly error: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

/** La persona puede corregirlo y volver a intentarlo en la misma página. */
export class LoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginError";
  }
}

export class NetoOAuth {
  private store: StoreShape = { clients: {}, grants: {}, revoked_jtis: {} };
  private pending = new Map<string, PendingAuth>();
  private codes = new Map<string, AuthCode>();
  /** Permisos ya contestados, un minuto: ver `decide`. */
  private decided = new Map<string, { csrf: string; approved: boolean; location: string }>();
  private readonly encKey: Buffer;
  private readonly fetchFn: FetchFn;

  constructor(private readonly config: OAuthConfig) {
    this.encKey = parseEncryptionKey(config.encryptionKey);
    this.fetchFn = config.fetchFn ?? fetch;
    if (config.storePath && existsSync(config.storePath)) {
      this.store = JSON.parse(readFileSync(config.storePath, "utf8")) as StoreShape;
    }
  }

  get issuer() { return this.config.publicBaseUrl.replace(/\/$/, ""); }
  get resource() { return `${this.issuer}/mcp`; }
  get googleCallback() { return `${this.issuer}/oauth/google/callback`; }

  private save() {
    if (!this.config.storePath) return;
    mkdirSync(dirname(this.config.storePath), { recursive: true });
    const tmp = `${this.config.storePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.store, null, 2), { mode: 0o600 });
    renameSync(tmp, this.config.storePath);
  }

  private encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encKey, iv);
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return ["v1", b64url(iv), b64url(cipher.getAuthTag()), b64url(data)].join(".");
  }
  private decrypt(enc: string): string {
    const [v, iv, tag, data] = enc.split(".");
    if (v !== "v1") throw new OAuthError("server_error", "Token guardado no válido.", 500);
    const decipher = createDecipheriv("aes-256-gcm", this.encKey, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  }

  // ---------- Descubrimiento ----------
  protectedResourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: [...SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "Neto MCP",
    };
  }
  authorizationServerMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      registration_endpoint: `${this.issuer}/register`,
      revocation_endpoint: `${this.issuer}/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...SCOPES],
    };
  }

  // ---------- Registro dinámico de clientes (RFC 7591, clientes públicos) ----------
  registerClient(body: Record<string, unknown>) {
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
      throw new OAuthError("invalid_client_metadata", "redirect_uris debe ser una lista de 1 a 10 URIs.");
    }
    for (const uri of redirectUris) {
      if (typeof uri !== "string" || !isValidRedirectUri(uri)) {
        throw new OAuthError("invalid_redirect_uri", `redirect_uri no válida (https o http://localhost): ${String(uri)}`);
      }
    }
    const client: Client = {
      client_id: `neto-${randomToken(18)}`,
      client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 120) : undefined,
      redirect_uris: redirectUris as string[],
      created_at: nowSec(),
    };
    this.store.clients[client.client_id] = client;
    this.save();
    return {
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  // ---------- /authorize ----------
  startAuthorization(params: URLSearchParams): PendingAuth {
    const clientId = params.get("client_id") ?? "";
    const client = this.store.clients[clientId];
    if (!client) throw new OAuthError("invalid_client", "client_id desconocido. Registra el cliente primero.");
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!client.redirect_uris.includes(redirectUri)) {
      throw new OAuthError("invalid_request", "redirect_uri no coincide con la registrada para este cliente.");
    }
    if (params.get("response_type") !== "code") {
      throw new OAuthError("unsupported_response_type", "Solo se admite response_type=code.");
    }
    const challenge = params.get("code_challenge") ?? "";
    if (!challenge || params.get("code_challenge_method") !== "S256") {
      throw new OAuthError("invalid_request", "PKCE obligatorio con code_challenge_method=S256.");
    }
    const resource = params.get("resource") ?? this.resource;
    if (resource !== this.resource) {
      throw new OAuthError("invalid_target", `resource debe ser ${this.resource}.`);
    }
    const scopes = parseScopes(params.get("scope"));
    const pending: PendingAuth = {
      id: randomToken(24),
      client_id: clientId,
      redirect_uri: redirectUri,
      state: params.get("state") ?? undefined,
      code_challenge: challenge,
      scopes,
      resource,
      expires_at: Date.now() + 10 * 60_000,
    };
    this.pending.set(pending.id, pending);
    return pending;
  }

  /**
   * Adónde se manda la autorización. El nombre del cliente lo elige quien se
   * registra, así que se enseña también el dominio, que no se puede inventar.
   */
  redirectHost(redirectUri: string): string {
    return new URL(redirectUri).host;
  }

  clientName(clientId: string): string {
    return this.store.clients[clientId]?.client_name ?? "tu Muse";
  }

  /** Proveedor Google de PocketBase, o null si está apagado. */
  private async googleProvider(): Promise<Record<string, string> | null> {
    const res = await this.fetchFn(`${this.config.pocketBaseUrl}/api/collections/users/auth-methods`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new OAuthError("server_error", "PocketBase de Neto no respondió al pedir métodos de entrada.", 502);
    const methods = (await res.json()) as {
      oauth2?: { enabled?: boolean; providers?: Array<Record<string, string>> };
    };
    const google = methods.oauth2?.providers?.find((p) => p.name === "google");
    return methods.oauth2?.enabled && google?.authURL ? google : null;
  }

  /** ¿Se ofrece Google? Si no se puede saber, no: queda la contraseña. */
  async googleAvailable(): Promise<boolean> {
    return (await this.googleProvider().catch(() => null)) !== null;
  }

  /**
   * Entrada con el correo y la contraseña de Neto. `clientIp` se reenvía a
   * PocketBase para que su límite de intentos (10 cada 5 minutos) cuente por
   * persona: sin él, todas compartirían el del contenedor.
   */
  async passwordLogin(pendingId: string, email: string, password: string, clientIp?: string): Promise<PendingAuth> {
    const pending = this.getPending(pendingId);
    const identity = email.trim();
    if (!identity || !password) throw new LoginError("Escribe tu correo y tu contraseña de Neto.");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (clientIp) headers["x-forwarded-for"] = clientIp;
    const res = await this.fetchFn(`${this.config.pocketBaseUrl}/api/collections/users/auth-with-password`, {
      method: "POST",
      headers,
      body: JSON.stringify({ identity, password }),
    });
    if (res.status === 400) throw new LoginError("El correo o la contraseña no son correctos.");
    if (res.status === 429) throw new LoginError("Demasiados intentos seguidos. Espera cinco minutos y vuelve a probar.");
    if (res.status === 401 || res.status === 403) {
      throw new LoginError("Neto no deja entrar a esta cuenta solo con la contraseña.");
    }
    const body = (await res.json().catch(() => null)) as { token?: string; record?: Record<string, unknown> } | null;
    if (!res.ok || !body?.token || !body.record?.id) {
      throw new OAuthError("server_error", "Neto no responde ahora mismo. Vuelve a intentarlo en un rato.", 502);
    }
    return this.signedIn(pending, body.token, {
      id: String(body.record.id),
      name: String(body.record.name ?? ""),
      email: String(body.record.email ?? identity),
      is_new: false,
    });
  }

  /**
   * Ya se sabe quién es: queda pedirle permiso. Un doble clic en «Entrar» manda
   * dos entradas a la vez, y la que descarta el navegador puede acabar la
   * última: si es la misma persona se conserva el csrf, o la página que está
   * viendo dejaría de valer. Si es otra se cambia, para que nadie dé permiso
   * con una página que enseña una cuenta distinta.
   */
  private signedIn(pending: PendingAuth, pbToken: string, user: NonNullable<PendingAuth["user"]>): PendingAuth {
    if (!pending.csrf || pending.user?.id !== user.id) pending.csrf = randomToken(24);
    pending.user = user;
    pending.pb_token_enc = this.encrypt(pbToken);
    pending.google_state = undefined;
    return pending;
  }

  /** URL de Google (vía PocketBase) para un pending con intención declarada. */
  async googleLoginUrl(pendingId: string, intent: "existing" | "new"): Promise<string> {
    const pending = this.getPending(pendingId);
    pending.intent = intent;
    const google = await this.googleProvider();
    if (!google) {
      throw new OAuthError(
        "server_error",
        "La entrada con Google no está activada en PocketBase de Neto. Activa el proveedor Google en la colección users (admin de PocketBase) y vuelve a intentarlo.",
        503,
      );
    }
    pending.google_state = randomToken(24);
    pending.google_code_verifier = google.codeVerifier ?? "";
    let url: URL;
    try {
      url = new URL(google.authURL);
      url.searchParams.set("redirect_uri", this.googleCallback);
      url.searchParams.set("state", pending.google_state);
      url.searchParams.set("prompt", "select_account");
    } catch {
      // Formato clásico de PocketBase: authURL termina en "redirect_uri=".
      url = new URL(google.authURL + encodeURIComponent(this.googleCallback));
      url.searchParams.set("state", pending.google_state);
    }
    return url.toString();
  }

  /** Callback de Google: canjea en PocketBase y prepara el consentimiento. */
  async handleGoogleCallback(params: URLSearchParams): Promise<PendingAuth> {
    const state = params.get("state") ?? "";
    const pending = [...this.pending.values()].find((p) => p.google_state && safeEqual(p.google_state, state));
    if (!pending || pending.expires_at < Date.now()) {
      throw new OAuthError("invalid_request", "La sesión de conexión caducó. Vuelve a empezar desde tu Muse.");
    }
    const code = params.get("code") ?? "";
    if (!code) throw new OAuthError("access_denied", "Google no devolvió código de autorización.");
    const res = await this.fetchFn(`${this.config.pocketBaseUrl}/api/collections/users/auth-with-oauth2`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "google",
        code,
        codeVerifier: pending.google_code_verifier ?? "",
        redirectUrl: this.googleCallback,
        createData: {},
      }),
    });
    const body = (await res.json().catch(() => null)) as {
      token?: string;
      record?: Record<string, unknown>;
      meta?: { isNew?: boolean; email?: string; name?: string };
      message?: string;
    } | null;
    if (!res.ok || !body?.token || !body.record?.id) {
      throw new OAuthError("access_denied", `PocketBase rechazó la entrada con Google${body?.message ? `: ${body.message}` : "."}`, 401);
    }
    const user = {
      id: String(body.record.id),
      name: String(body.record.name ?? body.meta?.name ?? ""),
      email: String(body.record.email ?? body.meta?.email ?? ""),
      is_new: Boolean(body.meta?.isNew),
    };
    if (user.is_new && pending.intent !== "new") {
      // Ese Google no coincidía con ninguna cuenta Neto y PocketBase creó
      // un alta vacía. No se deja en silencio: se borra si no tiene libros
      // y se explica. La hermana de Javi, que ya tiene cuenta, debe entrar
      // con el Google de su email de Neto para enlazar con la existente.
      const deleted = await this.deleteEmptyNewUser(body.token, user.id);
      this.pending.delete(pending.id);
      throw new OAuthError(
        "access_denied",
        `Ese correo de Google (${user.email || "sin correo"}) no coincide con ninguna cuenta de Neto existente, así que no se ha conectado nada${deleted ? " y se ha borrado el alta vacía automática" : ""}. Entra con el Google cuyo correo sea el de tu cuenta de Neto, o crea la cuenta en Neto primero. No se ha creado ningún libro duplicado.`,
        403,
      );
    }
    return this.signedIn(pending, body.token, user);
  }

  private async deleteEmptyNewUser(pbToken: string, userId: string): Promise<boolean> {
    try {
      const books = await this.fetchFn(
        `${this.config.pocketBaseUrl}/api/collections/books/records?perPage=1`,
        { headers: { authorization: pbToken } },
      );
      const data = (await books.json().catch(() => null)) as { totalItems?: number } | null;
      if (!books.ok || (data?.totalItems ?? 0) > 0) return false;
      const del = await this.fetchFn(
        `${this.config.pocketBaseUrl}/api/collections/users/records/${encodeURIComponent(userId)}`,
        { method: "DELETE", headers: { authorization: pbToken } },
      );
      return del.ok;
    } catch {
      return false;
    }
  }

  /**
   * Cierra la petición y recuerda la respuesta un minuto. Con un doble clic el
   * navegador descarta la primera respuesta y solo sigue la segunda, que tiene
   * que llevar al mismo sitio. No abre nada: el código sigue siendo de un uso.
   */
  private decide(pending: PendingAuth, approved: boolean, location: string): string {
    this.pending.delete(pending.id);
    this.decided.set(pending.id, { csrf: pending.csrf!, approved, location });
    setTimeout(() => this.decided.delete(pending.id), 60_000).unref();
    return location;
  }
  private alreadyDecided(pendingId: string, csrf: string, approved: boolean): string | undefined {
    const previous = this.decided.get(pendingId);
    return previous?.approved === approved && safeEqual(previous.csrf, csrf) ? previous.location : undefined;
  }

  /** Consentimiento aceptado: emite el código de autorización. */
  approveConsent(pendingId: string, csrf: string): string {
    const repeated = this.alreadyDecided(pendingId, csrf, true);
    if (repeated) return repeated;
    const pending = this.getPending(pendingId);
    if (!pending.user || !pending.pb_token_enc || !pending.csrf || !safeEqual(pending.csrf, csrf)) {
      throw new OAuthError("invalid_request", "Consentimiento no válido o caducado. Vuelve a empezar.");
    }
    const grant: Grant = {
      id: randomToken(18),
      client_id: pending.client_id,
      user: { id: pending.user.id, name: pending.user.name, email: pending.user.email },
      scopes: pending.scopes,
      resource: pending.resource,
      pb_token_enc: pending.pb_token_enc,
      refresh_hash: "",
      refresh_expires_at: 0,
      revoked: false,
      created_at: nowSec(),
    };
    this.store.grants[grant.id] = grant;
    const code = randomToken(32);
    this.codes.set(sha256(code), {
      client_id: pending.client_id,
      redirect_uri: pending.redirect_uri,
      code_challenge: pending.code_challenge,
      scopes: pending.scopes,
      resource: pending.resource,
      grant_id: grant.id,
      expires_at: Date.now() + 5 * 60_000,
    });
    this.save();
    const redirect = new URL(pending.redirect_uri);
    redirect.searchParams.set("code", code);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return this.decide(pending, true, redirect.toString());
  }

  denyConsent(pendingId: string, csrf: string): string {
    const repeated = this.alreadyDecided(pendingId, csrf, false);
    if (repeated) return repeated;
    const pending = this.getPending(pendingId);
    if (!pending.csrf || !safeEqual(pending.csrf, csrf)) {
      throw new OAuthError("invalid_request", "Consentimiento no válido o caducado.");
    }
    const redirect = new URL(pending.redirect_uri);
    redirect.searchParams.set("error", "access_denied");
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return this.decide(pending, false, redirect.toString());
  }

  private getPending(id: string): PendingAuth {
    const pending = this.pending.get(id);
    if (!pending || pending.expires_at < Date.now()) {
      this.pending.delete(id);
      throw new OAuthError("invalid_request", "La sesión de conexión caducó. Vuelve a empezar desde tu Muse.");
    }
    return pending;
  }
  peekPending(id: string): PendingAuth { return this.getPending(id); }

  // ---------- /token y /revoke ----------
  token(form: URLSearchParams) {
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") return this.exchangeCode(form);
    if (grantType === "refresh_token") return this.refresh(form);
    throw new OAuthError("unsupported_grant_type", "grant_type debe ser authorization_code o refresh_token.");
  }

  private exchangeCode(form: URLSearchParams) {
    const code = form.get("code") ?? "";
    const record = this.codes.get(sha256(code));
    this.codes.delete(sha256(code)); // un solo uso, salga bien o mal
    if (!record || record.expires_at < Date.now()) {
      throw new OAuthError("invalid_grant", "Código de autorización no válido o caducado.");
    }
    if (form.get("client_id") !== record.client_id) {
      throw new OAuthError("invalid_grant", "client_id no coincide con el del código.");
    }
    if (form.get("redirect_uri") !== record.redirect_uri) {
      throw new OAuthError("invalid_grant", "redirect_uri no coincide con la de autorización.");
    }
    const verifier = form.get("code_verifier") ?? "";
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    if (!verifier || !safeEqual(challenge, record.code_challenge)) {
      throw new OAuthError("invalid_grant", "code_verifier de PKCE incorrecto.");
    }
    const grant = this.store.grants[record.grant_id];
    if (!grant || grant.revoked) throw new OAuthError("invalid_grant", "La conexión fue revocada.");
    return this.issueTokens(grant);
  }

  private refresh(form: URLSearchParams) {
    const presented = form.get("refresh_token") ?? "";
    const hash = sha256(presented);
    const grant = Object.values(this.store.grants).find((g) => g.refresh_hash && safeEqual(g.refresh_hash, hash));
    if (!grant || grant.revoked || grant.refresh_expires_at < nowSec()) {
      throw new OAuthError("invalid_grant", "Refresh token no válido, caducado o revocado. Vuelve a conectar Neto.");
    }
    if (form.get("client_id") && form.get("client_id") !== grant.client_id) {
      throw new OAuthError("invalid_grant", "client_id no coincide con el del refresh token.");
    }
    return this.issueTokens(grant); // rota: el anterior deja de valer
  }

  private issueTokens(grant: Grant) {
    const ttl = this.config.accessTokenTtlSec ?? 900;
    const refresh = randomToken(48);
    grant.refresh_hash = sha256(refresh);
    grant.refresh_expires_at = nowSec() + (this.config.refreshTokenTtlSec ?? 90 * 24 * 3600);
    this.save();
    return {
      access_token: this.signJwt({
        iss: this.issuer,
        aud: grant.resource,
        sub: grant.user.id,
        client_id: grant.client_id,
        grant_id: grant.id,
        scope: grant.scopes.join(" "),
        iat: nowSec(),
        exp: nowSec() + ttl,
        jti: randomToken(18),
      }),
      token_type: "Bearer",
      expires_in: ttl,
      refresh_token: refresh,
      scope: grant.scopes.join(" "),
    };
  }

  revoke(form: URLSearchParams): void {
    const token = form.get("token") ?? "";
    if (!token) return;
    const hash = sha256(token);
    const grant = Object.values(this.store.grants).find((g) => g.refresh_hash && safeEqual(g.refresh_hash, hash));
    if (grant) {
      grant.revoked = true;
      grant.refresh_hash = "";
      grant.pb_token_enc = ""; // se borra la sesión de PocketBase guardada
    } else {
      const claims = this.verifyJwt(token, { ignoreExpiry: true });
      if (claims?.jti) this.store.revoked_jtis[String(claims.jti)] = nowSec();
      if (claims?.grant_id && this.store.grants[String(claims.grant_id)]) {
        const g = this.store.grants[String(claims.grant_id)];
        g.revoked = true;
        g.refresh_hash = "";
        g.pb_token_enc = "";
      }
    }
    this.save();
  }

  // ---------- Sesión de PocketBase guardada en el grant ----------
  /**
   * La sesión de Neto dura 90 días desde que se emite. Se guarda la renovada
   * (como mucho una vez al día, para no escribir en disco en cada llamada):
   * sin esto la conexión moriría a los 90 días aunque se use a diario.
   */
  renewPbToken(grantId: string, token: string): void {
    const grant = this.store.grants[grantId];
    if (!grant || grant.revoked) return;
    if (nowSec() - (grant.pb_token_at ?? grant.created_at) < 24 * 3600) return;
    grant.pb_token_enc = this.encrypt(token);
    grant.pb_token_at = nowSec();
    this.save();
  }
  /**
   * Neto ya no acepta esa sesión (cambio de contraseña o cuenta borrada). Se
   * corta la conexión para que el cliente reciba un 401 y vuelva a pedir
   * entrada, en vez de repetir el mismo error en cada herramienta.
   */
  dropGrant(grantId: string): void {
    const grant = this.store.grants[grantId];
    if (!grant || grant.revoked) return;
    grant.revoked = true;
    grant.refresh_hash = "";
    grant.pb_token_enc = "";
    this.save();
  }

  // ---------- Validación para /mcp ----------
  /** Si el Bearer es un access token nuestro, devuelve sesión; si no, null. */
  resolveAccessToken(token: string): { pbToken: string; scopes: Scope[]; grantId: string } | null {
    const claims = this.verifyJwt(token);
    if (!claims) return null;
    if (claims.aud !== this.resource) {
      throw new OAuthError("invalid_token", "El token no es para este recurso MCP.", 401);
    }
    if (claims.jti && this.store.revoked_jtis[String(claims.jti)]) {
      throw new OAuthError("invalid_token", "El token fue revocado. Vuelve a conectar Neto.", 401);
    }
    const grant = this.store.grants[String(claims.grant_id ?? "")];
    if (!grant || grant.revoked || !grant.pb_token_enc) {
      throw new OAuthError("invalid_token", "La conexión con Neto fue revocada. Vuelve a conectar tu cuenta.", 401);
    }
    return {
      pbToken: this.decrypt(grant.pb_token_enc),
      scopes: parseScopes(String(claims.scope ?? "")),
      grantId: grant.id,
    };
  }

  private signJwt(claims: Record<string, unknown>): string {
    const header = b64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
    const payload = b64url(Buffer.from(JSON.stringify(claims)));
    const signature = b64url(createHmac("sha256", this.config.signingKey).update(`${header}.${payload}`).digest());
    return `${header}.${payload}.${signature}`;
  }
  private verifyJwt(token: string, opts: { ignoreExpiry?: boolean } = {}): Record<string, unknown> | null {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, payload, signature] = parts;
    const expected = b64url(createHmac("sha256", this.config.signingKey).update(`${header}.${payload}`).digest());
    if (!safeEqual(signature, expected)) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
      if (claims.iss !== this.issuer) return null;
      if (!opts.ignoreExpiry && Number(claims.exp ?? 0) < nowSec()) {
        throw new OAuthError("invalid_token", "El access token caducó. Usa el refresh token.", 401);
      }
      return claims;
    } catch (err) {
      if (err instanceof OAuthError) throw err;
      return null;
    }
  }
}

function parseScopes(raw: string | null): Scope[] {
  if (!raw?.trim()) return [...SCOPES];
  const scopes = raw.trim().split(/\s+/);
  for (const scope of scopes) {
    if (!(SCOPES as readonly string[]).includes(scope)) {
      throw new OAuthError("invalid_scope", `Scope no admitido: ${scope}. Admitidos: ${SCOPES.join(", ")}.`);
    }
  }
  // write sin read no tiene sentido para apuntar (hay que listar libros).
  const set = new Set(scopes as Scope[]);
  if (set.has("neto:write")) set.add("neto:read");
  return SCOPES.filter((s) => set.has(s));
}

function isValidRedirectUri(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
