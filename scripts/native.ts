import {resolve} from "node:path";
import {fileURLToPath} from "node:url";

const target=process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL("../prototype/target",import.meta.url));
export const nativeBinary=resolve(target,process.env.UNUSED_CHECK_RELEASE==="0"?"debug":"release",
  "unused-check-probe"+(process.platform==="win32"?".exe":""));
