#!/usr/bin/env node
// Termix MCP server: lets Claude control Termix through the official Termix CLI.
// No dependencies. Speaks MCP (JSON-RPC 2.0, newline-delimited) over stdio.
//
// Configuration (environment variables):
//   TERMIX_URL            Termix base URL (default http://127.0.0.1:30001, the desktop app's backend)
//   TERMIX_API_KEY        API key (tmx_...). If unset, read from the Windows user environment (HKCU\Environment).
//   TERMIX_CLI_PATH       Path to termix-cli.mjs (default: the copy bundled in the Termix AI plugin)
//   TERMIX_MCP_TIMEOUT_MS Per-command timeout (default 120000)

import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const SERVER_INFO = { name: "termix", version: "1.0.0" };
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_OUTPUT = 100_000;
const TIMEOUT_MS = Number(process.env.TERMIX_MCP_TIMEOUT_MS) || 120_000;

// ---------- configuration ----------

function resolveCliPath() {
  if (process.env.TERMIX_CLI_PATH) return process.env.TERMIX_CLI_PATH;
  const appData = process.env.APPDATA || path.join(process.env.HOME || "", ".config");
  return path.join(appData, "termix", "server-data", "plugins", ".unpacked", "ai", "dist", "vendor", "termix-cli.mjs");
}

function readWindowsUserEnv(name) {
  if (process.platform !== "win32") return undefined;
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Environment", "/v", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const m = out.match(new RegExp(`${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.*)`));
    return m ? m[1].trim() : undefined;
  } catch {
    return undefined;
  }
}

// Read lazily on each call so a key set after startup is picked up without a restart.
function termixEnv() {
  const env = { ...process.env };
  env.TERMIX_URL = env.TERMIX_URL || readWindowsUserEnv("TERMIX_URL") || "http://127.0.0.1:30001";
  if (!env.TERMIX_API_KEY) {
    const key = readWindowsUserEnv("TERMIX_API_KEY");
    if (key) env.TERMIX_API_KEY = key;
  }
  env.NO_COLOR = "1";
  return env;
}

// ---------- running the CLI ----------

function truncate(s) {
  return s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + `\n…[truncated ${s.length - MAX_OUTPUT} chars]` : s;
}

function runCli(args) {
  const cli = resolveCliPath();
  if (!existsSync(cli)) {
    return Promise.resolve({
      code: -1,
      stdout: "",
      stderr: `Termix CLI not found at ${cli}. Install the Termix "AI Assistant" plugin, or set TERMIX_CLI_PATH.`,
    });
  }
  return new Promise((resolve) => {
    // Arguments go straight to node, no shell, so nothing in them is interpreted locally.
    const child = spawn(process.execPath, [cli, "--json", ...args], {
      env: termixEnv(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill();
      stderr += `\n[termix-mcp] timed out after ${TIMEOUT_MS} ms`;
    }, TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(err) });
    });
  });
}

function toResult({ code, stdout, stderr }) {
  const parts = [];
  if (stdout.trim()) parts.push(stdout.trimEnd());
  if (stderr.trim()) parts.push(`[stderr]\n${stderr.trimEnd()}`);
  if (code !== 0) parts.push(`[exit code ${code}]`);
  if (code === 9) parts.push("The action is waiting for approval in Termix.");
  return {
    content: [{ type: "text", text: truncate(parts.join("\n\n") || "(no output)") }],
    isError: code !== 0 && code !== 9,
  };
}

// ---------- tools ----------

const str = (description) => ({ type: "string", description });
const HOST = str("Termix host id (see termix_hosts_list)");
const remote = (a) => `${a.hostId}:${a.path}`;
const kvArgs = (flag, obj) => Object.entries(obj || {}).flatMap(([k, v]) => [flag, `${k}=${v}`]);

// Commands the generic passthrough refuses: they print secrets or touch stored login state.
const BLOCKED = [
  ["login"], ["logout"], ["inject"], ["hosts", "export"], ["api-keys"], ["ssh"],
];

