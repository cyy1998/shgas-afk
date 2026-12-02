import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ForgeAdapter } from "../forge/index.ts";
import { runCommand } from "../git/index.ts";

export const unexpectedWorkItemMethods: Pick<
  ForgeAdapter,
  "listReadyWorkItems" | "readWorkItemSummary" | "readWorkItem" | "pauseWorkItem"
> = {
  listReadyWorkItems: async () => {
    throw new Error("Unexpected Work Item discovery");
  },
  readWorkItemSummary: async () => {
    throw new Error("Unexpected Work Item summary read");
  },
  readWorkItem: async () => {
    throw new Error("Unexpected Work Item read");
  },
  pauseWorkItem: async () => {
    throw new Error("Unexpected Work Item pause");
  },
};

export async function rejection(operation: () => Promise<unknown>): Promise<Error> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("Expected the operation to reject");
}

export const git = (cwd: string, ...args: string[]) => runCommand("git", args, cwd);

export async function initRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await git(path, "init", "--initial-branch=main");
  await configureCommits(path);
}

export async function configureCommits(path: string): Promise<void> {
  await git(path, "config", "user.name", "AFK Fixture");
  await git(path, "config", "user.email", "afk@example.invalid");
  await git(path, "config", "commit.gpgsign", "false");
  await git(path, "config", "core.hooksPath", "/dev/null");
}

export async function commitFile(cwd: string, file: string, contents: string, message: string): Promise<string> {
  await writeFile(join(cwd, file), contents);
  await git(cwd, "add", "--", file);
  await git(cwd, "commit", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}
