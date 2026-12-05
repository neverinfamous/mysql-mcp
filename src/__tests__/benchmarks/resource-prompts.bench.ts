/**
 * mysql-mcp - Resource, Prompt & Preprocessor Performance Benchmarks
 *
 * Measures live getMySQLResources()/getMySQLPrompts() assembly, URI matching,
 * parameter preprocessors, and prompt message formatting using Vitest 5.1.1 bench API.
 *
 * Run: pnpm run bench
 */

import { describe, test, beforeAll } from "vitest";
import { getMySQLResources } from "../../adapters/mysql/resources/index.js";
import { getMySQLPrompts } from "../../adapters/mysql/prompts/index.js";
import {
  preprocessJsonColumnParams,
  preprocessDocFilterParams,
} from "../../adapters/mysql/schemas/preprocess/json-doc.js";
import { preprocessSavepointParams } from "../../adapters/mysql/schemas/preprocess/transactions.js";
import { MySQLAdapter } from "../../adapters/mysql/mysql-adapter/index.js";
import { logger } from "../../utils/logger.js";

describe("Resource, Prompt & Preprocessor Benchmarks", () => {
  const adapter = new MySQLAdapter();

  beforeAll(() => {
    logger.setLevel("error");
  });

  test("Live Resource & Prompt Registration", async ({ bench }) => {
    await bench("getMySQLResources(adapter) assembly", () => {
      const resources = getMySQLResources(adapter);
      void resources.length;
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("getMySQLPrompts(adapter) assembly", () => {
      const prompts = getMySQLPrompts(adapter);
      void prompts.length;
    }).run({ iterations: 2000, warmupIterations: 20 });

    const liveResources = getMySQLResources(adapter);
    const resourceMap = new Map(liveResources.map((r) => [r.uri, r]));

    await bench("resource Map.get() single URI match", () => {
      resourceMap.get("mysql://schema");
    }).run({ iterations: 50000, warmupIterations: 500 });

    await bench("resource Map.get() miss (unknown URI)", () => {
      resourceMap.get("mysql://nonexistent");
    }).run({ iterations: 50000, warmupIterations: 500 });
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
      preprocessJsonColumnParams(canonicalJson);
    }).run({ iterations: 10000, warmupIterations: 100 });

    await bench("preprocessJsonColumnParams() alias coercion", () => {
      preprocessJsonColumnParams(aliasJson);
    }).run({ iterations: 10000, warmupIterations: 100 });

    await bench("preprocessDocFilterParams() canonical", () => {
      preprocessDocFilterParams(canonicalFilter);
    }).run({ iterations: 10000, warmupIterations: 100 });

    await bench("preprocessSavepointParams() alias normalization", () => {
      preprocessSavepointParams(aliasSavepoint);
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("Prompt Message Assembly", async ({ bench }) => {
    const messages = [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: "How do I set up replication in MySQL?",
        },
      },
      {
        role: "assistant" as const,
        content: {
          type: "text" as const,
          text: "To set up MySQL replication, first configure the source...",
        },
      },
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: "What about GTID-based replication?",
        },
      },
    ];

    await bench("build prompt messages array (3 messages)", () => {
      void JSON.stringify(messages);
    }).run({ iterations: 5000, warmupIterations: 50 });
  });
});
