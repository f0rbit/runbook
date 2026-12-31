import type { GitArtifactStore } from "@f0rbit/runbook-git-store";
import type { RunStateStore } from "./state";

export async function hydrateFromGitStore(git_store: GitArtifactStore, state: RunStateStore): Promise<void> {
	const list_result = await git_store.list();
	if (!list_result.ok) {
		console.warn("[runbook] git-store hydration failed:", list_result.error);
		return;
	}

	let hydrated = 0;
	for (const info of list_result.value) {
		const trace_result = await git_store.getTrace(info.run_id);
		if (!trace_result.ok) continue;

		const start = trace_result.value.events.find((e) => e.type === "workflow_start");
		state.create(info.run_id, info.workflow_id, start?.input);
		state.update(info.run_id, {
			status: info.status,
			trace: trace_result.value,
			started_at: info.started_at,
			completed_at: new Date(info.started_at.getTime() + info.duration_ms),
		});
		hydrated++;
	}

	if (hydrated > 0) {
		console.log(`Hydrated ${hydrated} runs from git-store`);
	}
}
