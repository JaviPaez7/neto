import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { configFromEnv, createHttpServer, deploymentProblems } from "../src/server.js";
import { BOOK_A, BOOK_B, createMockPocketBase } from "./mock-pocketbase.js";

const mock = createMockPocketBase();
const server = createHttpServer({
  pocketBaseUrl: "https://pb.example.test",
  timeZone: "Atlantic/Canary",
  allowedOrigins: [],
  fetchFn: mock.fetchFn,
  oauthEncryptionKey: "test-encryption-key",
  oauthSigningKey: "test-signing-key",
});
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const REDIRECT = "http://localhost:9999/callback";
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
};

async function register(): Promise<string> {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Muse de prueba", redirect_uris: [REDIRECT] }),
  });
  assert.equal(res.status, 201);
  return ((await res.json()) as any).client_id;
}

/** Flujo completo hasta el consentimiento; devuelve la URL con el code. */
async function authorize(opts: {
  clientId: string;
  googleCode: string;
  intent?: "existing" | "new";
  scope?: string;
  challenge?: string;
}): Promise<{ status: number; location: string; html: string; verifier: string }> {
  const { verifier, challenge } = pkce();
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: opts.challenge ?? challenge,
    code_challenge_method: "S256",
    state: "estado-cliente",
    resource: `${base}/mcp`,
    ...(opts.scope ? { scope: opts.scope } : {}),
  });
  const page = await fetch(`${base}/authorize?${params}`);
  assert.equal(page.status, 200);
  const pageHtml = await page.text();
  assert.match(pageHtml, /Entrar con Google/);
  assert.match(pageHtml, /Ya tengo cuenta en Neto/);
  const pendingId = /name="pending_id" value="([^"]+)"/.exec(pageHtml)![1];

  const start = await fetch(`${base}/authorize/start`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ pending_id: pendingId, intent: opts.intent ?? "existing" }),
    redirect: "manual",
  });
  assert.equal(start.status, 302);
  const googleUrl = new URL(start.headers.get("location")!);
  assert.equal(googleUrl.hostname, "accounts.google.com");
  assert.equal(googleUrl.searchParams.get("redirect_uri"), `${base}/oauth/google/callback`);
  const googleState = googleUrl.searchParams.get("state")!;

  const callback = await fetch(
    `${base}/oauth/google/callback?code=${opts.googleCode}&state=${encodeURIComponent(googleState)}`,
  );
  const html = await callback.text();
  if (callback.status !== 200) return { status: callback.status, location: "", html, verifier };
  assert.match(html, /¿Permitir que/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
  const consent = await fetch(`${base}/authorize/consent`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ pending_id: pendingId, csrf, decision: "approve" }),
    redirect: "manual",
  });
  assert.equal(consent.status, 302);
  return { status: 200, location: consent.headers.get("location")!, html, verifier };
}

async function exchange(clientId: string, location: string, verifier: string) {
  const code = new URL(location).searchParams.get("code")!;
  assert.equal(new URL(location).searchParams.get("state"), "estado-cliente");
  return fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    }),
  });
}

async function mcpCall(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return { status: res.status, json: (await res.json()) as any };
}

test("descubrimiento OAuth: recurso protegido y authorization server", async () => {
  const pr = (await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()) as any;
  assert.equal(pr.resource, `${base}/mcp`);
  assert.deepEqual(pr.scopes_supported, ["neto:read", "neto:write"]);
  const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as any;
  assert.equal(as.authorization_endpoint, `${base}/authorize`);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  const noToken = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
  assert.equal(noToken.status, 401);
  assert.match(noToken.headers.get("www-authenticate") ?? "", /resource_metadata=/);
});

test("hermana con cuenta Neto existente: Google enlaza con su cuenta y solo ve sus libros", async () => {
  const usersBefore = mock.registeredUsers.size;
  const clientId = await register();
  const { location, verifier } = (await authorize({ clientId, googleCode: "google-code-b" }));
  const tokenRes = await exchange(clientId, location, verifier);
  assert.equal(tokenRes.status, 200);
  const tokens = (await tokenRes.json()) as any;
  assert.equal(tokens.scope, "neto:read neto:write");
  assert.ok(tokens.refresh_token);

  // Sin cuenta duplicada: sigue habiendo los mismos usuarios registrados.
  assert.equal(mock.registeredUsers.size, usersBefore);

  const books = await mcpCall(tokens.access_token, "list_books");
  const names = books.json.result.structuredContent.books.map((b: { name: string }) => b.name);
  assert.ok(names.includes("Personal hermana"));
  assert.ok(!names.includes("Personal Javi"));

  const add = await mcpCall(tokens.access_token, "add_transaction", {
    book_id: BOOK_B, kind: "expense", amount_eur: 9.5, category: "Comida", date: "2026-12-23",
  });
  assert.equal(add.json.result.structuredContent.created, true);

  // Ni con token válido puede apuntar en el libro privado de Javi.
  const ajeno = await mcpCall(tokens.access_token, "add_transaction", {
    book_id: BOOK_A, kind: "expense", amount_eur: 1, date: "2026-12-23",
  });
  assert.equal(ajeno.json.result.isError, true);
});

