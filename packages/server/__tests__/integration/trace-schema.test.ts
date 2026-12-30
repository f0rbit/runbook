import { describe, expect, test } from "bun:test";
import { ok } from "@f0rbit/corpus";
import type { AgentResponse, PromptOpts, TraceEvent } from "@f0rbit/runbook";
import {
	agent,
	checkpoint,
	defineWorkflow,
	fn,
	shell,
	TraceCollector,
	TraceEventSchema,
	TraceSchema,
} from "@f0rbit/runbook";
import { InMemoryAgentExecutor, InMemoryCheckpointProvider, InMemoryShellProvider } from "@f0rbit/runbook/test";
import { z } from "zod";
import { createEngine } from "../../src/engine";

class StreamingExecutor extends InMemoryAgentExecutor {
	override async prompt(session_id: string, opts: PromptOpts) {
		this.emitEvent(session_id, { type: "text_chunk", session_id, chunk: "working" });
		this.emitEvent(session_id, { type: "tool_call", session_id, call: { tool: "Read", args: { file_path: "a" } } });
		this.emitEvent(session_id, { type: "tool_result", session_id, tool: "Read", result: "contents" });
		return super.prompt(session_id, opts);
	}
}

const Text = z.object({ text: z.string() });

const run_shell = shell({
	id: "shell",
	input: Text,
	output: Text,
	command: ({ text }) => `echo ${text}`,
	parse: (stdout) => ok({ text: stdout }),
});

const run_agent = agent({ id: "agent", input: Text, output: Text, prompt: ({ text }) => text });

const run_checkpoint = checkpoint({ id: "checkpoint", input: Text, output: Text, prompt: () => "continue?" });

const invalid = fn({ id: "invalid", input: Text, output: Text, run: async () => ok({ text: 1 as unknown as string }) });

const passing = defineWorkflow(Text)
	.pipe(run_shell, (input) => input)
	.pipe(run_agent, (_input, previous) => previous)
	.pipe(run_checkpoint, (_input, previous) => previous)
	.done("passing", Text);

const failing = defineWorkflow(Text)
	.pipe(invalid, (input) => input)
	.done("failing", Text);

const providers = () => {
	const shell_provider = new InMemoryShellProvider();
	shell_provider.on(/.*/, { stdout: "hi" });
	const executor = new StreamingExecutor();
	const response: Partial<AgentResponse> & { text: string } = { text: '{"text":"done"}' };
	executor.on(/.*/, response);
	const checkpoint_provider = new InMemoryCheckpointProvider();
	checkpoint_provider.on(/.*/, { text: "approved" });
	return { shell: shell_provider, agent: executor, checkpoint: checkpoint_provider };
};

const collect = async (): Promise<TraceEvent[]> => {
	const engine = createEngine({ providers: providers() });
	const events: TraceEvent[] = [];
	const on_trace = (event: TraceEvent) => events.push(event);

	await engine.run(passing, { text: "hi" }, { on_trace });
	await engine.run(failing, { text: "hi" }, { on_trace });
	await engine.run(
		passing,
		{ text: "hi" },
		{
			on_trace,
			snapshot: {
				run_id: "previous",
				workflow_id: "passing",
				input: { text: "hi" },
				completed_steps: new Map([["shell", { text: "hi" }]]),
				resume_at: "checkpoint",
				trace_events: [],
			},
		},
	);

	return events;
};

const stored = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("TraceEventSchema against a real engine run", () => {
	test("parses every stored event without losing anything", async () => {
		const events = await collect();

		for (const event of events) {
			const parsed = TraceEventSchema.safeParse(stored(event));
			expect(parsed.error?.issues).toBeUndefined();
			expect(parsed.data).toEqual(event);
		}

		// checkpoint_resolved is declared but never emitted by the engine
		expect(new Set(events.map((e) => e.type)).size).toBe(14);
	});

	test("parses in-memory events and a whole stored trace", async () => {
		const collector = new TraceCollector();
		for (const event of await collect()) collector.emit(event);
		const trace = collector.toTrace("run", "passing", "failure", 1);

		expect(TraceSchema.parse(trace)).toEqual(trace);
		expect(TraceSchema.parse(stored(trace))).toEqual(trace);
	});

	test("rejects a timestamp that is not a date", () => {
		const event = { type: "checkpoint_resolved", step_id: "s", value: true };

		expect(TraceEventSchema.safeParse({ ...event, timestamp: new Date().toISOString() }).success).toBe(true);
		expect(TraceEventSchema.safeParse({ ...event, timestamp: null }).success).toBe(false);
		expect(TraceEventSchema.safeParse({ ...event, timestamp: "yesterday" }).success).toBe(false);
	});
});
