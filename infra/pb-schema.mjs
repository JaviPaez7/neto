/**
 * Esquema de PocketBase para Money.
 *
 * Idempotente: crea las colecciones si no existen y actualiza campos y reglas
 * si ya estaban. Se ejecuta a mano contra la instancia, nunca desde CI:
 *
 *   PB_URL=https://api-neto.javistudio.dev \
 *   PB_ADMIN_EMAIL=... PB_ADMIN_PASSWORD=... \
 *   node infra/pb-schema.mjs
 *
 * Modelo: todo cuelga de un "libro" (books). Un libro puede tener un miembro
 * (cuenta individual) o varios (cuentas compartidas). Las reglas de acceso
 * siempre comprueban que quien pide es miembro del libro.
 */

const PB_URL = (process.env.PB_URL || "https://api-neto.javistudio.dev").replace(/\/$/, "");
const EMAIL = process.env.PB_ADMIN_EMAIL;
const PASSWORD = process.env.PB_ADMIN_PASSWORD;

if (!EMAIL || !PASSWORD) {
  console.error("Faltan PB_ADMIN_EMAIL / PB_ADMIN_PASSWORD");
  process.exit(1);
}

let token = "";

async function api(path, init = {}) {
  const res = await fetch(`${PB_URL}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: token } : {}),
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new Error(`${init.method || "GET"} ${path} → ${res.status}\n${JSON.stringify(body, null, 2)}`);
  }
  return body;
}

const idField = {
  name: "id",
  type: "text",
  system: true,
  required: true,
  primaryKey: true,
  min: 15,
  max: 15,
  pattern: "^[a-z0-9]+$",
  autogeneratePattern: "[a-z0-9]{15}",
};

const stamps = [
  { name: "created", type: "autodate", onCreate: true, onUpdate: false },
  { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
];

const rel = (name, collectionId, opts = {}) => ({
  name,
  type: "relation",
  collectionId,
  cascadeDelete: opts.cascadeDelete ?? false,
  maxSelect: opts.multiple ? (opts.maxSelect ?? 20) : 1,
  minSelect: opts.multiple && opts.required ? 1 : 0,
  required: opts.required ?? false,
});

const KINDS = ["income", "expense", "saving"];

// Sin letras ni números que se confundan al dictarlos por teléfono (O/0, I/1).
const ALFABETO = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function nuevoCodigo() {
  return Array.from({ length: 6 }, () => ALFABETO[Math.floor(Math.random() * ALFABETO.length)]).join("");
}
const SECTIONS = ["fijo", "suscripcion", "variable", "ahorro"];

async function upsert(def) {
  const existing = await api(`/api/collections`).then((r) =>
    r.items.find((c) => c.name === def.name),
  );
  if (!existing) {
    const created = await api(`/api/collections`, {
      method: "POST",
      body: JSON.stringify(def),
    });
    console.log(`+ creada  ${def.name}`);
    return created;
  }
  // Conservamos los ids de los campos que ya existen: si se mandan sin id,
  // PocketBase los trata como campos nuevos y borra los datos de la columna.
  const fields = def.fields.map((field) => {
    const prev = existing.fields.find((f) => f.name === field.name);
    return prev ? { ...field, id: prev.id } : field;
  });
  const updated = await api(`/api/collections/${existing.id}`, {
    method: "PATCH",
    body: JSON.stringify({ ...def, fields }),
  });
  console.log(`~ actualizada ${def.name}`);
  return updated;
}

const auth = await api(`/api/collections/_superusers/auth-with-password`, {
  method: "POST",
  body: JSON.stringify({ identity: EMAIL, password: PASSWORD }),
});
token = auth.token;

const collections = await api(`/api/collections`);
const usersId = collections.items.find((c) => c.name === "users")?.id;
if (!usersId) throw new Error("No existe la colección de usuarios");

// Registro abierto: cualquiera puede crearse una cuenta desde la propia app.
// Solo se ve a uno mismo y a quien comparta algún libro contigo: hace falta
// para poner nombre a quién apuntó cada gasto, y nada más. Nadie puede
// enumerar quién usa la app ni ver correos ajenos.
const soloGenteDeMisLibros =
  "id = @request.auth.id || books_via_members.members.id ?= @request.auth.id";

/**
 * Cuánto dura la sesión guardada en el móvil: 90 días.
 *
 * Venía de fábrica en 5 días y eso echaba fuera a quien no abría la app una
 * semana, que es justo cómo se usa esto: en momentos sueltos. Pasó de verdad
 * (30/08/2026) y no se vio venir, porque al caducar la app no llevaba a la
 * pantalla de entrada, se quedaba dentro sin sesión enseñando errores.
 *
 * El listón es una app de banco en la pantalla de inicio: no te echa cada
 * semana. Lo que concede la sesión es ver y apuntar en libros propios; no
 * mueve dinero ni guarda medios de pago, así que 90 días es proporcionado.
 * Quien quiera cortarla del todo tiene el botón de salir, y cambiar la
 * contraseña invalida las que haya sueltas.
 */
const DURACION_SESION = 90 * 24 * 60 * 60;

/**
 * El correo de "no me acuerdo de la contraseña".
 *
 * El enlace apunta a la app y no a `{APP_URL}`, que es el dominio de la API:
 * el de fábrica llevaba al panel de PocketBase, que es otra cosa con otra
 * cara. El token va en el hash porque así el nginx que sirve el sitio no
 * necesita saberse ninguna ruta y el token no queda en su registro.
 */
const APP = "https://neto.javistudio.dev";
const correoDeRecuperacion = {
  subject: "Cambiar tu contraseña de Neto",
  body: [
    "<p>Hola,</p>",
    "<p>Has pedido cambiar la contraseña de Neto. El enlace vale durante media hora.</p>",
    `<p><a class="btn" href="${APP}/#/recuperar/{TOKEN}" target="_blank" rel="noopener">Poner una contraseña nueva</a></p>`,
    "<p><i>Si no has sido tú, no tienes que hacer nada: mientras no se abra el enlace, no cambia nada.</i></p>",
    "<p>Neto</p>",
  ].join("\n"),
};

const isMember = "book.members.id ?= @request.auth.id";

// Un libro se comparte pasando su código. Quien lo tiene puede leer ese libro
// concreto (y solo ese: hay que traerlo con ?code=... y la regla lo comprueba)
// y meterse dentro. No hay forma de listar libros ajenos ni de ir probando.
const conCodigo = '@request.auth.id != "" && code = @request.query.code';

const definicionBooks = (indexes) => ({
  name: "books",
  type: "base",
  fields: [
    idField,
    { name: "name", type: "text", required: true, max: 60 },
    { name: "code", type: "text", required: true, min: 6, max: 10, pattern: "^[A-Z0-9]+$" },
    rel("owner", usersId, { required: true }),
    rel("members", usersId, { required: true, multiple: true }),
    ...stamps,
  ],
  indexes,
  listRule: `members.id ?= @request.auth.id || (${conCodigo})`,
  viewRule: `members.id ?= @request.auth.id || (${conCodigo})`,
  createRule: '@request.auth.id != "" && @request.body.owner = @request.auth.id',
  // El dueño manda. Por la puerta del código la lista de miembros solo puede
  // CRECER, así que una invitación sirve para entrar y para nada más: no se
  // puede echar al dueño, ni quedarse el libro, ni siquiera renombrarlo.
  // (Comprobado a mano: `?=` sobre el cuerpo no filtra nada en arrays, y
  // `:each ?=` por su cuenta tampoco impide quitar a los demás.)
  updateRule: `owner.id = @request.auth.id || (${conCodigo} && @request.body.members:length > members:length && @request.body.members:each ?= @request.auth.id)`,
  deleteRule: "owner.id = @request.auth.id",
});

// En dos pasos a propósito: el índice único de códigos no puede crearse
// mientras haya libros anteriores sin código, que chocarían todos entre sí.
let books = await upsert(definicionBooks([]));

const sinCodigo = await api(`/api/collections/books/records?perPage=500`);
for (const libro of sinCodigo.items.filter((l) => !l.code)) {
  await api(`/api/collections/books/records/${libro.id}`, {
    method: "PATCH",
    body: JSON.stringify({ code: nuevoCodigo() }),
  });
  console.log(`  código puesto a «${libro.name}»`);
}

books = await upsert(definicionBooks(["CREATE UNIQUE INDEX `idx_books_code` ON `books` (`code`)"]));

// Las reglas de users van después de crear books: `books_via_members` es una
// relación inversa y PocketBase rechaza la regla si books todavía no existe.
// Con una base vacía (instancia nueva o de pruebas) el orden importa.
await api(`/api/collections/${usersId}`, {
  method: "PATCH",
  body: JSON.stringify({
    createRule: "",
    listRule: soloGenteDeMisLibros,
    viewRule: soloGenteDeMisLibros,
    updateRule: "id = @request.auth.id",
    deleteRule: "id = @request.auth.id",
    authToken: { duration: DURACION_SESION },
    resetPasswordTemplate: correoDeRecuperacion,
  }),
});
console.log("~ actualizada users (registro abierto, sesión de 90 días)");

const pots = await upsert({
  name: "pots",
  type: "base",
  fields: [
    idField,
    rel("book", books.id, { required: true, cascadeDelete: true }),
    { name: "name", type: "text", required: true, max: 60 },
    { name: "target", type: "number", min: 0 },
    ...stamps,
  ],
  indexes: ["CREATE INDEX `idx_pots_book` ON `pots` (`book`)"],
  listRule: isMember,
  viewRule: isMember,
  createRule: isMember,
  updateRule: isMember,
  deleteRule: isMember,
});

const recurrings = await upsert({
  name: "recurrings",
  type: "base",
  fields: [
    idField,
    rel("book", books.id, { required: true, cascadeDelete: true }),
    { name: "kind", type: "select", required: true, maxSelect: 1, values: KINDS },
    { name: "section", type: "select", required: true, maxSelect: 1, values: SECTIONS },
    { name: "name", type: "text", required: true, max: 80 },
    { name: "amount", type: "number", required: true, min: 0 },
    { name: "day", type: "number", required: true, min: 1, max: 31, onlyInt: true },
    { name: "startMonth", type: "text", required: true, max: 7 },
    { name: "active", type: "bool" },
    { name: "skippedMonths", type: "json", maxSize: 20000 },
    rel("pot", pots.id, { cascadeDelete: false }),
    rel("createdBy", usersId),
    ...stamps,
  ],
  indexes: ["CREATE INDEX `idx_recurrings_book` ON `recurrings` (`book`)"],
  listRule: isMember,
  viewRule: isMember,
  createRule: isMember,
  updateRule: isMember,
  deleteRule: isMember,
});

// Topes por categoría. `from` es el mes desde el que vale, así que cambiar el
// tope no reescribe la historia: agosto se queda con lo que había en agosto.
await upsert({
  name: "budgets",
  type: "base",
  fields: [
    idField,
    rel("book", books.id, { required: true, cascadeDelete: true }),
    { name: "category", type: "text", required: true, max: 40 },
    { name: "amount", type: "number", required: true, min: 0 },
    { name: "from", type: "text", required: true, min: 7, max: 7, pattern: "^\\d{4}-\\d{2}$" },
    ...stamps,
  ],
  indexes: [
    "CREATE UNIQUE INDEX `idx_budgets_unico` ON `budgets` (`book`, `category`, `from`)",
  ],
  listRule: isMember,
  viewRule: isMember,
  createRule: isMember,
  updateRule: isMember,
  deleteRule: isMember,
});

await upsert({
  name: "txs",
  type: "base",
  fields: [
    idField,
    rel("book", books.id, { required: true, cascadeDelete: true }),
    { name: "kind", type: "select", required: true, maxSelect: 1, values: KINDS },
    { name: "amount", type: "number", required: true, min: 0 },
    { name: "section", type: "select", required: true, maxSelect: 1, values: SECTIONS },
    { name: "category", type: "text", max: 80 },
    { name: "note", type: "text", max: 120 },
    // "YYYY-MM-DD" como texto: el mes se filtra por prefijo y no hay líos de
    // zona horaria como con el tipo date de PocketBase.
    { name: "date", type: "text", required: true, min: 10, max: 10, pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    // Mes al que pertenece el movimiento ("YYYY-MM"): filtra el mes sin LIKE y
    // sostiene el índice único de abajo.
    { name: "monthKey", type: "text", required: true, min: 7, max: 7, pattern: "^\\d{4}-\\d{2}$" },
    // Solo para el ahorro: marca una retirada del bote. Los importes siguen
    // siendo siempre positivos; esto les da el signo, como hace `kind` con el
    // resto.
    { name: "out", type: "bool" },
    rel("recurring", recurrings.id, { cascadeDelete: false }),
    rel("pot", pots.id, { cascadeDelete: false }),
    rel("createdBy", usersId),
    ...stamps,
  ],
  indexes: [
    "CREATE INDEX `idx_txs_book_month` ON `txs` (`book`, `monthKey`)",
    // Una regla recurrente solo puede materializarse una vez por mes. Sin esto,
    // si Pablo y yo abrimos el mismo mes a la vez, cada dispositivo crearía su
    // copia del recibo de la luz.
    "CREATE UNIQUE INDEX `idx_txs_recurring_month` ON `txs` (`recurring`, `monthKey`) WHERE `recurring` != ''",
  ],
  listRule: isMember,
  viewRule: isMember,
  createRule: isMember,
  updateRule: isMember,
  deleteRule: isMember,
});

console.log("\nEsquema al día.");
