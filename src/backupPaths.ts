import { promises as fs } from "fs";
import { dirname, join, resolve } from "path";

const SAFE_BACKUP_DIR = /^[A-Za-z0-9_-]+$/;

export const BACKUP_LIMITS = {
  maxCollections: 20,
  maxDocumentCharacters: 1024 * 1024,
  maxFileBytes: 16 * 1024 * 1024,
  maxRequestBytes: 64 * 1024 * 1024,
  maxRetainedBytes: 512 * 1024 * 1024,
  maxRetainedFiles: 400,
  maxOutputDirectories: 20,
  minFreeBytes: 128 * 1024 * 1024,
  cursorBatchSize: 8,
};

export type BackupLimits = typeof BACKUP_LIMITS;

export const BACKUP_DOCUMENT_QUERY = `
  FOR doc IN @@collection
    LIMIT @limit
    LET serialized = JSON_STRINGIFY(doc)
    RETURN LENGTH(serialized) > @maxDocumentCharacters ? null : serialized
`;

export class BackupLimitError extends Error {}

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
  return () => { backupInProgress = false; };
}

export async function resolveBackupOutputDir(outputDir: string, limits = BACKUP_LIMITS) {
  assertSafeBackupDirName(outputDir);
  const root = getBackupRoot();
  await fs.mkdir(root, { recursive: true, mode: 0o750 });
  const realRoot = await fs.realpath(root);
  const target = resolve(realRoot, outputDir);
  if (dirname(target) !== realRoot) throw new Error("Invalid output directory");

  const entries = await fs.readdir(realRoot, { withFileTypes: true });
  const existing = entries.find(entry => entry.name === outputDir);
  if (existing && !existing.isDirectory()) throw new Error("Backup directories cannot use symlinks");
  if (!existing) {
    if (entries.filter(entry => entry.isDirectory()).length >= limits.maxOutputDirectories) {
      throw new BackupLimitError("Too many backup directories. Remove old backups first.");
    }
    await fs.mkdir(target, { mode: 0o750 });
  }
  if (await fs.realpath(target) !== target) throw new Error("Backup directories cannot use symlinks");
  return target;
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

// Only count files in the layout we create: root/outputDir/collection.json.
export async function createBackupBudget(outputDir: string, limits = BACKUP_LIMITS) {
  const root = dirname(outputDir);
  const { bavail, bsize } = await fs.statfs(root);
  let bytes = Math.min(limits.maxRequestBytes, bavail * bsize - limits.minFreeBytes);
  let storage = limits.maxRetainedBytes;
  let files = limits.maxRetainedFiles;
  for (const dir of await fs.readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const directory = join(root, dir.name);
    for await (const entry of await fs.opendir(directory)) {
      if (!entry.isFile()) continue;
      storage -= (await fs.lstat(join(directory, entry.name))).size;
      if (--files <= 0 || storage <= 0) {
        throw new BackupLimitError("Backup storage is full. Remove old backups first.");
      }
    }
  }
  bytes = Math.min(bytes, storage);
  if (bytes <= 0) throw new BackupLimitError("Insufficient free space for backup.");
  return { bytes, files, limits };
}

export async function writeSerializedBackupCursor(
  cursor: SerializedBackupCursor,
  outputDir: string,
  collection: string,
  docLimit: number,
  budget: Awaited<ReturnType<typeof createBackupBudget>>
) {
  const outputFile = resolveBackupFile(outputDir, collection);
  let count = 0;
  let bytes = 0;
  let truncated = false;

  function chunk(text: string) {
    const size = Buffer.byteLength(text);
    bytes += size;
    budget.bytes -= size;
    if (bytes > budget.limits.maxFileBytes || budget.bytes < 0) {
      throw new BackupLimitError("Backup size limit reached. Reduce docLimit or select one collection.");
    }
    return text;
  }

  async function* documents() {
    yield chunk("[\n");
    while (count < docLimit) {
      const row = await cursor.next();
      if (row === undefined) break;
      if (row === null) throw new BackupLimitError("Document exceeds the backup size limit.");
      yield chunk((count ? ",\n" : "") + row);
      count++;
    }
    if (count >= docLimit) {
      // The query fetches one row past docLimit so a partial backup is
      // reported as truncated instead of looking complete. A null row is
      // an oversized document beyond the limit; it still means truncation.
      truncated = (await cursor.next()) !== undefined;
    }
    yield chunk("\n]\n");
  }

  try {
    if (budget.files <= 0) throw new BackupLimitError("Backup file limit reached.");
    if (await fs.realpath(outputDir) !== outputDir) throw new Error("Backup directory changed");
    const file = await fs.open(outputFile, "wx", 0o640);
    try {
      try {
        await fs.writeFile(file, documents());
      } finally {
        await file.close();
      }
    } catch (error) {
      if (await fs.realpath(outputDir) === outputDir) await fs.unlink(outputFile);
      throw error;
    }
    budget.files--;
    return { count, outputFile, truncated };
  } catch (error) {
    await cursor.kill?.();
    throw error;
  }
}
