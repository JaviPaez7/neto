/**
 * Servidor MCP remoto (Streamable HTTP, sin estado) para Neto.
 *
 * Diseño multiusuario: se crea un McpServer nuevo por petición HTTP con el
 * Bearer token de esa petición cerrado en su contexto. No hay sesiones ni
 * token global: el token viaja tal cual a PocketBase como credencial de
 * ese usuario y las reglas de PocketBase aíslan sus libros.
 *
 * OAuth de conector (src/oauth.ts): cada persona conecta su Muse entrando
 * con su correo y contraseña de Neto (o con Google, si PocketBase lo tiene
 * encendido), consiente scopes neto:read/neto:write y recibe access tokens
 * cortos. El Bearer de
 * PocketBase directo solo vale para pruebas locales, y hay que encenderlo con
 * NETO_ALLOW_POCKETBASE_BEARER=true.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { NetoError, PocketBaseClient, type FetchFn, type SessionEvents } from "./pocketbase.js";
import { escapeHtml, LoginError, NetoOAuth, OAuthError, type Scope } from "./oauth.js";
import { KINDS, NetoTools, SECTIONS, VARIABLE_CATS } from "./tools.js";

const VERSION = "0.3.0";

export interface NetoMcpConfig {
  pocketBaseUrl: string;
  timeZone: string;
  allowedOrigins: string[];
  /** Base pública OAuth; si falta se deriva del Host de cada petición. */
  publicBaseUrl?: string;
  oauthEncryptionKey?: string;
  oauthSigningKey?: string;
  oauthStorePath?: string;
  allowPocketBaseBearer?: boolean;
  /** Solo para tests: permite mockear PocketBase sin tocar la red real. */
  fetchFn?: FetchFn;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): NetoMcpConfig {
  return {
    pocketBaseUrl: (env.NETO_POCKETBASE_URL ?? "https://api-neto.javistudio.dev").replace(/\/$/, ""),
    timeZone: env.NETO_TIMEZONE ?? "Atlantic/Canary",
    allowedOrigins: (env.NETO_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean),
    publicBaseUrl: env.NETO_PUBLIC_BASE_URL?.replace(/\/$/, ""),
    oauthEncryptionKey: env.NETO_OAUTH_ENCRYPTION_KEY,
    oauthSigningKey: env.NETO_OAUTH_SIGNING_KEY,
    oauthStorePath: env.NETO_OAUTH_STORE_PATH,
    allowPocketBaseBearer: env.NETO_ALLOW_POCKETBASE_BEARER === "true",
  };
}

/** Motivos por los que no se debe arrancar en público. Vacío = adelante. */
export function deploymentProblems(config: NetoMcpConfig): string[] {
  if (!config.publicBaseUrl?.startsWith("https://")) return [];
  const problems: string[] = [];
  if (!config.oauthEncryptionKey) problems.push("falta NETO_OAUTH_ENCRYPTION_KEY");
  if (!config.oauthSigningKey) problems.push("falta NETO_OAUTH_SIGNING_KEY");
  if (!config.oauthStorePath) problems.push("falta NETO_OAUTH_STORE_PATH: las conexiones se perderían al reiniciar");
  return problems;
}

function toolResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function toolError(err: unknown) {
  const message = err instanceof Error ? err.message : "Error inesperado en Neto MCP.";
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

const wrap =
  <A>(fn: (args: A) => Promise<unknown>) =>
  async (args: A) => {
    try {
      return toolResult(await fn(args));
    } catch (err) {
      return toolError(err);
    }
  };

/** Un servidor MCP por petición, atado al token de ese usuario. */
export function createNetoMcpServer(tools: NetoTools, scopes: Scope[] = ["neto:read", "neto:write"]): McpServer {
  const requireScope = (scope: Scope) => {
    if (!scopes.includes(scope)) {
      throw new NetoError(`Esta conexión solo tiene permiso de lectura (${scopes.join(", ")}); para apuntar movimientos hace falta neto:write. Vuelve a conectar Neto aceptando escritura.`, 403);
    }
  };
  const server = new McpServer({ name: "neto-mcp", version: VERSION });

  server.registerTool(
    "list_books",
    {
      title: "Listar mis libros de Neto",
      description:
        "Lista los libros de cuentas de Neto a los que tiene acceso el usuario autenticado (propios y compartidos). No devuelve el código de invitación de ningún libro. Llama a esto primero para obtener el book_id.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    wrap(async () => { requireScope("neto:read"); return tools.listBooks(); }),
  );

  server.registerTool(
    "add_transaction",
    {
      title: "Apuntar un movimiento en Neto",
      description:
        "Apunta un gasto, ingreso o ahorro en un libro de Neto. Importes en euros (amount_eur, máx. 2 decimales, siempre positivo; el signo lo da kind). Un ticket de compra es UN solo movimiento: el total pagado, la fecha del ticket y el comercio en note; no apuntes producto a producto salvo que la persona pida repartirlo entre categorías. Un extracto bancario es un movimiento por línea. Pasa siempre idempotency_key, construida con datos del propio ticket (comercio, fecha, hora y total, o su número) y no al azar, para que reenviar el mismo ticket no lo duplique. Si no se lee bien el total o la fecha, pregunta antes de apuntar.",
      inputSchema: {
        book_id: z.string().describe("Id del libro (de list_books)."),
        kind: z.enum(KINDS).describe('Tipo: "expense" gasto, "income" ingreso, "saving" ahorro.'),
        amount_eur: z.number().positive().describe("Importe en euros, p. ej. 23.45. Máximo 2 decimales."),
        section: z
          .enum(SECTIONS)
          .optional()
          .describe(
            'Sección del gasto: "fijo", "suscripcion" o "variable" (por defecto variable). El ahorro va siempre a "ahorro" y los ingresos no llevan sección.',
          ),
        category: z
          .string()
          .max(80)
          .optional()
          .describe(`Categoría libre. Variables típicas de Neto: ${VARIABLE_CATS.join(", ")}.`),
        note: z.string().max(120).optional().describe("Nota corta, p. ej. el comercio del ticket."),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Fecha YYYY-MM-DD. Por defecto, hoy."),
        pot_id: z.string().optional().describe("Bote de ahorro (solo kind=saving; ver list_pots)."),
        out: z.boolean().optional().describe("true si es una retirada del bote (solo kind=saving)."),
        idempotency_key: z
          .string()
          .min(8)
          .max(128)
          .optional()
          .describe("Clave anti-duplicados: reintentar con la misma clave devuelve el apunte ya creado."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    wrap(async (args) => { requireScope("neto:write"); return tools.addTransaction(args); }),
  );

  server.registerTool(
    "list_transactions",
    {
      title: "Listar movimientos de un libro",
      description:
        "Lista movimientos de un libro de Neto, del más reciente al más antiguo. Filtra por mes (YYYY-MM), tipo y/o sección.",
      inputSchema: {
        book_id: z.string().describe("Id del libro (de list_books)."),
        month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("Mes YYYY-MM."),
        kind: z.enum(KINDS).optional(),
        section: z.enum(SECTIONS).optional(),
        limit: z.number().int().min(1).max(200).optional().describe("Por defecto 50, máximo 200."),
        page: z.number().int().min(1).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async (args) => { requireScope("neto:read"); return tools.listTransactions(args); }),
  );

  server.registerTool(
    "month_summary",
    {
      title: "Resumen del mes (lo que te queda)",
      description:
        "Resumen de un mes de un libro: ingresos, fijos, suscripciones, variables (con desglose por categoría), ahorro y leftover_eur, lo que te queda. Misma aritmética que la portada de Neto. Neto apunta los recurrentes de un mes cuando se abre ese mes en la app: los que aún falten salen en pending_recurring y ya van descontados en leftover_after_pending_eur, que es la cifra que hay que dar si pending_recurring no está vacío.",
      inputSchema: {
        book_id: z.string().describe("Id del libro (de list_books)."),
        month: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .optional()
          .describe("Mes YYYY-MM. Por defecto, el mes actual."),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async (args) => { requireScope("neto:read"); return tools.monthSummary(args); }),
  );

  server.registerTool(
    "list_pots",
    {
      title: "Listar botes de ahorro",
      description: "Lista los botes de ahorro de un libro, para poder pasar pot_id en add_transaction.",
      inputSchema: {
        book_id: z.string().describe("Id del libro (de list_books)."),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async (args) => { requireScope("neto:read"); return tools.listPots(args); }),
  );

  return server;
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 1_000_000) throw new NetoError("Cuerpo de la petición demasiado grande.", 413);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new NetoError("El cuerpo no es JSON válido.", 400);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}


async function readFormBody(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 100_000) throw new NetoError("Cuerpo demasiado grande.", 413);
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/**
 * `form-action` también se aplica a las redirecciones que siguen al envío del
 * formulario. En la entrada solo se va a Google; en el consentimiento se va al
 * cliente (Muse), que puede ser cualquier dominio y encadenar los suyos, así
 * que ahí no se pone: con ella el navegador bloquea «Permitir» sin decir nada.
 */
const FORM_TO_GOOGLE = "; form-action 'self' https://accounts.google.com";

function sendHtml(res: ServerResponse, status: number, html: string, formAction = "; form-action 'self'") {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'${formAction}`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(html);
}

function page(title: string, inner: string): string {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Neto</title><style>body{font-family:system-ui,sans-serif;margin:0;background:#f6f6f4;color:#171717;display:grid;place-items:center;min-height:100vh}.card{background:#fff;border:1px solid #ddd;border-radius:16px;padding:28px;max-width:430px;margin:20px;box-shadow:0 8px 30px rgba(0,0,0,.08)}h1{font-size:22px;margin:0 0 8px}p,li{line-height:1.5;color:#444}button{font:inherit;border:0;border-radius:10px;padding:12px 18px;cursor:pointer}.primary{background:#171717;color:#fff;width:100%;margin-top:14px}.ghost{background:#eee;width:100%;margin-top:8px}label{display:block;margin:12px 0;line-height:1.45}.field{font:inherit;display:block;box-sizing:border-box;width:100%;margin-top:4px;padding:11px 12px;border:1px solid #bbb;border-radius:10px}.or{border-top:1px solid #ddd;margin-top:22px;padding-top:14px}.err{color:#9b1c1c}</style></head><body><main class="card">${inner}</main></body></html>`;
}

type Pending = ReturnType<NetoOAuth["peekPending"]>;

/** IP de quien llama. Traefik descarta la que traiga la petición y pone la real. */
function clientIp(req: IncomingMessage): string | undefined {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim();
  return forwarded || req.socket.remoteAddress;
}

async function sendLogin(res: ServerResponse, oauth: NetoOAuth, pending: Pending, retry?: { email: string; error: string }) {
  const clientName = escapeHtml(oauth.clientName(pending.client_id));
  const pendingId = escapeHtml(pending.id);
  const scopes = pending.scopes.map((s) => s === "neto:write"
    ? "<li><strong>Apuntar</strong> gastos, ingresos y ahorro en tus libros.</li>"
    : "<li><strong>Leer</strong> tus libros, movimientos y resúmenes.</li>").join("");
  const google = await oauth.googleAvailable() ? `
    <form class="or" method="post" action="/authorize/start">
      <input type="hidden" name="pending_id" value="${pendingId}">
      <p>O entra con Google. Si su correo es el de tu cuenta de Neto, se enlaza con ella y con tus libros de siempre.</p>
      <label><input type="radio" name="intent" value="existing" checked> Ya tengo cuenta en Neto y quiero enlazarla.</label>
      <label><input type="radio" name="intent" value="new"> No tengo cuenta en Neto y quiero crear una nueva con este Google.</label>
      <button class="ghost" type="submit">Entrar con Google</button>
    </form>` : "";
  sendHtml(res, 200, page("Conectar Neto", `
    <h1>Conectar Neto con ${clientName}</h1>
    <p>Entra con <strong>tu cuenta de Neto</strong>, la misma de la app. Después te pediremos permiso para que ${clientName} pueda:</p>
    <ul>${scopes}</ul>
    ${retry ? `<p class="err" role="alert">${escapeHtml(retry.error)}</p>` : ""}
    <form method="post" action="/authorize/password">
      <input type="hidden" name="pending_id" value="${pendingId}">
      <label>Correo<input class="field" type="email" name="email" autocomplete="username" required value="${escapeHtml(retry?.email ?? "")}"></label>
      <label>Contraseña<input class="field" type="password" name="password" autocomplete="current-password" required></label>
      <button class="primary" type="submit">Entrar</button>
    </form>
    <p>${clientName} no ve tu contraseña, y aquí no se guarda. ¿No tienes cuenta o no la recuerdas? Se arregla en <a href="https://neto.javistudio.dev" target="_blank" rel="noopener">neto.javistudio.dev</a>.</p>${google}`), FORM_TO_GOOGLE);
}

function sendConsent(res: ServerResponse, oauth: NetoOAuth, pending: Pending) {
  const user = pending.user!;
  const clientName = escapeHtml(oauth.clientName(pending.client_id));
  const accountLine = user.is_new
    ? `Se ha creado tu cuenta de Neto con <strong>${escapeHtml(user.email)}</strong>, como pediste.`
    : `Has entrado como <strong>${escapeHtml(user.name || user.email)}</strong> (${escapeHtml(user.email)}), tu cuenta de Neto de siempre.`;
  const scopes = pending.scopes.map((s) => s === "neto:write"
    ? "<li>Apuntar gastos, ingresos y ahorro en tus libros.</li>"
    : "<li>Leer tus libros, movimientos y resúmenes.</li>").join("");
  sendHtml(res, 200, page("Permitir acceso", `
    <h1>¿Permitir que ${clientName} use tu Neto?</h1>
    <p>${accountLine}</p>
    <p>Si aceptas, podrá:</p><ul>${scopes}</ul>
    <p>Solo en los libros de los que eres miembro. La autorización se enviará a <strong>${escapeHtml(oauth.redirectHost(pending.redirect_uri))}</strong>. Si no has empezado tú esta conexión, pulsa Cancelar.</p>
    <form method="post" action="/authorize/consent">
      <input type="hidden" name="pending_id" value="${escapeHtml(pending.id)}">
      <input type="hidden" name="csrf" value="${escapeHtml(pending.csrf ?? "")}">
      <button class="primary" type="submit" name="decision" value="approve">Permitir</button>
      <button class="ghost" type="submit" name="decision" value="deny">Cancelar</button>
    </form>`), "");
}

function oauthError(res: ServerResponse, err: unknown) {
  if (err instanceof OAuthError) {
    sendJson(res, err.status, { error: err.error, error_description: err.message });
  } else {
    console.error("neto-mcp: error OAuth", err);
    sendJson(res, 500, { error: "server_error", error_description: "Error interno conectando Neto." });
  }
}

export function createHttpServer(config: NetoMcpConfig): Server {
  // Un NetoOAuth por base pública (en producción es fija por entorno; en
  // local/tests se deriva del Host). Comparten almacén y claves.
  const oauthByBase = new Map<string, NetoOAuth>();
  const oauthFor = (req: IncomingMessage): NetoOAuth => {
    const proto = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim();
    const base = config.publicBaseUrl ?? `${proto}://${req.headers.host ?? "localhost"}`;
    let oauth = oauthByBase.get(base);
    if (!oauth) {
      oauth = new NetoOAuth({
        publicBaseUrl: base,
        pocketBaseUrl: config.pocketBaseUrl,
        fetchFn: config.fetchFn,
        encryptionKey: config.oauthEncryptionKey ?? "neto-mcp-dev-encryption-key-change-me",
        signingKey: config.oauthSigningKey ?? "neto-mcp-dev-signing-key-change-me",
        storePath: config.oauthStorePath,
      });
      oauthByBase.set(base, oauth);
    }
    return oauth;
  };

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const oauth = oauthFor(req);

    const origin = req.headers.origin;
    if (origin && config.allowedOrigins.includes(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-headers", "authorization, content-type, mcp-session-id, mcp-protocol-version");
      res.setHeader("access-control-allow-methods", "POST, GET, OPTIONS");
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    }

    try {
      if (url.pathname === "/healthz" && req.method === "GET") {
        sendJson(res, 200, { ok: true, service: "neto-mcp", version: VERSION });
        return;
      }
      // Descubrimiento OAuth (RFC 9728 + RFC 8414)
      if (req.method === "GET" && (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp")) {
        sendJson(res, 200, oauth.protectedResourceMetadata());
        return;
      }
      if (req.method === "GET" && (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration")) {
        sendJson(res, 200, oauth.authorizationServerMetadata());
        return;
      }
      if (url.pathname === "/register" && req.method === "POST") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        sendJson(res, 201, oauth.registerClient(body ?? {}));
        return;
      }
      if (url.pathname === "/authorize" && req.method === "GET") {
        await sendLogin(res, oauth, oauth.startAuthorization(url.searchParams));
        return;
      }
      if (url.pathname === "/authorize/password" && req.method === "POST") {
        const form = await readFormBody(req);
        const pendingId = form.get("pending_id") ?? "";
        const email = form.get("email") ?? "";
        try {
          sendConsent(res, oauth, await oauth.passwordLogin(pendingId, email, form.get("password") ?? "", clientIp(req)));
        } catch (err) {
          if (!(err instanceof LoginError)) throw err;
          await sendLogin(res, oauth, oauth.peekPending(pendingId), { email, error: err.message });
        }
        return;
      }
      if (url.pathname === "/authorize/start" && req.method === "POST") {
        const form = await readFormBody(req);
        const intent = form.get("intent") === "new" ? "new" : "existing";
        const location = await oauth.googleLoginUrl(form.get("pending_id") ?? "", intent);
        res.writeHead(302, { location, "cache-control": "no-store" });
        res.end();
        return;
      }
      if (url.pathname === "/oauth/google/callback" && req.method === "GET") {
        sendConsent(res, oauth, await oauth.handleGoogleCallback(url.searchParams));
        return;
      }
      if (url.pathname === "/authorize/consent" && req.method === "POST") {
        const form = await readFormBody(req);
        const location = form.get("decision") === "approve"
          ? oauth.approveConsent(form.get("pending_id") ?? "", form.get("csrf") ?? "")
          : oauth.denyConsent(form.get("pending_id") ?? "", form.get("csrf") ?? "");
        res.writeHead(302, { location, "cache-control": "no-store" });
        res.end();
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const form = await readFormBody(req);
        sendJson(res, 200, oauth.token(form), { "cache-control": "no-store" });
        return;
      }
      if (url.pathname === "/revoke" && req.method === "POST") {
        oauth.revoke(await readFormBody(req));
        sendJson(res, 200, {});
        return;
      }
    } catch (err) {
      // En el navegador (authorize/callback) un error JSON es feo pero claro;
      // en token/register es lo que manda OAuth.
      if (url.pathname.startsWith("/authorize") || url.pathname.startsWith("/oauth/")) {
        const message = err instanceof Error ? err.message : "No se pudo completar la conexión.";
        sendHtml(res, err instanceof OAuthError ? err.status : 500,
          page("No se pudo conectar", `<h1>No se pudo conectar Neto</h1><p class="err">${escapeHtml(message)}</p><p>Vuelve a tu Muse e inténtalo de nuevo.</p>`));
      } else {
        oauthError(res, err);
      }
      return;
    }

    if (url.pathname !== "/mcp") {
      sendJson(res, 404, { error: "not_found", message: "El endpoint MCP es POST /mcp." });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405,
        { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: usa POST /mcp." }, id: null },
        { allow: "POST" });
      return;
    }

    const wwwAuth = `Bearer realm="neto-mcp", resource_metadata="${oauth.issuer}/.well-known/oauth-protected-resource"`;
    const token = bearerToken(req);
    if (!token) {
      sendJson(res, 401, {
        jsonrpc: "2.0",
        error: { code: -32001, message: "Conecta tu cuenta de Neto por OAuth para usar este MCP." },
        id: null,
      }, { "www-authenticate": wwwAuth });
      return;
    }

    let pbToken: string;
    let scopes: Scope[] = ["neto:read", "neto:write"];
    let sessionEvents: SessionEvents = {};
    try {
      const session = oauth.resolveAccessToken(token);
      if (session) {
        pbToken = session.pbToken;
        scopes = session.scopes;
        sessionEvents = {
          onRenewed: (renewed) => oauth.renewPbToken(session.grantId, renewed),
          onRejected: () => oauth.dropGrant(session.grantId),
        };
      } else if (config.allowPocketBaseBearer !== false) {
        // Compatibilidad local: Bearer directo de PocketBase (sin scopes).
        // Desde el entorno viene apagada salvo NETO_ALLOW_POCKETBASE_BEARER=true.
        pbToken = token;
      } else {
        throw new OAuthError("invalid_token", "Token no válido. Conecta Neto con OAuth.", 401);
      }
    } catch (err) {
      sendJson(res, 401, {
        jsonrpc: "2.0",
        error: { code: -32001, message: err instanceof Error ? err.message : "Token no válido." },
        id: null,
      }, { "www-authenticate": wwwAuth });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err instanceof NetoError ? err.status : 400;
      sendJson(res, status, {
        jsonrpc: "2.0",
        error: { code: -32700, message: err instanceof Error ? err.message : "JSON no válido." },
        id: null,
      });
      return;
    }

    const pb = new PocketBaseClient(config.pocketBaseUrl, pbToken, config.fetchFn, sessionEvents);
    const tools = new NetoTools(pb, config.timeZone);
    const server = createNetoMcpServer(tools, scopes);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error("neto-mcp: error atendiendo /mcp", err);
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Error interno del servidor MCP de Neto." },
          id: null,
        });
      }
    }
  });
}
