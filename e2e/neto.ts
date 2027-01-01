import { test as base, expect, type Page, type Route } from "@playwright/test";
import { tokenPara } from "./almacen";
import { Servidor, type Registro, type Respuesta } from "./servidor";

export { expect };

const API = "http://pb.neto.test";
export const YO = "usuariaprueba01";
export const LIBRO = "libroprueba0001";

/** El día en que pasan todas las pruebas. */
export const HOY = "2027-01-15";

/** Una petición, dicha en corto: «POST txs», «DELETE txs»… */
type Peticion = string;
type Trampa = { peticion: Peticion; hacer: (route: Route) => Promise<void> };

/** La app abierta en un móvil, con su servidor inventado y su cobertura. */
export class Neto {
  readonly servidor = new Servidor();
  readonly page: Page;
  /** Lo que ha intentado salir hacia cualquier otro sitio. Tiene que ser nada. */
  readonly ajenas: string[] = [];
  private cobertura = true;
  private trampas: Trampa[] = [];

  constructor(page: Page) {
    this.page = page;
    this.servidor.pon("users", { id: YO, name: "Lucía", email: "lucia@ejemplo.test" });
    this.servidor.pon("books", { id: LIBRO, name: "Mis cuentas", code: "ABC234", owner: YO, members: [YO] });
    this.servidor.sesiones.set(tokenPara(YO), YO);
  }

  async preparar(app: string) {
    await this.page.clock.install({ time: new Date(`${HOY}T12:00:00`) });
    await this.page.context().route("**/*", (route) => this.atender(route, app));
    await this.enElMovil({
      pocketbase_auth: { token: tokenPara(YO), record: this.servidor.users[0] },
    });
  }

  /** Deja cosas guardadas en el navegador, como si vinieran de otro día. */
  async enElMovil(claves: Record<string, unknown>) {
    await this.page.goto("/vacia");
    await this.page.evaluate((datos) => {
      for (const [clave, valor] of Object.entries(datos)) {
        localStorage.setItem(clave, typeof valor === "string" ? valor : JSON.stringify(valor));
      }
    }, claves);
  }

  /** Abre la app y espera a que llegue el libro, no solo a que se vea algo. */
  async abrir() {
    const libro = ["txs", "recurrings", "pots", "budgets"].map((coleccion) =>
      this.page.waitForResponse((r) => r.url().includes(`/${coleccion}/records`)),
    );
    await this.page.goto("/");
    await Promise.all(libro);
    await expect(this.formulario).toBeVisible();
  }

  // ------------------------------------------------------------- pantalla

  get formulario() {
    return this.page.locator(".composer");
  }

  async apuntar(que: string, importe: string, { repetir }: { repetir?: boolean } = {}) {
    await this.formulario.getByLabel("Qué es").fill(que);
    await this.formulario.getByLabel("Importe").fill(importe);
    if (repetir !== undefined) await this.formulario.getByLabel("Repetir cada mes").setChecked(repetir);
    await this.formulario.getByRole("button", { name: "Guardar" }).click();
    await expect(this.page.locator(".snack")).toContainText(que);
  }

  /** Aparta dinero en un bote que ya existe. */
  async ahorrar(importe: string, bote: string) {
    await this.formulario.getByRole("tab", { name: "Ahorro" }).click();
    await this.formulario.getByLabel("Bote").selectOption({ label: bote });
    await this.formulario.getByLabel("Importe").fill(importe);
    await this.formulario.getByRole("button", { name: "Apartar" }).click();
  }

  fila(texto: string | RegExp) {
    return this.page.locator(".tx-list li").filter({ hasText: texto });
  }

  /** Nada se sale por los lados: ni la página, ni nada de lo que lleva dentro. */
  async cabe() {
    const ancho = this.page.viewportSize()!.width;
    const medidas = () =>
      this.page.evaluate((maximo) => {
        const fuera = [...document.querySelectorAll(".shell *")]
          .filter((el) => !el.closest(".sr-only, svg") && el.getClientRects().length > 0)
          .filter((el) => {
            const { left, right } = el.getBoundingClientRect();
            return left < -0.5 || right > maximo + 0.5;
          })
          .map((el) => `${el.tagName.toLowerCase()}.${el.className}`);
        return { pagina: document.documentElement.scrollWidth, fuera };
      }, ancho);
    await expect.poll(medidas).toEqual({ pagina: ancho, fuera: [] });
  }

  // ------------------------------------------------------------- servidor

