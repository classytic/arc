/** Child process for process-exit.test.ts: installs the exit report, then ends the way argv[2] names. */
import { installProcessExitReport, setProcessExitClose } from "../../../src/plugins/processExit.ts";

installProcessExitReport();
setProcessExitClose(async () => {});

const scenario = process.argv[2];
if (scenario === "library-exit") {
  // A dependency that ends the process itself, saying nothing.
  process.exit(1);
} else if (scenario === "unhandled-rejection") {
  void Promise.reject(new Error("A VAT leg dated 2026-12 cannot be moved to 2027-01"));
  setTimeout(() => {}, 5_000);
} else if (scenario === "uncaught-exception") {
  setTimeout(() => {
    throw new Error("subscriber blew up");
  }, 0);
  setTimeout(() => {}, 5_000);
}
// 'drain': nothing keeps the loop alive.
