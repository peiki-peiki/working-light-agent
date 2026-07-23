import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

export async function readJson<T>(filePath: string, fallback: T, normalize: (value: unknown) => T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return normalize(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return fallback;
    }
    throw error;
  }
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fs.rename(tmpPath, filePath);
  } finally {
    try {
      await fs.unlink(tmpPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Cleanup is best-effort and must not hide the original write failure.
      }
    }
  }
}
