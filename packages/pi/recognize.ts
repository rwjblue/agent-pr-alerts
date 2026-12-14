const numberedUrl = /^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+\/(pull|issues)\/[1-9][0-9]*$/;
const commitUrl = /^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+\/commit\/[a-fA-F0-9]{40}$/;

export function isCommitTarget(text: string): boolean {
  if (!text.startsWith("https://")) return /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+@[a-fA-F0-9]{40}$/.test(text);
  const url = URL.parse(text);
  return !!url && !url.username && !url.password &&
    commitUrl.test(url.origin + "/" + url.pathname.replace(/^\/+|\/+$/g, ""));
}

export function isTargetUrl(text: string): boolean {
  return numberedUrl.test(text) || commitUrl.test(text);
}

// Read words from one simple command. Never run or expand shell source. Null is
// a whole, double-quoted variable: one argument whose value we cannot inspect.
function shellWords(command: string): (string | null)[] | undefined {
  if (command.length > 16_384) return;
  const words: (string | null)[] = [];
  let word = "";
  let started = false;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === quote) quote = ""; else word += ch;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === "\n") { i++; continue; }
      if (!next) return;
      if (!quote || '$`"\\'.includes(next)) { word += next; i++; }
      else word += ch;
      started = true;
      continue;
    }
    if (ch === "$" || ch === "`") return;
    if (quote) {
      if (ch === quote) quote = ""; else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (ch === '"' && !started) {
        const variable = /^"\$(?:[a-zA-Z_]\w*|\{[a-zA-Z_]\w*\})"(?=(?:\\\n)*(?:[ \t\n]|$))/.exec(command.slice(i));
        if (variable) { words.push(null); i += variable[0].length - 1; continue; }
      }
      quote = ch;
      started = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (started) words.push(word);
      word = "";
      started = false;
      continue;
    }
    if (ch === "\n" && /^[ \t\n]*$/.test(command.slice(i + 1))) break;
    if ("\r\n;&|<>()*?[]{}~\0".includes(ch) || (ch === "#" && !started)) return;
    word += ch;
    started = true;
  }
  if (quote) return;
  if (started) words.push(word);
  return words;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function jsonObject(value: string): Record<string, unknown> | undefined {
  try { return object(JSON.parse(value)); } catch { return; }
}

function prInRepo(url: unknown, repo: string): string | undefined {
  if (typeof url !== "string" || url !== url.trim() || !numberedUrl.test(url)) return;
  if (url.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/pull/`)) return url;
}

function restCreate(args: (string | null)[], output: string): string | undefined {
  let endpoint: string | undefined;
  let method: string | undefined;
  let hasBody = false;
  let jq = false;
  const options = {
    "-X": "method", "--method": "method", "--hostname": "host", "--input": "input",
    "-f": "field", "-F": "field", "--raw-field": "field", "--field": "field", "-q": "jq", "--jq": "jq",
  } as const;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) return;
    if (!arg.startsWith("-")) {
      if (endpoint) return;
      endpoint = arg;
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (!Object.hasOwn(options, name)) return;
    const option = options[name as keyof typeof options];
    const value = equals === -1 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value === "") return;
    if (option === "method") {
      if (method !== undefined || value !== "POST") return;
      method = value;
    } else if (option === "host") {
      if (value !== "github.com") return;
    } else if (option === "jq") {
      if (jq || value !== ".html_url") return;
      jq = true;
    } else if (value !== null) hasBody = true;
  }
  const repo = /^\/?repos\/([a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+)\/pulls$/.exec(endpoint ?? "")?.[1];
  // gh api defaults to POST when supplied fields or an input file.
  if (!repo || (!method && !hasBody)) return;
  if (jq) return prInRepo(output.trim(), repo);
  const row = jsonObject(output);
  const url = prInRepo(row?.html_url, repo);
  return url && row?.number === Number(url.split("/").at(-1)) ? url : undefined;
}

export function createdTarget(command: string, stdout: string): string | undefined {
  let words = shellWords(command);
  // The known RTK pass-through, not arbitrary wrappers, shell lists, or pipes.
  if (words?.[0] === "rtk" && words[1] === "bypass") words = words.slice(2);
  if (words?.[0] !== "gh") return;
  if (words[1] === "api") return restCreate(words.slice(2), stdout);
  const kind = words[1] === "pr" ? "pull" : words[1] === "issue" ? "issues" : undefined;
  if (!kind || words[2] !== "create") return;
  const links = stdout.split(/\r?\n/).map(line => line.trim()).filter(line => numberedUrl.test(line));
  if (links.length === 1 && numberedUrl.exec(links[0])?.[1] === kind) return links[0];
}

type ToolResult = {
  toolName: string;
  input: Record<string, unknown>;
  isError: boolean;
  structuredContent?: unknown;
  content: ReadonlyArray<{ type: string; text?: string }>;
};

function textOutput(event: ToolResult): string {
  return event.content.filter(item => item.type === "text").map(item => item.text).join("\n");
}

function bashOutput(event: ToolResult): string | undefined {
  const data = object(event.structuredContent);
  if (!data) return textOutput(event);
  if (data.exit_code === 0 && data.truncated === false && typeof data.output === "string") return data.output;
}

export function commentUrlKey(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/(?:pull|issues)\/([1-9]\d*)#issuecomment-([1-9]\d*)$/.exec(value);
  // Pull requests and issues share numbering; either path can link to a conversation comment.
  if (match) return `${match[1].toLowerCase()}#${match[2]}:${match[3]}`;
}

export function postedCommentKey(event: ToolResult): string | undefined {
  if (event.isError || event.toolName !== "bash" || typeof event.input.command !== "string") return;
  let words = shellWords(event.input.command);
  if (words?.[0] === "rtk" && words[1] === "bypass") words = words.slice(2);
  if (words?.[0] !== "gh" || (words[1] !== "pr" && words[1] !== "issue") || words[2] !== "comment") return;
  for (let i = 3; i < words.length; i++) {
    const arg = words[i];
    if (arg === null) return; // An opaque argument could be a mutation flag, not a comment body.
    if (arg === "--") break;
    if (/^--(?:edit-last|delete-last|create-if-none)(?:=|$)/.test(arg)) return;
    // These options consume the next argument, even if quoted or spelled like a flag.
    if (["-b", "--body", "-F", "--body-file", "--attach", "-R", "--repo"].includes(arg)) i++;
  }
  return commentUrlKey(bashOutput(event)?.trim());
}

export function createdToolTarget(event: ToolResult): string | undefined {
  if (event.isError) return;
  if (event.toolName === "bash" && typeof event.input.command === "string") {
    const output = bashOutput(event);
    return output === undefined ? undefined : createdTarget(event.input.command, output);
  }
  const data = object(event.structuredContent);
  if (!/^mcp__[\w]+__create_pull_request$/.test(event.toolName)) return;
  const { owner, repo } = event.input;
  if (typeof owner !== "string" || !/^[a-zA-Z0-9-]+$/.test(owner) ||
      typeof repo !== "string" || !/^[a-zA-Z0-9_.-]+$/.test(repo)) return;
  // Pi wraps the original MCP result, including its own structuredContent.
  // Older servers only emit a minimal JSON text block with a `url` field.
  if (data?.isError === true) return;
  const structured = data?.structuredContent;
  const row = structured === undefined ? jsonObject(textOutput(event)) : object(structured);
  if (typeof row?.id !== "string" || !/^[1-9][0-9]*$/.test(row.id)) return;
  return prInRepo(structured === undefined ? row.url : row.html_url, `${owner}/${repo}`);
}
