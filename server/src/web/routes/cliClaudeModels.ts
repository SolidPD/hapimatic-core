// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { defineCapability } from "@hapi/protocol";
import { cataloged } from "../../capabilities/cataloged";
import { configuration } from "../../configuration";
import type { ClaudeModelCatalogService } from "../../services/claudeModelCatalog";
import { parseAccessToken } from "../../utils/accessToken";
import { constantTimeEquals } from "../../utils/crypto";
import type { CliEnv } from "./cli";

/**
 * Issue #7428 (D-3): `GET /cli/claude/models?for=<model id>`, the model list a
 * wrapper reads before it starts Claude Code, to size the model it starts
 * with. With `for`, a list that lacks the model waits for one live fetch
 * (`ClaudeModelCatalogService.modelsFor`). The service never throws, so a node
 * that cannot read the list (a tenant VM with the read off) answers its
 * fallback. Its own file, because cli.ts is at its max-lines ceiling.
 */

const bearerSchema = z.string().regex(/^Bearer\s+\S.*$/i);
const modelIdSchema = z.string().trim().min(1).max(200).optional();

export function createCliClaudeModelsRoutes(
  catalog: Pick<ClaudeModelCatalogService, "modelsFor" | "peekModels">
): Hono<CliEnv> {
  const app = new Hono<CliEnv>();

  // Bearer auth, deliberately replicated from createCliRoutes as cliPins.ts
  // does: this route must not depend on that router being mounted first.
  const requireCliToken: MiddlewareHandler<CliEnv> = async (c, next) => {
    const raw = c.req.header("authorization");
    if (!raw) return c.json({ error: "Missing Authorization header" }, 401);
    const parsed = bearerSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid Authorization header" }, 401);
    }
    const token = parseAccessToken(parsed.data.replace(/^Bearer\s+/i, ""));
    if (
      !token ||
      !constantTimeEquals(token.baseToken, configuration.cliApiToken)
    ) {
      return c.json({ error: "Invalid token" }, 401);
    }
    c.set("namespace", token.namespace);
    return await next();
  };

  app.get(
    "/claude/models",
    cataloged(
      defineCapability({
        id: "model-permission.cli-claude-models",
        domain: "model-permission",
        surface: "rest",
        description:
          "Return this node's Claude model catalog over the CLI-token surface; for a named model the list lacks, after one live read.",
        whenToUse:
          "When a session's wrapper needs the context window of the model it starts Claude Code with.",
        invocation: { kind: "rest", method: "GET", path: "/cli/claude/models" },
        auth: "cli-token",
        riskTier: "readonly",
        availability: { scope: "user" },
      })
    ),
    requireCliToken,
    async c => {
      const model = modelIdSchema.safeParse(c.req.query("for"));
      if (!model.success) return c.json({ error: "Invalid model id" }, 400);
      return c.json(
        model.data === undefined
          ? catalog.peekModels()
          : await catalog.modelsFor(model.data)
      );
    }
  );

  return app;
}
