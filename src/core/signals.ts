type ShutdownSignal = "SIGINT" | "SIGTERM";
type ExitCode = 130 | 143;
type SignalOptions = {
  log?: (message: string) => void;
  forceExit?: (code: ExitCode) => void;
};

const exitCodes = { SIGINT: 130, SIGTERM: 143 } as const;

export function createSignalCoordinator({ log = console.error, forceExit = process.exit }: SignalOptions = {}) {
  const controller = new AbortController();
  let received: ShutdownSignal | undefined;

  function handleSignal(name: ShutdownSignal): void {
    if (received) {
      if (name === "SIGINT") forceExit(exitCodes.SIGINT);
      return;
    }
    received = name;
    controller.abort(new Error(`收到 ${name}，正在停止 Sandcastle AFK。`));
    log(`收到 ${name}，等待在途沙箱退出并清理。再次发送 SIGINT 可强制退出。`);
  }

  return {
    signal: controller.signal,
    getReceivedSignal: () => received,
    getExitCode: () => (received ? exitCodes[received] : undefined),
    handleSignal,
  };
}

export function installSignalHandlers(options?: SignalOptions) {
  const { handleSignal, ...coordinator } = createSignalCoordinator(options);
  const onInt = () => handleSignal("SIGINT");
  const onTerm = () => handleSignal("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  return {
    ...coordinator,
    dispose() {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    },
  };
}
