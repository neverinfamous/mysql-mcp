/**
 * mysql-mcp - Resource, Prompt & Preprocessor Performance Benchmarks
 *
 * Measures live getMySQLResources()/getMySQLPrompts() assembly, URI matching,
 * parameter preprocessors, and prompt message formatting using Vitest 5.1.1 bench API.
 *
 * Run: pnpm run bench
 */

import { describe, test, beforeAll } from "vitest";
import { getMySQLResources as getMySQLResourcesImported } from "../../adapters/mysql/resources/index.js";
import { getMySQLPrompts as getMySQLPromptsImported } from "../../adapters/mysql/prompts/index.js";
import {
  preprocessJsonColumnParams as preprocessJsonColumnParamsImported,
  preprocessDocFilterParams as preprocessDocFilterParamsImported,
} from "../../adapters/mysql/schemas/preprocess/json-doc.js";
import { preprocessSavepointParams as preprocessSavepointParamsImported } from "../../adapters/mysql/schemas/preprocess/transactions.js";
import { MySQLAdapter } from "../../adapters/mysql/mysql-adapter/index.js";
import { logger } from "../../utils/logger.js";

const localGetMySQLResources = getMySQLResourcesImported;
const localGetMySQLPrompts = getMySQLPromptsImported;
const localPreprocessJsonColumnParams = preprocessJsonColumnParamsImported;
const localPreprocessDocFilterParams = preprocessDocFilterParamsImported;
const localPreprocessSavepointParams = preprocessSavepointParamsImported;

let benchSink: unknown;

describe("Resource, Prompt & Preprocessor Benchmarks", () => {
  const adapter = new MySQLAdapter();

  beforeAll(() => {
    logger.setLevel("error");
  });

  test("Live Resource & Prompt Registration", async ({ bench }) => {
    if (localGetMySQLResources(adapter).length === 0) {
      throw new Error("getMySQLResources preflight failed");
    }

    await bench("getMySQLResources(adapter) assembly", () => {
      const resources = localGetMySQLResources(adapter);
      benchSink = resources.length;
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("getMySQLPrompts(adapter) assembly", () => {
      const prompts = localGetMySQLPrompts(adapter);
      benchSink = prompts.length;
    }).run({ iterations: 2000, warmupIterations: 20 });

    const liveResources = localGetMySQLResources(adapter);
    const resourceMap = new Map(liveResources.map((r) => [r.uri, r]));
    if (!resourceMap.has("mysql://schema")) {
      throw new Error("Expected mysql://schema resource");
    }

    await bench("resource Map.get() single URI match (x100)", () => {
      for (let i = 0; i < 100; i++) {
        benchSink = resourceMap.get("mysql://schema");
      }
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("resource Map.get() miss (unknown URI, x100)", () => {
      for (let i = 0; i < 100; i++) {
        benchSink = resourceMap.get("mysql://nonexistent");
      }
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("Parameter Preprocessors", async ({ bench }) => {
    const canonicalJson = {
      table: "users",
      column: "profile",
      path: "$.email",
      where: "active = 1",
    };
    const aliasJson = {
      tableName: "users",
      col: "profile",
      jsonPath: "$.email",
      filter: { active: true },
    };
    const canonicalFilter = {
      collection: "orders",
      filter: "$.total > 100",
    };
    const aliasSavepoint = {
      txId: "tx-123",
      savepointName: "sp1",
    };

    await bench("preprocessJsonColumnParams() canonical", () => {
      benchSink = localPreprocessJsonColumnParams(canonicalJson);
    }).run({ iterations: 10000, warmupIterations: 100 });

    await bench("preprocessJsonColumnParams() alias coercion", () => {
      benchSink = localPreprocessJsonColumnParams(aliasJson);
    }).run({ iterations: 10000, warmupIterations: 100 });

    await bench("preprocessDocFilterParams() canonical", () => {
      benchSink = localPreprocessDocFilterParams(canonicalFilter);
    }).run({ iterations: 10000, warmupIterations: 100 });

    await bench("preprocessSavepointParams() alias normalization", () => {
      benchSink = localPreprocessSavepointParams(aliasSavepoint);
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("Live Prompt Handler Execution", async ({ bench }) => {
    const prompts = localGetMySQLPrompts(adapter);
    const promptMap = new Map(prompts.map((p) => [p.name, p]));
    const queryBuilder = promptMap.get("mysql_query_builder");
    const toolIndex = promptMap.get("mysql_tool_index");
    const perfAnalysis = promptMap.get("mysql_performance_analysis");
    if (!queryBuilder || !toolIndex || !perfAnalysis) {
      throw new Error("Expected core prompt definitions to exist");
    }

    const qbHandler = queryBuilder.handler;
    const tiHandler = toolIndex.handler;
    const paHandler = perfAnalysis.handler;
    const mockCtx = { timestamp: new Date(), requestId: "bench-prompt" };
    const qbPreflight = await qbHandler(
      { table: "users", operation: "SELECT", description: "Fetch active users" },
      mockCtx,
    );
    if (!qbPreflight.includes("users")) {
      throw new Error("mysql_query_builder preflight failed");
    }

    await bench("mysql_query_builder prompt handler", async () => {
      benchSink = await qbHandler(
        { table: "users", operation: "SELECT", description: "Fetch active users" },
        mockCtx,
      );
    }).run({ iterations: 1000, warmupIterations: 20 });

    await bench("mysql_tool_index prompt handler", async () => {
      benchSink = await tiHandler({}, mockCtx);
    }).run({ iterations: 1000, warmupIterations: 20 });

    await bench("mysql_performance_analysis prompt handler", async () => {
      benchSink = await paHandler({ query: "SELECT * FROM users WHERE id = 1" }, mockCtx);
    }).run({ iterations: 1000, warmupIterations: 20 });

    void benchSink;
  });
});
