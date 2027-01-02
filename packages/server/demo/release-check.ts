import type { Result } from "@f0rbit/corpus";
import { ok } from "@f0rbit/corpus";
import type { AgentExecutor, Trace, TraceEvent, WorkflowError } from "@f0rbit/runbook";
import { agent, checkpoint, defineWorkflow, fn, shell } from "@f0rbit/runbook";
import { InMemoryAgentExecutor, InMemoryCheckpointProvider, InMemoryShellProvider } from "@f0rbit/runbook/test";
import { z } from "zod";
import { createEngine } from "../src/engine";

// The engine and events are real. Providers are in-memory, and every time below is scripted.
const durations = { transform: 200, lint: 600, review: 1800, approve: 2400 };
const offsets: Partial<Record<TraceEvent["type"], number>> = {
	agent_session_created: 80,
	agent_prompt_sent: 200,
	agent_text: 1080,
	agent_response: 1760,
	checkpoint_waiting: 120,
};
const epoch = Date.UTC(2026, 11, 30, 12);

const Source = z.object({ path: z.string() });
const Review = z.object({ issues: z.array(z.string()) });
const Approval = z.object({ approved: z.boolean() });

const transform = fn({
	id: "transform",
	input: z.object({ code: z.string() }),
	output: z.object({ words: z.number() }),
	run: async ({ code }) => ok({ words: code.match(/\w+/g)?.length ?? 0 }),
});

const lint = shell({
	id: "lint",
	input: Source,
	output: z.object({ exit_code: z.number() }),
	command: ({ path }) => `bunx biome check ${path}`,
	parse: (_stdout, exit_code) => ok({ exit_code }),
});

const review = agent({
	id: "review",
	input: Source,
	output: Review,
	prompt: ({ path }) => `Review ${path}.`,
});

const approve = checkpoint({ id: "approve", input: Review, output: Approval, prompt: () => "Approve this change?" });

const workflow = defineWorkflow(z.object({ code: z.string(), path: z.string() }))
	.pipe(transform, ({ code }) => ({ code }))
	.pipe(lint, ({ path }) => ({ path }))
	.pipe(review, ({ path }) => ({ path }))
	.pipe(approve, (_input, previous) => previous)
	.done("release-check", Approval);

export const stepKinds: Record<string, string> = Object.fromEntries(
	workflow.steps.flatMap((node) => (node.type === "sequential" ? [[node.step.id, node.step.kind.kind]] : [])),
);

const providers = () => {
	const shell_provider = new InMemoryShellProvider();
	shell_provider.on(/biome check/, { stdout: "" });

	const scripted = new InMemoryAgentExecutor();
	scripted.on(/Review/, { text: '{"issues":[]}' });
	const executor: AgentExecutor = {
		createSession: (opts) => scripted.createSession(opts),
		subscribe: (session_id, handler) => scripted.subscribe(session_id, handler),
		prompt: (session_id, opts) => {
			scripted.emitEvent(session_id, { type: "text_chunk", session_id, chunk: "Ready for review." });
			return scripted.prompt(session_id, opts);
		},
	};

	const checkpoint_provider = new InMemoryCheckpointProvider();
	checkpoint_provider.on(/Approve/, { approved: true });

	return { shell: shell_provider, agent: executor, checkpoint: checkpoint_provider };
};

const total = Object.values(durations).reduce((sum, duration) => sum + duration, 0);
const schedule = new Map(
	Object.entries(durations).map(([id, duration], index, all) => {
		const start = all.slice(0, index).reduce((sum, [, earlier]) => sum + earlier, 0);
		return [id, { start, duration }];
	}),
);

const offsetOf = (event: TraceEvent): number => {
	if (event.type === "workflow_start") return 0;
	if (!("step_id" in event)) return total;
	const step = schedule.get(event.step_id);
	const within = event.type === "step_complete" ? step?.duration : offsets[event.type];
	return (step?.start ?? 0) + (within ?? 0);
};

const retime = (event: TraceEvent): TraceEvent => {
	const timestamp = new Date(epoch + offsetOf(event));
	switch (event.type) {
		case "workflow_complete":
			return { ...event, timestamp, duration_ms: total };
		case "step_complete":
			return { ...event, timestamp, duration_ms: schedule.get(event.step_id)?.duration ?? 0 };
		case "agent_session_created":
			return { ...event, timestamp, session: { ...event.session, created_at: timestamp } };
		case "agent_response": {
			const duration_ms = (offsets.agent_response ?? 0) - (offsets.agent_prompt_sent ?? 0);
			const metadata = { ...event.response.metadata, duration_ms };
			return { ...event, timestamp, response: { ...event.response, metadata } };
		}
		default:
			return { ...event, timestamp };
	}
};

export async function releaseCheck(): Promise<Result<Trace, WorkflowError>> {
	const engine = createEngine({ providers: providers() });
	const input = { code: "let n = 1", path: "src/index.ts" };
	const result = await engine.run(workflow, input, { run_id: "release-check-demo" });
	if (!result.ok) return result;

	const { trace } = result.value;
	return ok({ ...trace, events: trace.events.map(retime), duration_ms: total });
}
