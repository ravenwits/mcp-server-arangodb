import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Database } from "arangojs";
import { ToolHandlers } from "./handlers.js";

async function setup(t: TestContext, names: string[], onQuery?: () => Promise<void>) {
  const temp = await fs.mkdtemp(join(tmpdir(), "arango-handler-"));
  const root = join(temp, "backups");
  const previous = process.env.ARANGO_BACKUP_ROOT;
  process.env.ARANGO_BACKUP_ROOT = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.ARANGO_BACKUP_ROOT;
    else process.env.ARANGO_BACKUP_ROOT = previous;
    await fs.rm(temp, { recursive: true, force: true });
  });

  const queried: string[] = [];
  const db = {
    listCollections: async () => names.map((name) => ({ name })),
    async query(_: string, vars: Record<string, string>) {
      queried.push(vars["@collection"]);
      await onQuery?.();
      return { next: async () => undefined, hasNext: false, count: 0 };
    },
  };
  const handlers = new ToolHandlers(db as unknown as Database, [], async () => {});
  const backup = (args = {}) => handlers.handleCallTool({
    method: "tools/call",
    params: { name: "arango_backup", arguments: args },
  });
  return { temp, root, dir: join(root, "default"), queried, backup };
}

test("backup rejects invalid request paths before creating directories", async (t) => {
  const { temp, backup } = await setup(t, []);
  for (const args of [
    { outputDir: "../bad" },
    { outputDir: "NUL" },
    { collection: "../bad" },
    { path: "../bad" },
  ]) {
    await assert.rejects(backup(args), /Invalid arguments/);
  }
  assert.deepEqual(await fs.readdir(temp), []);
});

test("bulk backup skips unsafe filenames and keeps valid collections", async (t) => {
  const unsafe = [
    "../../outside", "..\\outside", "C:outside", "bad:stream",
    "NUL", "com1.data", "aux.txt", "/absolute",
  ];
  const { temp, dir, queried, backup } = await setup(t, [...unsafe, "sales.2026"]);
  const result = await backup();
  assert.deepEqual(await fs.readdir(temp), ["backups"]);
  assert.deepEqual(queried, ["sales.2026"]);
  assert.equal(result.structuredContent?.errorCount, unsafe.length);
  assert.deepEqual(await fs.readdir(dir), ["sales.2026.json"]);
});

test("backup detects an output directory replaced during the query", async (t) => {
  const { dir, temp, backup } = await setup(t, [], async () => {
    await fs.rmdir(dir);
    await fs.symlink(temp, dir, "junction");
  });
  const result = await backup({ collection: "sales" });
  assert.equal(result.structuredContent?.errorCount, 1);
  assert.deepEqual(await fs.readdir(temp), ["backups"]);
});

test("backup preserves an existing file", async (t) => {
  const { dir, backup } = await setup(t, []);
  await fs.mkdir(dir, { recursive: true });
  const file = join(dir, "sales.json");
  await fs.writeFile(file, "previous backup");
  const result = await backup({ collection: "sales" });
  assert.equal(result.structuredContent?.errorCount, 1);
  assert.equal(await fs.readFile(file, "utf8"), "previous backup");
});

test("backup refuses a file symlink even when its target is absent", async (t) => {
  const { dir, temp, backup } = await setup(t, []);
  await fs.mkdir(dir, { recursive: true });
  await fs.symlink(join(temp, "outside.json"), join(dir, "sales.json"));
  const result = await backup({ collection: "sales" });
  assert.equal(result.structuredContent?.errorCount, 1);
  assert.deepEqual(await fs.readdir(temp), ["backups"]);
});

test("backup responses do not disclose local paths on success or file conflict", async (t) => {
  const { backup, temp } = await setup(t, ["sales"]);
  const result = await backup();
  assert.equal(result.structuredContent?.outputDirectory, "default");
  assert.ok(!("backupRoot" in (result.structuredContent ?? {})));
  assert.match(JSON.stringify(result), /sales\.json/);
  assert.ok(!JSON.stringify(result).includes(temp));
  const conflict = await backup();
  assert.equal(conflict.structuredContent?.errorCount, 1);
  assert.ok(!JSON.stringify(conflict).includes(temp));
  assert.match(JSON.stringify(conflict), /already exists/);
});

test("backup reports truncation when docLimit cuts a collection short", async (t) => {
  const temp = await fs.mkdtemp(join(tmpdir(), "arango-handler-"));
  const previous = process.env.ARANGO_BACKUP_ROOT;
  process.env.ARANGO_BACKUP_ROOT = join(temp, "backups");
  t.after(async () => {
    if (previous === undefined) delete process.env.ARANGO_BACKUP_ROOT;
    else process.env.ARANGO_BACKUP_ROOT = previous;
    await fs.rm(temp, { recursive: true, force: true });
  });

  const documents = ['{"_key":"1"}', '{"_key":"2"}', '{"_key":"3"}'];
  let requestedLimit: number | undefined;
  const db = {
    listCollections: async () => [{ name: "sales" }],
    async query(_: string, vars: Record<string, unknown>) {
      // Simulate the server applying the AQL LIMIT bind variable.
      requestedLimit = vars.limit as number;
      const rows = documents.slice(0, requestedLimit);
      let index = 0;
      return {
        next: async () => rows[index++],
        hasNext: false,
        count: rows.length,
      };
    },
  };
  const handlers = new ToolHandlers(db as unknown as Database, [], async () => {});
  const result = await handlers.handleCallTool({
    method: "tools/call",
    params: { name: "arango_backup", arguments: { docLimit: 2 } },
  });

  const [entry] = result.structuredContent?.results as Array<Record<string, unknown>>;
  assert.equal(entry.count, 2);
  assert.equal(entry.truncated, true);
  // The full collection size was not counted, so it must not look complete.
  assert.equal(entry.totalCount, null);
  const written = JSON.parse(
    await fs.readFile(join(temp, "backups", "default", "sales.json"), "utf8")
  );
  assert.deepEqual(written, [{ _key: "1" }, { _key: "2" }]);
});

test("backup hides filesystem errors when the root cannot be created", async (t) => {
  const { backup, root } = await setup(t, []);
  await fs.writeFile(root, "blocked");
  await assert.rejects(backup(), (error: Error) => {
    assert.match(error.message, /Backup failed/);
    assert.ok(!error.message.includes(root));
    return true;
  });
});
