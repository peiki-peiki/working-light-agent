import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { atomicWriteJson } from "../src/shared/jsonStore";

let tempDir = "";

describe("json store", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-light-json-store-"));
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("uses distinct temporary files for concurrent writes and leaves none behind", async () => {
    const filePath = path.join(tempDir, "state.json");

    await Promise.all(Array.from({ length: 20 }, (_, value) => atomicWriteJson(filePath, { value })));

    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toHaveProperty("value");
    expect((await fs.readdir(tempDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("removes its temporary file when rename fails", async () => {
    const directoryPath = path.join(tempDir, "target");
    await fs.mkdir(directoryPath);

    await expect(atomicWriteJson(directoryPath, { value: 1 })).rejects.toBeDefined();

    expect((await fs.readdir(tempDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
