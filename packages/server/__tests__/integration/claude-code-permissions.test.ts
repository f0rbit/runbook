import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options as SDKOptions } from "@anthropic-ai/claude-agent-sdk";
import { ok } from "@f0rbit/corpus";
import type { AgentPermission } from "@f0rbit/runbook";
import { agent, defineWorkflow } from "@f0rbit/runbook";
import { z } from "zod";
import { createEngine } from "../../src/engine";
import { ClaudeCodeExecutor, type ClaudeCodeExecutorOpts } from "../../src/providers/claude-code";
import { mapPermissions } from "../../src/providers/permissions";

const rule = (permission: string, pattern: string, action: AgentPermission["action"]): AgentPermission => ({
	permission,
	pattern,
	action,
});

const env = { HOME: "/nonexistent/home" };
const pinned = { autoMemoryDirectory: "/nonexistent/home/.claude/projects" };
const locked = { permissionMode: "dontAsk" as const, settingSources: [], strictMcpConfig: true, settings: pinned };
const no_writes = ["Write", "Edit", "NotebookEdit"];
const lasting = ["CronCreate", "CronDelete", "EnterWorktree", "RemoteTrigger"];
const project_files = [
	"Edit(//**/.claude/agent-memory/**)",
	"Edit(//**/.claude/agent-memory-local/**)",
	"Edit(//**/.claude/launch.json)",
];
const under = (root: string) => ["agent-memory", "plans", "projects"].map((name) => `Edit(/${root}/${name}/**)`);
const memory = [...under("/nonexistent/home/.claude"), ...project_files];

const mapped = (...rules: AgentPermission[]) => mapPermissions(rules, env);

/** An executor that records what it would send to the SDK. These tests never start the real one */
const recordingExecutor = async (opts: ClaudeCodeExecutorOpts = { env }) => {
	const sent: SDKOptions[] = [];
	const executor = await ClaudeCodeExecutor.create({
		...opts,
		query: ({ options }) => {
			sent.push(options);
			return Object.assign((async function* () {})(), { close: () => {} });
		},
	});
	if (!executor.ok) throw new Error("executor");
	return { executor: executor.value, sent };
};

const optionsSentFor = async (permissions: AgentPermission[] | undefined, opts?: ClaudeCodeExecutorOpts) => {
	const { executor, sent } = await recordingExecutor(opts);
	const session = await executor.createSession({ permissions });
	if (!session.ok) throw new Error(session.error.kind);
	await executor.prompt(session.value.id, { text: "hi" });
	return sent[0];
};

