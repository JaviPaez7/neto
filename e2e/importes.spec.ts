import { expect, test } from "./neto";

test("«1.250» se guarda como 1.250 €, y los céntimos siguen valiendo", async ({ neto, page }) => {
  await neto.abrir();
  await neto.apuntar("Sofá", "1.250");
  await expect(page.locator(".snack")).toContainText("1250,00");
  await neto.apuntar("Reforma", "1.250,50");
  await neto.apuntar("Café", "1,5");
  await neto.apuntar("Pan", "1.20");
  await neto.esperarGuardados("Sofá 1250", "Reforma 1250.5", "Café 1.5", "Pan 1.2");
});

test("la meta «1.000» de un bote son 1.000 €", async ({ neto, page }) => {
  await neto.abrir();
  // Desde el formulario de apuntar…
  await neto.formulario.getByRole("tab", { name: "Ahorro" }).click();
  await neto.formulario.getByLabel("Bote").selectOption({ label: "Nuevo bote…" });
  await neto.formulario.getByLabel("Nombre").fill("Viaje");
  await neto.formulario.getByLabel("Meta (opcional)").fill("1.000");
  await neto.formulario.getByLabel("Importe").fill("50");
  await neto.formulario.getByRole("button", { name: "Apartar" }).click();
  await expect.poll(() => neto.servidor.pots).toMatchObject([{ name: "Viaje", target: 1000 }]);

  // …y desde el apartado de ahorro.
  const ahorro = page.locator(".pots");
  await ahorro.getByPlaceholder("Nombre").fill("Piso");
  await ahorro.getByLabel("Meta").fill("20.000");
  await ahorro.getByRole("button", { name: "Añadir" }).click();
  await expect.poll(() => neto.servidor.pots.map((bote) => bote.target)).toEqual([1000, 20000]);
});

test("un importe que no se entiende se dice, en vez de guardar otro", async ({ neto, page }) => {
  await neto.abrir();
  await neto.formulario.getByLabel("Qué es").fill("Cena");
  await neto.formulario.getByLabel("Importe").fill("12+5");
  await neto.formulario.getByRole("button", { name: "Guardar" }).click();
  await expect(page.getByText("Pon un importe mayor que cero")).toBeVisible();
  expect(neto.guardados()).toEqual([]);
});
