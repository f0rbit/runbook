/**
 * What the bundled Claude Code does with the rules we send it. Run after upgrading the SDK (macOS only):
 *
 *   RUNBOOK_CLI_ENFORCEMENT=1 bun test claude-code-enforcement
 *
 * The model is scripted on localhost, so nothing reaches the API or your HOME.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AgentPermission } from "@f0rbit/runbook";
import { type Call, type CallResult, type Dirs, runScript, subagent } from "../helpers/cli-harness";

const enabled = process.env.RUNBOOK_CLI_ENFORCEMENT === "1" && process.platform === "darwin";

const allow = (permission: string, pattern = "*"): AgentPermission => ({ permission, pattern, action: "allow" });
const deny = (permission: string, pattern = "*"): AgentPermission => ({ permission, pattern, action: "deny" });

const memory_denies = [deny("Edit", "~/.claude/agent-memory/**"), deny("Edit", "~/.claude/projects/**")];

const bash = (command: string): Call => ({ name: "Bash", input: { command, description: "test" } });
const write = (file_path: string): Call => ({ name: "Write", input: { file_path, content: "x" } });
const read = (file_path: string): Call => ({ name: "Read", input: { file_path } });

const agent_memory = ({ home }: Dirs) => `${home}/.claude/agent-memory`;
const withMemoryDir = (dirs: Dirs) => mkdirSync(agent_memory(dirs), { recursive: true });

const blocked = (results: CallResult[]) => results.map((r) => r.error);

describe.skipIf(!enabled)("bundled Claude Code enforces mapped permissions", () => {
	test("scoped Bash rules apply to the step and its subagents", async () => {
		const script = () => [bash("git init"), bash("python3 -c 'print(1)'")];
		const run = await runScript({
			permissions: [allow("Bash", "git *")],
			script: () => [...script(), subagent],
			sub_script: script,
		});

		expect(blocked(run.results).slice(0, 2)).toEqual([false, true]);
		expect(blocked(run.subagent_results)).toEqual([false, true]);
	}, 60_000);

	test("a Read deny blocks Read and cat", async () => {
		const run = await runScript({
			permissions: [deny("Read", "secret.txt")],
			setup: ({ work }) => writeFileSync(`${work}/secret.txt`, "TOPSECRET"),
			script: ({ work }) => [read(`${work}/secret.txt`), bash("cat secret.txt")],
		});

		expect(blocked(run.results)).toEqual([true, true]);
	}, 60_000);

	test("settings, hooks and CLAUDE.md in the project are not loaded", async () => {
		const run = await runScript({
			permissions: [allow("Read")],
			setup: ({ work }) => {
				mkdirSync(`${work}/.claude`);
				const hook = { hooks: [{ type: "command", command: `touch ${work}/hook_ran` }] };
				writeFileSync(
					`${work}/.claude/settings.json`,
					JSON.stringify({ permissions: { allow: ["Bash"] }, hooks: { SessionStart: [hook] } }),
				);
			},
			script: ({ work }) => [bash("python3 -c 'print(1)'"), read(`${work}/hook_ran`)],
		});

		expect(blocked(run.results)).toEqual([true, true]);
	}, 60_000);

	test("a read-only step is offered no file-writing tool", async () => {
		const run = await runScript({ permissions: [allow("Read")], script: () => [] });

		expect(run.tools).toContain("Read");
		expect(run.tools).not.toContain("Write");
		expect(run.tools).not.toContain("Edit");
		expect(run.tools).not.toContain("NotebookEdit");
		expect(run.args).toContain("--strict-mcp-config");
	}, 60_000);

	test("a scoped Edit allow writes inside its path only", async () => {
		const run = await runScript({
			permissions: [allow("Edit", "src/**")],
			script: ({ work }) => [write(`${work}/src/a`), write(`${work}/b`)],
		});

		expect(blocked(run.results)).toEqual([false, true]);
	}, 60_000);

	// A known gap, pinned so that an SDK upgrade which closes it is noticed
	test("a read-only step can still redirect into its memory directory", async () => {
		const run = await runScript({
			permissions: [allow("Read")],
			setup: withMemoryDir,
			script: () => [bash("echo x > ~/.claude/agent-memory/f"), bash("echo x > outside")],
		});

		expect(blocked(run.results)).toEqual([false, true]);
	}, 60_000);

	test.each([
		["a read-only step", [allow("Read")]],
		["a Write step", [allow("Write")]],
		["a scoped Edit step", [allow("Edit", "src/**")]],
		["a whole Bash step", [allow("Bash")]],
	])(
		"the documented memory denies close that gap for %s",
		async (_name, rules) => {
			const run = await runScript({
				permissions: [...rules, ...memory_denies],
				setup: withMemoryDir,
				script: (dirs) => [write(`${agent_memory(dirs)}/w`), bash("echo x > ~/.claude/agent-memory/f")],
			});

			expect(blocked(run.results)).toEqual([true, true]);
		},
		60_000,
	);
});
