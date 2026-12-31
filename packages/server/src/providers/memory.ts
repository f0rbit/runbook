import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Result } from "@f0rbit/corpus";
import { err, ok } from "@f0rbit/corpus";
import type { AgentError } from "@f0rbit/runbook";

/** The environment Claude Code is started with */
export type Environment = Record<string, string | undefined>;

export type MemoryGuard = {
	deny: string[];
	auto_memory_directory: string;
};

// These mean something else inside a permission rule, so a path holding one would not be matched
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is rejected
const RULE_SPECIAL = /[*?[\\()\x00-\x1f]/;

// Under the project a step runs in: memory of agents with project or local scope, and launch.json,
// which names commands to run and needs no allow rule either
const PROJECT_FILES = [
	"//**/.claude/agent-memory/**",
	"//**/.claude/agent-memory-local/**",
	"//**/.claude/launch.json",
];

const unprotectable = (reason: string): Result<never, AgentError> =>
	err({ kind: "session_failed", cause: `cannot protect Claude's memory: ${reason}` });

// Claude Code may be given either side of a symlink, and a rule matches only the path it names
const canonical = (path: string): string => {
	if (existsSync(path)) return realpathSync(path);
	return dirname(path) === path ? path : join(canonical(dirname(path)), basename(path));
};

/**
 * Deny rules for the files Claude Code writes without an allow rule (memory, plans and launch.json),
 * following how the bundled CLI locates them
 */
export const memoryGuard = (env: Environment): Result<MemoryGuard, AgentError> => {
	const config = env.CLAUDE_CONFIG_DIR ?? join(env.HOME || homedir(), ".claude");
	const remote = env.CLAUDE_CODE_REMOTE_MEMORY_DIR || undefined;
	const roots = remote === undefined ? [config] : [config, remote];

	const relative = roots.find((root) => !isAbsolute(root));
	if (relative !== undefined) return unprotectable(`memory directory "${relative}" is not an absolute path`);

	// Claude Code ignores a relative override
	const override = env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE;
	const directories = [
		...roots.flatMap((root) => ["agent-memory", "plans", "projects"].map((name) => join(root, name))),
		...(override && isAbsolute(override) ? [resolve(override)] : []),
	];
	const paths = [...new Set(directories.flatMap((d) => [d, canonical(d)]).map((d) => d.normalize("NFC")))];

	const special = paths.find((path) => RULE_SPECIAL.test(path));
	if (special !== undefined) {
		return unprotectable(
			`${JSON.stringify(special)} cannot be written as a permission rule. Steps with permissions are not supported on Windows, where paths contain \\. Elsewhere, move the Claude config or memory directory to a path without * ? [ \\ ( ) or control characters`,
		);
	}

	return ok({
		deny: [...paths.map((path) => `/${path}/**`), ...PROJECT_FILES].map((pattern) => `Edit(${pattern})`),
		auto_memory_directory: join(config, "projects").normalize("NFC"),
	});
};
