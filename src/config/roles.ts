import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { type RoleDefinition, type RoleSlotName, roleDefinitionSchema } from "./control-plane.ts";
import { type RepoManifest, resolveBaselinePath } from "./repo-manifest.ts";

export type ResolvedRoles = Record<RoleSlotName, RoleDefinition>;
type RoleOverrides = Partial<ResolvedRoles>;

export const BUILTIN_DEFAULT_ROLES = {
  light: { model: "gpt-6.2-sol", effort: "medium" },
  standard: { model: "gpt-6.2-sol", effort: "high" },
  deep: { model: "gpt-6.2-sol", effort: "xhigh" },
  reviewStandards: { model: "gpt-6.2-astra", effort: "xhigh" },
  reviewSpec: { model: "gpt-6.2-astra", effort: "xhigh" },
  repair: { model: "gpt-6.2-sol", effort: "xhigh" },
} as const satisfies ResolvedRoles;

const TOML_ROLE_FILES: [RoleSlotName, string][] = [
  ["light", "implementer-light.toml"],
  ["standard", "implementer-standard.toml"],
  ["deep", "implementer-deep.toml"],
  ["reviewStandards", "standards-reviewer.toml"],
  ["reviewSpec", "spec-reviewer.toml"],
  ["repair", "repair.toml"],
];

async function loadTomlRole(baselineDir: string, dir: string, file: string): Promise<RoleDefinition> {
  const path = await resolveBaselinePath(baselineDir, join(dir, file));
  const text = await Bun.file(path).text();
  let raw: object;
  try {
    raw = Bun.TOML.parse(text);
  } catch {
    throw new Error(`角色文件 ${file} 的 TOML 格式无效`);
  }

  const role = roleDefinitionSchema.safeParse({
    model: "model" in raw ? raw.model : undefined,
    effort: "model_reasoning_effort" in raw ? raw.model_reasoning_effort : undefined,
  });
  if (!role.success) {
    throw new Error(`角色文件 ${file} 必须提供 model 和有效的 model_reasoning_effort（low、medium、high、xhigh）`);
  }
  return role.data;
}

export async function resolveRoles({
  baselineDir,
  manifest,
  controlPlaneDefaultRoles,
}: {
  baselineDir: string;
  manifest: RepoManifest;
  controlPlaneDefaultRoles: RoleOverrides;
}): Promise<ResolvedRoles> {
  const { agents } = manifest;
  let repoRoles: RoleOverrides;
  if (agents.source === "inline") {
    repoRoles = agents.roles;
  } else {
    const dir = await resolveBaselinePath(baselineDir, agents.dir);
    const entries = await readdir(dir);
    repoRoles = {};
    for (const [slot, file] of TOML_ROLE_FILES) {
      if (slot !== "repair" || entries.includes(file)) {
        repoRoles[slot] = await loadTomlRole(baselineDir, agents.dir, file);
      }
    }
  }

  const resolved = { ...BUILTIN_DEFAULT_ROLES, ...controlPlaneDefaultRoles, ...repoRoles };
  return {
    ...resolved,
    repair: repoRoles.repair ?? controlPlaneDefaultRoles.repair ?? resolved.deep,
  };
}