describe("mapPermissions", () => {
	test("no permissions leaves SDK options untouched", () => {
		expect(mapPermissions(undefined)).toEqual(ok({}));
		expect(mapPermissions([])).toEqual(ok({}));
	});

	test("wildcard pattern means the whole tool", () => {
		expect(mapped(rule("Read", "*", "allow"), rule("Write", "*", "deny"))).toEqual(
			ok({ ...locked, allowedTools: ["Read"], disallowedTools: [...no_writes, ...lasting, ...memory] }),
		);
	});

	test("scoped allow keeps its pattern", () => {
		expect(mapped(rule("Bash", "git *", "allow"))).toEqual(
			ok({ ...locked, allowedTools: ["Bash(git *)"], disallowedTools: [...no_writes, ...lasting, ...memory] }),
		);
	});

	test("scoped deny keeps its pattern", () => {
		expect(mapped(rule("Bash", "git push *", "deny"))).toEqual(
			ok({ ...locked, disallowedTools: ["Bash(git push *)", ...no_writes, ...lasting, ...memory] }),
		);
	});

	test("allow and deny on the same tool are both passed through", () => {
		expect(mapped(rule("Bash", "*", "allow"), rule("Bash", "rm *", "deny"))).toEqual(
			ok({ ...locked, allowedTools: ["Bash"], disallowedTools: ["Bash(rm *)", ...no_writes, ...lasting, ...memory] }),
		);
	});

	test("path, domain and MCP rules", () => {
		expect(
			mapped(
				rule("Edit", "src/**", "allow"),
				rule("WebFetch", "domain:example.com", "allow"),
				rule("mcp__github__get_issue", "*", "allow"),
			),
		).toEqual(
			ok({
				permissionMode: "dontAsk",
				settingSources: [],
				settings: pinned,
				allowedTools: ["Edit(src/**)", "WebFetch(domain:example.com)", "mcp__github__get_issue"],
				disallowedTools: [...lasting, ...memory],
			}),
		);
	});

	test("accepts a command prefix and every listed tool name", () => {
		expect(mapped(rule("Bash", "git log:*", "deny")).ok).toBe(true);
		expect(mapped(rule("ScheduleWakeup", "*", "deny")).ok).toBe(true);
	});

	test.each([
		["ask", rule("Bash", "*", "ask"), "ask"],
		["empty pattern", rule("Bash", "", "allow"), "empty"],
		["blank pattern", rule("Bash", "  ", "deny"), "empty"],
		["unknown tool", rule("bash", "*", "deny"), "unknown tool"],
		["tool glob", rule("*", "*", "deny"), "unknown tool"],
		["pattern on a tool without specifiers", rule("WebSearch", "foo", "deny"), "pattern"],
		["path pattern on Write", rule("Write", "src/**", "deny"), "Edit"],
		["WebFetch without domain:", rule("WebFetch", "https://example.com", "allow"), "domain:"],
		["parameter syntax", rule("Bash", "command:rm *", "deny"), "command:"],
		["parentheses", rule("Bash", "echo $(date)", "allow"), "parentheses"],
		["rule injection", rule("Bash", "ls),Write(*", "allow"), "parentheses"],
		["a removed tool name", rule("BashOutput", "*", "deny"), "unknown tool"],
		["leading space", rule("Read", " secret.txt", "deny"), "whitespace"],
		["newline", rule("Bash", "git *\nrm *", "deny"), "control"],
		["negated path", rule("Read", "!secret.txt", "deny"), "path pattern"],
		["comment path", rule("Edit", "#notes", "deny"), "path pattern"],
		["trailing backslash", rule("Read", "secret.txt\\", "deny"), "path pattern"],
		["empty command prefix", rule("Bash", ":*", "deny"), "prefix"],
		["wildcard command prefix", rule("Bash", "*:*", "deny"), "prefix"],
		["unknown action", rule("Bash", "*", "block" as AgentPermission["action"]), "action"],
	])("rejects %s, naming the rule and why", (_name, bad, why) => {
		const result = mapped(rule("Read", "*", "allow"), bad);

		expect(result.ok).toBe(false);
		if (result.ok || result.error.kind !== "unsupported_permission") return;
		expect(result.error.rule).toEqual(bad);
		expect(result.error.reason).toContain(why);
	});
});

const optionsFor = (...rules: AgentPermission[]) => {
	const result = mapped(...rules);
	if (!result.ok) throw new Error(result.error.kind);
	return result.value;
};

