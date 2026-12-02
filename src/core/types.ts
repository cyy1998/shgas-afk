import type { RepoConventions, ResolvedTimeouts } from "../config/index.ts";
import type { ForgeAdapter, WorkItemDecision, WorkItemKind } from "../forge/index.ts";
import type { ExecFn, RemoteIdentity } from "../git/index.ts";
import type { AgentProviders, SessionFactory } from "../sandbox/index.ts";
import type { EventSink, PhaseKind } from "./events.ts";

export type AfkGitContext = {
  cloneDir: string;
  worktreesDir: string;
  logsDir: string;
  remote: string;
  baseBranch: string;
  baselineSha: string;
  gitUrl: string;
  gitRemoteTimeoutSec?: number;
  remoteIdentity?: RemoteIdentity;
  allowInsecureHttp?: boolean;
  token?: string;
  execFn?: ExecFn;
  forbiddenEnvKeys?: readonly string[];
};

export type WorkItemScope = { kind: WorkItemKind; branch: string };

export type AfkOptions = {
  repoId: string;
  git: AfkGitContext;
  forge: ForgeAdapter;
  conventions?: RepoConventions;
  issueNumber?: number;
  specNumber?: number;
  /** Scope admitted before Daemon image preparation. */
  pinnedScope?: WorkItemScope;
  maxSpecs?: number;
  timeouts?: Pick<ResolvedTimeouts, "phaseTimeoutSec" | "idleTimeoutSec">;
  draft?: boolean;
  agents: AgentProviders;
  createSession: (ctx: Parameters<SessionFactory>[0] & { runId: string }) => ReturnType<SessionFactory>;
  acquireSandboxSlot?: (phase: PhaseKind, signal: AbortSignal) => Promise<{ release(): void }>;
  throwInfrastructureErrors?: boolean;
  manifestPromptsDir?: string;
  builtinPromptsDir?: string;
  writableBoundaries?: readonly string[];
  eventSink?: EventSink;
  signal?: AbortSignal;
  shutdownTimeoutSec?: number;
  /** Stops dispatch while letting in-flight Phases finish. */
  drainSignal?: AbortSignal;
};

export type DeliveredSpec = { spec: number; kind: WorkItemKind; branch: string; prUrl: string; tickets: number[] };
export type PausedSpec = { spec: number; reason: string };
export type StoppedSpec = {
  spec: number;
  reason: Extract<WorkItemDecision, { status: "skip" }>["reason"] | "aborted" | "drained" | "scope_changed";
};
export type AfkResult = { delivered: DeliveredSpec[]; paused: PausedSpec[]; stopped: StoppedSpec[] };
