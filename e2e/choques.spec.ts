import { apunte } from "./datos";
import { HOY, LIBRO, YO, expect, test } from "./neto";

/** Cosas que pasan a la vez, o una antes de que acabe la otra. */

test("con dos pestañas, borrar en una lo que la otra está enviando lo borra de verdad", async ({ neto, page }) => {
  await neto.abrir();
  const alta = neto.retener("POST txs");
  await neto.apuntar("Café", "1,50");
  await alta.enCamino;

  const otra = await page.context().newPage();
  await otra.goto("/");
  await otra.getByRole("button", { name: "Eliminar Café" }).click();
  await otra.getByRole("button", { name: "Cerrar aviso" }).click();
  await otra.waitForTimeout(500); // lo que tardaría el borrado en adelantarse
  alta.soltar();

  const enCola = () =>
    page.evaluate(() => Object.keys(localStorage).filter((clave) => clave.startsWith("moneymanager.cola.")));
  await expect.poll(enCola).toEqual([]);
  expect(neto.guardados()).toEqual([]);
});

test("un apunte rechazado no se lleva por delante un «Deshacer»", async ({ neto, page }) => {
  neto.servidor.pon("txs", apunte({ note: "Cine", amount: 9, date: HOY }));
  neto.servidor.pon("pots", { book: LIBRO, name: "Viaje", target: 0 });
  await neto.abrir();
  neto.servidor.pots = [];
  const ahorro = neto.retener("POST txs");
  await neto.ahorrar("50", "Viaje");
  await ahorro.enCamino;

  await neto.fila("Cine").getByRole("button", { name: /^Eliminar/ }).click();
  ahorro.soltar();
  await expect(page.getByRole("alert")).toContainText("1 apunte sin guardar");
  await page.getByRole("button", { name: "Deshacer" }).click();
  await expect(neto.fila("Cine")).toHaveCount(1);
  expect(neto.guardados()).toEqual(["Cine 9"]);
});

test("«los meses siguientes» vale también para el mes que se abre enseguida", async ({ neto, page }) => {
  const regla = neto.servidor.pon("recurrings", {
    book: LIBRO, kind: "expense", section: "fijo", name: "Alquiler", amount: 620, day: 1,
    startMonth: "2027-01", active: true, skippedMonths: [], pot: "", createdBy: YO,
  });
  neto.servidor.pon("txs", apunte({ section: "fijo", note: "Alquiler", amount: 620, date: "2027-01-01", recurring: regla.id }));
  await neto.abrir();

  const cambio = neto.retener("PATCH txs");
  await page.getByRole("button", { name: "Editar Alquiler" }).click();
  const formulario = page.locator(".edit-tx");
  await formulario.getByLabel("Importe").fill("650");
  await formulario.getByLabel("Cambiar también los meses siguientes").check();
  await formulario.getByRole("button", { name: "Guardar" }).click();
  await cambio.enCamino;
  await page.getByRole("button", { name: "Mes siguiente" }).click();
  await page.waitForTimeout(300); // lo que tardaría en salir con el importe viejo
  cambio.soltar();

  await expect(neto.fila("Alquiler")).toContainText("650,00");
  await neto.esperarGuardados("Alquiler 650", "Alquiler 650");
});

test("una cuenta nueva estrena un libro, no dos", async ({ neto, page }) => {
  neto.servidor.books = [];
  const lista = neto.retener("GET books", "vuelta");
  await page.goto("/");
  await lista.enCamino;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(200);
  lista.soltar();

  await neto.apuntar("Café", "1,50");
  await neto.esperarGuardados("Café 1.5");
  expect(neto.servidor.books).toHaveLength(1);
});
