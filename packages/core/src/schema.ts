import { z } from "zod";
import type { StepError, Trace, TraceEvent, WorkflowError } from "./types";

const AgentPermissionSchema = z.object({
	permission: z.string(),
	pattern: z.string(),
	action: z.enum(["allow", "deny", "ask"]),
});

export const AgentStepOptsSchema = z.object({
	model: z.object({ provider_id: z.string(), model_id: z.string() }).optional(),
	agent_type: z.string().optional(),
	timeout_ms: z.number().positive().optional(),
	system_prompt: z.string().optional(),
	system_prompt_file: z.string().optional(),
	permissions: z.array(AgentPermissionSchema).optional(),
});

export const ServerConfigSchema = z.object({
	port: z.number().int().positive().optional(),
});

export const AgentExecutorConfigSchema = z.object({
	type: z.string(),
	base_url: z.string().url().optional(),
	auto_approve: z.boolean().optional(),
});

export const ProviderConfigSchema = z.object({
	agent: AgentExecutorConfigSchema.optional(),
});

export const ArtifactsConfigSchema = z.object({
	git: z.boolean().optional(),
});

export const RunbookConfigSchema = z.object({
	server: ServerConfigSchema.optional(),
	providers: ProviderConfigSchema.optional(),
	artifacts: ArtifactsConfigSchema.optional(),
	working_directory: z.string().optional(),
});

export const WorkflowInfoSchema = z.object({
	id: z.string(),
	input_schema: z.record(z.unknown()),
	output_schema: z.record(z.unknown()),
	step_count: z.number(),
});

// A Date in memory, an ISO 8601 string in stored JSON
const timestamp = z.union([
	z.date(),
	z
		.string()
		.datetime()
		.transform((value) => new Date(value)),
]);
const duration_ms = z.number();

const step_id = z.string();
const session_id = z.string();
const issues = z.array(z.custom<z.ZodIssue>((value) => typeof value === "object" && value !== null && "code" in value));

const StepErrorDetailSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("validation_error"), step_id, issues }),
	z.object({ kind: z.literal("execution_error"), step_id, cause: z.string() }),
	z.object({ kind: z.literal("timeout"), step_id, timeout_ms: z.number() }),
	z.object({ kind: z.literal("aborted"), step_id }),
	z.object({ kind: z.literal("shell_error"), step_id, command: z.string(), code: z.number(), stderr: z.string() }),
	z.object({ kind: z.literal("agent_error"), step_id, cause: z.string() }),
	z.object({ kind: z.literal("agent_parse_error"), step_id, raw_output: z.string(), issues }),
	z.object({ kind: z.literal("checkpoint_rejected"), step_id }),
]);

const WorkflowErrorDetailSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("step_failed"),
		step_id,
		error: StepErrorDetailSchema,
		// The annotation breaks the type cycle; SchemaDrift checks TraceSchema against Trace
		trace: z.lazy(
			(): z.ZodType<Trace, z.ZodTypeDef, unknown> => TraceSchema as z.ZodType<Trace, z.ZodTypeDef, unknown>,
		),
	}),
	z.object({ kind: z.literal("invalid_workflow"), issues: z.array(z.string()) }),
	z.object({ kind: z.literal("config_error"), message: z.string() }),
]);

const ToolCallSchema = z.object({
	tool: z.string(),
	args: z.record(z.unknown()),
	result: z.string().optional(),
});

const SessionSchema = z.object({ id: z.string(), created_at: timestamp });

const ResponseSchema = z.object({
	session_id,
	text: z.string(),
	metadata: z.object({
		files_changed: z.array(z.string()).optional(),
		tool_calls: z.array(ToolCallSchema).optional(),
		tokens_used: z.object({ input: z.number(), output: z.number() }).optional(),
		duration_ms,
	}),
});

const WorkflowStartSchema = z.object({
	type: z.literal("workflow_start"),
	workflow_id: z.string(),
	run_id: z.string(),
	input: z.unknown(),
	timestamp,
});

const WorkflowCompleteSchema = z.object({
	type: z.literal("workflow_complete"),
	workflow_id: z.string(),
	run_id: z.string(),
	output: z.unknown(),
	duration_ms,
	timestamp,
});

const WorkflowErrorSchema = z.object({
	type: z.literal("workflow_error"),
	workflow_id: z.string(),
	run_id: z.string(),
	error: WorkflowErrorDetailSchema,
	duration_ms,
	timestamp,
});

const StepStartSchema = z.object({
	type: z.literal("step_start"),
	step_id: z.string(),
	input: z.unknown(),
	timestamp,
});

