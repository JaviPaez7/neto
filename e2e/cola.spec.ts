import { HOY, LIBRO, YO, expect, test, type Neto } from "./neto";

const panel = (neto: Neto) => neto.page.getByRole("alert");

test("apuntar mientras se envía otro: llegan los dos", async ({ neto, page }) => {
  await neto.abrir();
  const primero = neto.retener("POST txs");
  await neto.apuntar("Café", "1,50");
  await primero.enCamino;
  await neto.apuntar("Pan", "1,20");
  primero.soltar();

  await neto.esperarGuardados("Café 1.5", "Pan 1.2");
  await page.reload();
  await expect(neto.fila("Café")).toHaveCount(1);
  await expect(neto.fila("Pan")).toHaveCount(1);
});

test("un apunte rechazado se aparta y no bloquea al siguiente", async ({ neto, page }) => {
  neto.servidor.pon("pots", { id: "boteviaje000001", book: LIBRO, name: "Viaje", target: 800 });
  neto.servidor.pon("pots", { id: "botepiso0000001", book: LIBRO, name: "Piso", target: 0 });
  await neto.abrir();

  // La otra persona borra el bote mientras aquí se está apuntando algo en él.
  neto.servidor.pots.shift();
  await neto.ahorrar("50", "Viaje");
  await page.getByRole("tab", { name: "Gasto" }).click();
  await neto.apuntar("Pan", "1,20");
  await neto.esperarGuardados("Pan 1.2");

  await expect(panel(neto)).toContainText("1 apunte sin guardar");
  await expect(panel(neto)).toContainText("Ese bote ya no existe");
  await expect(neto.fila("Ahorro")).toHaveCount(0);

  // Sigue ahí al volver a abrir, y se puede corregir.
  await page.reload();
  await panel(neto).getByRole("button", { name: "Corregir" }).click();
  await panel(neto).getByLabel("Bote").selectOption({ label: "Piso" });
  await panel(neto).getByRole("button", { name: "Guardar" }).click();
  await neto.esperarGuardados("Ahorro 50", "Pan 1.2");
  expect(neto.servidor.txs.find((tx) => tx.note === "Ahorro")?.pot).toBe("botepiso0000001");
  await expect(panel(neto)).toHaveCount(0);
});

test("un apunte apartado se puede reintentar o borrar", async ({ neto, page }) => {
  const libro = neto.servidor.books[0];
  await neto.abrir();
  libro.members = [];
  await neto.apuntar("Café", "1,50");
  await neto.apuntar("Pan", "1,20");
  await expect(panel(neto)).toContainText("2 apuntes sin guardar");
  await expect(panel(neto)).toContainText("No tienes acceso a ese libro");

  libro.members = [YO];
  const enPanel = (que: string) => panel(neto).getByRole("listitem").filter({ hasText: que });
  await enPanel("Café").getByRole("button", { name: "Reintentar" }).click();
  await neto.esperarGuardados("Café 1.5");

  page.once("dialog", (aviso) => aviso.accept());
  await enPanel("Pan").getByRole("button", { name: "Borrar" }).click();
  await expect(panel(neto)).toHaveCount(0);
  await page.reload();
  await expect(neto.fila("Café")).toHaveCount(1);
  await expect(neto.fila("Pan")).toHaveCount(0);
  expect(neto.guardados()).toEqual(["Café 1.5"]);
});

test("si el servidor lo guardó y la respuesta se perdió, no se repite", async ({ neto, page }) => {
  await neto.abrir();
  neto.perderRespuesta("POST txs");
  await neto.apuntar("Gasolina", "48");
  await neto.esperarGuardados("Gasolina 48");

  await page.reload();
  await expect(neto.fila("Gasolina")).toHaveCount(1);
  await expect(neto.fila("Gasolina")).not.toContainText("Sin enviar");
  // Y tampoco con el siguiente apunte, que vuelve a mover la cola.
  await neto.apuntar("Pan", "1,20");
  await neto.esperarGuardados("Gasolina 48", "Pan 1.2");
});

test("un toque doble en Guardar apunta una sola vez", async ({ neto }) => {
  await neto.abrir();
  await neto.formulario.getByLabel("Qué es").fill("Alquiler");
  await neto.formulario.getByLabel("Importe").fill("620");
  await neto.formulario.getByRole("button", { name: "Guardar" }).dblclick();
  await neto.esperarGuardados("Alquiler 620");
  expect(neto.servidor.recurrings).toHaveLength(1);
});

