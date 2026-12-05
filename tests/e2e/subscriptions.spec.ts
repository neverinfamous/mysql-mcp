import { test, expect } from "@playwright/test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { randomUUID } from "node:crypto";
import { BASE_URL, skipIfSuperReadOnly } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("E2E MCP Subscriptions", () => {
  let client: Client;
  let receivedNotifications: string[] = [];

  test.beforeAll(async () => {
    const transport = new StreamableHTTPClientTransport(
      new URL(`${BASE_URL}/mcp`),
    );
    client = new Client(
      { name: "playwright-subscription-test", version: "1.0.0" },
      { capabilities: {} },
    );

    client.setNotificationHandler(
      "notifications/resources/updated",
      (notification) => {
        if (notification.params.uri) {
          receivedNotifications.push(notification.params.uri);
        }
      },
    );

    await client.connect(transport);
  });

  test.afterAll(async () => {
    await client.close();
  });

  test.beforeEach(() => {
    receivedNotifications = [];
  });

  test("should subscribe to supported resource URIs and reject unsupported URIs", async () => {
    await client.subscribeResource({ uri: "mysql://schema" });
    await client.subscribeResource({ uri: "mysql://tables" });
    await client.subscribeResource({ uri: "mysql://health" });
    await client.unsubscribeResource({ uri: "mysql://health" });

    for (const invalidUri of [
      "mysql://nonexistent",
      "mysql://meta",
      "mysql://help",
      "mysql://invalid_uri",
    ]) {
      await expect(
        client.subscribeResource({ uri: invalidUri }),
      ).rejects.toThrow();
    }
  });

  test("should receive resource update notifications across CREATE, ALTER, and DROP", async () => {
    await skipIfSuperReadOnly(client);
    const tableName = `test_e2e_sub_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const tableUri = `mysql://table/${tableName}`;
    const expectedUris = ["mysql://schema", "mysql://tables", tableUri];

    await client.subscribeResource({ uri: "mysql://schema" });
    await client.subscribeResource({ uri: "mysql://tables" });
    await client.subscribeResource({ uri: tableUri });

    try {
      // CREATE
      receivedNotifications = [];
      await client.callTool({
        name: "mysql_write_query",
        arguments: {
          query: `CREATE TABLE ${tableName} (id INT PRIMARY KEY)`,
        },
      });
      await expect
        .poll(() => [...new Set(receivedNotifications)].sort(), {
          timeout: 3000,
          intervals: [50],
        })
        .toEqual([...expectedUris].sort());

      // ALTER
      receivedNotifications = [];
      await client.callTool({
        name: "mysql_write_query",
        arguments: {
          query: `ALTER TABLE ${tableName} ADD COLUMN sub_test TEXT`,
        },
      });
      await expect
        .poll(() => [...new Set(receivedNotifications)].sort(), {
          timeout: 3000,
          intervals: [50],
        })
        .toEqual([...expectedUris].sort());

      // DROP
      receivedNotifications = [];
      await client.callTool({
        name: "mysql_write_query",
        arguments: {
          query: `DROP TABLE IF EXISTS ${tableName}`,
        },
      });
      await expect
        .poll(() => [...new Set(receivedNotifications)].sort(), {
          timeout: 3000,
          intervals: [50],
        })
        .toEqual([...expectedUris].sort());
    } finally {
      await client.unsubscribeResource({ uri: tableUri }).catch(() => {});
      await client
        .callTool({
          name: "mysql_write_query",
          arguments: { query: `DROP TABLE IF EXISTS ${tableName}` },
        })
        .catch(() => {});
    }
  });

  test("should stop mysql://schema notifications after unsubscribe while keeping mysql://tables", async () => {
    await skipIfSuperReadOnly(client);
    await client.subscribeResource({ uri: "mysql://tables" });
    await client.unsubscribeResource({ uri: "mysql://schema" });
    receivedNotifications = [];

    const tableName = `test_e2e_sub_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    try {
      await client.callTool({
        name: "mysql_write_query",
        arguments: {
          query: `CREATE TABLE ${tableName} (id INT PRIMARY KEY)`,
        },
      });

      await expect
        .poll(() => receivedNotifications.includes("mysql://tables"), {
          timeout: 3000,
          intervals: [50],
        })
        .toBe(true);

      expect(receivedNotifications).not.toContain("mysql://schema");
    } finally {
      await client.unsubscribeResource({ uri: "mysql://tables" }).catch(() => {});
      await client
        .callTool({
          name: "mysql_write_query",
          arguments: { query: `DROP TABLE IF EXISTS ${tableName}` },
        })
        .catch(() => {});
    }
  });
});
