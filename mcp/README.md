# Neto MCP

Servidor MCP remoto (Streamable HTTP, sin estado) para [Neto](https://neto.javistudio.dev),
pensado para que cualquier Muse —el de Javi, el de su hermana, el de quien sea—
pueda apuntar gastos en **la cuenta de Neto de esa persona** pasándole un ticket
o un extracto por WhatsApp.

> **Estado (2026-12-25):** se entra con el correo y la contraseña de Neto. Google
> es opcional y sigue apagado en PocketBase. Las 26 pruebas pasan con PocketBase
> simulado y el recorrido completo (entrar, permitir, apuntar un ticket,
> reenviarlo) se hizo con dos cuentas contra un PocketBase 0.39.5 real y vacío,
> una de ellas en un navegador. Falta probarlo con Muse.

## Cómo funciona el aislamiento multiusuario

- Cada Muse se conecta por OAuth: descubre el MCP, manda a la persona a
  `/authorize`, entra con su cuenta de Neto y consiente scopes. Recibe access tokens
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
| `month_summary` | Ingresos, fijos, suscripciones, variables por categoría, ahorro y lo que te queda (`leftover_eur`). Los recurrentes que la app aún no ha apuntado (lo hace al abrir el mes) salen en `pending_recurring` y van descontados en `leftover_after_pending_eur`. |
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
esquema de Neto. Sin clave, cada llamada crea un apunte nuevo. Comprobado el
2026-12-23 en PocketBase 0.39.5: acepta el `id` puesto por el cliente y el
reenvío no duplica.

**Un ticket es un solo movimiento**: el total, la fecha del ticket y el comercio
en `note`. La clave sale de los datos del propio ticket (comercio, fecha, hora y
total), no del azar. Un extracto es un movimiento por línea. Se lo dice al
asistente la descripción de `add_transaction`.

## Arrancarlo en local

Requiere Node ≥ 20.

```bash
cd mcp
npm install
npm test          # 26 tests: herramientas + smoke MCP + OAuth, contraseña y Google mockeados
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
| `NETO_OAUTH_STORE_PATH` | solo memoria | Obligatoria en producción. JSON persistente de clientes y grants OAuth. En Docker: `/app/data/oauth-store.json` (volumen). |
| `NETO_ALLOW_POCKETBASE_BEARER` | `false` | `true` admite un token de PocketBase como Bearer, solo para pruebas locales. |
| `NETO_ALLOWED_ORIGINS` | vacío | Orígenes CORS permitidos. Los clientes MCP no necesitan CORS; no pongas `*`. |

Con una `NETO_PUBLIC_BASE_URL` https, el servidor **no arranca** si falta alguna
de las obligatorias: las claves de desarrollo están en este repo, que es público.

Probarlo a mano con **tu** token, arrancando con `NETO_ALLOW_POCKETBASE_BEARER=true` (no lo pegues en ningún chat ni lo subas a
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

## Entrar con el correo y la contraseña de Neto

La página de `/authorize` pide el correo y la contraseña de Neto, los mismos de
la app, y después el permiso. No depende de Google ni de ningún paso de admin.

- La contraseña pasa una sola vez a PocketBase (`auth-with-password`). No se
  guarda ni se registra, y al Muse no le llega. Lo que se guarda, cifrado, es la
  sesión de Neto, igual que con Google.
- El límite de intentos es el de PocketBase: 10 cada 5 minutos por IP. Por eso se
  le reenvía la de la persona en `X-Forwarded-For`; si no, todas compartirían el
  del contenedor. Necesita que PocketBase confíe en esa cabecera, como en
  producción (`trustedProxy`, la IP de la derecha).
- El fallo es el mismo exista o no la cuenta.
- Quien no tenga cuenta la crea antes en neto.javistudio.dev, donde también se
  recupera la contraseña. Si la cambia, hay que volver a conectar su Muse.
- PocketBase puede mandar a la persona un correo de «nuevo acceso» al conectar.

## OAuth con Google (opcional)

El botón de Google solo sale en `/authorize` si PocketBase tiene el proveedor
activado.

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
   libros, sin cuenta ni libros duplicados. **Ojo:** si esa cuenta tenía el
   correo sin verificar, PocketBase le anula la contraseña al enlazar, para
   que nadie se quede dentro habiéndola creado con un correo ajeno. Desde ahí
   entra con Google o pide una contraseña nueva. El 2026-12-23 las 5 cuentas
   existentes estaban verificadas, así que no les afecta.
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
7. La sesión de Neto guardada se renueva con el uso, así que la conexión no
   caduca a los 90 días mientras se use. Si Neto la rechaza (contraseña
   cambiada, cuenta borrada), la conexión se corta y el cliente recibe un 401
   para que vuelva a pedir entrada.

### Pasos en Google Cloud y PocketBase (Javi)

El proyecto de Google Cloud ya existe: es el que usa DM Command para entrar con
Google. Neto lleva su propio cliente dentro de ese proyecto.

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

### Cómo conecta su Muse cada persona

0. Si no tiene cuenta de Neto, la crea antes en neto.javistudio.dev y entra una
   vez, para que se le cree el primer libro.
1. Le pide a su Muse que cree un conector personalizado para el servidor MCP
   `https://mcp-neto.javistudio.dev/mcp`. No hay formulario: se hace hablando
   con Muse ([ayuda de Meta](https://www.meta.com/es-es/help/superintelligence/1687253048996149/)).
2. Su Muse la manda a Neto; entra con su correo y su contraseña de Neto y pulsa
   «Permitir».
3. Ya puede pasarle un ticket a su Muse y los gastos caen en su libro.
   Tú no haces nada por ella y su Muse nunca ve tu cuenta ni tú la suya.

## Desplegarlo en mcp-neto.javistudio.dev

El DNS ya apunta al VPS. Traefik pide el certificado al arrancar el contenedor.

En `/opt/neto-mcp` solo van `docker-compose.yml` y `.env`; el código no.

1. Construir la imagen desde un commit de `main`, etiquetada con él. Desde el
   clon local, con el contexto por la entrada estándar:

   ```bash
   SHA=$(git rev-parse --short origin/main)
   git archive origin/main:mcp | ssh hetzner-vps "docker build -t neto-mcp:$SHA -"
   ```

2. Solo la primera vez, copiar el compose y crear `/opt/neto-mcp/.env` con
   permisos 600: `IMAGE_TAG` y dos claves distintas de `openssl rand -base64 32`
   en `NETO_OAUTH_ENCRYPTION_KEY` y `NETO_OAUTH_SIGNING_KEY`.
3. Poner el commit nuevo en `IMAGE_TAG` y `docker compose up -d`. Para volver
   atrás, el commit anterior.
4. Comprobar `https://mcp-neto.javistudio.dev/healthz` y el descubrimiento OAuth
   (`/.well-known/oauth-protected-resource`).

Si se pierde el volumen o cambian las claves no se pierde ningún dato de Neto:
solo hay que volver a conectar cada Muse.

## Qué falta

1. Conectar un Muse y pasarle un ticket real. Meta no documenta cómo inician
   sesión sus conectores propios; si no abriera esta página, el plan B es una
   clave personal por usuario.
2. Repetirlo con las demás personas.
3. Google, sin prisa: poner en PocketBase el ID y el secreto del cliente «Neto -
   PocketBase y MCP», ya creado en Google Cloud. El proyecto está en modo Prueba,
   pero Neto solo pide correo y perfil, y
   [Google exceptúa ese caso](https://support.google.com/cloud/answer/15549945).
   Sin confirmar con una cuenta real.

## Límites conocidos

- Sin herramientas de editar/borrar movimientos, recurrentes ni topes de
  categoría: solo lo pedido (listar libros, apuntar, listar, resumen, botes).
- `tools/list` responde con cualquier Bearer presente; la validez del token
  se comprueba al llamar a una herramienta (ningún dato sale sin token
  válido de Neto).
- Los importes son euros, como en Neto. Otra moneda necesitaría campo nuevo
  en el esquema, no solo en el MCP.
