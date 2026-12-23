# Neto MCP

Servidor MCP remoto (Streamable HTTP, sin estado) para [Neto](https://neto.javistudio.dev),
pensado para que cualquier Muse —el de Javi, el de su hermana, el de quien sea—
pueda apuntar gastos en **la cuenta de Neto de esa persona** pasándole un ticket
o un extracto por WhatsApp.

> **Estado honesto:** código probado en local con Google/PocketBase
> mockeados (19 tests). Incluye authorization server OAuth 2.1 con entrada
> con Google, pero **no está desplegado** y el flujo real con Google no se
> puede verificar sin activar el proveedor Google en PocketBase, registrar
> el redirect en Google Cloud y desplegar en `mcp-neto.javistudio.dev`.

## Cómo funciona el aislamiento multiusuario

- Cada Muse se conecta por OAuth: descubre el MCP, manda a la persona a
  `/authorize`, entra con Google y consiente scopes. Recibe access tokens
  cortos (15 min, audiencia `https://mcp-neto.javistudio.dev/mcp`) y un
  refresh token rotativo revocable.
- Detrás, el token de PocketBase de esa persona se guarda **cifrado**
  (AES-256-GCM) en el grant OAuth y se usa contra `NETO_POCKETBASE_URL`.
  Al cliente Muse nunca llega ese token largo.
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
npm test          # 19 tests: herramientas + smoke MCP + OAuth/Google mockeados
npm run build
npm start         # http://localhost:8787/mcp  (salud: /healthz)
```

Variables de entorno (ver `.env.example`):

| Variable | Por defecto | Qué es |
|---|---|---|
| `NETO_POCKETBASE_URL` | `https://api-neto.javistudio.dev` | PocketBase de Neto. |
| `PORT` | `8787` | Puerto del servidor MCP. |
| `NETO_TIMEZONE` | `Atlantic/Canary` | Para «hoy» y «este mes» por defecto. |
| `NETO_PUBLIC_BASE_URL` | derivada del Host | Issuer OAuth en producción: `https://mcp-neto.javistudio.dev`. |
| `NETO_OAUTH_ENCRYPTION_KEY` | clave de desarrollo | Cifra en reposo el token de PocketBase de cada usuario. Obligatoria en producción. |
| `NETO_OAUTH_SIGNING_KEY` | clave de desarrollo | Firma los access tokens JWT. Obligatoria en producción. |
| `NETO_OAUTH_STORE_PATH` | solo memoria | JSON persistente de clientes y grants OAuth. En Docker: `/app/data/oauth-store.json` (volumen). |
| `NETO_ALLOW_POCKETBASE_BEARER` | `true` | Bearer directo de PocketBase para pruebas locales. En producción: `false`. |
| `NETO_ALLOWED_ORIGINS` | vacío | Orígenes CORS permitidos. Los clientes MCP no necesitan CORS; no pongas `*`. |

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

## OAuth con Google: que cada Muse se conecte solo

La app Neto ya trae entrada con Google (`src/Login.tsx` usa
`authWithOAuth2({provider: "google"})` y el botón solo aparece si PocketBase
tiene el proveedor activado). `infra/pb-schema.mjs` no configura proveedores,
así que activarlo es un paso de admin, no de código. Este MCP reutiliza ese
puente en vez de crear un cliente Google propio: **no hay
`GOOGLE_CLIENT_ID/SECRET` en este servicio**; las credenciales de Google van
en PocketBase, que es quien verifica el id_token.

Flujo completo:

1. El Muse de cada persona descubre el recurso
   (`/.well-known/oauth-protected-resource`) y el authorization server
   (`/.well-known/oauth-authorization-server`), se registra como cliente
   público (`POST /register`, RFC 7591) y abre `/authorize` con PKCE S256.
2. Neto pregunta si ya tiene cuenta o quiere crear una nueva, y redirige a
   Google usando la authURL del proveedor Google de PocketBase
   (`GET /api/collections/users/auth-methods`), con
   `redirect_uri=https://mcp-neto.javistudio.dev/oauth/google/callback`.
3. Al volver, este servidor canjea el código en PocketBase
   (`POST /api/collections/users/auth-with-oauth2`). PocketBase enlaza
   automáticamente con la cuenta Neto existente si el correo verificado de
   Google coincide con el del usuario — el caso de la hermana de Javi, que
   ya tiene cuenta: entra con su Google, se enlaza con su cuenta y sus
   libros, sin cuenta ni libros duplicados.
4. Si dijo «ya tengo cuenta» pero ese Google no coincide con ninguna cuenta
   Neto, PocketBase crearía un alta vacía automática: este servidor la
   detecta (`meta.isNew`), borra ese usuario recién creado si no tiene
   libros y devuelve un error claro. Alta nueva solo si la persona lo pidió
   explícitamente en el paso 2.
5. Pantalla de consentimiento en español con los scopes `neto:read`
   (listar libros/movimientos, resumen, botes) y `neto:write` (apuntar).
   Una conexión solo-lectura no puede apuntar gastos.
6. `/token` emite access token JWT de 15 min con audiencia el recurso MCP y
   refresh token rotativo; `/revoke` corta el acceso y borra la sesión de
   PocketBase guardada cifrada.

### Pasos en Google Cloud y PocketBase (Javi)

1. Google Cloud Console → APIs y servicios → Credenciales → Crear
   credenciales → ID de cliente de OAuth → Aplicación web.
2. En «URI de redireccionamiento autorizados» registra exactamente:
   - `https://mcp-neto.javistudio.dev/oauth/google/callback` (este MCP)
   - `https://api-neto.javistudio.dev/api/oauth2-redirect` (botón Google de
     la app Neto, flujo popup de PocketBase)
3. Copia el client ID y el client secret en el admin de PocketBase →
   colección `users` → opciones de autenticación → OAuth2 → proveedor
   Google: pega las credenciales y actívalo. No los pongas en este repo ni
   en el `.env` del MCP.
4. Comprueba en neto.javistudio.dev que aparece el botón de Google y que
   entrar con el Google de tu cuenta te lleva a **tu** cuenta y tus libros
   (enlazado), no a una nueva. Repite la comprobación con la cuenta de tu
   hermana antes de darle la URL: debe ver sus libros de siempre.

### Cómo conectaría su Muse tu hermana

1. En su Muse añade un conector personalizado con la URL
   `https://mcp-neto.javistudio.dev/mcp`.
2. Su Muse la manda a Neto; marca «Ya tengo cuenta en Neto», entra con el
   Google cuyo correo es el de su cuenta Neto y acepta los permisos.
3. Ya puede pasarle un ticket a su Muse y los gastos caen en su libro.
   Tú no haces nada por ella y su Muse nunca ve tu cuenta ni tú la suya.

## Desplegarlo en mcp-neto.javistudio.dev (cuando tú digas)

Nada de esto está hecho; es la receta:

1. DNS: `mcp-neto.javistudio.dev` apuntando a tu VPS (A/AAAA o CNAME).
2. En la VPS, con el `Dockerfile` incluido:

   ```bash
   docker build -t neto-mcp .
   docker run -d --name neto-mcp --restart unless-stopped \
     -e NETO_POCKETBASE_URL=https://api-neto.javistudio.dev \
     -e NETO_TIMEZONE=Atlantic/Canary \
     -e NETO_PUBLIC_BASE_URL=https://mcp-neto.javistudio.dev \
     -e NETO_OAUTH_ENCRYPTION_KEY=<openssl rand -base64 32> \
     -e NETO_OAUTH_SIGNING_KEY=<otro valor largo y aleatorio> \
     -e NETO_ALLOW_POCKETBASE_BEARER=false \
     -v neto-mcp-data:/app/data \
     -p 127.0.0.1:8787:8787 neto-mcp
   ```

3. Proxy inverso con TLS delante (nginx/Caddy, como el resto de
   javistudio.dev): `https://mcp-neto.javistudio.dev` → `127.0.0.1:8787`,
   sin registrar la cabecera `Authorization` en los logs y con un límite de
   peticiones razonable.
4. Comprobar `https://mcp-neto.javistudio.dev/healthz`, el descubrimiento
   OAuth y el flujo completo de conexión con tu cuenta antes de anunciar
   la URL a nadie.

## Pasos que te quedan a ti, Javi

1. Revisar y mergear el PR (sobre todo `src/oauth.ts` y el diseño de auth).
2. Google Cloud + PocketBase: crear el cliente OAuth web, registrar los dos
   redirect URI exactos de arriba y activar el proveedor Google en la
   colección `users`. Verificar el enlazado con tu cuenta y con la de tu
   hermana en la app antes de conectar ningún Muse.
3. Desplegar en `mcp-neto.javistudio.dev` con claves OAuth propias, volumen
   para el almacén y `NETO_ALLOW_POCKETBASE_BEARER=false`.
4. Conectar tu Muse con la URL del MCP, entrar con Google y probar el
   flujo real: foto de un ticket → `list_books` → `add_transaction` por
   línea con `idempotency_key` → `month_summary`. Verificar de paso el `id`
   determinista en tu PocketBase real con un apunte de prueba.
5. Darle la URL a tu hermana para que conecte su Muse con su cuenta.

## Límites conocidos

- Sin herramientas de editar/borrar movimientos, recurrentes ni topes de
  categoría: solo lo pedido (listar libros, apuntar, listar, resumen, botes).
- `tools/list` responde con cualquier Bearer presente; la validez del token
  se comprueba al llamar a una herramienta (ningún dato sale sin token
  válido de Neto).
- Los importes son euros, como en Neto. Otra moneda necesitaría campo nuevo
  en el esquema, no solo en el MCP.
