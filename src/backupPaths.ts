import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import { dirname, join, resolve, sep } from "path";

const SAFE_BACKUP_DIR = /^[A-Za-z0-9_-]+$/;

export interface BackupLimits {
  maxCollections: number;
  maxDocumentCharacters: number;
  maxFileBytes: number;
  maxRequestBytes: number;
  maxRetainedBytes: number;
  maxRetainedFiles: number;
  maxOutputDirectories: number;
  minFreeBytes: number;
  cursorBatchSize: number;
}

export const BACKUP_LIMITS: Readonly<BackupLimits> = Object.freeze({
  maxCollections: 20,
  maxDocumentCharacters: 1024 * 1024,
  maxFileBytes: 16 * 1024 * 1024,
  maxRequestBytes: 64 * 1024 * 1024,
  maxRetainedBytes: 512 * 1024 * 1024,
  maxRetainedFiles: 400,
  maxOutputDirectories: 20,
  minFreeBytes: 128 * 1024 * 1024,
  cursorBatchSize: 1,
});

export const BACKUP_DOCUMENT_QUERY = `
  FOR doc IN @@collection
    LIMIT @limit
    LET serialized = JSON_STRINGIFY(doc)
    RETURN LENGTH(serialized) > @maxDocumentCharacters ? null : serialized
`;

export class BackupLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupLimitError";
  }
}

export interface BackupBudget {
  readonly root: string;
  readonly limits: Readonly<BackupLimits>;
  processedBytes: number;
  retainedBytes: bigint;
  retainedFiles: number;
}

export interface SerializedBackupCursor {
  count?: number;
  next(): Promise<string | null | undefined>;
  kill?(): Promise<void>;
}

let backupInProgress = false;

// Windows treats these as devices even with a .json extension.
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;

export function getBackupRoot(): string {
  return resolve(process.env.ARANGO_BACKUP_ROOT || "./backups");
}

export function isSafeBackupDirName(name: string): boolean {
  return SAFE_BACKUP_DIR.test(name) && !WINDOWS_DEVICE.test(name);
}

export function assertSafeBackupDirName(outputDir: string): void {
  if (!isSafeBackupDirName(outputDir)) {
    throw new Error(
      "outputDir must be a single safe relative directory name without reserved device names or separators"
    );
  }
}

export function assertBackupCollectionCount(
  count: number,
  limits: Readonly<BackupLimits> = BACKUP_LIMITS
): void {
  if (count > limits.maxCollections) {
    throw new BackupLimitError(
      `Backup requests are limited to ${limits.maxCollections} collections; select one collection explicitly`
    );
  }
}

export function acquireBackupSlot(): () => void {
  if (backupInProgress) {
    throw new BackupLimitError("Another backup request is already in progress");
  }

  backupInProgress = true;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      backupInProgress = false;
    }
  };
}

async function countOutputDirectories(root: string): Promise<number> {
  let count = 0;
  const directory = await fs.opendir(root);
  for await (const entry of directory) {
    if (entry.isDirectory()) count += 1;
  }
  return count;
}

async function measureRetainedUsage(
  directoryPath: string
): Promise<{ bytes: bigint; files: number }> {
  let bytes = 0n;
  let files = 0;
  const directory = await fs.opendir(directoryPath);

  for await (const entry of directory) {
    if (entry.isSymbolicLink()) continue;

    const entryPath = join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      const childUsage = await measureRetainedUsage(entryPath);
      bytes += childUsage.bytes;
      files += childUsage.files;
    } else if (entry.isFile()) {
      const stats = await fs.stat(entryPath, { bigint: true });
      bytes += stats.size;
      files += 1;
    }
  }

  return { bytes, files };
}

async function assertFreeSpace(
  root: string,
  additionalBytes: number,
  limits: Readonly<BackupLimits>
): Promise<void> {
  const stats = await fs.statfs(root, { bigint: true });
  const availableBytes = stats.bavail * stats.bsize;
  const requiredBytes = BigInt(limits.minFreeBytes) + BigInt(additionalBytes);
  if (availableBytes < requiredBytes) {
    throw new BackupLimitError(
      `Backup requires at least ${limits.minFreeBytes} bytes of free space after each write`
    );
  }
}

