import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";

export const fsWriteConfigSchema = z.object({
  path: z.string().min(1),
  contents: z.string(),
});

export type FsWriteConfig = z.infer<typeof fsWriteConfigSchema>;

export interface FsWriteResult {
  wrote: true;
  fullPath: string;
  bytes: number;
}

function splitPathSegments(inputPath: string): string[] {
  return inputPath.split(/[\\/]+/).filter((part) => part.length > 0);
}

function assertRelativeSafePath(inputPath: string): void {
  if (path.isAbsolute(inputPath)) {
    throw new Error("fs_write path must be relative");
  }
  const segments = splitPathSegments(inputPath);
  if (segments.length === 0) {
    throw new Error("fs_write path must not be empty");
  }
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error("fs_write path traversal is not allowed");
  }
}

async function ensureSafeDirectory(root: string, relativeDir: string): Promise<void> {
  const segments = splitPathSegments(relativeDir);
  let current = root;

  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new Error("fs_write cannot traverse symlink directories");
      }
      if (!stat.isDirectory()) {
        throw new Error("fs_write parent path exists and is not a directory");
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        await fs.mkdir(current, { recursive: false });
        continue;
      }
      throw err;
    }
  }
}

export function getRuntimeSandboxRoot(userId: string): string {
  return path.resolve(process.cwd(), "runtime_sandbox", userId);
}

export async function writeFileInRuntimeSandbox(
  userId: string,
  rawConfig: unknown
): Promise<FsWriteResult> {
  const config = fsWriteConfigSchema.parse(rawConfig);
  assertRelativeSafePath(config.path);

  const sandboxRoot = getRuntimeSandboxRoot(userId);
  await fs.mkdir(sandboxRoot, { recursive: true });

  const fullPath = path.resolve(sandboxRoot, config.path);
  const sandboxPrefix = `${sandboxRoot}${path.sep}`;
  if (!fullPath.startsWith(sandboxPrefix)) {
    throw new Error("fs_write path escapes sandbox root");
  }

  const parentDir = path.dirname(fullPath);
  const relativeParent = path.relative(sandboxRoot, parentDir);
  if (relativeParent && relativeParent !== ".") {
    await ensureSafeDirectory(sandboxRoot, relativeParent);
  }

  try {
    const stat = await fs.lstat(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error("fs_write target cannot be a symlink");
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }

  await fs.writeFile(fullPath, config.contents, "utf8");

  return {
    wrote: true,
    fullPath,
    bytes: Buffer.byteLength(config.contents, "utf8"),
  };
}
