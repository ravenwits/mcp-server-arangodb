import { promises as fs } from "fs";
import { dirname, resolve, sep } from "path";

const SAFE_BACKUP_DIR = /^[A-Za-z0-9_-]+$/;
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

export async function resolveBackupOutputDir(outputDir: string): Promise<string> {
  assertSafeBackupDirName(outputDir);

  const root = getBackupRoot();
  await fs.mkdir(root, { recursive: true, mode: 0o750 });
  const realRoot = await fs.realpath(root);

  const target = resolve(realRoot, outputDir);
  if (!target.startsWith(`${realRoot}${sep}`)) {
    throw new Error("Resolved backup directory escapes ARANGO_BACKUP_ROOT");
  }

  await fs.mkdir(target, { recursive: true, mode: 0o750 });
  const realTarget = await fs.realpath(target);
  if (realTarget !== target || !realTarget.startsWith(`${realRoot}${sep}`)) {
    throw new Error("Backup directory must not escape ARANGO_BACKUP_ROOT or use symlinks");
  }

  return realTarget;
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