test("Google sin cuenta Neto y dijo que ya tenía: error claro y sin alta duplicada", async () => {
  const usersBefore = mock.registeredUsers.size;
  const clientId = await register();
  const result = await authorize({ clientId, googleCode: "google-code-nueva", intent: "existing" });
  assert.equal(result.status, 403);
  assert.match(result.html, /no coincide con ninguna cuenta de Neto existente/);
  assert.match(result.html, /No se ha creado ningún libro duplicado/);
  // El alta vacía automática de PocketBase se borró.
  assert.equal(mock.registeredUsers.size, usersBefore);
  assert.ok(!mock.registeredUsers.has("nueva@example.com"));
});

test("alta nueva solo con confirmación explícita", async () => {
  const clientId = await register();
  const { location, verifier } = (await authorize({
    clientId, googleCode: "google-code-nueva", intent: "new",
  }));
  const tokenRes = await exchange(clientId, location, verifier);
  assert.equal(tokenRes.status, 200);
  const tokens = (await tokenRes.json()) as any;
  const books = await mcpCall(tokens.access_token, "list_books");
  assert.deepEqual(books.json.result.structuredContent.books, []);
});

test("PKCE incorrecto rechazado y código de un solo uso", async () => {
  const clientId = await register();
  const { location } = (await authorize({ clientId, googleCode: "google-code-a" }));
  const bad = await exchange(clientId, location, "verifier-incorrecto-incorrecto-incorrecto");
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as any).error, "invalid_grant");
});

test("scope neto:read no puede apuntar gastos", async () => {
  const clientId = await register();
  const { location, verifier } = (await authorize({
    clientId, googleCode: "google-code-a", scope: "neto:read",
  }));
  const tokens = (await (await exchange(clientId, location, verifier)).json()) as any;
  assert.equal(tokens.scope, "neto:read");
  const books = await mcpCall(tokens.access_token, "list_books");
  assert.equal(books.json.result.isError, undefined);
  const add = await mcpCall(tokens.access_token, "add_transaction", {
    book_id: BOOK_A, kind: "expense", amount_eur: 1, date: "2026-12-23",
  });
  assert.equal(add.json.result.isError, true);
  assert.match(add.json.result.content[0].text, /neto:write/);
});

