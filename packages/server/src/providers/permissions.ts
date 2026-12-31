import type { Options as SDKOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Result } from "@f0rbit/corpus";
import { err, ok } from "@f0rbit/corpus";
import type { AgentError, AgentPermission } from "@f0rbit/runbook";
import { type Environment, memoryGuard } from "./memory";

export type PermissionOptions = Pick<
	SDKOptions,
	"allowedTools" | "disallowedTools" | "permissionMode" | "settingSources" | "settings" | "strictMcpConfig"
>;

// A deny rule naming a tool the SDK does not know blocks nothing, so a typo must not get through
const TOOLS = new Set([
	"Agent",
	"AskUserQuestion",
	"Bash",
	"CronCreate",
	"CronDelete",
	"CronList",
	"Edit",
	"EnterPlanMode",
	"EnterWorktree",
	"ExitPlanMode",
	"ExitWorktree",
	"Glob",
	"Grep",
	"KillShell",
	"ListMcpResourcesTool",
	"LSP",
	"Monitor",
	"NotebookEdit",
	"PowerShell",
	"PushNotification",
	"Read",
	"ReadMcpResourceTool",
	"RemoteTrigger",
	"ScheduleWakeup",
	"SendMessage",
	"Skill",
	"Task",
	"TaskCreate",
	"TaskGet",
	"TaskList",
	"TaskOutput",
	"TaskStop",
	"TaskUpdate",
	"TodoWrite",
	"ToolSearch",
	"WebFetch",
	"WebSearch",
	"Write",
]);

const MCP_TOOL = /^mcp__[A-Za-z0-9_-]+(__\*)?$/;

const SCOPED_TOOLS = new Set(["Bash", "Edit", "Read", "WebFetch"]);

const PATH_VIA_EDIT = new Set(["Write", "NotebookEdit"]);

const PATH_TOOLS = new Set(["Edit", "Read"]);

const unenforceable = (rule: AgentPermission): string | undefined => {
	const { permission, pattern, action } = rule;
	if (action === "ask") return "ask needs an interactive approver, which agent steps do not have";
	if (action !== "allow" && action !== "deny") return `unknown action "${action}"`;
	if (!TOOLS.has(permission) && !MCP_TOOL.test(permission)) return `unknown tool "${permission}"`;
	if (pattern.trim() === "") return 'empty pattern; use "*" for the whole tool';
	if (pattern === "*") return undefined;
	if (PATH_VIA_EDIT.has(permission)) return `path patterns on ${permission} never match; use an Edit rule`;
	if (!SCOPED_TOOLS.has(permission)) return `${permission} takes no pattern; only "*" is enforced`;
	// The SDK accepts each of these forms and then matches nothing, which would leave a deny rule inert
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is rejected
	if (pattern !== pattern.trim() || /[\x00-\x1f]/.test(pattern)) {
		return "surrounding whitespace and control characters are not supported in a pattern";
	}
	if (PATH_TOOLS.has(permission) && /^[!#]|\\$/.test(pattern)) {
		return 'a path pattern cannot start with "!" or "#", or end with a backslash';
	}
	if (permission === "Bash" && /^(|.*\*.*):\*$/.test(pattern)) {
		return '":*" needs a literal command prefix before it, as in "git log:*"';
	}
	if (/[()]/.test(pattern)) return "parentheses in a pattern cannot be passed to the SDK safely";
	if (/^\s*(command|file_path|path|url)\s*:/.test(pattern)) {
		return 'the SDK ignores "command:", "file_path:", "path:" and "url:" rules';
	}
	if (permission === "WebFetch" && !/^domain:[A-Za-z0-9*.-]+$/.test(pattern)) {
		return 'WebFetch patterns must be "domain:<host>"';
	}
	return undefined;
};

const toSdkRule = ({ permission, pattern }: AgentPermission): string =>
	pattern === "*" ? permission : `${permission}(${pattern})`;

const WRITE_TOOLS = ["Write", "Edit", "NotebookEdit"];

const notAllowed = (tools: string[], allows: AgentPermission[]): string[] =>
	tools.filter((tool) => !allows.some((p) => p.permission === tool));

// File-writing tools a step was not allowed are removed outright. A path-scoped Edit allow also covers
// Write and NotebookEdit, so denying any of them would cancel it
const unallowedWriters = (allows: AgentPermission[]): string[] => {
	if (allows.some((p) => p.permission === "Edit" && p.pattern !== "*")) return [];
	return notAllowed(WRITE_TOOLS, allows);
};

// These leave lasting changes with no allow rule: scheduled jobs a later session runs (RemoteTrigger's
// are on the claude.ai account) and git worktrees
const LASTING_TOOLS = ["CronCreate", "CronDelete", "EnterWorktree", "RemoteTrigger"];

export const mapPermissions = (
	permissions: AgentPermission[] | undefined,
	env: Environment = process.env,
): Result<PermissionOptions, AgentError> => {
	if (!permissions?.length) return ok({});

	const rejected = permissions.flatMap((rule) => {
		const reason = unenforceable(rule);
		return reason ? [{ rule, reason }] : [];
	})[0];
	if (rejected) return err({ kind: "unsupported_permission", ...rejected });

	const memory = memoryGuard(env);
	if (!memory.ok) return memory;

	const allows = permissions.filter((p) => p.action === "allow");
	const denies = permissions.filter((p) => p.action === "deny");
	const allowed = allows.map(toSdkRule);
	const removed = [...unallowedWriters(allows), ...notAllowed(LASTING_TOOLS, allows)];
	const disallowed = [...new Set([...denies.map(toSdkRule), ...removed, ...memory.value.deny])];
	// Strict mode skips claude.ai connectors, the only MCP servers these sessions would otherwise load
	const uses_mcp = allows.some((p) => p.permission.startsWith("mcp__"));

	// Filesystem settings can add allow rules or a looser default mode, so none are loaded
	return ok({
		permissionMode: "dontAsk",
		settingSources: [],
		// User settings can move auto memory even when settings are not loaded; this outranks them
		settings: { autoMemoryDirectory: memory.value.auto_memory_directory },
		disallowedTools: disallowed,
		...(uses_mcp ? {} : { strictMcpConfig: true }),
		...(allowed.length > 0 ? { allowedTools: allowed } : {}),
	});
};
