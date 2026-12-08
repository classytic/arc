/** The report installed first; the app sets its close once it has a server, then is stopped by argv[2]. */
import "./exit-report-first.ts";
import { setProcessExitClose } from "../../../src/plugins/processExit.ts";

setProcessExitClose(async () => {
  process.stderr.write("CLOSED\n");
});
if (process.argv[2] === "set-twice") {
  setProcessExitClose(async () => {});
} else {
  setTimeout(() => {
    throw new Error("after the server started");
  }, 0);
  setTimeout(() => {}, 5_000);
}
