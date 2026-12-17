// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `hapi selftest tool-server` (#7319 Task 5, Lead PM ruling D2): the per-request
 * hapi tool server and the stdio bridge, proven inside the shipped runtime. Every
 * test runs under Node; the binary runs under Bun, whose `node:http` close timing
 * is otherwise proven only live. Boots `startHappyServer` with a stub session and
 * a fake hub fetch (127.0.0.1 only, no network, no token), drives it with the
 * bundled SDK client, prints one line per step and returns 0 only when every
 * step passes.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ApiSessionClient } from "@/api/apiSession";
import {
  startHappyServer,
  type FetchLike,
} from "@/claude/utils/startHappyServer";
import { getHappyCliCommand } from "@/utils/spawnHappyCLI";

type Gate = { promise: Promise<void>; open: () => void };
type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

function gate(): Gate {
  let open: () => void = () => {};
  const promise = new Promise<void>(resolve => {
    open = resolve;
  });
  return { promise, open };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return predicate();
}

function textOf(result: ToolResult): string {
  const content = result.content as { type: string; text?: string }[];
  return content.map(part => part.text ?? "").join("");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(what);
}

export async function runToolServerSelftest(): Promise<number> {
  const scratch = mkdtempSync(join(tmpdir(), "hapi-tool-server-selftest-"));
  const arrivals: string[] = [];
  const holds = new Map<string, Gate>();
  const fetchFn: FetchLike = async (url, init) => {
    const reply = (status: number, body: unknown) => ({
      ok: status < 300,
      status,
      json: async () => body,
    });
    if (url.endsWith("/api/auth")) {
      return reply(200, { token: "selftest.jwt.token" });
    }
    if (url.endsWith("/api/version"))
      return reply(200, { version: "selftest" });
    if (url.endsWith("/api/capabilities/call")) {
      const path = String(
        (JSON.parse(init?.body ?? "{}") as { path?: unknown }).path
      );
      arrivals.push(path);
      const hold = holds.get(path);
      if (hold) await hold.promise;
      return reply(200, { ok: true, echo: path });
    }
    return reply(404, { error: "not here" });
  };
  const hold = (path: string): Gate => {
    const g = gate();
    holds.set(path, g);
    return g;
  };
  const session = {
    sessionId: "selftest-tool-server",
    updateMetadata: () => {},
    armContextReset: async () => ({ armed: false, reason: "selftest" }),
    disarmContextReset: () => {},
    recordAbandonedContextResetArm: () => {},
  } as unknown as ApiSessionClient;

  const server = await startHappyServer(session, {
    capabilityDeps: {
      serverUrl: "http://127.0.0.1:9",
      getCliApiToken: () => "selftest-token",
      fetchFn,
    },
  });
  const clients: Client[] = [];
  const connect = async (): Promise<Client> => {
    const client = new Client({ name: "hapi-selftest", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url))
    );
    clients.push(client);
    return client;
  };
  const pairsClosed = (): Promise<boolean> =>
    waitFor(() => server.liveRequestPairs() === 0);
  const hapiCall = (client: Client, path: string): Promise<ToolResult> =>
    client.callTool(
      { name: "hapi_call", arguments: { method: "GET", path } },
      undefined,
      { timeout: 10_000 }
    );

  const steps: [string, () => Promise<void>][] = [
    [
      "S1 one client: listTools and two change_title calls",
      async () => {
        const client = await connect();
        const { tools } = await client.listTools();
        check(
          tools.length === server.toolNames.length,
          `listTools gave ${tools.length} tools, the server registered ${server.toolNames.length}`
        );
        for (const title of ["one", "two"]) {
          const result = await client.callTool({
            name: "change_title",
            arguments: { title },
          });
          check(result.isError !== true, `change_title ${title} failed`);
        }
        check(await pairsClosed(), "request pairs stayed open after S1");
      },
    ],
    [
      "S2 two clients, overlapping held calls, each gets its own reply",
      async () => {
        const first = await connect();
        const second = await connect();
        const gates = [hold("/s2-first"), hold("/s2-second")];
        const calls = [
          hapiCall(first, "/s2-first"),
          hapiCall(second, "/s2-second"),
        ];
        check(
          await waitFor(
            () =>
              arrivals.includes("/s2-first") && arrivals.includes("/s2-second")
          ),
          "both held calls did not reach the hub"
        );
        for (const g of gates) g.open();
        const [a, b] = await Promise.all(calls);
        check(
          textOf(a).includes("/s2-first") && !textOf(a).includes("/s2-second"),
          "the first client got a reply that is not its own"
        );
        check(
          textOf(b).includes("/s2-second") && !textOf(b).includes("/s2-first"),
          "the second client got a reply that is not its own"
        );
        check(await pairsClosed(), "request pairs stayed open after S2");
      },
    ],
    [
      "S3 GET and DELETE get 405 and build nothing",
      async () => {
        for (const method of ["GET", "DELETE"]) {
          const response = await fetch(server.url, {
            method,
            headers: { accept: "application/json, text/event-stream" },
          });
          await response.text();
          check(
            response.status === 405,
            `${method} answered ${response.status}`
          );
          check(
            response.headers.get("allow") === "POST",
            `${method} 405 had no Allow: POST`
          );
          check(server.liveRequestPairs() === 0, `${method} built a pair`);
        }
      },
    ],
    [
      "S4 a client closed mid-call leaves no pair open",
      async () => {
        const client = await connect();
        hold("/s4-left");
        const call = hapiCall(client, "/s4-left").catch(() => undefined);
        check(
          await waitFor(() => arrivals.includes("/s4-left")),
          "the held call did not reach the hub"
        );
        await client.close();
        await call;
        check(await pairsClosed(), "a closed client left its pair open");
      },
    ],
    [
      "S6 the stdio bridge (hapi mcp --url) inside this runtime",
      async () => {
        const home = join(scratch, "home");
        const hapiHome = join(scratch, "hapi-home");
        for (const dir of [home, hapiHome]) mkdirSync(dir, { recursive: true });
        const command = getHappyCliCommand(["mcp", "--url", server.url]);
        const transport = new StdioClientTransport({
          command: command.command,
          args: command.args,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: home,
            HAPI_HOME: hapiHome,
            TMPDIR: tmpdir(),
          },
          stderr: "pipe",
        });
        const bridge = new Client({
          name: "hapi-selftest-bridge",
          version: "1.0.0",
        });
        let pid = 0;
        try {
          await bridge.connect(transport);
          pid = transport.pid ?? 0;
          const { tools } = await bridge.listTools();
          check(
            tools.length === server.toolNames.length,
            `the bridge listed ${tools.length} tools, the server registered ${server.toolNames.length}`
          );
          const result = await bridge.callTool({
            name: "change_title",
            arguments: { title: "through the bridge" },
          });
          check(
            result.isError !== true,
            "change_title through the bridge failed"
          );
        } finally {
          await bridge.close().catch(() => undefined);
          if (pid > 0 && !(await waitFor(() => !alive(pid)))) {
            process.kill(pid, "SIGKILL");
          }
        }
        check(await pairsClosed(), "request pairs stayed open after S6");
      },
    ],
    [
      "S5 stop() with a call in flight closes it and refuses later requests",
      async () => {
        hold("/s5-held");
        const held = await fetch(server.url, {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "hapi_call",
              arguments: { method: "GET", path: "/s5-held" },
            },
          }),
        });
        check(
          await waitFor(() => arrivals.includes("/s5-held")),
          "the held call did not reach the hub"
        );
        check(server.liveRequestPairs() === 1, "the held call has no pair");
        server.stop();
        check(server.liveRequestPairs() === 0, "stop() left a pair open");
        await held.text().catch(() => "");
        const refused = await fetch(server.url, { method: "POST" }).then(
          response => response.status === 503,
          () => true
        );
        check(refused, "a request after stop() was served");
        server.stop();
      },
    ],
  ];

  let failed: string | null = null;
  try {
    for (const [name, run] of steps) {
      try {
        await run();
        console.log(`tool-server selftest: ${name}: ok`);
      } catch (error) {
        failed = `${name}: ${error instanceof Error ? error.message : String(error)}`;
        break;
      }
    }
  } finally {
    for (const g of holds.values()) g.open();
    await Promise.allSettled(clients.map(client => client.close()));
    server.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`tool-server selftest: FAILED at ${failed}`);
    return 1;
  }
  console.log("tool-server selftest: ok");
  return 0;
}
