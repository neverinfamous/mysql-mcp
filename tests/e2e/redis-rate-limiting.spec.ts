/**
 * E2E Tests: Redis Rate Limiting
 *
 * Tests the Redis-backed rate limiter by launching two shared servers with
 * low per-IP rate limits (4) and isolating each test via unique x-forwarded-for
 * UUIDs to verify 429 behavior, Retry-After headers, cross-process sharing,
 * and health endpoint exemption.
 */

import { test, expect } from "@playwright/test";
import {
  startServer,
  stopServers,
  MCP_JSON_HEADERS,
  MCP_PROTOCOL_STREAMABLE,
} from "./helpers.js";
import net from "node:net";
import crypto from "node:crypto";

test.describe.configure({ mode: "serial" });

const INIT_BODY = (id: number, clientName: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: MCP_PROTOCOL_STREAMABLE,
      capabilities: {},
      clientInfo: { name: clientName, version: "1.0" },
    },
  });

function uniqueTestIp(bucket: number): string {
  const bytes = crypto.randomBytes(2);
  const b0 = ((bytes[0] ?? 1) % 254) + 1;
  const b1 = ((bytes[1] ?? 1) % 254) + 1;
  return `10.${bucket}.${b0}.${b1}`;
}

async function isRedisAvailable(): Promise<boolean> {
  if (process.env.REDIS_AVAILABLE === "true") return true;
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(300);
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => {
      resolve(false);
    });

    const url = process.env.REDIS_URL || "redis://192.168.55.39:6379";
    try {
      const parsed = new URL(url);
      socket.connect(parseInt(parsed.port || "6379", 10), parsed.hostname);
    } catch {
      socket.connect(6379, "127.0.0.1");
    }
  });
}

test.describe("Redis Rate Limiting", () => {
  const workerOffset = Number(process.env.TEST_WORKER_INDEX || 0) * 10;
  const PORT_1 = 8200 + workerOffset;
  const PORT_2 = 8201 + workerOffset;
  const base1 = `http://127.0.0.1:${PORT_1}`;
  const base2 = `http://127.0.0.1:${PORT_2}`;
  let redisAvailable = false;

  test.beforeAll(async () => {
    redisAvailable = await isRedisAvailable();
    if (!redisAvailable) return;

    const redisUrl = process.env.REDIS_URL || "redis://192.168.55.39:6379";
    await Promise.all([
      startServer(
        PORT_1,
        ["--tool-filter", "starter"],
        "redis-rate-limit-1",
        {
          MCP_RATE_LIMIT_MAX: "4",
          REDIS_URL: redisUrl,
          TRUST_PROXY: "true",
        },
      ),
      startServer(
        PORT_2,
        ["--tool-filter", "starter"],
        "redis-rate-limit-2",
        {
          MCP_RATE_LIMIT_MAX: "4",
          REDIS_URL: redisUrl,
          TRUST_PROXY: "true",
        },
      ),
    ]);

    await expect
      .poll(
        async () => {
          try {
            const [res1, res2] = await Promise.all([
              fetch(`${base1}/mcp`, {
                method: "POST",
                headers: {
                  ...MCP_JSON_HEADERS,
                  "x-forwarded-for": uniqueTestIp(1),
                },
                body: INIT_BODY(999, "wait-redis"),
              }),
              fetch(`${base2}/mcp`, {
                method: "POST",
                headers: {
                  ...MCP_JSON_HEADERS,
                  "x-forwarded-for": uniqueTestIp(2),
                },
                body: INIT_BODY(999, "wait-redis"),
              }),
            ]);
            return res1.status === 200 && res2.status === 200;
          } catch {
            return false;
          }
        },
        { timeout: 5000, intervals: [50] },
      )
      .toBeTruthy();
  });

  test.afterAll(async () => {
    if (redisAvailable) {
      await stopServers([PORT_1, PORT_2]);
    }
  });

  test("should return 429 after exceeding rate limit using Redis", async () => {
    test.skip(!redisAvailable, "Redis not available");

    const testIp = uniqueTestIp(11);

    // Send 4 requests (within limit)
    for (let i = 0; i < 4; i++) {
      const res = await fetch(`${base1}/mcp`, {
        method: "POST",
        headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
        body: INIT_BODY(i + 1, "rate-test-redis"),
      });
      expect(res.status).not.toBe(429);
    }

    // 5th request should be rate-limited
    const limitedResponse = await fetch(`${base1}/mcp`, {
      method: "POST",
      headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
      body: INIT_BODY(99, "rate-test-redis"),
    });
    expect(limitedResponse.status).toBe(429);
  });

  test("should include Retry-After header on 429 from Redis pTTL", async () => {
    test.skip(!redisAvailable, "Redis not available");

    const testIp = uniqueTestIp(12);

    // Exhaust the limit
    for (let i = 0; i < 4; i++) {
      await fetch(`${base1}/mcp`, {
        method: "POST",
        headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
        body: INIT_BODY(i + 1, "retry-test-redis"),
      });
    }

    // Next request should be 429 with Retry-After
    const response = await fetch(`${base1}/mcp`, {
      method: "POST",
      headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
      body: INIT_BODY(99, "retry-test-redis"),
    });

    expect(response.status).toBe(429);
    const retryAfter = response.headers.get("retry-after");
    expect(retryAfter).toBeDefined();
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  test("should share rate limits across multiple processes (Distributed)", async () => {
    test.skip(!redisAvailable, "Redis not available");

    const testIp = uniqueTestIp(13);

    // Send 2 requests to Server 1 (total 2/4)
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${base1}/mcp`, {
        method: "POST",
        headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
        body: INIT_BODY(i + 1, "shared-test"),
      });
      expect(res.status).not.toBe(429);
    }

    // Send 2 requests to Server 2 (total 4/4)
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${base2}/mcp`, {
        method: "POST",
        headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
        body: INIT_BODY(i + 3, "shared-test"),
      });
      expect(res.status).not.toBe(429);
    }

    // Next request to EITHER server should be 429
    const res1 = await fetch(`${base1}/mcp`, {
      method: "POST",
      headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
      body: INIT_BODY(99, "shared-test"),
    });
    expect(res1.status).toBe(429);

    const res2 = await fetch(`${base2}/mcp`, {
      method: "POST",
      headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
      body: INIT_BODY(100, "shared-test"),
    });
    expect(res2.status).toBe(429);
  });

  test("should exempt /health from Redis rate limiting", async () => {
    test.skip(!redisAvailable, "Redis not available");

    const testIp = uniqueTestIp(14);

    // Exhaust rate limit on Server 2
    for (let i = 0; i < 4; i++) {
      await fetch(`${base2}/mcp`, {
        method: "POST",
        headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
        body: INIT_BODY(i + 1, "health-test"),
      });
    }

    // /health should still work
    const healthResponse = await fetch(`${base2}/health`);
    expect(healthResponse.status).toBe(200);

    // But /mcp should be 429
    const mcpResponse = await fetch(`${base2}/mcp`, {
      method: "POST",
      headers: { ...MCP_JSON_HEADERS, "x-forwarded-for": testIp },
      body: INIT_BODY(99, "health-test"),
    });
    expect(mcpResponse.status).toBe(429);
  });
});