const TOOLS = [
  {
    name: "termix_whoami",
    description: "Show the Termix user the API key belongs to, and check that the connection works.",
    readOnly: true,
    inputSchema: { type: "object", properties: {} },
    args: () => ["whoami"],
  },
  {
    name: "termix_status",
    description: "Online/offline status of every host, or of one host.",
    readOnly: true,
    inputSchema: { type: "object", properties: { hostId: HOST } },
    args: (a) => ["status", ...(a.hostId ? [String(a.hostId)] : [])],
  },
  {
    name: "termix_hosts_list",
    description: "List the SSH hosts configured in Termix, optionally filtered by folder or tag.",
    readOnly: true,
    inputSchema: { type: "object", properties: { folder: str("Folder name"), tag: str("Tag") } },
    args: (a) => ["hosts", "list", ...(a.folder ? ["--folder", a.folder] : []), ...(a.tag ? ["--tag", a.tag] : [])],
  },
  {
    name: "termix_host_get",
    description: "Show one host's configuration (secrets are never printed).",
    readOnly: true,
    inputSchema: { type: "object", properties: { hostId: HOST }, required: ["hostId"] },
    args: (a) => ["hosts", "get", String(a.hostId)],
  },
  {
    name: "termix_exec",
    description: "Run a shell command on a host over SSH. Returns stdout/stderr and the remote exit code.",
    inputSchema: {
      type: "object",
      properties: { hostId: HOST, command: str("Shell command to run on the remote host") },
      required: ["hostId", "command"],
    },
    args: (a) => ["exec", String(a.hostId), a.command],
  },
  {
    name: "termix_fleets_list",
    description: "List fleets (groups of hosts).",
    readOnly: true,
    inputSchema: { type: "object", properties: {} },
    args: () => ["fleets", "list"],
  },
  {
    name: "termix_fleet_members",
    description: "List the hosts in a fleet.",
    readOnly: true,
    inputSchema: { type: "object", properties: { fleetId: str("Fleet id") }, required: ["fleetId"] },
    args: (a) => ["fleets", "members", String(a.fleetId)],
  },
  {
    name: "termix_fleet_exec",
    description: "Run a shell command on every host in a fleet.",
    inputSchema: {
      type: "object",
      properties: { fleetId: str("Fleet id"), command: str("Shell command") },
      required: ["fleetId", "command"],
    },
    args: (a) => ["fleets", "exec", String(a.fleetId), a.command],
  },
  {
    name: "termix_files_ls",
    description: "List a remote directory over SFTP.",
    readOnly: true,
    inputSchema: { type: "object", properties: { hostId: HOST, path: str("Remote directory path") }, required: ["hostId", "path"] },
    args: (a) => ["files", "ls", remote(a)],
  },
  {
    name: "termix_files_cat",
    description: "Print a remote file's contents over SFTP.",
    readOnly: true,
    inputSchema: { type: "object", properties: { hostId: HOST, path: str("Remote file path") }, required: ["hostId", "path"] },
    args: (a) => ["files", "cat", remote(a)],
  },
  {
    name: "termix_files_get",
    description: "Download a remote file to this computer.",
    inputSchema: {
      type: "object",
      properties: { hostId: HOST, path: str("Remote file path"), localPath: str("Local destination path (absolute recommended)") },
      required: ["hostId", "path"],
    },
    args: (a) => ["files", "get", remote(a), ...(a.localPath ? [a.localPath] : [])],
  },
  {
    name: "termix_files_put",
    description: "Upload a local file to a remote path.",
    inputSchema: {
      type: "object",
      properties: { localPath: str("Local file path"), hostId: HOST, path: str("Remote destination path") },
      required: ["localPath", "hostId", "path"],
    },
    args: (a) => ["files", "put", a.localPath, remote(a)],
  },
  {
    name: "termix_files_mkdir",
    description: "Create a remote directory.",
    inputSchema: { type: "object", properties: { hostId: HOST, path: str("Remote directory path") }, required: ["hostId", "path"] },
    args: (a) => ["files", "mkdir", remote(a)],
  },
  {
    name: "termix_files_rm",
    description: "Delete a remote file, or a directory when recursive is true.",
    destructive: true,
    inputSchema: {
      type: "object",
      properties: { hostId: HOST, path: str("Remote path"), recursive: { type: "boolean", default: false } },
      required: ["hostId", "path"],
    },
    args: (a) => ["files", "rm", ...(a.recursive ? ["--recursive"] : []), remote(a)],
  },
  {
    name: "termix_docker_ps",
    description: "List Docker containers on a host.",
    readOnly: true,
    inputSchema: { type: "object", properties: { hostId: HOST }, required: ["hostId"] },
    args: (a) => ["docker", "ps", String(a.hostId)],
  },
  {
    name: "termix_docker_logs",
    description: "Print a container's logs.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { hostId: HOST, containerId: str("Container id or name"), tail: { type: "integer", description: "Lines from the end", default: 200 } },
      required: ["hostId", "containerId"],
    },
    args: (a) => ["docker", "logs", "--tail", String(a.tail ?? 200), String(a.hostId), String(a.containerId)],
  },
  {
    name: "termix_docker_action",
    description: "Start, stop, restart, pause or unpause a container.",
    inputSchema: {
      type: "object",
      properties: {
        hostId: HOST,
        containerId: str("Container id or name"),
        action: { type: "string", enum: ["start", "stop", "restart", "pause", "unpause"] },
      },
      required: ["hostId", "containerId", "action"],
    },
    args: (a) => ["docker", a.action, String(a.hostId), String(a.containerId)],
  },
  {
    name: "termix_snippets_list",
    description: "List saved command snippets.",
    readOnly: true,
    inputSchema: { type: "object", properties: {} },
    args: () => ["snippets", "list"],
  },
  {
    name: "termix_snippet_run",
    description: "Run a saved snippet on a host.",
    inputSchema: {
      type: "object",
      properties: {
        snippetId: str("Snippet id"),
        hostId: HOST,
        inputs: { type: "object", additionalProperties: { type: "string" }, description: "Snippet variables NAME -> value" },
      },
      required: ["snippetId", "hostId"],
    },
    args: (a) => ["snippets", "run", String(a.snippetId), "--host", String(a.hostId), ...kvArgs("--input", a.inputs)],
  },
  {
    name: "termix_ops_list",
    description: "List the actions plugins offer (e.g. restart a container, wake a machine).",
    readOnly: true,
    inputSchema: { type: "object", properties: {} },
    args: () => ["ops", "list"],
  },
  {
    name: "termix_ops_describe",
    description: "Show what inputs an action needs.",
    readOnly: true,
    inputSchema: { type: "object", properties: { id: str("Action id") }, required: ["id"] },
    args: (a) => ["ops", "describe", a.id],
  },
  {
    name: "termix_ops_run",
    description: "Run a plugin action on one or more hosts. Use dryRun first. Changes may wait for approval in Termix.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Action id"),
        hostIds: { type: "array", items: { type: "string" }, description: "Host ids" },
        target: str("Item on each host, e.g. a container name"),
        inputs: { type: "object", description: "Action inputs as a JSON object" },
        dryRun: { type: "boolean", default: false },
        confirmDestructive: { type: "boolean", default: false, description: "Pass --yes for destructive actions" },
      },
      required: ["id"],
    },
    args: (a) => [
      "ops", "run", a.id,
      ...(a.hostIds || []).flatMap((h) => ["--host", String(h)]),
      ...(a.target ? ["--target", a.target] : []),
      ...(a.inputs ? ["--data", JSON.stringify(a.inputs)] : []),
      ...(a.dryRun ? ["--dry-run"] : []),
      ...(a.confirmDestructive ? ["--yes"] : []),
    ],
  },
  {
    name: "termix_ops_status",
    description: "Show the status of an action run.",
    readOnly: true,
    inputSchema: { type: "object", properties: { runId: str("Run id"), wait: { type: "boolean", default: false } }, required: ["runId"] },
    args: (a) => ["ops", "status", ...(a.wait ? ["--wait"] : []), String(a.runId)],
  },
  {
    name: "termix_plugins_list",
    description: "List the plugins installed on the Termix server.",
    readOnly: true,
    inputSchema: { type: "object", properties: {} },
    args: () => ["plugins", "list"],
  },
  {
    name: "termix_api",
    description: "Send an authenticated request to any Termix API route, including plugin routes under /plugin-api/<id>/.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        path: str("Route path, e.g. /host/db/host"),
        body: { description: "JSON request body" },
        query: { type: "object", additionalProperties: { type: "string" } },
      },
      required: ["method", "path"],
    },
    args: (a) => [
      "api", a.method, a.path,
      ...(a.body !== undefined ? ["--data", JSON.stringify(a.body)] : []),
      ...kvArgs("--query", a.query),
    ],
  },
  {
    name: "termix_cli",
    description:
      "Run any other Termix CLI command, given as an argument list (e.g. [\"tunnel\",\"list\"]). " +
      "login, logout, inject, ssh, api-keys and hosts export are refused.",
    inputSchema: {
      type: "object",
      properties: { args: { type: "array", items: { type: "string" } } },
      required: ["args"],
    },
    args: (a) => {
      const args = (a.args || []).map(String);
      const cmd = args.filter((x) => !x.startsWith("-"));
      for (const b of BLOCKED) {
        if (b.every((part, i) => cmd[i] === part)) throw new Error(`"${b.join(" ")}" is not allowed through termix_cli.`);
      }
      return args;
    },
  },
];

