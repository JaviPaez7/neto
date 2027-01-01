import { apunte } from "./datos";
import { LIBRO, YO, expect, test, type Neto } from "./neto";

/** Un apunte en la cola tal como lo dejaba la versión anterior. */
const encolado = (n: number, note: string, amount: number, date: string, otros: object = {}) => ({
  type: "createTx",
  bookId: LIBRO,
  payload: { kind: "expense", amount, section: "variable", category: "Comida", note, date, ...otros },
  tempId: `opt_5d0c9b52-3c1f-4f5e-8a53-0e6f2a7b1c${10 + n}`,
  id: `8b2f6a10-7d3e-4c1b-9f42-6c5d4e3f2a${10 + n}`,
  createdAt: Date.parse(`${date}T18:00:00Z`),
});

/** Un móvil con la cola atascada desde octubre. */
async function movilAtascado(neto: Neto) {
  const regla = neto.servidor.pon("recurrings", {
    book: LIBRO, kind: "expense", section: "fijo", name: "Alquiler", amount: 620, day: 1,
    startMonth: "2026-11", active: true, skippedMonths: [], pot: "", createdBy: YO,
  });
  for (const mes of ["2026-11", "2026-12", "2027-01"]) {
    neto.servidor.pon("txs", apunte({ section: "fijo", note: "Alquiler", amount: 620, date: `${mes}-01`, recurring: regla.id }));
  }
  await neto.enElMovil({
    "moneymanager.outbox": [
      // La que bloqueaba a todas: borrar algo que la otra persona ya había borrado.
      { id: "8b2f6a10-7d3e-4c1b-9f42-6c5d4e3f2a10", type: "deleteTx", txId: "yaborrado000001", createdAt: 1 },
      encolado(1, "Mercadona", 45.2, "2026-10-12"),
      // Un bote creado sin conexión, que nunca llegó a existir.
      encolado(2, "Para el viaje", 100, "2026-10-20", {
        kind: "saving", section: "ahorro", potId: "c56a4180-65aa-42ec-a945-5fd21dec0538",
      }),
      // Un fijo que la app puso por su cuenta al abrir noviembre.
      encolado(3, "Alquiler", 620, "2026-11-01", { section: "fijo", recurringId: regla.id }),
      encolado(4, "Farmacia", 12.75, "2026-12-03"),
    ],
    "moneymanager.libro": LIBRO,
  });
}

const alquileres = ["Alquiler 620", "Alquiler 620", "Alquiler 620"];

test("recupera lo atascado con la versión anterior, sin repetir nada", async ({ neto, page }) => {
  await movilAtascado(neto);
  await neto.abrir();
  await neto.esperarGuardados(...alquileres, "Mercadona 45.2", "Farmacia 12.75");

  // Se dice qué ha llegado, que cambia el saldo de meses pasados.
  const aviso = page.getByText("Neto ha guardado 2 apuntes que se habían quedado en este móvil");
  await aviso.click();
  await expect(page.locator(".recovered")).toContainText("Mercadona");
  await neto.cabe();
  await page.getByRole("button", { name: "Entendido" }).click();
  await expect(aviso).toHaveCount(0);

  // Lo que el servidor no puede aceptar queda a la vista, con sus datos.
  const panel = page.getByRole("alert");
  await expect(panel).toContainText("Para el viaje");
  await expect(panel).toContainText("100,00");
  await expect(panel).toContainText("Ese bote ya no existe");

  await page.reload();
  await expect(panel).toContainText("Para el viaje");
  await expect(aviso).toHaveCount(0);
  expect(neto.guardados()).toHaveLength(5);
});

test("no borra del móvil nada que el servidor no haya confirmado", async ({ neto, page }) => {
  await movilAtascado(neto);
  neto.malaCobertura();
  // Todo lo guardado en el navegador menos las copias de los libros.
  const enElMovil = () =>
    page.evaluate(() =>
      Object.keys(localStorage)
        .filter((clave) => !clave.startsWith("moneymanager.book."))
        .map((clave) => localStorage.getItem(clave))
        .join("\n"),
    );

  for (let vez = 0; vez < 3; vez += 1) {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: /^Movimientos/ })).toBeVisible();
    await page.clock.runFor(70_000);
    for (const note of ["Mercadona", "Para el viaje", "Farmacia", "yaborrado000001"]) {
      expect(await enElMovil()).toContain(note);
    }
  }

  neto.buenaCobertura();
  await neto.esperarReintento(...alquileres, "Mercadona 45.2", "Farmacia 12.75");
  await page.getByRole("button", { name: "Entendido" }).click();
  await expect.poll(enElMovil).not.toContain("Mercadona");
  expect(await enElMovil()).toContain("Para el viaje");
});
