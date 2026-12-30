// Runs the SDK's bundled Claude Code against a scripted model on localhost. The CLI gets a
// throwaway HOME, an environment built from nothing and, through sandbox-exec, no outside network
// and no writes under the real HOME
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { AgentPermission } from "@f0rbit/runbook";
import { ClaudeCodeExecutor } from "../../src/providers/claude-code";

export type Call = { name: string; input: Record<string, unknown> };
export type CallResult = { call: Call; error: boolean; text: string };
export type Dirs = { home: string; work: string };
export type Script = (dirs: Dirs) => Call[];
export type Run = Dirs & {
	results: CallResult[];
	subagent_results: CallResult[];
	tools: string[];
	args: string[];
};

// biome-ignore lint/suspicious/noExplicitAny: the Messages API request body is only picked apart here
type Body = any;

/** Stands in a call's input for the plan file, whose name Claude Code picks at random */
export const PLAN_FILE = "$PLAN_FILE";

// userInfo() reads the account, so this stays the real HOME when $HOME has been changed
const PROFILE = `(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(deny file-write* (subpath ${JSON.stringify(userInfo().homedir)}))`;

// Each of these points Claude Code somewhere it writes
const WRITABLE = ["HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_REMOTE_MEMORY_DIR", "CLAUDE_COWORK_MEMORY_PATH_OVERRIDE"];

const reply = (model: string, call: Call | undefined, id: number, plan_file = PLAN_FILE) => {
	const block = call ? { type: "tool_use", id: `toolu_${id}`, name: call.name, input: {} } : { type: "text", text: "" };
	const delta = call
		? { type: "input_json_delta", partial_json: JSON.stringify(call.input).replaceAll(PLAN_FILE, plan_file) }
		: { type: "text_delta", text: "done" };
	const usage = { input_tokens: 1, output_tokens: 1 };
	const message = { id: `msg_${id}`, type: "message", role: "assistant", model, content: [], usage };
	const events = [
		{ type: "message_start", message: { ...message, stop_reason: null, stop_sequence: null } },
		{ type: "content_block_start", index: 0, content_block: block },
		{ type: "content_block_delta", index: 0, delta },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage },
		{ type: "message_stop" },
	];
	return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
};

const fakeModel = (main: Call[], sub: Call[], run: Pick<Run, "results" | "subagent_results" | "tools">) => {
	let id = 0;
	let plan_file: string | undefined;
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({ input_tokens: 1 });
			const body = (await request.json()) as Body;
			plan_file ??= JSON.stringify(body).match(/[^ "`\\]+\/plans\/[a-z-]+\.md/)?.[0];
			const marker = JSON.stringify(body.messages).match(/SCRIPT:(main|sub):/)?.[1];
			// Side requests such as title generation carry no tools
			if (!marker || !body.tools?.length) return reply(body.model, undefined, ++id);

			const script = marker === "main" ? main : sub;
			const results = marker === "main" ? run.results : run.subagent_results;
			if (marker === "main" && run.tools.length === 0) run.tools.push(...body.tools.map((t: Body) => t.name));

			const turn = body.messages.filter((m: Body) => m.role === "assistant").length;
			const call = script[turn - 1];
			const last = body.messages.at(-1).content;
			const result = Array.isArray(last) ? last.find((c: Body) => c.type === "tool_result") : undefined;
			if (call && result) results.push({ call, error: !!result.is_error, text: JSON.stringify(result.content) });

			return reply(body.model, script[turn], ++id, plan_file);
		},
	});
};

export const subagent: Call = {
	name: "Agent",
	input: { description: "sub", prompt: "SCRIPT:sub: go", subagent_type: "general-purpose", run_in_background: false },
};

export async function runScript(opts: {
	permissions: AgentPermission[] | undefined;
	script: Script;
	sub_script?: Script;
	setup?: (dirs: Dirs) => void;
	env?: (dirs: Dirs) => Record<string, string>;
	/** Working directory relative to HOME, for one that must sit inside it */
	work_in_home?: string;
}): Promise<Run> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runbook-cli-")));
	const home = join(root, "home");
	const dirs = { home, work: opts.work_in_home ? join(home, opts.work_in_home) : join(root, "work") };
	mkdirSync(dirs.home);
	mkdirSync(dirs.work, { recursive: true });
	writeFileSync(join(root, "net.sb"), PROFILE);
	opts.setup?.(dirs);

	const run: Run = { ...dirs, results: [], subagent_results: [], tools: [], args: [] };
	const server = fakeModel(opts.script(dirs), opts.sub_script?.(dirs) ?? [], run);

	const created = await ClaudeCodeExecutor.create({
		env: {
			PATH: process.env.PATH,
			TMPDIR: root,
			HOME: dirs.home,
			ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
			ANTHROPIC_API_KEY: "sk-ant-not-a-key",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			...opts.env?.(dirs),
		},
		query: ({ prompt, options }) =>
			query({
				prompt,
				options: {
					...options,
					spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
						run.args = args;
						const outside = WRITABLE.find((name) => env[name] !== undefined && !env[name].startsWith(dirs.home));
						if (env.HOME === undefined || outside) {
							throw new Error(`refusing to run Claude Code: ${outside ?? "HOME"} is not inside the temporary HOME`);
						}
						return spawn("sandbox-exec", ["-f", join(root, "net.sb"), command, ...args], {
							cwd,
							signal,
							env,
							stdio: ["pipe", "pipe", "ignore"],
						});
					},
				},
			}),
	});
	if (!created.ok) throw new Error(created.error.kind);

	const session = await created.value.createSession({ working_directory: dirs.work, permissions: opts.permissions });
	if (!session.ok) throw new Error(session.error.kind);
	const response = await created.value
		.prompt(session.value.id, { text: "SCRIPT:main: go", timeout_ms: 30_000 })
		.finally(() => {
			server.stop(true);
			rmSync(root, { recursive: true, force: true });
		});
	if (!response.ok) throw new Error(JSON.stringify(response.error));
	return run;
}