describe("write tools a step was not allowed", () => {
	test.each([
		["no write rule", [rule("Read", "*", "allow")], ["Write", "Edit", "NotebookEdit"]],
		["only a deny rule", [rule("WebFetch", "*", "deny")], ["WebFetch", "Write", "Edit", "NotebookEdit"]],
		["a Bash allow", [rule("Bash", "git *", "allow")], ["Write", "Edit", "NotebookEdit"]],
		["an Edit deny", [rule("Edit", "*", "deny")], ["Edit", "Write", "NotebookEdit"]],
		["a scoped Edit deny", [rule("Edit", "src/**", "deny")], ["Edit(src/**)", "Write", "Edit", "NotebookEdit"]],
		["a Write allow", [rule("Write", "*", "allow")], ["Edit", "NotebookEdit"]],
		["an Edit allow", [rule("Edit", "*", "allow")], ["Write", "NotebookEdit"]],
		["a NotebookEdit allow", [rule("NotebookEdit", "*", "allow")], ["Write", "Edit"]],
		["Write and Edit allows", [rule("Write", "*", "allow"), rule("Edit", "*", "allow")], ["NotebookEdit"]],
	])("with %s, denies the others outright", (_name, rules, denied) => {
		expect(optionsFor(...rules).disallowedTools).toEqual([...denied, ...lasting, ...memory]);
	});

	// An Edit path rule also governs Write and NotebookEdit, so denying either tool would cancel it
	test.each([
		["alone", []],
		["with a Write allow", [rule("Write", "*", "allow")]],
		["with an Edit allow", [rule("Edit", "*", "allow")]],
	])("with a scoped Edit allow %s, denies only memory", (_name, others) => {
		expect(optionsFor(rule("Edit", "src/**", "allow"), ...others).disallowedTools).toEqual([...lasting, ...memory]);
	});

	test("keeps the step's own denies beside a scoped Edit allow", () => {
		const options = optionsFor(rule("Edit", "src/**", "allow"), rule("Write", "*", "deny"));

		expect(options.disallowedTools).toEqual(["Write", ...lasting, ...memory]);
	});
});

describe("tools that leave lasting changes", () => {
	test("are removed unless allowed by name, whatever else is", () => {
		const options = optionsFor(rule("Edit", "src/**", "allow"), rule("CronCreate", "*", "allow"));

		expect(options.disallowedTools).toEqual(["CronDelete", "EnterWorktree", "RemoteTrigger", ...memory]);
	});
});

describe("MCP servers", () => {
	test("are limited to the SDK's own unless an MCP tool is allowed", () => {
		expect(optionsFor(rule("Read", "*", "allow")).strictMcpConfig).toBe(true);
		expect(optionsFor(rule("mcp__github__get_issue", "*", "deny")).strictMcpConfig).toBe(true);
	});

	test.each(["mcp__github", "mcp__github__*", "mcp__github__get_issue"])("load when %s is allowed", (tool) => {
		expect(optionsFor(rule(tool, "*", "allow")).strictMcpConfig).toBeUndefined();
	});
});

const deniedFor = (environment: Record<string, string>) => {
	const result = mapPermissions([rule("Read", "*", "allow")], environment);
	if (!result.ok) throw new Error(result.error.kind);
	return result.value.disallowedTools?.filter((tool) => ![...no_writes, ...lasting].includes(tool));
};

