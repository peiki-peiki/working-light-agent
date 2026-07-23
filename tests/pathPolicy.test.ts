import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isPathInside, validateBoundDirectory } from "../src/shared/pathPolicy";

let tempDir = "";

describe("path policy", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-light-path-policy-"));
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("treats the root itself and its descendants as inside", () => {
    const root = path.join(tempDir, "repo");

    expect(isPathInside(root, root)).toBe(true);
    expect(isPathInside(root, path.join(root, "project"))).toBe(true);
  });

  it("rejects parent paths and paths that only share the root prefix", () => {
    const root = path.join(tempDir, "repo");

    expect(isPathInside(root, tempDir)).toBe(false);
    expect(isPathInside(root, path.join(tempDir, "repo-other"))).toBe(false);
  });

  it("allows a directory under a real allowlist root and returns its real path", async () => {
    const root = path.join(tempDir, "repo");
    const candidate = path.join(root, "project");
    await fs.mkdir(candidate, { recursive: true });

    await expect(validateBoundDirectory(candidate, [root])).resolves.toBe(await fs.realpath(candidate));
    await expect(validateBoundDirectory(root, [root])).resolves.toBe(await fs.realpath(root));
  });

  it("rejects a symlink under an allowlist root when it points outside", async () => {
    const root = path.join(tempDir, "repo");
    const external = path.join(tempDir, "external");
    const linkedDirectory = path.join(root, "linked");
    await fs.mkdir(root);
    await fs.mkdir(external);
    await fs.symlink(external, linkedDirectory, process.platform === "win32" ? "junction" : "dir");

    await expect(validateBoundDirectory(linkedDirectory, [root])).rejects.toThrow("白名单");
  });

  it("rejects a directory when the allowlist is empty", async () => {
    const candidate = path.join(tempDir, "project");
    await fs.mkdir(candidate);

    await expect(validateBoundDirectory(candidate, [])).rejects.toThrow("白名单");
  });

  it("propagates errors for paths that do not exist", async () => {
    const missing = path.join(tempDir, "missing");

    await expect(validateBoundDirectory(missing, [tempDir])).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects file paths", async () => {
    const file = path.join(tempDir, "project.txt");
    await fs.writeFile(file, "content", "utf8");

    await expect(validateBoundDirectory(file, [tempDir])).rejects.toThrow("绑定路径必须是目录");
  });
});
