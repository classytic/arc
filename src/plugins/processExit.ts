/**
 * Every way an arc app's process ends writes ONE `PROCESS_EXIT` line (code, cause) before it is gone.
 * Written with `writeSync`: an async logger loses lines on `process.exit`. A forced kill from outside
 * (Windows `taskkill /F` exits 1, SIGKILL) runs no JavaScript, so no line means killed. Install it from a
 * side-effect module the entry imports FIRST, so a config import that throws is a logged cause; set the
 * app's close with `setProcessExitClose` once it exists. Test: tests/plugins/process-exit.test.ts.
 */
import { writeSync } from "node:fs";

/** Why the process is ending: `cause` names the kind, the rest is its detail. */
export type ProcessExitCause = { cause: string } & Record<string, unknown>;

export interface ProcessExitReportOptions {
  /** How long the close may take before the process exits anyway. Default 10 000 ms. */
  delayMs?: number;
  /** Signals that shut down. Default SIGINT, SIGTERM, SIGHUP, SIGBREAK. */
  signals?: readonly NodeJS.Signals[];
  /** Where the line goes. Default stderr, synchronously. */
  write?: (line: string) => void;
}

let recorded: ProcessExitCause | undefined;
let installed = false;
let close: (() => Promise<void>) | undefined;

/** The first cause wins: the reason the process began to end, not the exit that finished it. */
export function recordExitCause(cause: ProcessExitCause): void {
  recorded ??= cause;
}

const errorFields = (err: unknown): Record<string, unknown> =>
  err instanceof Error
    ? { error: err.message, errorName: err.name, stack: err.stack }
    : { error: String(err) };

/**
 * The app's close (server, connections), run once on a signal or an uncaught error before exiting. Set once,
 * after `installProcessExitReport`; before it is set a shutdown exits at once. A second close throws.
 */
export function setProcessExitClose(fn: () => Promise<void>): void {
  if (!installed)
    throw new Error(
      "[arc] setProcessExitClose: installProcessExitReport has not run in this process.",
    );
  if (close) throw new Error("[arc] setProcessExitClose: a close is already set in this process.");
  close = fn;
}

/**
 * Installs the exit report and the one shutdown path: a signal (exit 0) or an uncaught error (exit 1)
 * runs the close set by `setProcessExitClose`, bounded by `delayMs`; `process.exit` called anywhere else
 * records its caller's stack. Once per process; a second call throws.
 */
export function installProcessExitReport(opts: ProcessExitReportOptions = {}): void {
  if (installed)
    throw new Error("[arc] installProcessExitReport: already installed in this process.");
  installed = true;
  const write = opts.write ?? ((line: string) => writeSync(2, line));
  const delayMs = opts.delayMs ?? 10_000;

  const exit = process.exit.bind(process);
  process.exit = ((code?: number | string | null) => {
    recordExitCause({ cause: "process.exit", stack: new Error("process.exit called").stack });
    return exit(code);
  }) as typeof process.exit;

  process.on("exit", (code) => {
    const line = {
      level: code === 0 ? "info" : "fatal",
      time: new Date().toISOString(),
      pid: process.pid,
      marker: "PROCESS_EXIT",
      code,
      ...(recorded ?? {
        cause: code === 0 ? "event loop drained" : "exit code set without a recorded cause",
      }),
    };
    try {
      write(`${JSON.stringify(line)}\n`);
    } catch {
      // stderr closed: nothing left to tell
    }
  });

  let closing = false;
  const shutDown = (cause: ProcessExitCause, code: number): void => {
    recordExitCause(cause);
    if (closing) {
      process.exitCode = 1;
      exit(1);
      return;
    }
    closing = true;
    if (!close) {
      exit(code);
      return;
    }
    const timer = setTimeout(() => {
      recordExitCause({ cause: "shutdown timed out", delayMs });
      exit(1);
    }, delayMs);
    timer.unref();
    close().then(
      () => exit(code),
      (err: unknown) => {
        recordExitCause({ cause: "close failed", ...errorFields(err) });
        exit(1);
      },
    );
  };

  const signals = opts.signals ?? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"];
  for (const signal of signals) process.on(signal, () => shutDown({ cause: "signal", signal }, 0));
  process.on("uncaughtException", (err) =>
    shutDown({ cause: "error", kind: "uncaughtException", ...errorFields(err) }, 1),
  );
  process.on("unhandledRejection", (reason) =>
    shutDown({ cause: "error", kind: "unhandledRejection", ...errorFields(reason) }, 1),
  );
}
