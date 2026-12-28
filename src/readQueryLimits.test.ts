import assert from "node:assert/strict";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { test } from "node:test";
import { ToolHandlers } from "./handlers.js";
import { API_TOOLS, createToolDefinitions } from "./tools.js";
import {
  READ_QUERY_MAX_RUNTIME_SECONDS,
  READ_QUERY_MEMORY_LIMIT_BYTES,
  readQueryArgsSchema,
} from "./types.js";

function readQueryRequest(arguments_: Record<string, unknown>) {
  return {
    params: { name: API_TOOLS.READ_QUERY, arguments: arguments_ },
  } as never;
}

test("read query limits are positive server-owned defaults", () => {
  const parsed = readQueryArgsSchema.parse({ query: "RETURN 1" });
  assert.equal(parsed.memoryLimit, READ_QUERY_MEMORY_LIMIT_BYTES);
  assert.equal(parsed.maxRuntime, READ_QUERY_MAX_RUNTIME_SECONDS);

  const stricter = readQueryArgsSchema.parse({
    query: "RETURN 1",
    memoryLimit: 1024,
    maxRuntime: 1,
  });
  assert.equal(stricter.memoryLimit, 1024);
  assert.equal(stricter.maxRuntime, 1);

  assert.equal(
    readQueryArgsSchema.safeParse({ query: "RETURN 1", memoryLimit: 0 }).success,
    false
  );
  assert.equal(
    readQueryArgsSchema.safeParse({ query: "RETURN 1", maxRuntime: 0 }).success,
    false
  );
  assert.equal(
    readQueryArgsSchema.safeParse({
      query: "RETURN 1",
      memoryLimit: READ_QUERY_MEMORY_LIMIT_BYTES + 1,
    }).success,
    false
  );
  assert.equal(
    readQueryArgsSchema.safeParse({
      query: "RETURN 1",
      maxRuntime: READ_QUERY_MAX_RUNTIME_SECONDS + 1,
    }).success,
    false
  );
});

test("read tool advertises enforced limits", () => {
  const tool = createToolDefinitions().find(
    (definition) => definition.name === API_TOOLS.READ_QUERY
  );
  const properties = tool?.inputSchema.properties as Record<
    string,
    Record<string, unknown>
  >;

  assert.equal(properties.memoryLimit.minimum, 1);
  assert.equal(properties.memoryLimit.maximum, READ_QUERY_MEMORY_LIMIT_BYTES);
  assert.equal(properties.memoryLimit.default, READ_QUERY_MEMORY_LIMIT_BYTES);
  assert.equal(properties.maxRuntime.exclusiveMinimum, 0);
  assert.equal(properties.maxRuntime.maximum, READ_QUERY_MAX_RUNTIME_SECONDS);
  assert.equal(properties.maxRuntime.default, READ_QUERY_MAX_RUNTIME_SECONDS);
});

test("read handler forwards limits and cancels unread cursor work", async () => {
  let queryOptions: Record<string, unknown> | undefined;
  let cursorKilled = false;
  const cursor = {
    count: 2,
    hasNext: true,
    async next() {
      return { value: 1 };
    },
    async kill() {
      cursorKilled = true;
      this.hasNext = false;
    },
  };
  const db = {
    async query(
      _query: string,
      _bindVars: Record<string, unknown>,
      options: Record<string, unknown>
    ) {
      queryOptions = options;
      return cursor;
    },
  };
  const handler = new ToolHandlers(db as never, [], async () => undefined);

  const response = await handler.handleCallTool(
    readQueryRequest({ query: "RETURN 1", limit: 1, failOnWarning: true })
  );

  assert.equal(queryOptions?.memoryLimit, READ_QUERY_MEMORY_LIMIT_BYTES);
  assert.equal(queryOptions?.maxRuntime, READ_QUERY_MAX_RUNTIME_SECONDS);
  assert.equal(queryOptions?.failOnWarning, true);
  assert.deepEqual(response.structuredContent?.rows, [{ value: 1 }]);
  assert.equal(response.structuredContent?.hasMore, true);
  assert.equal(cursorKilled, true);
});

test("read handler rejects excess concurrent queries", async () => {
  const releases: Array<() => void> = [];
  const db = {
    query() {
      return new Promise((resolve) => {
        releases.push(() =>
          resolve({
            count: 0,
            hasNext: false,
            async next() {
              return undefined;
            },
            async kill() {},
          })
        );
      });
    },
  };
  const handler = new ToolHandlers(db as never, [], async () => undefined);
  const first = handler.handleCallTool(readQueryRequest({ query: "RETURN 1" }));
  const second = handler.handleCallTool(readQueryRequest({ query: "RETURN 2" }));
  await waitForImmediate();

  await assert.rejects(
    () => handler.handleCallTool(readQueryRequest({ query: "RETURN 3" })),
    /At most 2 read-only queries/
  );

  for (const release of releases) release();
  await Promise.all([first, second]);
});

test("read handler rejects oversized serialized results", async () => {
  let cursorKilled = false;
  const cursor = {
    count: 2,
    hasNext: true,
    async next() {
      return { value: "x".repeat(1024 * 1024) };
    },
    async kill() {
      cursorKilled = true;
      this.hasNext = false;
    },
  };
  const db = { async query() { return cursor; } };
  const handler = new ToolHandlers(db as never, [], async () => undefined);

  await assert.rejects(
    () =>
      handler.handleCallTool(
        readQueryRequest({ query: "RETURN @value", bindVars: { value: "large" }, limit: 1 })
      ),
    /serialized response limit/
  );
  assert.equal(cursorKilled, true);
});

test("read query stops fetching when accumulated rows exceed the limit", async () => {
  let fetched = 0;
  let killed = false;
  const db = {
    async query(_: string, __: unknown, options: { batchSize: number }) {
      assert.ok(options.batchSize > 0 && options.batchSize < 100);
      return {
        hasNext: true,
        async next() {
          fetched++;
          return "x".repeat(600 * 1024);
        },
        async kill() { killed = true; },
      };
    },
  };
  const handler = new ToolHandlers(db as never, [], async () => undefined);
  await assert.rejects(handler.handleCallTool(readQueryRequest({ query: "RETURN 1" })),
    /serialized response limit/);
  assert.equal(fetched, 2);
  assert.equal(killed, true);
});
