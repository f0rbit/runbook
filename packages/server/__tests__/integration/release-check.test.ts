import { describe, expect, test } from "bun:test";
import { TraceEventSchema } from "@f0rbit/runbook";
import { releaseCheck, stepKinds } from "../../demo/release-check";
import { eventLabels, traceView } from "../../demo/trace-view";

const run = async () => {
	const result = await releaseCheck();
	if (!result.ok) expect.unreachable(`demo run failed: ${result.error.kind}`);
	return result.value;
};

const view = async () => traceView((await run()).events, stepKinds);

describe("release check demo", () => {
	test("two runs give identical data", async () => {
		const first = await run();
		await Bun.sleep(5);

		expect(await run()).toStrictEqual(first);
	});

	test("succeeds with streamed agent text and a resolved checkpoint", async () => {
		const { status, events } = await run();
		const approve = events.filter((event) => "step_id" in event && event.step_id === "approve");

		expect(status).toBe("success");
		expect(events.flatMap((event) => (event.type === "agent_text" ? [event.text] : []))).toEqual(["Ready for review."]);
		expect(approve.map((event) => event.type)).toEqual(["step_start", "checkpoint_waiting", "step_complete"]);
		expect(approve.at(-1)).toMatchObject({ output: { approved: true } });
	});

	test("every event matches TraceEventSchema, in memory and as JSON", async () => {
		const { events } = await run();
		const stored: unknown[] = JSON.parse(JSON.stringify(events));
		const rejected = [...events, ...stored].filter((event) => !TraceEventSchema.safeParse(event).success);

		expect(rejected).toEqual([]);
	});

	test("lays the four steps end to end with the scripted timings", async () => {
		const { note, spans } = await view();

		expect(note).toBe("Scripted timings");
		expect(spans.map(({ id, start, duration, data }) => [id, data?.kind, start, duration])).toEqual([
			["transform", "fn", 0, 200],
			["lint", "shell", 200, 600],
			["review", "agent", 800, 1800],
			["approve", "checkpoint", 2600, 2400],
		]);
	});

	test("gives each log line its event, in time order", async () => {
		const { lines, events } = await view();
		const text = lines.find((line) => line.text === "agent_text");
		const offsets = lines.map((line) => Number(line.time?.slice(1, -1)));

		expect(text).toMatchObject({ source: "review", time: "+1.88s" });
		expect(events[text?.id ?? ""]).toMatchObject({
			label: eventLabels.agent_text,
			json: { text: "Ready for review." },
		});
		expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
		expect(lines.filter((line) => events[line.id] === undefined)).toEqual([]);
	});

	test("survives a JSON round trip", async () => {
		const data = await view();

		expect(JSON.parse(JSON.stringify(data))).toStrictEqual(data);
	});
});
