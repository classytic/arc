/** The side-effect module an app imports FIRST: the report is installed before any config import runs. */
import { installProcessExitReport } from "../../../src/plugins/processExit.ts";

installProcessExitReport();
