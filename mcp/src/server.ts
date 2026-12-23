/**
 * Servidor MCP remoto (Streamable HTTP, sin estado) para Neto.
 *
 * Diseño multiusuario: se crea un McpServer nuevo por petición HTTP con el
 * Bearer token de esa petición cerrado en su contexto. No hay sesiones ni
 * token global: el token viaja tal cual a PocketBase como credencial de
 * ese usuario y las reglas de PocketBase aíslan sus libros.
 *
 * Esto todavía NO es OAuth de conector: hoy el cliente MCP debe mandar un
 * token de PocketBase de Neto como Bearer. El paso que falta (authorization
 * server + discovery + scopes) está documentado en el README.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { NetoError, PocketBaseClient, type FetchFn } from "./pocketbase.js";
import { KINDS, NetoTools, SECTIONS, VARIABLE_CATS } from "./tools.js";

export interface NetoMcpConfig {
  pocketBaseUrl: string;
  timeZone: string;
  allowedOrigins: string[];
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
  };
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
export function createNetoMcpServer(tools: NetoTools): McpServer {
  const server = new McpServer({ name: "neto-mcp", version: "0.1.0" });

  server.registerTool(
    "list_books",
    {
      title: "Listar mis libros de Neto",
      description:
        "Lista los libros de cuentas de Neto a los que tiene acceso el usuario autenticado (propios y compartidos). No devuelve el código de invitación de ningún libro. Llama a esto primero para obtener el book_id.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    wrap(async () => tools.listBooks()),
  );

  server.registerTool(
    "add_transaction",
    {
      title: "Apuntar un movimiento en Neto",
      description:
        "Apunta un gasto, ingreso o ahorro en un libro de Neto. Importes en euros (amount_eur, máx. 2 decimales, siempre positivo; el signo lo da kind). Para un ticket o extracto, apunta una línea por movimiento y pasa idempotency_key (p. ej. un hash del ticket + línea) para que un reintento no duplique el apunte.",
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
    wrap(async (args) => tools.addTransaction(args)),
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
    wrap(async (args) => tools.listTransactions(args)),
  );

  server.registerTool(
    "month_summary",
    {
      title: "Resumen del mes (lo que te queda)",
      description:
        "Resumen de un mes de un libro: ingresos, fijos, suscripciones, variables (con desglose por categoría), ahorro y leftover_eur, lo que te queda. Misma aritmética que la portada de Neto.",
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
    wrap(async (args) => tools.monthSummary(args)),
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
    wrap(async (args) => tools.listPots(args)),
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

export function createHttpServer(config: NetoMcpConfig): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    // CORS solo para orígenes explícitos; los clientes MCP no lo necesitan.
    const origin = req.headers.origin;
    if (origin && config.allowedOrigins.includes(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-headers", "authorization, content-type, mcp-session-id, mcp-protocol-version");
      res.setHeader("access-control-allow-methods", "POST, GET, OPTIONS");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    if (url.pathname === "/healthz" && req.method === "GET") {
      sendJson(res, 200, { ok: true, service: "neto-mcp", version: "0.1.0" });
      return;
    }

    if (url.pathname !== "/mcp") {
      sendJson(res, 404, { error: "not_found", message: "El endpoint MCP es POST /mcp." });
      return;
    }
    if (req.method !== "POST") {
      // Transporte sin estado: no hay stream GET ni sesión que borrar.
      sendJson(
        res,
        405,
        { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: usa POST /mcp." }, id: null },
        { allow: "POST" },
      );
      return;
    }

    const token = bearerToken(req);
    if (!token) {
      sendJson(
        res,
        401,
        {
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message:
              "Falta el Bearer token de tu cuenta de Neto. Cada usuario se autentica con su propia cuenta; no hay token compartido.",
          },
          id: null,
        },
        // Cuando exista el authorization server OAuth, aquí irá también
        // resource_metadata="https://mcp-neto.javistudio.dev/.well-known/oauth-protected-resource".
        { "www-authenticate": 'Bearer realm="neto-mcp"' },
      );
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

    const pb = new PocketBaseClient(config.pocketBaseUrl, token, config.fetchFn);
    const tools = new NetoTools(pb, config.timeZone);
    const server = createNetoMcpServer(tools);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // sin estado: cada POST es independiente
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
