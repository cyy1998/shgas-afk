import { GitHubForgeAdapter, type GitHubForgeOptions } from "./github.ts";
import type { ForgeAdapter } from "./types.ts";

export * from "./github.ts";
export * from "./types.ts";

export function createForgeAdapter({
  kind,
  ...options
}: GitHubForgeOptions & { kind: ForgeAdapter["kind"] }): ForgeAdapter {
  if (kind === "github") return new GitHubForgeAdapter(options);
  throw new Error("Gitea ForgeAdapter 将在 Milestone 4 实现。");
}
