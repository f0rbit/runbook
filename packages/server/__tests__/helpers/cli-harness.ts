// Runs the SDK's bundled Claude Code against a scripted model on localhost. The CLI gets a
// throwaway HOME, an environment built from nothing and, through sandbox-exec, no outside network
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

const PROFILE = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))';

const reply = (model: string, call: Call | undefined, id: number) => {
	const block = call ? { type: "tool_use", id: `toolu_${id}`, name: call.name, input: {} } : { type: "text", text: "" };
	const delta = call
		? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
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
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({ input_tokens: 1 });
			const body = (await request.json()) as Body;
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

			return reply(body.model, script[turn], ++id);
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
}): Promise<Run> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runbook-cli-")));
	const dirs = { home: join(root, "home"), work: join(root, "work") };
	mkdirSync(dirs.home);
	mkdirSync(dirs.work);
	writeFileSync(join(root, "net.sb"), PROFILE);
	opts.setup?.(dirs);

	const run: Run = { ...dirs, results: [], subagent_results: [], tools: [], args: [] };
	const server = fakeModel(opts.script(dirs), opts.sub_script?.(dirs) ?? [], run);

	const created = await ClaudeCodeExecutor.create({
		query: ({ prompt, options }) =>
			query({
				prompt,
				options: {
					...options,
					spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
						run.args = args;
						const from_executor = env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
						return spawn("sandbox-exec", ["-f", join(root, "net.sb"), command, ...args], {
							cwd,
							signal,
							stdio: ["pipe", "pipe", "ignore"],
							env: {
								PATH: process.env.PATH,
								TMPDIR: root,
								HOME: dirs.home,
								ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
								ANTHROPIC_API_KEY: "sk-ant-not-a-key",
								CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
								...(from_executor ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: from_executor } : {}),
							},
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
