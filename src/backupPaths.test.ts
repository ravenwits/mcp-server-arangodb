import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import {
  acquireBackupSlot,
  assertBackupCollectionCount,
  assertSafeBackupDirName,
  BACKUP_LIMITS,
  BackupLimitError,
  BackupLimits,
  createBackupBudget,
  resolveBackupOutputDir,
  writeSerializedBackupCursor,
} from "./backupPaths.js";

function limits(overrides: Partial<BackupLimits> = {}): Readonly<BackupLimits> {
  return {
    ...BACKUP_LIMITS,
    minFreeBytes: 0,
    ...overrides,
  };
}

test("rejects unsafe backup directory names", () => {
  assert.throws(() => assertSafeBackupDirName("/tmp/backup"), /outputDir/);
  assert.throws(() => assertSafeBackupDirName("../backup"), /outputDir/);
  assert.throws(() => assertSafeBackupDirName("nested/backup"), /outputDir/);
});

test("resolves backup output inside ARANGO_BACKUP_ROOT", async () => {
  const previousRoot = process.env.ARANGO_BACKUP_ROOT;
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  process.env.ARANGO_BACKUP_ROOT = root;

  try {
    const outputDir = await resolveBackupOutputDir("nightly_1");
    const realRoot = await fs.realpath(root);
    assert.equal(outputDir, join(realRoot, "nightly_1"));
    assert.ok(outputDir.startsWith(`${realRoot}${sep}`));
  } finally {
    if (previousRoot === undefined) {
      delete process.env.ARANGO_BACKUP_ROOT;
    } else {
      process.env.ARANGO_BACKUP_ROOT = previousRoot;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rejects symlinked backup output directories", async () => {
  const previousRoot = process.env.ARANGO_BACKUP_ROOT;
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  const outside = await fs.mkdtemp(join(tmpdir(), "arango-backup-outside-"));
  process.env.ARANGO_BACKUP_ROOT = root;

  try {
    await fs.symlink(outside, join(root, "linked"));
    await assert.rejects(() => resolveBackupOutputDir("linked"), /symlinks/);
  } finally {
    if (previousRoot === undefined) {
      delete process.env.ARANGO_BACKUP_ROOT;
    } else {
      process.env.ARANGO_BACKUP_ROOT = previousRoot;
    }
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("caps retained backup output directories", async () => {
  const previousRoot = process.env.ARANGO_BACKUP_ROOT;
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  process.env.ARANGO_BACKUP_ROOT = root;

  try {
    await fs.mkdir(join(root, "first"));
    await fs.mkdir(join(root, "second"));
    await assert.rejects(
      () => resolveBackupOutputDir("third", limits({ maxOutputDirectories: 2 })),
      BackupLimitError
    );
    assert.equal(
      await resolveBackupOutputDir("first", limits({ maxOutputDirectories: 2 })),
      join(await fs.realpath(root), "first")
    );
  } finally {
    if (previousRoot === undefined) {
      delete process.env.ARANGO_BACKUP_ROOT;
    } else {
      process.env.ARANGO_BACKUP_ROOT = previousRoot;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("streams valid JSON to a single file", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  const outputDir = join(root, "nightly");
  await fs.mkdir(outputDir);

  try {
    const rows = ['{"_key":"1","name":"Ada"}', '{"_key":"2","name":"Lin"}'];
    let index = 0;
    const budget = await createBackupBudget(outputDir, limits());
    const result = await writeSerializedBackupCursor(
      {
        count: rows.length,
        async next() {
          return rows[index++];
        },
      },
      outputDir,
      "users",
      1000,
      budget
    );

    assert.equal(result.count, 2);
    assert.deepEqual(JSON.parse(await fs.readFile(result.outputFile, "utf8")), [
      { _key: "1", name: "Ada" },
      { _key: "2", name: "Lin" },
    ]);
    assert.deepEqual(await fs.readdir(outputDir), ["users.json"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reports truncation only when a row exists past docLimit", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  const outputDir = join(root, "nightly");
  await fs.mkdir(outputDir);

  try {
    const budget = await createBackupBudget(outputDir, limits());
    const exactRows = ['{"_key":"1"}', '{"_key":"2"}'];
    let exactIndex = 0;
    const exact = await writeSerializedBackupCursor(
      { async next() { return exactRows[exactIndex++]; } },
      outputDir,
      "exact",
      2,
      budget
    );
    assert.equal(exact.count, 2);
    assert.equal(exact.truncated, false);

    // A null row past the limit is an oversized document that was left
    // out, so the backup is still truncated rather than rejected.
    const extraRows: Array<string | null> = ['{"_key":"1"}', null];
    let extraIndex = 0;
    const extra = await writeSerializedBackupCursor(
      { async next() { return extraRows[extraIndex++]; } },
      outputDir,
      "extra",
      1,
      budget
    );
    assert.equal(extra.count, 1);
    assert.equal(extra.truncated, true);
    assert.deepEqual(
      JSON.parse(await fs.readFile(extra.outputFile, "utf8")),
      [{ _key: "1" }]
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("removes incomplete output when a serialized document is rejected", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  const outputDir = join(root, "nightly");
  await fs.mkdir(outputDir);
  let cursorKilled = false;

  try {
    const budget = await createBackupBudget(outputDir, limits());
    await assert.rejects(
      () =>
        writeSerializedBackupCursor(
          {
            async next() {
              return null;
            },
            async kill() {
              cursorKilled = true;
            },
          },
          outputDir,
          "users",
          1000,
          budget
        ),
      BackupLimitError
    );

    assert.equal(cursorKilled, true);
    assert.deepEqual(await fs.readdir(outputDir), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("enforces aggregate bytes across collection files", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  const outputDir = join(root, "nightly");
  await fs.mkdir(outputDir);

  try {
    const budget = await createBackupBudget(
      outputDir,
      limits({ maxFileBytes: 64, maxRequestBytes: 20 })
    );
    await writeSerializedBackupCursor(
      {
        async next() {
          return '{"a":1}';
        },
      },
      outputDir,
      "first",
      1,
      budget
    );
    await assert.rejects(
      () =>
        writeSerializedBackupCursor(
          {
            async next() {
              return '{"b":2}';
            },
          },
          outputDir,
          "second",
          1,
          budget
        ),
      BackupLimitError
    );

    assert.deepEqual(await fs.readdir(outputDir), ["first.json"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rejects exhausted retained storage before writing", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  const outputDir = join(root, "nightly");
  await fs.mkdir(outputDir);
  await fs.writeFile(join(outputDir, "existing.json"), "12345");

  try {
    await assert.rejects(
      () => createBackupBudget(outputDir, limits({ maxRetainedBytes: 5 })),
      BackupLimitError
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rejects file and free-space limit violations without output", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  const outputDir = join(root, "nightly");
  await fs.mkdir(outputDir);

  try {
    const budget = await createBackupBudget(
      outputDir,
      limits({ maxFileBytes: 8, maxRequestBytes: 64 })
    );
    await assert.rejects(
      () =>
        writeSerializedBackupCursor(
          {
            async next() {
              return '{"a":1}';
            },
          },
          outputDir,
          "users",
          1,
          budget
        ),
      BackupLimitError
    );
    assert.deepEqual(await fs.readdir(outputDir), []);

    await assert.rejects(
      () =>
        createBackupBudget(
          outputDir,
          limits({ minFreeBytes: Number.MAX_SAFE_INTEGER })
        ),
      BackupLimitError
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rejects exhausted retained file quota", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "arango-backup-root-"));
  const outputDir = join(root, "nightly");
  await fs.mkdir(outputDir);
  await fs.writeFile(join(outputDir, "existing.json"), "[]");

  try {
    await assert.rejects(
      () => createBackupBudget(outputDir, limits({ maxRetainedFiles: 1 })),
      BackupLimitError
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("caps collection count and concurrent backup requests", () => {
  assert.throws(
    () => assertBackupCollectionCount(3, limits({ maxCollections: 2 })),
    BackupLimitError
  );

  const release = acquireBackupSlot();
  try {
    assert.throws(() => acquireBackupSlot(), BackupLimitError);
  } finally {
    release();
  }
  const releaseNext = acquireBackupSlot();
  releaseNext();
});
