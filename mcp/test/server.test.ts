import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createHttpServer } from "../src/server.js";
import { BOOK_A, createMockPocketBase } from "./mock-pocketbase.js";

const mock = createMockPocketBase();
const server = createHttpServer({
  pocketBaseUrl: "https://pb.example.test",
  timeZone: "Atlantic/Canary",
  allowedOrigins: [],
  fetchFn: mock.fetchFn,
});
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function mcp(body: unknown, token?: string) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

test("smoke MCP: initialize + tools/list + tools/call con Bearer por usuario", async () => {
  const init = await mcp(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "smoke-test", version: "0.0.0" },
      },
    },
    "token-a",
  );
  assert.equal(init.status, 200);
  assert.equal(init.json.result.serverInfo.name, "neto-mcp");

  const list = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, "token-a");
  assert.equal(list.status, 200);
  const names = list.json.result.tools.map((t: { name: string }) => t.name).sort();
  assert.deepEqual(names, ["add_transaction", "list_books", "list_pots", "list_transactions", "month_summary"]);

  const call = await mcp(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "add_transaction",
        arguments: {
          book_id: BOOK_A,
          kind: "expense",
          amount_eur: 4.5,
          category: "Comida",
          note: "Café (smoke test)",
          date: "2026-12-23",
          idempotency_key: "smoke-test-cafe-2026-12-23",
        },
      },
    },
    "token-a",
  );
  assert.equal(call.status, 200);
  assert.equal(call.json.result.isError, undefined);
  assert.equal(call.json.result.structuredContent.created, true);
  assert.equal(call.json.result.structuredContent.transaction.amount_eur, 4.5);
});

test("sin Bearer token: 401 y no se atiende el MCP", async () => {
  const res = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/);
});

test("healthz sin autenticación", async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, service: "neto-mcp", version: "0.1.0" });
});