const toolByName = new Map(TOOLS.map((t) => [t.name, t]));

function listTools() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      readOnlyHint: !!t.readOnly,
      destructiveHint: !t.readOnly && !!t.destructive,
      openWorldHint: true,
    },
  }));
}

async function callTool(name, args) {
  const tool = toolByName.get(name);
  if (!tool) throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  for (const req of tool.inputSchema.required || []) {
    if (args?.[req] === undefined || args?.[req] === "") {
      return { content: [{ type: "text", text: `Missing required argument: ${req}` }], isError: true };
    }
  }
  let cliArgs;
  try {
    cliArgs = tool.args(args || {});
  } catch (err) {
    return { content: [{ type: "text", text: err.message }], isError: true };
  }
  return toResult(await runCli(cliArgs));
}

// ---------- JSON-RPC over stdio ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    let result;
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        result = {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            "Controls the user's Termix SSH manager. Start with termix_hosts_list to find host ids. " +
            "termix_exec, termix_fleet_exec, file writes/deletes, docker actions and termix_ops_run change remote systems: confirm with the user first.",
        };
        break;
      }
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: listTools() };
        break;
      case "tools/call":
        result = await callTool(params?.name, params?.arguments);
        break;
      default:
        if (!isRequest) return; // notifications such as notifications/initialized
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
    if (isRequest) send({ jsonrpc: "2.0", id, result });
  } catch (err) {
    if (isRequest) send({ jsonrpc: "2.0", id, error: { code: err.code || -32603, message: err.message } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  for (const m of Array.isArray(msg) ? msg : [msg]) handle(m);
});
rl.on("close", () => process.exit(0));
