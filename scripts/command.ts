import { spawnSync } from "node:child_process";

export function command(program: string, args: string[], cwd?: string) {
  const result = spawnSync(program, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} failed (${result.status ?? result.signal})`);
}
