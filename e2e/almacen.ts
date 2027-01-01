/** El `localStorage` del navegador, para las pruebas que corren en Node. */
export class Almacen {
  private datos = new Map<string, string>();
  /** Cuántos caracteres caben, para probar qué pasa cuando no queda sitio. */
  sitio = Infinity;

  get length() {
    return this.datos.size;
  }
  key(i: number) {
    return [...this.datos.keys()][i] ?? null;
  }
  getItem(clave: string) {
    return this.datos.get(clave) ?? null;
  }
  setItem(clave: string, valor: string) {
    if (this.sitio < Infinity) {
      const ocupado = [...this.datos].reduce((n, [k, v]) => n + (k === clave ? 0 : v.length), 0);
      if (ocupado + valor.length > this.sitio) throw new DOMException("No cabe", "QuotaExceededError");
    }
    this.datos.set(clave, String(valor));
  }
  removeItem(clave: string) {
    this.datos.delete(clave);
  }
  clear() {
    this.datos.clear();
    this.sitio = Infinity;
  }
}

/** Un token con la forma de los de PocketBase. No lo firma nadie. */
export function tokenPara(userId: string) {
  const parte = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return [{ alg: "HS256", typ: "JWT" }, { id: userId, type: "auth", exp: 4102444800 }]
    .map(parte)
    .concat("x".repeat(43))
    .join(".");
}
