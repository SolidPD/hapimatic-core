// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The hapi tool server's HTTP listener (#7319): one McpServer and one transport
 * per request. SDK 1.26+ refuses a reused stateless transport and 1.32 a second
 * connect (GHSA-345p-7cg4-v4c7); the two limits close GHSA-46jr-4wx8-v453, whose
 * fix is off by default. `startHappyServer` builds the tools once and passes
 * their records here; it lives beside this file, which keeps it under the
 * 1,500-line guard of #2077.
 */

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { logger } from "@/ui/logger";

/**
 * #7319, GHSA-46jr-4wx8-v453 fix step 2 (size the body bound to the tools): the
 * largest honest capped bodies are a schedule (about 666 KiB) and a pin write
 * (64 KiB). A larger body gets 413 from the transport, an error the agent sees.
 */
export const HAPI_MCP_MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/**
 * #7319, GHSA-46jr-4wx8-v453 fix step 1: the SDK counts a call's array elements
 * and object members only when `maxToolInputElements` is set (off by default). A
 * valid pin holds at most 16,384 (32 KiB, 2 bytes each); TT8 keeps this above it.
 */
export const HAPI_MCP_MAX_TOOL_INPUT_ELEMENTS = 32_768;

/**
 * The arguments of `McpServer.registerTool`, widened with `<any, any>` because
 * the SDK's precise generics trip TS instantiation depth.
 */
export type HapyToolArgs = Parameters<
  typeof McpServer.prototype.registerTool<any, any>
>;

/** One tool as `startHappyServer` built it, registered on every request's server. */
export interface HapyToolDef {
  name: string;
  config: HapyToolArgs[1];
  handler: HapyToolArgs[2];
}

type RequestPair = {
  mcp: McpServer;
  transport: StreamableHTTPServerTransport;
};

/**
 * The listener over `toolDefs` (read at each request, so every tool registered
 * before the first request is served). `halt` stops the HTTP server and closes
 * every open pair; it is synchronous and idempotent.
 */
export function createMcpRequestListener(toolDefs: readonly HapyToolDef[]): {
  serveMcpRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  liveRequestPairs: () => number;
  halt: (server: Server) => void;
} {
  const jsonSchemaValidator = new AjvJsonSchemaValidator();
  const buildRequestServer = (): McpServer => {
    const mcp = new McpServer(
      { name: "HAPI MCP", version: "1.0.0" },
      {
        maxToolInputElements: HAPI_MCP_MAX_TOOL_INPUT_ELEMENTS,
        jsonSchemaValidator,
      }
    );
    for (const def of toolDefs) {
      mcp.registerTool<any, any>(def.name, def.config, def.handler);
    }
    return mcp;
  };
  const newRequestTransport = (): StreamableHTTPServerTransport =>
    new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      maxRequestBodySize: HAPI_MCP_MAX_REQUEST_BODY_BYTES,
    });

  const livePairs = new Set<RequestPair>();
  let stopped = false;
  const closePair = (pair: RequestPair): void => {
    if (!livePairs.delete(pair)) return;
    const failed = (error: unknown): void =>
      logger.debug("[hapiMCP] request pair close failed:", error);
    void pair.mcp.close().catch(failed);
    void pair.transport.close().catch(failed);
    logger.debug(`[hapiMCP] request pair closed (live=${livePairs.size})`);
  };

  const serveMcpRequest = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    if (stopped) {
      res.writeHead(503).end();
      return;
    }
    if (req.method !== "POST") {
      logger.debug(`[hapiMCP] refused ${req.method} with 405`);
      res.writeHead(405, { Allow: "POST", "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed." },
          id: null,
        })
      );
      return;
    }
    const pair: RequestPair = {
      mcp: buildRequestServer(),
      transport: newRequestTransport(),
    };
    livePairs.add(pair);
    // Registered before handleRequest, so a client that leaves early closes it.
    res.once("close", () => closePair(pair));
    try {
      await pair.mcp.connect(pair.transport);
      await pair.transport.handleRequest(req, res);
    } catch (error) {
      logger.debug("[hapiMCP] request failed:", error);
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    } finally {
      // handleRequest resolves only after the reply's stream ended or was
      // cancelled, so this never cuts a live reply.
      closePair(pair);
    }
  };

  const halt = (server: Server): void => {
    if (stopped) return;
    stopped = true;
    logger.debug("[hapiMCP] Stopping server");
    server.close();
    for (const pair of [...livePairs]) closePair(pair);
    server.closeAllConnections?.();
  };

  return {
    serveMcpRequest,
    liveRequestPairs: (): number => livePairs.size,
    halt,
  };
}