test("sin conexión se apunta, se ve y sale solo al volver", async ({ neto, page }) => {
  await neto.abrir();
  await neto.sinConexion();
  await neto.apuntar("Café", "1,50");
  await expect(page.locator(".snack")).toContainText("Guardado en el móvil");
  await expect(neto.fila("Café")).toContainText("Sin enviar");
  await expect(page.locator(".ledger-hero")).toContainText("-1,50");
  expect(neto.guardados()).toEqual([]);

  await neto.conConexion();
  await neto.esperarGuardados("Café 1.5");
  await expect(neto.fila("Café")).not.toContainText("Sin enviar");
});

test("con mala cobertura no se pierde al cerrar, y se insiste solo", async ({ neto, page }) => {
  await neto.abrir();
  neto.malaCobertura();
  await neto.apuntar("Café", "1,50");
  await page.reload();
  await expect(neto.fila("Café")).toContainText("Sin enviar");

  // El navegador no avisa de que vuelve la cobertura: hay que probar cada tanto.
  neto.buenaCobertura();
  await neto.esperarReintento("Café 1.5");
  // Y con ella vuelve lo que no había llegado al abrir.
  await expect(page.getByText("Sin conexión con el servidor.")).toHaveCount(0);
  await expect(page.getByLabel("Libro de cuentas")).toContainText("Mis cuentas");
});

test("un fijo apuntado sin conexión se repite el mes siguiente", async ({ neto, page }) => {
  await neto.abrir();
  await neto.sinConexion();
  await neto.apuntar("Alquiler", "620", { repetir: true });
  await neto.conConexion();
  await neto.esperarGuardados("Alquiler 620");
  expect(neto.servidor.recurrings).toMatchObject([
    { name: "Alquiler", amount: 620, day: 15, startMonth: "2027-01", active: true },
  ]);

  await page.clock.setSystemTime(new Date("2027-02-03T12:00:00"));
  await page.reload();
  await expect(page.getByRole("heading", { name: "Movimientos de Febrero de 2027" })).toBeVisible();
  await expect(neto.fila("Alquiler")).toContainText("620,00");
  await expect.poll(() => neto.servidor.txs.map((tx) => tx.date)).toEqual([HOY, "2027-02-15"]);
});

test("corregir y borrar sin conexión también llega", async ({ neto, page }) => {
  for (const [note, amount] of [["Cena", 125], ["Cine", 9]] as const) {
    neto.servidor.pon("txs", {
      book: LIBRO, kind: "expense", section: "variable", category: "Ocio", note, amount,
      date: HOY, monthKey: "2027-01", createdBy: YO,
    });
  }
  await neto.abrir();
  await neto.sinConexion();

  await page.getByRole("button", { name: "Editar Cena" }).click();
  const formulario = page.locator(".edit-tx");
  await formulario.getByLabel("Importe").fill("12,50");
  await formulario.getByRole("button", { name: "Guardar" }).click();
  await expect(neto.fila("Cena")).toContainText("12,50");

  await neto.fila("Cine").getByRole("button", { name: /^Eliminar/ }).click();
  await page.getByRole("button", { name: "Cerrar aviso" }).click();
  await expect(neto.fila("Cine")).toHaveCount(0);

  // Mientras tanto, la otra persona ya había borrado el cine.
  neto.servidor.txs = neto.servidor.txs.filter((tx) => tx.note !== "Cine");
  await neto.conConexion();
  await neto.esperarGuardados("Cena 12.5");
  await expect(panel(neto)).toHaveCount(0);
});

test("lo recién apuntado no desaparece si llega tarde una copia vieja del libro", async ({ neto, page }) => {
  await neto.abrir();
  // Al volver a abrir se pide el libro, y esa lectura, de antes de apuntar, llega después.
  const lectura = neto.retener("GET txs", "vuelta");
  await page.reload();
  await lectura.enCamino;
  await neto.apuntar("Café", "1,50");
  await neto.esperarGuardados("Café 1.5");
  lectura.soltar();
  await page.waitForTimeout(500);
  await expect(neto.fila("Café")).toHaveCount(1);
  await expect(neto.fila("Café")).not.toContainText("Sin enviar");
});
