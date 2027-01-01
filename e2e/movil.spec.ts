import type { Locator } from "@playwright/test";
import { libroCorriente } from "./datos";
import { expect, test } from "./neto";

const ANCHO = 360;

/** Está entero dentro de la pantalla y es lo bastante grande para un dedo. */
async function seToca(boton: Locator, lado = 40) {
  await boton.scrollIntoViewIfNeeded();
  const caja = (await boton.boundingBox())!;
  expect(caja.x).toBeGreaterThanOrEqual(0);
  expect(caja.x + caja.width).toBeLessThanOrEqual(ANCHO);
  expect(Math.min(caja.width, caja.height)).toBeGreaterThanOrEqual(lado);
}

test("un libro corriente cabe en 360 px", async ({ neto, page }) => {
  libroCorriente(neto.servidor);
  await neto.abrir();
  await expect(neto.fila("Nómina")).toBeVisible();
  await neto.cabe();

  // El mes con el nombre más largo y el formulario de corregir, abierto.
  await page.getByRole("button", { name: "Editar Alquiler" }).click();
  await neto.cabe();
  await page.getByRole("button", { name: "Dejarlo" }).click();

  for (const ancho of [320, 390, 430, 768, 1280]) {
    await page.setViewportSize({ width: ancho, height: 800 });
    await neto.cabe();
  }
});

test("el menú, la papelera y la pestaña Ahorro se ven y se tocan", async ({ neto, page }) => {
  libroCorriente(neto.servidor);
  await neto.abrir();

  const cuenta = page.getByRole("button", { name: /^Cuenta de/ });
  await seToca(cuenta);
  await cuenta.tap();
  await seToca(page.getByRole("menuitem", { name: "Salir" }), 24);
  await page.keyboard.press("Escape");

  const ahorro = page.getByRole("tab", { name: "Ahorro" });
  await seToca(ahorro);
  await ahorro.tap();
  await expect(neto.formulario.getByLabel("Bote")).toBeVisible();

  const papeleras = page.getByRole("button", { name: /^Eliminar/ });
  await expect(papeleras).toHaveCount(7);
  for (const papelera of await papeleras.all()) await seToca(papelera, 44);

  await neto.fila("Mercadona").getByRole("button", { name: /^Eliminar/ }).tap();
  await expect(neto.fila("Mercadona")).toHaveCount(0);
  await page.getByRole("button", { name: "Deshacer" }).tap();
  await expect(neto.fila("Mercadona")).toHaveCount(1);
});

test("en la lista se lee el nombre y el importe enteros", async ({ neto }) => {
  libroCorriente(neto.servidor);
  await neto.abrir();
  for (const nombre of ["Nómina", "Alquiler", "Seguro del coche", "Viaje a Lisboa"]) {
    const texto = neto.fila(nombre).locator("strong");
    await expect(texto).toBeVisible();
    expect(await texto.evaluate((el) => el.scrollWidth <= el.clientWidth), nombre).toBe(true);
  }
  await expect(neto.fila("Alquiler")).toContainText("−1250,50");
});

test("un gasto que se repite se puede parar también aquí", async ({ neto, page }) => {
  libroCorriente(neto.servidor);
  await neto.abrir();
  await page.getByRole("button", { name: "Editar Netflix" }).tap();
  page.once("dialog", (aviso) => aviso.accept());
  await page.getByRole("button", { name: "Dejar de repetir cada mes" }).tap();
  const netflix = () => neto.servidor.recurrings.find((regla) => regla.name === "Netflix");
  await expect.poll(() => netflix()?.active).toBe(false);
});
