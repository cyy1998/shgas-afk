import { dlopen, read } from "bun:ffi";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { getSystemErrorName } from "node:util";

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

export async function acquireRepoLock(lockPath: string): Promise<{ release(): Promise<void> }> {
  await mkdir(dirname(lockPath), { recursive: true });
  const lock = acquireExistingRepoLock(lockPath);
  return {
    async release() {
      lock.release();
    },
  };
}

export function acquireExistingRepoLock(lockPath: string): { release(): void } {
  if (process.platform !== "linux") throw new Error("仓库锁需要 Linux flock(2)。");
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  let libc: ReturnType<typeof openLibc> | undefined;
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`仓库锁路径必须为普通文件：${lockPath}`);
    libc = openLibc();
    const { flock, __errno_location } = libc.symbols;
    if (flock(fd, LOCK_EX_NB) !== 0) {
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
