import { basename, dirname } from "node:path";
import { command } from "./command.ts";

export const nativeBinary = "agent-pr-alerts";

export function nativePlatform() {
  if (process.platform === "darwin" && process.arch === "arm64") return "macos-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  throw new Error("Native archives require macOS arm64 or Linux x64");
}

export function packNativeArchive(binary: string, archive: string) {
  if (basename(binary) !== nativeBinary) throw new Error(`Expected ${nativeBinary} binary`);
  command("tar", ["-czf", archive, "-C", dirname(binary), nativeBinary]);
}
