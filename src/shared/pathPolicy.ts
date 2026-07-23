import { promises as fs } from "node:fs";
import path from "node:path";

export function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedCandidate = path.resolve(candidate);
  const relative = path.relative(normalizedRoot, normalizedCandidate);

  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
}

export async function validateBoundDirectory(candidate: string, roots: string[]): Promise<string> {
  const realCandidate = await fs.realpath(candidate);
  const candidateStats = await fs.stat(realCandidate);

  if (!candidateStats.isDirectory()) {
    throw new Error("绑定路径必须是目录");
  }

  const realRoots = await Promise.all(roots.map((root) => fs.realpath(root)));
  if (!realRoots.some((root) => isPathInside(root, realCandidate))) {
    throw new Error("绑定路径不在允许的白名单目录中");
  }

  return realCandidate;
}
