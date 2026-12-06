const githubUrl = /^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+\/(pull|issues)\/[1-9][0-9]*$/;

export function isTargetUrl(text: string): boolean {
  return githubUrl.test(text);
}

// Observes a deliberately narrow subset of shell syntax. Never run or expand it.
export function createdTarget(command: string, stdout: string): string | undefined {
  if (command.length > 16_384 || /[\r\n]/.test(command)) return;
  const match = /^\s*gh\s+(pr|issue)\s+create(?=\s|$)/.exec(command);
  if (!match) return;
  let quote = "";
  let escape = false;
  for (const ch of command.slice(match[0].length)) {
    if (escape) { escape = false; continue; }
    if (quote === "'") { if (ch === "'") quote = ""; continue; }
    if (ch === "\\") { escape = true; continue; }
    if (ch === "$" || ch === "`") return;
    if (quote === '"') { if (ch === '"') quote = ""; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (";&|<>()".includes(ch)) return;
  }
  if (quote || escape) return;
  const links = stdout.split(/\r?\n/).map(line => line.trim()).filter(isTargetUrl);
  if (links.length !== 1) return;
  return githubUrl.exec(links[0])?.[1] === (match[1] === "pr" ? "pull" : "issues")
    ? links[0] : undefined;
}
