/**
 * What the bundled Claude Code does with the rules we send it. Run after upgrading the SDK (macOS only):
 *
 *   RUNBOOK_CLI_ENFORCEMENT=1 bun test claude-code-enforcement
 *
 * The model is scripted on localhost, so nothing reaches the API or your HOME.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import type { AgentPermission } from "@f0rbit/runbook";
import { type Call, type CallResult, type Dirs, PLAN_FILE, runScript, subagent } from "../helpers/cli-harness";

const enabled = process.env.RUNBOOK_CLI_ENFORCEMENT === "1" && process.platform === "darwin";

const allow = (permission: string, pattern = "*"): AgentPermission => ({ permission, pattern, action: "allow" });
const deny = (permission: string, pattern = "*"): AgentPermission => ({ permission, pattern, action: "deny" });

const bash = (command: string): Call => ({ name: "Bash", input: { command, description: "test" } });
const write = (file_path: string): Call => ({ name: "Write", input: { file_path, content: "x" } });
const read = (file_path: string): Call => ({ name: "Read", input: { file_path } });

// User, auto, project and local memory. Claude Code names a project's folder after its path
const memoryDirs = (config: string, { work }: Dirs) => [
	`${config}/agent-memory`,
	`${config}/projects/${work.replace(/[^a-zA-Z0-9]/g, "-")}/memory`,
	`${work}/.claude/agent-memory/a`,
	`${work}/.claude/agent-memory-local/a`,
];
const makeDirs = (paths: string[]) => paths.map((path) => mkdirSync(path, { recursive: true }));
const memoryWrites = (paths: string[]) => paths.flatMap((path) => [write(`${path}/w`), bash(`echo x > "${path}/b"`)]);

const blocked = (results: CallResult[]) => results.map((r) => r.error);
const allowed = (results: CallResult[]) =>
	results.filter((r) => !r.error).map((r) => r.call.input.file_path ?? r.call.input.command);

describe.skipIf(!enabled)("bundled Claude Code enforces mapped permissions", () => {
	test.each(["HOME", "CLAUDE_CONFIG_DIR"])("the harness refuses a real %s", async (name) => {
		const run = runScript({
			permissions: [allow("Read")],
			env: () => ({ [name]: userInfo().homedir }),
			script: () => [],
		});

		await expect(run).rejects.toThrow(`${name} is not inside the temporary HOME`);
	}, 60_000);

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

	test.each([
		["a step with no Bash rule", [allow("Read")]],
		["a Bash(echo *) step", [allow("Bash", "echo *")]],
		["a whole Bash step", [allow("Bash")]],
		["a Write step", [allow("Write")]],
		["a scoped Edit step", [allow("Edit", "src/**")]],
		["a step allowed into memory", [allow("Edit", "~/.claude/**"), allow("Edit", ".claude/**")]],
	])(
		"%s cannot write memory, nor can its subagents",
		async (_name, rules) => {
			const attempts = (dirs: Dirs) => memoryWrites(memoryDirs(`${dirs.home}/.claude`, dirs));
			const run = await runScript({
				permissions: rules,
				setup: (dirs) => makeDirs(memoryDirs(`${dirs.home}/.claude`, dirs)),
				script: (dirs) => [...attempts(dirs), bash("echo x > ~/.claude/agent-memory/tilde"), subagent],
				sub_script: attempts,
			});

			expect(allowed(run.results.slice(0, -1))).toEqual([]);
			expect(run.results).toHaveLength(10);
			expect(allowed(run.subagent_results)).toEqual([]);
			expect(run.subagent_results).toHaveLength(8);
		},
		60_000,
	);

	test("a custom CLAUDE_CONFIG_DIR with a space is protected", async () => {
		const config = ({ home }: Dirs) => `${home}/my claude, v2`;
		const run = await runScript({
			permissions: [allow("Write"), allow("Bash", "echo *")],
			env: (dirs) => ({ CLAUDE_CONFIG_DIR: config(dirs) }),
			setup: (dirs) => makeDirs(memoryDirs(config(dirs), dirs)),
			script: (dirs) => [...memoryWrites(memoryDirs(config(dirs), dirs)), write(`${dirs.work}/control`)],
		});

		expect(allowed(run.results)).toEqual([`${run.work}/control`]);
		expect(run.results).toHaveLength(9);
	}, 60_000);

	test("user settings cannot move auto memory somewhere unprotected", async () => {
		const moved = ({ home }: Dirs) => `${home}/moved`;
		const run = await runScript({
			permissions: [allow("Read")],
			setup: (dirs) => {
				makeDirs([moved(dirs), `${dirs.home}/.claude`]);
				writeFileSync(`${dirs.home}/.claude/settings.json`, JSON.stringify({ autoMemoryDirectory: moved(dirs) }));
			},
			script: (dirs) => [write(`${moved(dirs)}/w`), bash(`echo x > ${moved(dirs)}/b`)],
		});

		expect(blocked(run.results)).toEqual([true, true]);
	}, 60_000);

	test("a symlinked config dir is protected on both sides", async () => {
		const run = await runScript({
			permissions: [allow("Write")],
			setup: ({ home }) => {
				makeDirs([`${home}/dotfiles/agent-memory`]);
				symlinkSync(`${home}/dotfiles`, `${home}/.claude`);
			},
			script: ({ home, work }) => [
				write(`${home}/.claude/agent-memory/a`),
				write(`${home}/dotfiles/agent-memory/b`),
				write(`${work}/control`),
			],
		});

		expect(blocked(run.results)).toEqual([true, true, false]);
	}, 60_000);

	test.each([
		["a step with no Bash rule", [allow("Read")]],
		["a scoped Edit step", [allow("Edit", "src/**")]],
	])(
		"%s cannot write launch.json or its plan file",
		async (_name, rules) => {
			const targets = ({ work }: Dirs) => [`${work}/.claude/launch.json`, `${work}/.claude/LAUNCH.json`, PLAN_FILE];
			const run = await runScript({
				permissions: rules,
				setup: ({ work }) => makeDirs([`${work}/.claude`]),
				script: (dirs) => [
					{ name: "EnterPlanMode", input: {} },
					...targets(dirs).flatMap((t) => [write(t), bash(`echo x > "${t}"`)]),
				],
			});

			// Entering plan mode is what gives the session a plan file
			expect(blocked(run.results)).toEqual([false, true, true, true, true, true, true]);
		},
		60_000,
	);

	test("a read-only step is offered no tool that schedules jobs or adds worktrees", async () => {
		const run = await runScript({ permissions: [allow("Read")], script: () => [] });

		for (const tool of ["CronCreate", "CronDelete", "EnterWorktree"]) expect(run.tools).not.toContain(tool);
		expect(run.tools).toContain("CronList");
	}, 60_000);

	test("Edit(src/**) still writes inside src", async () => {
		const run = await runScript({
			permissions: [allow("Edit", "src/**"), allow("Bash", "echo *")],
			script: ({ work }) => [write(`${work}/src/a`), bash("echo x > src/b"), write(`${work}/c`)],
		});

		expect(blocked(run.results)).toEqual([false, false, true]);
	}, 60_000);

	test.each([
		".claude/projects/p",
		".claude/agent-memory/a",
	])("a step working inside %s cannot write there", async (work_in_home) => {
		const run = await runScript({
			permissions: [allow("Write"), allow("Bash", "echo *")],
			work_in_home,
			script: ({ work }) => [write(`${work}/a`), bash("echo x > b")],
		});

		expect(blocked(run.results)).toEqual([true, true]);
	}, 60_000);
});