test("refresh rota y revocación corta el acceso", async () => {
  const clientId = await register();
  const { location, verifier } = (await authorize({ clientId, googleCode: "google-code-a" }));
  const first = (await (await exchange(clientId, location, verifier)).json()) as any;

  const refreshedRes = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId }),
  });
  assert.equal(refreshedRes.status, 200);
  const refreshed = (await refreshedRes.json()) as any;
  assert.notEqual(refreshed.refresh_token, first.refresh_token);

  // El refresh anterior ya no vale (rotación).
  const reuse = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId }),
  });
  assert.equal(reuse.status, 400);

  await fetch(`${base}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: refreshed.refresh_token }),
  });
  const afterRevoke = await mcpCall(refreshed.access_token, "list_books");
  assert.equal(afterRevoke.status, 401);
  const refreshAfterRevoke = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token, client_id: clientId }),
  });
  assert.equal(refreshAfterRevoke.status, 400);
});

const refreshTokens = async (clientId: string, refreshToken: string) =>
  (await (await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
  })).json()) as any;

test("consentimiento: la CSP no bloquea la vuelta al cliente y se ve a qué dominio va", async () => {
  const clientId = await register();
  const { challenge } = pkce();
  const page = await fetch(`${base}/authorize?${new URLSearchParams({
    client_id: clientId, redirect_uri: REDIRECT, response_type: "code",
    code_challenge: challenge, code_challenge_method: "S256",
  })}`);
  assert.match(page.headers.get("content-security-policy") ?? "", /form-action 'self' https:\/\/accounts\.google\.com/);
  const pendingId = /name="pending_id" value="([^"]+)"/.exec(await page.text())![1];
  const start = await fetch(`${base}/authorize/start`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ pending_id: pendingId }),
    redirect: "manual",
  });
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const consent = await fetch(`${base}/oauth/google/callback?code=google-code-a&state=${state}`);
  assert.equal(consent.status, 200);
  // Los navegadores aplican form-action también a las redirecciones.
  assert.doesNotMatch(consent.headers.get("content-security-policy") ?? "", /form-action/);
  assert.match(await consent.text(), /<strong>localhost:9999<\/strong>/);
});

test("la sesión renovada de Neto se guarda: la conexión no muere a los 90 días", async (t) => {
  const clientId = await register();
  const { location, verifier } = await authorize({ clientId, googleCode: "google-code-a" });
  const first = (await (await exchange(clientId, location, verifier)).json()) as any;

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 24 * 3600_000 });
  const second = await refreshTokens(clientId, first.refresh_token);
  assert.equal((await mcpCall(second.access_token, "list_books")).json.result.isError, undefined);

  // Caduca el token con el que se conectó: tiene que seguir con el renovado.
  mock.usersByToken.delete("token-a");
  try {
    assert.equal((await mcpCall(second.access_token, "list_books")).json.result.isError, undefined);
  } finally {
    mock.usersByToken.set("token-a", { ...[...mock.registeredUsers.values()][0] });
  }
});

test("si Neto rechaza la sesión, la siguiente llamada da 401 y obliga a reconectar", async () => {
  const clientId = await register();
  const { location, verifier } = await authorize({ clientId, googleCode: "google-code-b" });
  const tokens = (await (await exchange(clientId, location, verifier)).json()) as any;
  const user = mock.usersByToken.get("token-b")!;
  mock.usersByToken.delete("token-b");
  try {
    const rejected = await mcpCall(tokens.access_token, "list_books");
    assert.equal(rejected.json.result.isError, true);
    assert.equal((await mcpCall(tokens.access_token, "list_books")).status, 401);
    assert.equal((await refreshTokens(clientId, tokens.refresh_token)).error, "invalid_grant");
  } finally {
    mock.usersByToken.set("token-b", user);
  }
});

test("en público no arranca sin claves propias ni almacén, y el Bearer directo viene apagado", () => {
  const publicEnv = { NETO_PUBLIC_BASE_URL: "https://mcp-neto.javistudio.dev" };
  assert.equal(deploymentProblems(configFromEnv(publicEnv)).length, 3);
  assert.deepEqual(deploymentProblems(configFromEnv({
    ...publicEnv, NETO_OAUTH_ENCRYPTION_KEY: "a", NETO_OAUTH_SIGNING_KEY: "b", NETO_OAUTH_STORE_PATH: "/tmp/x.json",
  })), []);
  assert.deepEqual(deploymentProblems(configFromEnv({})), []);
  assert.equal(configFromEnv(publicEnv).allowPocketBaseBearer, false);
});

/** Abre /authorize y devuelve la página de entrada con su pending_id. */
async function openLogin(clientId: string) {
  const { verifier, challenge } = pkce();
  const res = await fetch(`${base}/authorize?${new URLSearchParams({
    client_id: clientId, redirect_uri: REDIRECT, response_type: "code",
    code_challenge: challenge, code_challenge_method: "S256", state: "estado-cliente",
  })}`);
  const html = await res.text();
  return { html, verifier, pendingId: /name="pending_id" value="([^"]+)"/.exec(html)![1] };
}
const sendPassword = (pendingId: string, email: string, password: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/authorize/password`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ pending_id: pendingId, email, password }),
  });

test("correo y contraseña: cada persona entra en su cuenta y solo ve sus libros", async (t) => {
  mock.login.googleEnabled = false;
  t.after(() => { mock.login.googleEnabled = true; });
  const clientId = await register();
  for (const [email, password, own, other] of [
    ["hermana@example.com", "clave de Hermana +&ñ", BOOK_B, BOOK_A],
    ["javi@example.com", "clave de Javi +&ñ", BOOK_A, BOOK_B],
  ]) {
    const { html, verifier, pendingId } = await openLogin(clientId);
    assert.doesNotMatch(html, /Google/, "con Google apagado no se ofrece");
    const consentPage = await sendPassword(pendingId, ` ${email} `, password);
    assert.equal(consentPage.status, 200);
    const consentHtml = await consentPage.text();
    assert.match(consentHtml, /¿Permitir que Muse de prueba use tu Neto\?/);
    assert.ok(consentHtml.includes(email) && consentHtml.includes("localhost:9999"));
    const consent = await fetch(`${base}/authorize/consent`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ pending_id: pendingId, csrf: /name="csrf" value="([^"]+)"/.exec(consentHtml)![1], decision: "approve" }),
      redirect: "manual",
    });
    const tokens = (await (await exchange(clientId, consent.headers.get("location")!, verifier)).json()) as any;
    const ids = (await mcpCall(tokens.access_token, "list_books")).json.result.structuredContent.books.map((b: any) => b.id);
    assert.ok(ids.includes(own) && !ids.includes(other));
  }
});