describe("memory directories", () => {
	test("move with CLAUDE_CONFIG_DIR, spaces included", () => {
		const environment = { ...env, CLAUDE_CONFIG_DIR: "/nonexistent/my claude, v2" };

		expect(deniedFor(environment)).toEqual([...under("/nonexistent/my claude, v2"), ...project_files]);
		expect(mapPermissions([rule("Read", "*", "allow")], environment)).toMatchObject({
			value: { settings: { autoMemoryDirectory: "/nonexistent/my claude, v2/projects" } },
		});
	});

	test("include the remote and cowork overrides", () => {
		const environment = {
			...env,
			CLAUDE_CODE_REMOTE_MEMORY_DIR: "/nonexistent/remote",
			CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: "/nonexistent/cowork/",
		};

		expect(deniedFor(environment)).toEqual([
			...under("/nonexistent/home/.claude"),
			...under("/nonexistent/remote"),
			"Edit(//nonexistent/cowork/**)",
			...project_files,
		]);
	});

	test("are denied both as written and as resolved through a symlink", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "runbook-memory-")));
		mkdirSync(join(root, "real"));
		symlinkSync(join(root, "real"), join(root, "link"));

		const denied = deniedFor({ CLAUDE_CONFIG_DIR: join(root, "link") });
		rmSync(root, { recursive: true, force: true });

		expect(denied).toEqual(expect.arrayContaining([...under(join(root, "link")), ...under(join(root, "real"))]));
	});

	test.each([
		["a relative config dir", { CLAUDE_CONFIG_DIR: ".claude" }],
		["an empty config dir", { CLAUDE_CONFIG_DIR: "" }],
		["a relative remote memory dir", { CLAUDE_CODE_REMOTE_MEMORY_DIR: "memory" }],
		["a glob character", { CLAUDE_CONFIG_DIR: "/nonexistent/a*b" }],
		["a question mark", { CLAUDE_CONFIG_DIR: "/nonexistent/a?b" }],
		["a bracket", { CLAUDE_CONFIG_DIR: "/nonexistent/[a]" }],
		["a parenthesis", { HOME: "/nonexistent/home (old)" }],
		["a backslash", { CLAUDE_CONFIG_DIR: "/nonexistent/a\\b" }],
		["a newline", { CLAUDE_CONFIG_DIR: "/nonexistent/a\nb" }],
	])("fail the session with %s", async (_name, extra) => {
		const { executor } = await recordingExecutor({ env: { ...env, ...extra } });

		const session = await executor.createSession({ permissions: [rule("Read", "*", "allow")] });

		expect(session).toMatchObject({ ok: false, error: { kind: "session_failed" } });
		if (session.ok || session.error.kind !== "session_failed") return;
		expect(session.error.cause).toContain("memory");
	});

	test("are not examined for a step without permissions", () => {
		expect(mapPermissions([], { CLAUDE_CONFIG_DIR: "relative" })).toEqual(ok({}));
	});
});

describe("ClaudeCodeExecutor.createSession permissions", () => {
	test("refuses a session it cannot enforce", async () => {
		const { executor } = await recordingExecutor();

		const session = await executor.createSession({ permissions: [rule("Bash", "git *", "ask")] });

		expect(session.ok).toBe(false);
		if (session.ok) return;
		expect(session.error.kind).toBe("unsupported_permission");
	});

	test("engine reports the rejected rule as a step error", async () => {
		const { executor, sent } = await recordingExecutor();

		const Schema = z.object({ success: z.boolean() });
		const step = agent({
			id: "guarded",
			input: Schema,
			output: Schema,
			prompt: () => "never sent",
			mode: "build",
			agent_opts: { permissions: [rule("Bash", "git *", "ask")] },
		});
		const workflow = defineWorkflow(Schema)
			.pipe(step, (input) => input)
			.done("guarded-workflow", Schema);

		const result = await createEngine({ providers: { agent: executor } }).run(workflow, { success: true });

		expect(result.ok).toBe(false);
		if (result.ok || result.error.kind !== "step_failed") return;
		expect(result.error.error.kind).toBe("agent_error");
		if (result.error.error.kind !== "agent_error") return;
		expect(result.error.error.cause).toContain('(ask Bash "git *")');
		expect(sent).toHaveLength(0);
	});
});

describe("ClaudeCodeExecutor.prompt SDK options", () => {
	test.each([
		["no permissions", undefined],
		["an empty permission list", []],
	])("with %s, restricts nothing", async (_name, permissions) => {
		const options = await optionsSentFor(permissions, {});

		expect(Object.keys(options ?? {})).toEqual(["sessionId"]);
	});

	test("with permissions, isolates the session from settings and auto memory", async () => {
		const options = await optionsSentFor([rule("Bash", "git log *", "allow")]);

		expect(options).toMatchObject({ ...locked, allowedTools: ["Bash(git log *)"] });
		expect(options?.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
		expect(options?.env?.HOME).toBe(env.HOME);
	});

	test("with no environment given, starts Claude Code with this process's", async () => {
		const options = await optionsSentFor([rule("Read", "*", "allow")], {});

		expect(options?.env?.PATH).toBe(process.env.PATH);
	});
});
