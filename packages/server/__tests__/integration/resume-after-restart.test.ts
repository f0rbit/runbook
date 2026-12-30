import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "@f0rbit/corpus";
import type { Workflow } from "@f0rbit/runbook";
import { checkpoint, defineWorkflow, fn } from "@f0rbit/runbook";
import { createGitArtifactStore } from "@f0rbit/runbook-git-store";
import { z } from "zod";
import { createEngine } from "../../src/engine";
import { hydrateFromGitStore } from "../../src/hydrate";
import { createServer } from "../../src/server";
import { createInMemoryStateStore } from "../../src/state";

let test_dir: string;

beforeEach(async () => {
	test_dir = await mkdtemp(join(tmpdir(), "runbook-restart-"));
	await Bun.spawn(["git", "init", "-q", test_dir]).exited;
});

afterEach(async () => {
	await rm(test_dir, { recursive: true, force: true });
});

const Input = z.object({ name: z.string(), note: z.string().optional() });
const Greeting = z.object({ greeting: z.string() });
const Approval = z.object({ approved: z.boolean() });
const Final = z.object({ summary: z.string() });

let greet_calls = 0;

const greet = fn({
	id: "greet",
	input: Input,
	output: Greeting,
	run: async ({ name }) => {
		greet_calls++;
		return ok({ greeting: `hello ${name}` });
	},
});

const approve = checkpoint({
	id: "approve",
	input: Greeting,
	output: Approval,
	prompt: ({ greeting }) => `Approve "${greeting}"?`,
});

const finish = fn({
	id: "finish",
	input: z.object({ name: z.string(), approved: z.boolean() }),
	output: Final,
	run: async ({ name, approved }) => ok({ summary: `${name}:${approved}` }),
});

const greeting_workflow = defineWorkflow(Input)
	.pipe(greet, (input) => input)
	.pipe(approve, (_input, previous) => previous)
	.pipe(finish, (input, previous) => ({ name: input.name, approved: previous.approved }))
	.done("greeting-workflow", Final);

// biome-ignore lint/suspicious/noExplicitAny: workflows accept arbitrary input/output types
const serve = (workflow: Workflow<any, any>) => {
	const state = createInMemoryStateStore();
	const git_store = createGitArtifactStore(test_dir);
	const app = createServer({
		engine: createEngine(),
		state,
		workflows: new Map([[workflow.id, workflow]]),
		git_store,
	});
	return { app, state, git_store };
};

const post = (app: ReturnType<typeof createServer>, path: string, body: unknown) =>
	app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});

const until = async <T>(probe: () => T | undefined | Promise<T | undefined>): Promise<T> => {
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		const value = await probe();
		if (value !== undefined) return value;
		await Bun.sleep(20);
	}
	throw new Error("timed out");
};

// biome-ignore lint/suspicious/noExplicitAny: workflows accept arbitrary input/output types
const pauseThenRestart = async (workflow: Workflow<any, any>, input: unknown) => {
	const before = serve(workflow);
	const submit = await post(before.app, `/workflows/${workflow.id}/run`, { input });
	const { run_id } = (await submit.json()) as { run_id: string };

	await until(async () => {
		const stored = await before.git_store.getTrace(run_id);
		return stored.ok ? true : undefined;
	});

	const after = serve(workflow);
	await hydrateFromGitStore(after.git_store, after.state);
	return { ...after, run_id };
};

const resolveAndFinish = async (
	{ app, state }: ReturnType<typeof serve>,
	run_id: string,
	value: Record<string, unknown>,
) => {
	const checkpoint_id = await until(() => state.get(run_id)?.pending_checkpoints.keys().next().value);
	await post(app, `/runs/${run_id}/checkpoints/${checkpoint_id}`, { value });
	return until(() => {
		const run = state.get(run_id);
		return run?.status === "success" || run?.status === "failure" ? run : undefined;
	});
};

describe("resume after restart", () => {
	test("run to checkpoint, restart, resume, complete", async () => {
		greet_calls = 0;
		const server = await pauseThenRestart(greeting_workflow, { name: "ada" });

		expect(server.state.get(server.run_id)?.input).toEqual({ name: "ada" });

		const resume = await post(server.app, `/workflows/greeting-workflow/resume/${server.run_id}`, {});
		expect(resume.status).toBe(202);
		const { run_id } = (await resume.json()) as { run_id: string };

		const run = await resolveAndFinish(server, run_id, { approved: true });

		expect(run.error).toBeUndefined();
		expect(run.output).toEqual({ summary: "ada:true" });
		expect(greet_calls).toBe(1);
		const skipped = run.trace.events.flatMap((e) => (e.type === "step_skipped" ? [e.step_id] : []));
		expect(skipped).toEqual(["greet"]);
	});

	test("a stored run without input is refused with a clear error", async () => {
		const { app, state, git_store } = serve(greeting_workflow);
		const run_id = crypto.randomUUID();
		await git_store.store({
			run_id,
			workflow_id: greeting_workflow.id,
			input: undefined,
			output: undefined,
			duration_ms: 0,
			trace: {
				run_id,
				workflow_id: greeting_workflow.id,
				status: "success",
				duration_ms: 0,
				events: [{ type: "checkpoint_waiting", step_id: "approve", prompt: "?", timestamp: new Date() }],
			},
		});
		await hydrateFromGitStore(git_store, state);

		const resume = await post(app, `/workflows/greeting-workflow/resume/${run_id}`, {});

		expect(resume.status).toBe(409);
		const body = (await resume.json()) as { error: string; message: string };
		expect(body.error).toBe("input_not_recoverable");
		expect(body.message).toContain("no stored input");
		expect(state.list()).toHaveLength(1);
		const listed = await app.request("/runs");
		expect(listed.status).toBe(200);
		expect(((await listed.json()) as { runs: { run_id: string }[] }).runs.map((r) => r.run_id)).toEqual([run_id]);
	});

	test("input that does not survive JSON is refused before a new run starts", async () => {
		const Dated = z.object({ since: z.date() });
		const hold = checkpoint({ id: "hold", input: Dated, output: Approval, prompt: () => "go?" });
		const workflow = defineWorkflow(Dated)
			.pipe(hold, (input) => input)
			.done("dated-workflow", Approval);
		const run_id = crypto.randomUUID();
		await serve(workflow).git_store.store({
			run_id,
			workflow_id: workflow.id,
			input: undefined,
			output: undefined,
			duration_ms: 0,
			trace: {
				run_id,
				workflow_id: workflow.id,
				status: "success",
				duration_ms: 0,
				events: [
					{
						type: "workflow_start",
						workflow_id: workflow.id,
						run_id,
						input: { since: new Date() },
						timestamp: new Date(),
					},
					{ type: "checkpoint_waiting", step_id: "hold", prompt: "go?", timestamp: new Date() },
				],
			},
		});
		const after = serve(workflow);
		await hydrateFromGitStore(after.git_store, after.state);

		const resume = await post(after.app, `/workflows/dated-workflow/resume/${run_id}`, {});

		expect(resume.status).toBe(409);
		const body = (await resume.json()) as { error: string; message: string };
		expect(body.error).toBe("input_not_recoverable");
		expect(body.message).toContain("since");
		expect(after.state.list()).toHaveLength(1);
	});
});