test("contraseña mala: se queda en la página, sin repetirla ni decir si la cuenta existe", async () => {
  const clientId = await register();
  const { pendingId } = await openLogin(clientId);
  const errors: string[] = [];
  for (const email of ["javi@example.com", "nadie@example.com"]) {
    const res = await sendPassword(pendingId, email, "clave-equivocada");
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!html.includes("clave-equivocada"));
    assert.ok(html.includes(`value="${email}"`), "el correo no hay que volver a escribirlo");
    errors.push(/role="alert">([^<]+)</.exec(html)![1]);
  }
  assert.equal(errors[0], errors[1]);
  assert.match(await (await sendPassword(pendingId, "javi@example.com", "demasiados")).text(), /Espera cinco minutos/);
  assert.match(await (await sendPassword(pendingId, '"><script>x</script>', "mala")).text(), /value="&quot;&gt;&lt;script&gt;/);
  assert.equal((await sendPassword(pendingId, "javi@example.com", "caido")).status, 502);
  // Tras fallar se puede acertar sin empezar de nuevo.
  assert.match(await (await sendPassword(pendingId, "javi@example.com", "clave de Javi +&ñ")).text(), /¿Permitir que/);
  assert.equal((await sendPassword("inventado", "javi@example.com", "clave de Javi +&ñ")).status, 400);
});

test("sin haber entrado no hay permiso que valga, y el límite de intentos cuenta por persona", async () => {
  const clientId = await register();
  const { pendingId } = await openLogin(clientId);
  await sendPassword(pendingId, "javi@example.com", "mala");
  const consent = await fetch(`${base}/authorize/consent`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ pending_id: pendingId, csrf: "", decision: "approve" }),
    redirect: "manual",
  });
  assert.equal(consent.status, 400);
  // Traefik añade la IP real al final; lo de delante lo puede inventar quien llama.
  await sendPassword(pendingId, "javi@example.com", "mala", { "x-forwarded-for": "1.2.3.4, 203.0.113.7" });
  assert.equal(mock.login.forwardedFor.at(-1), "203.0.113.7");
});

const csrfIn = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1];
const sendConsent = (pendingId: string, csrf: string, decision = "approve") =>
  fetch(`${base}/authorize/consent`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ pending_id: pendingId, csrf, decision }),
    redirect: "manual",
  });

test("doble clic en «Entrar»: aunque el primer envío acabe tarde, «Permitir» funciona", async () => {
  const clientId = await register();
  const { pendingId, verifier } = await openLogin(clientId);
  let release!: () => void;
  mock.login.holdNext = new Promise((resolve) => { release = resolve; });
  const seen = mock.login.forwardedFor.length;
  const slow = sendPassword(pendingId, "javi@example.com", "clave de Javi +&ñ");
  while (mock.login.forwardedFor.length === seen) await new Promise((r) => setTimeout(r, 5));
  // El navegador se queda con la página del segundo envío.
  const csrf = csrfIn(await (await sendPassword(pendingId, "javi@example.com", "clave de Javi +&ñ")).text());
  release();
  await slow;
  const consent = await sendConsent(pendingId, csrf);
  assert.equal(consent.status, 302);
  assert.equal((await exchange(clientId, consent.headers.get("location")!, verifier)).status, 200);
});

test("doble clic en «Permitir»: el segundo lleva al mismo sitio y el código sigue siendo de un solo uso", async () => {
  const clientId = await register();
  const { pendingId, verifier } = await openLogin(clientId);
  const csrf = csrfIn(await (await sendPassword(pendingId, "javi@example.com", "clave de Javi +&ñ")).text());
  const location = (await sendConsent(pendingId, csrf)).headers.get("location")!;
  const again = await sendConsent(pendingId, csrf);
  assert.equal(again.status, 302);
  assert.equal(again.headers.get("location"), location);
  assert.equal((await sendConsent(pendingId, "otro")).status, 400);
  assert.equal((await sendConsent(pendingId, csrf, "deny")).status, 400, "Cancelar no puede acabar en permiso");
  assert.equal((await exchange(clientId, location, verifier)).status, 200);
  assert.equal((await exchange(clientId, location, verifier)).status, 400);
});

test("si después entra otra cuenta, la página de permiso de la primera ya no vale", async () => {
  const clientId = await register();
  const { pendingId } = await openLogin(clientId);
  const csrfJavi = csrfIn(await (await sendPassword(pendingId, "javi@example.com", "clave de Javi +&ñ")).text());
  const csrfHermana = csrfIn(await (await sendPassword(pendingId, "hermana@example.com", "clave de Hermana +&ñ")).text());
  assert.equal((await sendConsent(pendingId, csrfJavi)).status, 400);
  assert.equal((await sendConsent(pendingId, csrfHermana)).status, 302);
});