  /** Los apuntes que tiene el servidor, como «Café 2.5». */
  guardados() {
    return this.servidor.txs.map((tx) => `${tx.note} ${tx.amount}`).sort();
  }

  async esperarGuardados(...apuntes: string[]) {
    await expect.poll(() => this.guardados()).toEqual([...apuntes].sort());
  }

  /** Lo mismo, dejando correr el reloj hasta que la app insista por su cuenta. */
  async esperarReintento(...apuntes: string[]) {
    const pasaUnRato = async () => {
      await this.page.clock.runFor(20_000);
      return this.guardados();
    };
    await expect.poll(pasaUnRato).toEqual([...apuntes].sort());
  }

  // ------------------------------------------------------------ cobertura

  /** El móvil se queda sin conexión y lo sabe: modo avión, un túnel. */
  async sinConexion() {
    this.cobertura = false;
    await this.page.context().setOffline(true);
  }

  async conConexion() {
    this.cobertura = true;
    await this.page.context().setOffline(false);
  }

  /** Hay rayitas, pero no llega nada, y el navegador cree que sí hay red. */
  malaCobertura() {
    this.cobertura = false;
  }

  buenaCobertura() {
    this.cobertura = true;
  }

  /**
   * Deja la próxima petición así a medias hasta que se suelte: a la ida, antes de
   * que llegue al servidor, o a la vuelta, con la respuesta ya decidida.
   */
  retener(peticion: Peticion, tramo: "ida" | "vuelta" = "ida") {
    let soltar = () => {};
    const suelta = new Promise<void>((listo) => (soltar = listo));
    let salio = () => {};
    const enCamino = new Promise<void>((listo) => (salio = listo));
    this.trampas.push({
      peticion,
      hacer: async (route) => {
        const decidida = tramo === "vuelta" ? this.responder(route) : null;
        salio();
        await suelta;
        await this.entregar(route, decidida ?? this.responder(route));
      },
    });
    return { enCamino, soltar };
  }

  /** El servidor atiende la próxima petición así, pero la respuesta no vuelve. */
  perderRespuesta(peticion: Peticion) {
    this.trampas.push({
      peticion,
      hacer: async (route) => {
        this.responder(route);
        await route.abort("connectionreset");
      },
    });
  }

  private async atender(route: Route, app: string) {
    const peticion = route.request();
    const url = new URL(peticion.url());
    if (url.origin === app) {
      if (url.pathname !== "/vacia") return route.continue();
      return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
    }
    if (url.origin !== API) {
      this.ajenas.push(url.href);
      return route.abort();
    }
    if (!this.cobertura) return route.abort("internetdisconnected");

    const nombre = `${peticion.method()} ${url.pathname.split("/")[3]}`;
    const i = this.trampas.findIndex((trampa) => trampa.peticion === nombre);
    if (i < 0) return this.entregar(route, this.responder(route));
    const [trampa] = this.trampas.splice(i, 1);
    return trampa.hacer(route);
  }

  private entregar(route: Route, { status, body }: Respuesta) {
    return route.fulfill({
      status,
      headers: { "access-control-allow-origin": "*" },
      ...(typeof body === "string"
        ? { contentType: "text/event-stream", body }
        : { contentType: "application/json", body: body ? JSON.stringify(body) : "" }),
    });
  }

  private responder(route: Route): Respuesta {
    const peticion = route.request();
    const url = new URL(peticion.url());
    if (url.pathname === "/api/realtime") {
      // Solo el saludo: los avisos en vivo no hacen falta para esto.
      const saludo = 'retry: 600000\nid:prueba\nevent:PB_CONNECT\ndata:{"clientId":"prueba"}\n\n';
      return peticion.method() === "GET" ? { status: 200, body: saludo } : { status: 204, body: null };
    }
    const cuerpo = peticion.postDataJSON() as Registro | null;
    const token = peticion.headers().authorization ?? null;
    return this.servidor.contesta(peticion.method(), url, cuerpo, token);
  }
}

export const test = base.extend<{ neto: Neto }>({
  neto: async ({ page, baseURL }, probar) => {
    const neto = new Neto(page);
    const fallos: string[] = [];
    page.on("pageerror", (error) => fallos.push(error.message));
    await neto.preparar(new URL(baseURL!).origin);
    await probar(neto);
    expect(neto.ajenas, "peticiones fuera del servidor inventado").toEqual([]);
    expect(fallos, "errores en la página").toEqual([]);
  },
});
