# Neto MCP

Servidor MCP remoto (Streamable HTTP, sin estado) para [Neto](https://neto.javistudio.dev),
pensado para que cualquier Muse —el de Javi, el de su hermana, el de quien sea—
pueda apuntar gastos en **la cuenta de Neto de esa persona** pasándole un ticket
o un extracto por WhatsApp.

> **Estado honesto:** esto es código base probado en local con PocketBase
> mockeado. **No está desplegado, no está conectado a Muse y todavía no tiene
> OAuth de conector.** Hoy el cliente MCP manda un token de PocketBase de Neto
> como `Bearer`; el OAuth completo es el paso que falta y está descrito abajo.

## Cómo funciona el aislamiento multiusuario

- Cada petición a `POST /mcp` trae `Authorization: Bearer <token>`.
- Ese token se usa tal cual como token de usuario de PocketBase contra
  `NETO_POCKETBASE_URL` (por defecto `https://api-neto.javistudio.dev`).
- No hay token compartido, ni cuenta de servicio, ni contraseñas guardadas.
  Las reglas de PocketBase de Neto (`members.id ?= @request.auth.id` en
  `books`, `book.members.id ?= @request.auth.id` en `txs`/`pots`/…) deciden
  qué libros ve y escribe cada usuario. Si el token es de tu hermana, solo
  toca sus libros; si es tuyo, solo los tuyos y los compartidos contigo.
- Antes de cada herramienta se valida el token con
  `POST /api/collections/users/auth-refresh`. Hace falta porque con un token
  inválido PocketBase trata la petición como invitado y los listados vuelven
  vacíos en vez de dar 401: sin este paso, «token caducado» y «no tienes
  libros» se verían igual.
- El servidor crea un `McpServer` nuevo por petición con el token de esa
  petición en su contexto. No hay sesiones MCP que mezclar entre usuarios.
- `list_books` **no devuelve el `code`** del libro: es la llave de invitación
  y un agente no tiene por qué verla ni poder compartirla.

## Esquema real de Neto (verificado en el repo)

Leído de `JaviPaez7/neto` (`infra/pb-schema.mjs`, `src/lib/types.ts`,
`src/lib/api.ts`, `src/lib/summary.ts`) el 2026-12-23:

| Colección | Campos que usa este MCP |
|---|---|
| `books` | `name`, `owner`, `members` (y `code`, que no se expone) |
| `txs` | `book`, `kind` (`income`/`expense`/`saving`), `amount` (**euros** con 2 decimales, siempre positivo), `section` (`fijo`/`suscripcion`/`variable`/`ahorro`), `category` (texto libre, máx. 80), `note` (máx. 120), `date` (`YYYY-MM-DD` como texto), `monthKey` (`YYYY-MM`), `out` (retirada de bote), `pot`, `createdBy` |
| `pots` | `book`, `name`, `target` |

Categorías variables típicas de la app: Comida, Transporte, Hogar, Ocio,
Salud, Otros. El resumen del mes replica la aritmética de `summary.ts`:
`leftover = ingresos − fijos − suscripciones − variables − ahorro neto`,
sumando en céntimos enteros para no arrastrar coma flotante.

## Herramientas

| Herramienta | Qué hace |
|---|---|
| `list_books` | Libros del usuario autenticado (id, nombre, si es dueño, si es compartido). Sin códigos de invitación. |
| `add_transaction` | Apunta gasto/ingreso/ahorro: `book_id`, `kind`, `amount_eur`, `section`, `category`, `note`, `date`, `pot_id`, `out`, `idempotency_key`. |
| `list_transactions` | Movimientos de un libro, filtro por `month`/`kind`/`section`, paginado. |
| `month_summary` | Ingresos, fijos, suscripciones, variables por categoría, ahorro y lo que te queda (`leftover_eur`). |
| `list_pots` | Botes de ahorro de un libro, para pasar `pot_id`. |

Validación: ids con formato PocketBase, fechas reales del calendario,
importes > 0 con máximo 2 decimales, secciones coherentes con `kind`
(el ahorro siempre a `ahorro`; un gasto nunca a `ahorro`; los ingresos no
llevan sección de gasto), límites de `category`/`note` del esquema.

### Anti-duplicados

El esquema de `txs` no tiene campo de idempotencia, así que
`idempotency_key` se convierte en un **id determinista** de PocketBase
(15 caracteres `[a-z0-9]`, hash de libro + usuario + clave). Reintentar el
mismo ticket con la misma clave devuelve el apunte ya creado
(`created: false, deduplicated: true`) en vez de duplicarlo, sin tocar el
esquema de Neto. Para un ticket, una clave razonable es un hash del ticket
más el número de línea. Sin clave, cada llamada crea un apunte nuevo: un
ticket reenviado dos veces se apuntaría dos veces.

⚠️ Antes de producción, comprueba con tu propia cuenta que tu PocketBase
acepta crear un `tx` con `id` puesto por el cliente (es el comportamiento
habitual de PocketBase y los tests lo asumen con el mock). Si no lo
aceptara, la alternativa es añadir un campo `idempotencyKey` con índice
único `(book, idempotencyKey)` en `infra/pb-schema.mjs` de Neto.

## Arrancarlo en local

Requiere Node ≥ 20.

```bash
cd neto-mcp
npm install
npm test          # 12 tests con PocketBase mockeado + smoke MCP
npm run build
npm start         # http://localhost:8787/mcp  (salud: /healthz)
```

Variables de entorno (ver `.env.example`):

| Variable | Por defecto | Qué es |
|---|---|---|
| `NETO_POCKETBASE_URL` | `https://api-neto.javistudio.dev` | PocketBase de Neto. |
| `PORT` | `8787` | Puerto del servidor MCP. |
| `NETO_TIMEZONE` | `Atlantic/Canary` | Para «hoy» y «este mes» por defecto. |
| `NETO_ALLOWED_ORIGINS` | vacío | Orígenes CORS permitidos, separados por comas. Los clientes MCP no necesitan CORS; no pongas `*`. |

Probarlo a mano con **tu** token (no lo pegues en ningún chat ni lo subas a
git: un token de Neto vale 90 días y da acceso completo a tu cuenta). Lo
puedes sacar de tu sesión en neto.javistudio.dev (herramientas de
desarrollador → almacenamiento local → `pocketbase_auth` → `token`) y usarlo
solo en tu terminal:

```bash
export NETO_TOKEN='…'   # solo en tu terminal
curl -s http://localhost:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H "authorization: Bearer $NETO_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_books","arguments":{}}}'
```

## Lo que falta para OAuth de conector (que cada Muse se conecte solo)

Hoy, conectar un Muse exigiría pegar un token de PocketBase a mano: vale
para probar, pero no es la experiencia de «conectar con GitHub/Spotify» ni
debe serlo (token largo, sin scopes, sin revocación fina). Para que
cualquier persona conecte su Muse con su cuenta de Neto hace falta montar
un **authorization server OAuth 2.1** delante de este MCP. PocketBase no
puede hacer ese papel (es cliente OAuth de terceros, no proveedor), así que
sería código nuevo, en este mismo servicio o en uno hermano:

1. **Discovery del recurso protegido** (RFC 9728):
   `GET /.well-known/oauth-protected-resource` en `mcp-neto.javistudio.dev`
   anunciando el authorization server y los scopes. Y el 401 de `/mcp`
   llevando `WWW-Authenticate: Bearer resource_metadata="…"` (en
   `src/server.ts` ya está señalado dónde).
2. **Metadata del authorization server** (RFC 8414):
   `/.well-known/oauth-authorization-server` con endpoints de autorización
   y token, PKCE S256 obligatorio y registro dinámico de clientes
   (RFC 7591) o documentos de identidad de cliente, según lo que pida el
   cliente MCP que se conecte.
3. **Pantalla de login y consentimiento de Neto**: la persona entra con su
   correo y contraseña de Neto (se verifican contra PocketBase con
   `auth-with-password` en el servidor; la contraseña no se guarda nunca),
   ve qué scopes concede y acepta.
4. **Scopes de lectura/escritura**: p. ej. `neto:read`
   (`list_books`, `list_transactions`, `month_summary`, `list_pots`) y
   `neto:write` (`add_transaction`). El servidor MCP debe rechazar
   herramientas de escritura si el token solo trae lectura.
5. **Tokens MCP cortos con audiencia** (RFC 8707, `resource` =
   `https://mcp-neto.javistudio.dev/mcp`), refresh tokens rotativos y
   revocación. Detrás, el authorization server guarda el token de
   PocketBase de cada usuario **cifrado en reposo** y lo usa para hablar
   con `api-neto.javistudio.dev` como hoy hace este código; al revocar la
   conexión se borra. Ojo: el token de PocketBase dura 90 días y
   `auth-refresh` lo renueva, así que hay que decidir la política de
   renovación y qué pasa si el usuario cambia su contraseña (invalida los
   tokens: la conexión pediría volver a entrar, que es lo correcto).
6. **Rate limiting, registro sin cabeceras `Authorization`** y pruebas con
   dos cuentas reales (la tuya y otra) comprobando que ninguna ve los
   libros de la otra.

Con eso hecho, conectar sería: en Muse, añadir conector personalizado con
la URL `https://mcp-neto.javistudio.dev/mcp`, iniciar sesión con tu cuenta
de Neto y aceptar. Cada persona con su Muse y su cuenta, sin compartir
nada.

## Desplegarlo en mcp-neto.javistudio.dev (cuando tú digas)

Nada de esto está hecho; es la receta:

1. DNS: `mcp-neto.javistudio.dev` apuntando a tu VPS (A/AAAA o CNAME).
2. En la VPS, con el `Dockerfile` incluido:

   ```bash
   docker build -t neto-mcp .
   docker run -d --name neto-mcp --restart unless-stopped \
     -e NETO_POCKETBASE_URL=https://api-neto.javistudio.dev \
     -e NETO_TIMEZONE=Atlantic/Canary \
     -p 127.0.0.1:8787:8787 neto-mcp
   ```

3. Proxy inverso con TLS delante (nginx/Caddy, como el resto de
   javistudio.dev): `https://mcp-neto.javistudio.dev` → `127.0.0.1:8787`,
   sin registrar la cabecera `Authorization` en los logs y con un límite de
   peticiones razonable.
4. Comprobar `https://mcp-neto.javistudio.dev/healthz` y un `tools/list`
   con tu token antes de anunciar la URL a nadie.

## Pasos que te quedan a ti, Javi

1. Revisar este código (sobre todo `src/tools.ts` y el diseño de auth).
2. Probarlo en local con tu token contra tu cuenta y, si quieres, con una
   segunda cuenta para ver el aislamiento entre usuarios. Verificar lo del
   `id` determinista en tu PocketBase real con un apunte de prueba.
3. Decidir el OAuth: montar el authorization server descrito arriba (es la
   parte gorda) antes de darle la URL a tu hermana o a quien sea. Sin OAuth,
   nadie debería pegar tokens de PocketBase en un cliente MCP.
4. Desplegar en `mcp-neto.javistudio.dev` siguiendo la receta.
5. Conectar el conector en tu Muse y probar el flujo real: foto de un
   ticket por WhatsApp → `list_books` → `add_transaction` por línea con
   `idempotency_key` → `month_summary`.

## Límites conocidos

- Sin herramientas de editar/borrar movimientos, recurrentes ni topes de
  categoría: solo lo pedido (listar libros, apuntar, listar, resumen, botes).
- `tools/list` responde con cualquier Bearer presente; la validez del token
  se comprueba al llamar a una herramienta (ningún dato sale sin token
  válido de Neto).
- Los importes son euros, como en Neto. Otra moneda necesitaría campo nuevo
  en el esquema, no solo en el MCP.
