import type { Options as SDKOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Result } from "@f0rbit/corpus";
import { err, ok } from "@f0rbit/corpus";
import type { AgentError, AgentPermission } from "@f0rbit/runbook";

export type PermissionOptions = Pick<
	SDKOptions,
	"allowedTools" | "disallowedTools" | "permissionMode" | "settingSources"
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

export const mapPermissions = (permissions: AgentPermission[] | undefined): Result<PermissionOptions, AgentError> => {
	if (!permissions?.length) return ok({});

	const rejected = permissions.flatMap((rule) => {
		const reason = unenforceable(rule);
		return reason ? [{ rule, reason }] : [];
	})[0];
	if (rejected) return err({ kind: "unsupported_permission", ...rejected });

	const rulesFor = (action: AgentPermission["action"]) => {
		const rules = permissions.filter((p) => p.action === action).map(toSdkRule);
		return rules.length > 0 ? rules : undefined;
	};
	const allowed = rulesFor("allow");
	const disallowed = rulesFor("deny");

	// Filesystem settings can add allow rules or a looser default mode, so none are loaded
	return ok({
		permissionMode: "dontAsk",
		settingSources: [],
		...(allowed ? { allowedTools: allowed } : {}),
		...(disallowed ? { disallowedTools: disallowed } : {}),
	});
};