export async function resolveBackupOutputDir(
  outputDir: string,
  limits: Readonly<BackupLimits> = BACKUP_LIMITS
): Promise<string> {
  assertSafeBackupDirName(outputDir);

  const root = getBackupRoot();
  await fs.mkdir(root, { recursive: true, mode: 0o750 });
  const realRoot = await fs.realpath(root);

  const target = resolve(realRoot, outputDir);
  if (!target.startsWith(`${realRoot}${sep}`)) {
    throw new Error("Resolved backup directory escapes ARANGO_BACKUP_ROOT");
  }

  let targetExists = false;
  try {
    const targetStats = await fs.lstat(target);
    targetExists = true;
    if (targetStats.isSymbolicLink()) {
      throw new Error("Backup directory must not use symlinks");
    }
    if (!targetStats.isDirectory()) {
      throw new Error("Backup output path must be a directory");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (!targetExists) {
    const directoryCount = await countOutputDirectories(realRoot);
    if (directoryCount >= limits.maxOutputDirectories) {
      throw new BackupLimitError(
        `Backup root is limited to ${limits.maxOutputDirectories} retained output directories`
      );
    }
    await fs.mkdir(target, { mode: 0o750 });
  }

  const realTarget = await fs.realpath(target);
  if (realTarget !== target || !realTarget.startsWith(`${realRoot}${sep}`)) {
    throw new Error("Backup directory must not escape ARANGO_BACKUP_ROOT or use symlinks");
  }

  return realTarget;
}

export async function createBackupBudget(
  outputDir: string,
  limits: Readonly<BackupLimits> = BACKUP_LIMITS
): Promise<BackupBudget> {
  const root = dirname(outputDir);
  const retainedUsage = await measureRetainedUsage(root);

  if (retainedUsage.bytes >= BigInt(limits.maxRetainedBytes)) {
    throw new BackupLimitError(
      `Backup root has reached its ${limits.maxRetainedBytes}-byte retained-storage limit`
    );
  }
  if (retainedUsage.files >= limits.maxRetainedFiles) {
    throw new BackupLimitError(
      `Backup root has reached its ${limits.maxRetainedFiles}-file retention limit`
    );
  }
  await assertFreeSpace(root, 1, limits);

  return {
    root,
    limits,
    processedBytes: 0,
    retainedBytes: retainedUsage.bytes,
    retainedFiles: retainedUsage.files,
  };
}

async function stopCursor(cursor: SerializedBackupCursor): Promise<unknown> {
  if (!cursor.kill) return undefined;
  try {
    await cursor.kill();
    return undefined;
  } catch (error) {
    return error;
  }
}

export async function writeSerializedBackupCursor(
  cursor: SerializedBackupCursor,
  outputDir: string,
  collection: string,
  docLimit: number,
  budget: BackupBudget
): Promise<{ count: number; bytes: number; outputFile: string }> {
  const filePath = resolveBackupFile(outputDir, collection);
  const temporaryPath = join(outputDir, `.${randomUUID()}.tmp`);
  let fileHandle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let temporaryExists = false;
  let finalExists = false;
  let fileBytes = 0;
  let count = 0;

  const append = async (value: string): Promise<void> => {
    const bytes = Buffer.from(value, "utf8");
    const nextFileBytes = fileBytes + bytes.length;
    const nextRequestBytes = budget.processedBytes + bytes.length;
    const nextRetainedBytes = budget.retainedBytes + BigInt(bytes.length);

    if (nextFileBytes > budget.limits.maxFileBytes) {
      throw new BackupLimitError(
        `Collection ${collection} exceeds the ${budget.limits.maxFileBytes}-byte backup-file limit`
      );
    }
    if (nextRequestBytes > budget.limits.maxRequestBytes) {
      throw new BackupLimitError(
        `Backup request exceeds the ${budget.limits.maxRequestBytes}-byte aggregate limit`
      );
    }
    if (nextRetainedBytes > BigInt(budget.limits.maxRetainedBytes)) {
      throw new BackupLimitError(
        `Backup root exceeds the ${budget.limits.maxRetainedBytes}-byte retained-storage limit`
      );
    }

    await assertFreeSpace(budget.root, bytes.length, budget.limits);

    let offset = 0;
    while (offset < bytes.length) {
      const result = await fileHandle!.write(bytes, offset, bytes.length - offset, null);
      if (result.bytesWritten === 0) throw new Error("Backup file write made no progress");
      offset += result.bytesWritten;
    }

    fileBytes = nextFileBytes;
    budget.processedBytes = nextRequestBytes;
    budget.retainedBytes = nextRetainedBytes;
  };

  try {
    if (budget.retainedFiles >= budget.limits.maxRetainedFiles) {
      throw new BackupLimitError(
        `Backup root has reached its ${budget.limits.maxRetainedFiles}-file retention limit`
      );
    }

    if (await fs.realpath(outputDir) !== outputDir) {
      throw new Error("Backup directory changed during the query");
    }
    fileHandle = await fs.open(temporaryPath, "wx", 0o640);
    temporaryExists = true;
    await append("[\n");

    while (count < docLimit) {
      const serialized = await cursor.next();
      if (serialized === undefined) break;
      if (serialized === null) {
        throw new BackupLimitError(
          `Collection ${collection} contains a document above the ${budget.limits.maxDocumentCharacters}-character serialization limit`
        );
      }

      await append(`${count === 0 ? "  " : ",\n  "}${serialized}`);
      count += 1;
    }

    await append("\n]\n");
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = undefined;

    if (await fs.realpath(outputDir) !== outputDir) {
      throw new Error("Backup directory changed during the write");
    }
    await fs.link(temporaryPath, filePath);
    finalExists = true;
    await fs.unlink(temporaryPath);
    temporaryExists = false;
    budget.retainedFiles += 1;

    return { count, bytes: fileBytes, outputFile: filePath };
  } catch (error) {
    let cleanupError: unknown;

    if (fileHandle) {
      try {
        await fileHandle.close();
      } catch (closeError) {
        cleanupError = closeError;
      }
    }
    const directoryUnchanged = await fs.realpath(outputDir).then(
      (actual) => actual === outputDir,
      () => false
    );
    if (finalExists && directoryUnchanged) {
      try {
        await fs.unlink(filePath);
        finalExists = false;
      } catch (unlinkError) {
        cleanupError ??= unlinkError;
      }
    }
    if (temporaryExists && directoryUnchanged) {
      try {
        await fs.unlink(temporaryPath);
        temporaryExists = false;
      } catch (unlinkError) {
        cleanupError ??= unlinkError;
      }
    }

    const cursorError = await stopCursor(cursor);
    cleanupError ??= cursorError;

    if (!temporaryExists && !finalExists) {
      budget.retainedBytes -= BigInt(fileBytes);
    }
    if (cleanupError || (temporaryExists && !directoryUnchanged)) {
      throw new BackupLimitError(
        `Backup cleanup failed after an incomplete write: ${
          cleanupError instanceof Error ? cleanupError.message : "unknown cleanup error"
        }`
      );
    }
    throw error;
  }
}

export function resolveBackupFile(outputDir: string, collection: string): string {
  // Bulk backups also receive names directly from the database.
  if (
    typeof collection !== "string" ||
    !collection ||
    collection === "." ||
    collection === ".." ||
    /[\\/:\x00]/.test(collection) ||
    WINDOWS_DEVICE.test(collection)
  ) {
    throw new Error("Unsafe backup collection name");
  }
  const file = resolve(outputDir, collection + ".json");
  if (dirname(file) !== outputDir) {
    throw new Error("Backup file must be directly inside the output directory");
  }
  return file;
}
