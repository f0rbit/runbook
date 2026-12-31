// Type imports only, so the docs can load this in a browser without the engine.
import type { TraceEvent } from "@f0rbit/runbook";

export const eventLabels = {
	workflow_start: "Workflow started",
	workflow_complete: "Workflow completed",
	workflow_error: "Workflow failed",
	step_start: "Step started",
	step_complete: "Step completed",
	step_error: "Step failed",
	step_skipped: "Step skipped",
	agent_session_created: "Agent session created",
	agent_prompt_sent: "Prompt sent",
	agent_tool_call: "Tool call",
	agent_tool_result: "Tool result",
	agent_text: "Agent text",
	agent_response: "Agent response",
	checkpoint_waiting: "Checkpoint waiting",
	checkpoint_resolved: "Checkpoint resolved",
} satisfies Record<TraceEvent["type"], string>;

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** The shapes of `WaterfallSpan` and `LogLine` in @f0rbit/ui, which the root package does not depend on. */
export type TraceView = {
	note: "Scripted timings";
	spans: Array<{ id: string; label: string; start: number; duration: number; data?: { kind: string } }>;
	lines: Array<{ id: string; text: string; time: string; source: string; level?: "error" }>;
	/** Keyed by log line id */
	events: Record<string, { label: string; json: Json }>;
};

const toJson = (event: TraceEvent): Json => JSON.parse(JSON.stringify(event));

export function traceView(events: TraceEvent[], kinds: Record<string, string>): TraceView {
	const origin = events.at(0)?.timestamp.getTime() ?? 0;
	const since = (event: TraceEvent) => event.timestamp.getTime() - origin;

	const spans = events.flatMap((start) => {
		if (start.type !== "step_start") return [];
		const end = events.find(
			(event) => (event.type === "step_complete" || event.type === "step_error") && event.step_id === start.step_id,
		);
		const duration = end && "duration_ms" in end ? end.duration_ms : 0;
		const data = { kind: kinds[start.step_id] ?? "unknown" };
		return [{ id: start.step_id, label: start.step_id, start: since(start), duration, data }];
	});

	const lines = events.map((event, index) => ({
		id: String(index),
		text: event.type,
		time: `+${(since(event) / 1000).toFixed(2)}s`,
		source: "step_id" in event ? event.step_id : event.workflow_id,
		...(event.type.endsWith("_error") ? { level: "error" as const } : {}),
	}));

	const details = Object.fromEntries(
		events.map((event, index) => [String(index), { label: eventLabels[event.type], json: toJson(event) }]),
	);

	return { note: "Scripted timings", spans, lines, events: details };
}
