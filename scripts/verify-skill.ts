import { readFileSync } from "node:fs";
import { join } from "node:path";

export function verifySkill(invoke: (...args: string[]) => string, skillsRoot: string) {
  const guide = readFileSync(new URL("../docs/agent-guide.md", import.meta.url), "utf8");
  if (invoke("skill", "show") !== guide) {
    throw new Error("Binary did not print the embedded agent guide");
  }
  const stub = readFileSync(new URL("../skills/agent-pr-alerts/SKILL.md", import.meta.url));
  invoke("skill", "install", "--dir", skillsRoot);
  if (!readFileSync(join(skillsRoot, "agent-pr-alerts", "SKILL.md")).equals(stub)) {
    throw new Error("Binary did not install the bundled skill stub");
  }
}
