# Neto

Lo que te queda cada mes: ingresos, gastos fijos, suscripciones, variables y ahorro, en una app pensada para el móvil.

**En vivo:** [neto.javistudio.dev](https://neto.javistudio.dev) (cuenta gratis)

![Neto: lo que te queda este mes](public/og.png)

## Qué hace

- Los gastos fijos y las suscripciones pasan solos al mes siguiente.
- Topes de gasto por categoría, botes de ahorro con objetivo e historial por meses.
- Libros personales o compartidos: se entra con un código de seis caracteres y todos ven y apuntan lo mismo.
- Sin conexión, los apuntes se guardan en el móvil y se envían al volver.
- Servidor MCP propio, en `mcp/`, para apuntar gastos desde un asistente de IA.

## Stack

React 19 · TypeScript · Vite 8 · PocketBase · PWA · GitHub Actions

## Por dentro

- Los permisos están en el servidor, no en la pantalla: solo lee un libro quien es miembro o manda su código exacto, y no se pueden listar libros ajenos.
- Con un código se puede entrar, pero no echar al dueño ni renombrar el libro. Cambiar el código anula el anterior.
- Los cálculos y la clasificación automática tienen pruebas, y se pasan antes de cada publicación.

## En local

```bash
npm install
npm run dev
npm test
```

Para no usar la API de producción, levanta tu propio PocketBase, crea el esquema con `infra/pb-schema.mjs` y pon su dirección en `VITE_PB_URL`.