const StepCompleteSchema = z.object({
	type: z.literal("step_complete"),
	step_id: z.string(),
	output: z.unknown(),
	duration_ms,
	timestamp,
});

const StepErrorSchema = z.object({
	type: z.literal("step_error"),
	step_id: z.string(),
	error: StepErrorDetailSchema,
	duration_ms,
	timestamp,
});

const StepSkippedSchema = z.object({
	type: z.literal("step_skipped"),
	step_id: z.string(),
	reason: z.string(),
	timestamp,
});

const AgentSessionCreatedSchema = z.object({
	type: z.literal("agent_session_created"),
	step_id: z.string(),
	session: SessionSchema,
	timestamp,
});

const AgentPromptSentSchema = z.object({
	type: z.literal("agent_prompt_sent"),
	step_id: z.string(),
	session_id: z.string(),
	text: z.string(),
	timestamp,
});

const AgentToolCallSchema = z.object({
	type: z.literal("agent_tool_call"),
	step_id: z.string(),
	session_id: z.string(),
	call: ToolCallSchema,
	timestamp,
});

const AgentToolResultSchema = z.object({
	type: z.literal("agent_tool_result"),
	step_id: z.string(),
	session_id: z.string(),
	tool: z.string(),
	result: z.string(),
	timestamp,
});

const AgentTextSchema = z.object({
	type: z.literal("agent_text"),
	step_id,
	session_id,
	text: z.string(),
	timestamp,
});

const AgentResponseSchema = z.object({
	type: z.literal("agent_response"),
	step_id: z.string(),
	response: ResponseSchema,
	timestamp,
});

const CheckpointWaitingSchema = z.object({
	type: z.literal("checkpoint_waiting"),
	step_id: z.string(),
	prompt: z.string(),
	timestamp,
});

const CheckpointResolvedSchema = z.object({
	type: z.literal("checkpoint_resolved"),
	step_id: z.string(),
	value: z.unknown(),
	timestamp,
});

export const TraceEventSchema = z.discriminatedUnion("type", [
	WorkflowStartSchema,
	WorkflowCompleteSchema,
	WorkflowErrorSchema,
	StepStartSchema,
	StepCompleteSchema,
	StepErrorSchema,
	StepSkippedSchema,
	AgentSessionCreatedSchema,
	AgentPromptSentSchema,
	AgentToolCallSchema,
	AgentToolResultSchema,
	AgentTextSchema,
	AgentResponseSchema,
	CheckpointWaitingSchema,
	CheckpointResolvedSchema,
]);

export const TraceSchema = z.object({
	run_id: z.string(),
	workflow_id: z.string(),
	events: z.array(TraceEventSchema),
	status: z.enum(["success", "failure"]),
	duration_ms: z.number(),
});

// Typecheck fails here when these schemas and types.ts drift apart. `unknown` keys are
// optional in zod's output, so optionality is compared for every other key only.
type Shape<T> = T extends Date
	? T
	: T extends object
		? {
				[K in keyof T]-?: [
					unknown extends T[K] ? "unknown" : undefined extends T[K] ? "optional" : "required",
					Shape<T[K]>,
				];
			}
		: T;
type Matches<A, B> = [Shape<A>] extends [Shape<B>] ? ([Shape<B>] extends [Shape<A>] ? true : false) : false;
type Assert<T extends true> = T;

export type SchemaDrift = [
	Assert<Matches<z.output<typeof TraceEventSchema>, TraceEvent>>,
	Assert<Matches<z.output<typeof StepErrorDetailSchema>, StepError>>,
	Assert<Matches<z.output<typeof WorkflowErrorDetailSchema>, WorkflowError>>,
	Assert<Matches<z.output<typeof TraceSchema>, Trace>>,
];

export const RunStateSchema = z.object({
	run_id: z.string(),
	workflow_id: z.string(),
	status: z.enum(["pending", "running", "success", "failure"]),
	input: z.unknown(),
	output: z.unknown().optional(),
	error: z.unknown().optional(),
	started_at: z.coerce.date(),
	completed_at: z.coerce.date().optional(),
});

// Pass-through for type safety in runbook.config.ts
// The actual RunbookConfig type (with workflows array) is in types.ts
// This validates only the serializable subset
export function defineConfig<
	T extends {
		workflows: unknown[];
		server?: z.infer<typeof ServerConfigSchema>;
		providers?: z.infer<typeof ProviderConfigSchema>;
		artifacts?: z.infer<typeof ArtifactsConfigSchema>;
		working_directory?: string;
	},
>(config: T): T {
	return config;
}
