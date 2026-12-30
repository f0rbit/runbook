declare const Bun: { file(path: string): { text(): Promise<string> } };
declare const process: { cwd(): string };

import type { Result } from "@f0rbit/corpus";
import { err, ok } from "@f0rbit/corpus";
import type {
	AgentError,
	AgentExecutor,
	AgentResponse,
	CheckpointProvider,
	MapperFn,
	RunResult,
	RunSnapshot,
	ShellProvider,
	Step,
	StepContext,
	StepError,
	TraceEvent,
	Workflow,
	WorkflowError,
} from "@f0rbit/runbook";
import { errors, TraceCollector } from "@f0rbit/runbook";
import type { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

export type EngineOpts = {
	providers?: {
		shell?: ShellProvider;
		agent?: AgentExecutor;
		checkpoint?: CheckpointProvider;
	};
	working_directory?: string;
};

export type RunOpts = {
	run_id?: string;
	signal?: AbortSignal;
	on_trace?: (event: TraceEvent) => void;
	checkpoint?: CheckpointProvider;
	/** If set, skip steps whose output is already known */
	snapshot?: RunSnapshot;
	/** Per-run working directory override (CLI sends its cwd) */
	working_directory?: string;
};

export type Engine = {
	run: <I, O>(workflow: Workflow<I, O>, input: I, opts?: RunOpts) => Promise<Result<RunResult<O>, WorkflowError>>;
};

export function createEngine(engine_opts: EngineOpts = {}): Engine {
	const engine: Engine = {
		async run<I, O>(workflow: Workflow<I, O>, input: I, opts?: RunOpts): Promise<Result<RunResult<O>, WorkflowError>> {
			const run_id = opts?.run_id ?? crypto.randomUUID();
			const trace = new TraceCollector();

			let effective_opts: EngineOpts = opts?.checkpoint
				? { ...engine_opts, providers: { ...engine_opts.providers, checkpoint: opts.checkpoint } }
				: { ...engine_opts };

			if (opts?.working_directory) {
				effective_opts = { ...effective_opts, working_directory: opts.working_directory };
			}

			if (opts?.on_trace) {
				trace.onEvent(opts.on_trace);
			}

			const started = Date.now();
			trace.emit({
				type: "workflow_start",
				workflow_id: workflow.id,
				run_id,
				input,
				timestamp: new Date(),
			});

			const input_parsed = workflow.input.safeParse(input);
			if (!input_parsed.success) {
				const wf_error = errors.invalid_workflow(input_parsed.error.issues.map((i) => i.message));
				trace.emit({
					type: "workflow_error",
					workflow_id: workflow.id,
					run_id,
					error: wf_error,
					duration_ms: Date.now() - started,
					timestamp: new Date(),
				});
				return err(wf_error);
			}

			let previous_output: unknown = input_parsed.data;
			const workflow_input = input_parsed.data;

			for (let node_index = 0; node_index < workflow.steps.length; node_index++) {
				const node = workflow.steps[node_index];
				if (opts?.signal?.aborted) {
					const step_id = node.type === "sequential" ? node.step.id : (node.branches[0]?.step.id ?? "unknown");
					const step_err = errors.aborted(step_id);
					const wf_error = errors.step_failed(
						step_id,
						step_err,
						trace.toTrace(run_id, workflow.id, "failure", Date.now() - started),
					);
					return err(wf_error);
				}

				if (node.type === "sequential") {
					console.log(
						`[engine] step ${node_index + 1}/${workflow.steps.length}: ${node.step.id} (${node.step.kind.kind})`,
					);
					if (opts?.snapshot?.completed_steps.has(node.step.id)) {
						const stored_output = opts.snapshot.completed_steps.get(node.step.id);
						trace.emit({
							type: "step_skipped",
							step_id: node.step.id,
							reason: "replayed from snapshot",
							timestamp: new Date(),
						});
						previous_output = stored_output;
						continue;
					}

					console.log(`[engine] executing mapper for ${node.step.id}`);
					const result = await executeStep(
						node.step,
						node.mapper,
						workflow_input,
						previous_output,
						{
							workflow_id: workflow.id,
							run_id,
							trace,
							signal: opts?.signal ?? new AbortController().signal,
							engine,
							working_directory: effective_opts.working_directory ?? process.cwd(),
						},
						effective_opts,
					);

					if (!result.ok) {
						console.log(`[engine] step ${node.step.id} failed:`, result.error.kind);
						const wf_error = errors.step_failed(
							node.step.id,
							result.error,
							trace.toTrace(run_id, workflow.id, "failure", Date.now() - started),
						);
						trace.emit({
							type: "workflow_error",
							workflow_id: workflow.id,
							run_id,
							error: wf_error,
							duration_ms: Date.now() - started,
							timestamp: new Date(),
						});
						return err(wf_error);
					}
					console.log(`[engine] step ${node.step.id} completed`);
					previous_output = result.value;
				} else {
					const branch_ids = node.branches.map((b) => b.step.id).join(", ");
					console.log(`[engine] step ${node_index + 1}/${workflow.steps.length}: parallel [${branch_ids}]`);
					if (opts?.snapshot) {
						const snapshot = opts.snapshot;
						const all_stored = node.branches.every((b) => snapshot.completed_steps.has(b.step.id));
						if (all_stored) {
							const outputs = node.branches.map((b) => snapshot.completed_steps.get(b.step.id));
							for (const branch of node.branches) {
								trace.emit({
									type: "step_skipped",
									step_id: branch.step.id,
									reason: "replayed from snapshot",
									timestamp: new Date(),
								});
							}
							previous_output = outputs;
							continue;
						}
					}

					const parallel_controller = new AbortController();
					const parent_signal = opts?.signal;
					if (parent_signal?.aborted) parallel_controller.abort();
					parent_signal?.addEventListener("abort", () => parallel_controller.abort(), { once: true });

					const branch_results: Result<unknown, StepError>[] = [];
					const branch_promises = node.branches.map(async (branch, i) => {
						const result = await executeStep(
							branch.step,
							branch.mapper,
							workflow_input,
							previous_output,
							{
								workflow_id: workflow.id,
								run_id,
								trace,
								signal: parallel_controller.signal,
								engine,
								working_directory: effective_opts.working_directory ?? process.cwd(),
							},
							effective_opts,
						);
						if (!result.ok) {
							parallel_controller.abort();
						}
						branch_results[i] = result;
						return result;
					});

					await Promise.allSettled(branch_promises);

					const outputs: unknown[] = [];
					for (let i = 0; i < branch_results.length; i++) {
						const result = branch_results[i];
						if (!result.ok) {
							const branch = node.branches[i];
							const wf_error = errors.step_failed(
								branch.step.id,
								result.error,
								trace.toTrace(run_id, workflow.id, "failure", Date.now() - started),
							);
							trace.emit({
								type: "workflow_error",
								workflow_id: workflow.id,
								run_id,
								error: wf_error,
								duration_ms: Date.now() - started,
								timestamp: new Date(),
							});
							return err(wf_error);
						}
						outputs.push(result.value);
					}

					previous_output = outputs;
				}
			}

			const duration_ms = Date.now() - started;
			trace.emit({
				type: "workflow_complete",
				workflow_id: workflow.id,
				run_id,
				output: previous_output,
				duration_ms,
				timestamp: new Date(),
			});

			return ok({
				output: previous_output as O,
				trace: trace.toTrace(run_id, workflow.id, "success", duration_ms),
				duration_ms,
			});
		},
	};
	return engine;
}

type StepExecContext = {
	workflow_id: string;
	run_id: string;
	trace: TraceCollector;
	signal: AbortSignal;
	engine: Engine;
	working_directory: string;
};

async function executeStep(
	step: Step<any, any>,
	mapper: MapperFn,
	workflow_input: unknown,
	previous_output: unknown,
	ctx_base: StepExecContext,
	engine_opts: EngineOpts,
): Promise<Result<unknown, StepError>> {
	const step_started = Date.now();

	let step_input: unknown;
	try {
		step_input = mapper(workflow_input, previous_output);
	} catch (e) {
		const err_result = errors.execution(step.id, `Mapper failed: ${e instanceof Error ? e.message : String(e)}`);
		ctx_base.trace.emit({
			type: "step_error",
			step_id: step.id,
			error: err_result,
			duration_ms: Date.now() - step_started,
			timestamp: new Date(),
		});
		return err(err_result);
	}

	const input_parsed = step.input.safeParse(step_input);
	if (!input_parsed.success) {
		const err_result = errors.validation(step.id, input_parsed.error.issues);
		ctx_base.trace.emit({
			type: "step_error",
			step_id: step.id,
			error: err_result,
			duration_ms: Date.now() - step_started,
			timestamp: new Date(),
		});
		return err(err_result);
	}

	ctx_base.trace.emit({
		type: "step_start",
		step_id: step.id,
		input: input_parsed.data,
		timestamp: new Date(),
	});

	// Wrap engine so sub-workflows inherit the current run's working_directory
	const scoped_engine: Engine = {
		run: (workflow, input, opts) =>
			ctx_base.engine.run(workflow, input, {
				...opts,
				working_directory: opts?.working_directory ?? ctx_base.working_directory,
			}),
	};

	const ctx: StepContext = {
		workflow_id: ctx_base.workflow_id,
		step_id: step.id,
		run_id: ctx_base.run_id,
		trace: ctx_base.trace,
		signal: ctx_base.signal,
		engine: scoped_engine,
		working_directory: ctx_base.working_directory,
	};

	let result: Result<unknown, StepError> = err(errors.execution(step.id, "unreachable: no step kind matched"));

	switch (step.kind.kind) {
		case "fn": {
			try {
				result = await step.kind.run(input_parsed.data, ctx);
			} catch (e) {
				result = err(errors.execution(step.id, e instanceof Error ? e.message : String(e)));
			}
			break;
		}

		case "shell": {
			const shell_provider = engine_opts.providers?.shell;
			if (!shell_provider) {
				result = err(errors.execution(step.id, "No shell provider configured"));
				break;
			}
			const command = step.kind.command(input_parsed.data);
			const shell_result = await shell_provider.exec(command, {
				cwd: engine_opts.working_directory,
				signal: ctx_base.signal,
			});
			if (!shell_result.ok) {
				result = err(errors.shell(step.id, command, -1, shell_result.error.cause));
				break;
			}
			result = step.kind.parse(shell_result.value.stdout, shell_result.value.exit_code);
			break;
		}

		case "agent": {
			const executor = engine_opts.providers?.agent;
			if (!executor) {
				result = err(errors.execution(step.id, "No agent executor configured"));
				break;
			}
			result = await executeAgentStep(step, input_parsed.data, ctx, executor, engine_opts);
			break;
		}

		case "checkpoint": {
			const checkpoint_provider = engine_opts.providers?.checkpoint;
			if (!checkpoint_provider) {
				result = err(errors.execution(step.id, "No checkpoint provider configured"));
				break;
			}
			const prompt_text = step.kind.prompt(input_parsed.data);
			ctx_base.trace.emit({
				type: "checkpoint_waiting",
				step_id: step.id,
				prompt: prompt_text,
				timestamp: new Date(),
			});
			const cp_result = await checkpoint_provider.prompt(prompt_text, step.output);
			if (!cp_result.ok) {
				result = err(errors.checkpoint_rejected(step.id));
				break;
			}
			result = ok(cp_result.value);
			break;
		}
	}

	if (result.ok) {
		const output_parsed = step.output.safeParse(result.value);
		if (!output_parsed.success) {
			const err_result = errors.validation(step.id, output_parsed.error.issues);
			ctx_base.trace.emit({
				type: "step_error",
				step_id: step.id,
				error: err_result,
				duration_ms: Date.now() - step_started,
				timestamp: new Date(),
			});
			return err(err_result);
		}
		ctx_base.trace.emit({
			type: "step_complete",
			step_id: step.id,
			output: output_parsed.data,
			duration_ms: Date.now() - step_started,
			timestamp: new Date(),
		});
		return ok(output_parsed.data);
	}

	ctx_base.trace.emit({
		type: "step_error",
		step_id: step.id,
		error: result.error,
		duration_ms: Date.now() - step_started,
		timestamp: new Date(),
	});
	return result;
}

async function executeAgentStep(
	step: Step<any, any>,
	input: unknown,
	ctx: StepContext,
	executor: AgentExecutor,
	engine_opts: EngineOpts,
): Promise<Result<unknown, StepError>> {
	if (step.kind.kind !== "agent") return err(errors.execution(step.id, "not an agent step"));

	const { mode, agent_opts } = step.kind;
	const prompt_text = step.kind.prompt(input);

	// Resolve system_prompt_file if specified
	let file_prompt: string | undefined;
	if (agent_opts?.system_prompt_file) {
		const file_path = agent_opts.system_prompt_file.startsWith("/")
			? agent_opts.system_prompt_file
			: `${engine_opts.working_directory ?? process.cwd()}/${agent_opts.system_prompt_file}`;
		try {
			file_prompt = await Bun.file(file_path).text();
		} catch (e) {
			return err(
				errors.execution(
					step.id,
					`Failed to read system_prompt_file "${file_path}": ${e instanceof Error ? e.message : String(e)}`,
				),
			);
		}
	}

	const base_prompt = [file_prompt, agent_opts?.system_prompt].filter(Boolean).join("\n\n");
	const system_prompt =
		mode === "analyze"
			? [base_prompt, formatOutputSchemaPrompt(step.output)].filter(Boolean).join("\n\n")
			: base_prompt || undefined;

	const session_result = await executor.createSession({
		title: `runbook:${ctx.workflow_id}:${step.id}`,
		system_prompt,
		working_directory: engine_opts.working_directory,
		permissions: agent_opts?.permissions,
	});
	if (!session_result.ok) return err(errors.agent(step.id, agentErrorMessage(session_result.error)));

	const session = session_result.value;
	ctx.trace.emit({
		type: "agent_session_created",
		step_id: step.id,
		session,
		timestamp: new Date(),
	});

	// Subscribe to agent events for real-time streaming
	const unsubscribe = executor.subscribe?.(session.id, (event) => {
		switch (event.type) {
			case "tool_call":
				ctx.trace.emit({
					type: "agent_tool_call",
					step_id: step.id,
					session_id: event.session_id,
					call: event.call,
					timestamp: new Date(),
				});
				break;
			case "tool_result":
				ctx.trace.emit({
					type: "agent_tool_result",
					step_id: step.id,
					session_id: event.session_id,
					tool: event.tool,
					result: event.result,
					timestamp: new Date(),
				});
				break;
			case "text_chunk":
				ctx.trace.emit({
					type: "agent_text",
					step_id: step.id,
					session_id: event.session_id,
					text: event.chunk,
					timestamp: new Date(),
				});
				break;
		}
	});

	const final_prompt_text =
		mode === "analyze"
			? `${prompt_text}\n\n---\n\nCRITICAL: After completing your analysis, your FINAL message must contain ONLY a valid JSON object matching the required output schema. No markdown formatting, no explanation before or after — just the raw JSON object. Start your response with \`{\` and end with \`}\`.`
			: prompt_text;

	ctx.trace.emit({
		type: "agent_prompt_sent",
		step_id: step.id,
		session_id: session.id,
		text: final_prompt_text,
		timestamp: new Date(),
	});

	const response_result = await executor.prompt(session.id, {
		text: final_prompt_text,
		system_prompt,
		model: agent_opts?.model,
		agent_type: agent_opts?.agent_type,
		timeout_ms: agent_opts?.timeout_ms,
		signal: ctx.signal,
		working_directory: engine_opts.working_directory,
	});

	// Stop event streaming
	unsubscribe?.();

	if (!response_result.ok) return err(errors.agent(step.id, agentErrorMessage(response_result.error)));

	const response: AgentResponse = response_result.value;
	ctx.trace.emit({
		type: "agent_response",
		step_id: step.id,
		response,
		timestamp: new Date(),
	});

	if (mode === "build") {
		const output_candidate = {
			...response.metadata,
			success: (response.metadata as Record<string, unknown>).success ?? true,
		};
		const parsed = step.output.safeParse(output_candidate);
		if (!parsed.success) return err(errors.validation(step.id, parsed.error.issues));
		executor.destroySession?.(session.id).catch(() => {});
		return ok(parsed.data);
	}

	const schema_text = JSON.stringify(zodToJsonSchema(step.output), null, 2);
	let json_result = extractJson(response.text);

	// Retry: if no JSON found, send a follow-up prompt with the schema
	if (!json_result.ok) {
		const retry_prompt = [
			"Your response did not contain valid JSON.",
			"",
			"Respond with ONLY a JSON object matching this schema:",
			"```json",
			schema_text,
			"```",
			"",
			"No explanation, no markdown outside the JSON. Start with { and end with }.",
		].join("\n");

		ctx.trace.emit({
			type: "agent_prompt_sent",
			step_id: step.id,
			session_id: session.id,
			text: retry_prompt,
			timestamp: new Date(),
		});

		const retry_result = await executor.prompt(session.id, {
			text: retry_prompt,
			model: agent_opts?.model,
			agent_type: agent_opts?.agent_type,
			timeout_ms: 60_000,
			signal: ctx.signal,
			working_directory: engine_opts.working_directory,
		});

		if (retry_result.ok) {
			json_result = extractJson(retry_result.value.text);
		}
	}

	if (!json_result.ok) return err(errors.agent_parse(step.id, response.text, []));

	const parsed = step.output.safeParse(json_result.value);
	if (!parsed.success) {
		// Retry: JSON found but doesn't match schema — show errors + schema
		const fix_prompt = [
			"The JSON you provided does not match the required schema.",
			"",
			"Validation errors:",
			...parsed.error.issues.map((i) => `- ${i.path.join(".")}: ${i.message}`),
			"",
			"Required schema:",
			"```json",
			schema_text,
			"```",
			"",
			"Respond with ONLY the corrected JSON object.",
		].join("\n");

		ctx.trace.emit({
			type: "agent_prompt_sent",
			step_id: step.id,
			session_id: session.id,
			text: fix_prompt,
			timestamp: new Date(),
		});

		const fix_result = await executor.prompt(session.id, {
			text: fix_prompt,
			model: agent_opts?.model,
			agent_type: agent_opts?.agent_type,
			timeout_ms: 60_000,
			signal: ctx.signal,
			working_directory: engine_opts.working_directory,
		});

		if (fix_result.ok) {
			const fix_json = extractJson(fix_result.value.text);
			if (fix_json.ok) {
				const fix_parsed = step.output.safeParse(fix_json.value);
				if (fix_parsed.success) {
					executor.destroySession?.(session.id).catch(() => {});
					return ok(fix_parsed.data);
				}
			}
		}

		return err(errors.agent_parse(step.id, response.text, parsed.error.issues));
	}

	executor.destroySession?.(session.id).catch(() => {});
	return ok(parsed.data);
}

function formatOutputSchemaPrompt(schema: z.ZodType): string {
	const json_schema = JSON.stringify(zodToJsonSchema(schema), null, 2);
	return [
		"## Required Output Format",
		"",
		"Your final response must be a single JSON object matching this schema:",
		"```json",
		json_schema,
		"```",
		"",
		"Rules:",
		"- Respond with ONLY the JSON object in your final message",
		"- Do NOT wrap it in markdown code fences",
		"- Do NOT include any text before or after the JSON",
		"- Start your response with `{` and end with `}`",
	].join("\n");
}

function extractJson(text: string): Result<unknown, string> {
	try {
		return ok(JSON.parse(text));
	} catch {
		// fall through
	}

	const json_match = text.match(/\{[\s\S]*\}/);
	if (json_match) {
		try {
			return ok(JSON.parse(json_match[0]));
		} catch {
			// fall through
		}
	}

	const array_match = text.match(/\[[\s\S]*\]/);
	if (array_match) {
		try {
			return ok(JSON.parse(array_match[0]));
		} catch {
			// fall through
		}
	}

	return err("No valid JSON found in response text");
}

function agentErrorMessage(error: AgentError): string {
	switch (error.kind) {
		case "connection_failed":
			return error.cause;
		case "session_failed":
			return error.cause;
		case "prompt_failed":
			return error.cause;
		case "timeout":
			return `Agent timed out after ${error.timeout_ms}ms — session: ${error.session_id}`;
		case "unsupported_permission": {
			const { action, permission, pattern } = error.rule;
			return `Unsupported permission rule (${action} ${permission} "${pattern}"): ${error.reason}`;
		}
	}
}
