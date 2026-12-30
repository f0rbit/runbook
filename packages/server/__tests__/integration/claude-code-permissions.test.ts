import { describe, expect, test } from "bun:test";
import type { Options as SDKOptions } from "@anthropic-ai/claude-agent-sdk";
import { ok } from "@f0rbit/corpus";
import type { AgentPermission } from "@f0rbit/runbook";
import { agent, defineWorkflow } from "@f0rbit/runbook";
import { z } from "zod";
import { createEngine } from "../../src/engine";
import { ClaudeCodeExecutor } from "../../src/providers/claude-code";
import { mapPermissions } from "../../src/providers/permissions";

const rule = (permission: string, pattern: string, action: AgentPermission["action"]): AgentPermission => ({
	permission,
	pattern,
	action,
});

const locked = { permissionMode: "dontAsk" as const, settingSources: [] };

const mapped = (...rules: AgentPermission[]) => mapPermissions(rules);

/** An executor that records what it would send to the SDK. These tests never start the real one */
const recordingExecutor = async () => {
	const sent: SDKOptions[] = [];
	const executor = await ClaudeCodeExecutor.create({
		query: ({ options }) => {
			sent.push(options);
			return Object.assign((async function* () {})(), { close: () => {} });
		},
	});
	if (!executor.ok) throw new Error("executor");
	return { executor: executor.value, sent };
};

const optionsSentFor = async (permissions: AgentPermission[] | undefined) => {
	const { executor, sent } = await recordingExecutor();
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
			ok({ ...locked, allowedTools: ["Read"], disallowedTools: ["Write"] }),
		);
	});

	test("scoped allow keeps its pattern", () => {
		expect(mapped(rule("Bash", "git *", "allow"))).toEqual(ok({ ...locked, allowedTools: ["Bash(git *)"] }));
	});

	test("scoped deny keeps its pattern", () => {
		expect(mapped(rule("Bash", "git push *", "deny"))).toEqual(
			ok({ ...locked, disallowedTools: ["Bash(git push *)"] }),
		);
	});

	test("allow and deny on the same tool are both passed through", () => {
		expect(mapped(rule("Bash", "*", "allow"), rule("Bash", "rm *", "deny"))).toEqual(
			ok({ ...locked, allowedTools: ["Bash"], disallowedTools: ["Bash(rm *)"] }),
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
			ok({ ...locked, allowedTools: ["Edit(src/**)", "WebFetch(domain:example.com)", "mcp__github__get_issue"] }),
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
		const options = await optionsSentFor(permissions);

		expect(Object.keys(options ?? {})).toEqual(["sessionId"]);
	});

	test("with permissions, isolates the session from settings and auto memory", async () => {
		const options = await optionsSentFor([rule("Bash", "git log *", "allow")]);

		expect(options).toMatchObject({ ...locked, allowedTools: ["Bash(git log *)"] });
		expect(options?.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
		expect(options?.env?.PATH).toBe(process.env.PATH);
	});
});
