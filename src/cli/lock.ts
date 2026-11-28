import { dlopen, read } from "bun:ffi";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { getSystemErrorName } from "node:util";

const LOCK_SH_NB = 5;
const LOCK_EX_NB = 6;
const LOCK_UN = 8;

function openLibc() {
  return dlopen("libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
}

export class RepoLockBusyError extends Error {
  constructor(lockPath: string) {
    super(`仓库已被其他 shgas-afk 进程锁定：${lockPath}`);
    this.name = "RepoLockBusyError";
  }
}

export async function acquireRepoLock(lockPath: string) {
  await mkdir(dirname(lockPath), { recursive: true });
  return acquireLock(lockPath, LOCK_EX_NB);
}

export async function acquireDaemonLock(lockPath: string, mode: "daemon" | "standalone") {
  await mkdir(dirname(lockPath), { recursive: true });
  try {
    return acquireLock(lockPath, mode === "daemon" ? LOCK_EX_NB : LOCK_SH_NB);
  } catch (error) {
    if (!(error instanceof RepoLockBusyError)) throw error;
    const message =
      mode === "standalone"
        ? "Daemon 正在运行，请使用 shgas-afk ctl trigger 或先停止 Daemon。"
        : `无法获取 ${lockPath}，另一个 Daemon 或独立 CLI 正在运行。`;
    throw new Error(message, { cause: error });
  }
}

function acquireLock(lockPath: string, mode: number): { release(): void } {
  if (process.platform !== "linux") throw new Error("仓库锁需要 Linux flock(2)。");
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  let libc: ReturnType<typeof openLibc> | undefined;
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`仓库锁路径必须为普通文件：${lockPath}`);
    libc = openLibc();
    const { flock, __errno_location } = libc.symbols;
    if (flock(fd, mode) !== 0) {
      const errnoAddress = __errno_location();
      const code = errnoAddress === null ? "未知错误" : getSystemErrorName(-read.i32(errnoAddress));
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        throw new RepoLockBusyError(lockPath);
      }
      throw new Error(`无法获取仓库锁 ${lockPath}（${code}）。`);
    }

    const library = libc;
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        try {
          flock(fd, LOCK_UN);
          closeSync(fd);
        } finally {
          library.close();
        }
      },
    };
  } catch (error) {
    try {
      closeSync(fd);
    } finally {
      libc?.close();
    }
    throw error;
  }
}
