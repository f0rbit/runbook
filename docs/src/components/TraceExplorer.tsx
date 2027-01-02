import { IconArrowRight, JsonTree, LogViewer, Waterfall, type WaterfallColumn } from "@f0rbit/ui";
import { createSignal, createUniqueId, Match, Show, Switch, untrack } from "solid-js";
import type { Json, TraceView } from "../../../packages/server/demo/trace-view";
import "./trace-explorer.css";

export type TraceExplorerProps = {
	view: TraceView;
	variant: "hero" | "full";
};

type Span = TraceView["spans"][number];

const LOG_ROW_HEIGHT = 24;

const columns: WaterfallColumn<Span["data"]>[] = [
	{ key: "kind", header: "kind", render: (span) => <small>{span.data?.kind}</small> },
];

const seconds = (ms: number) => `${Number((ms / 1000).toFixed(2))} s`;

const record = (value: Json | undefined): Record<string, Json> =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};

const phrases: Record<string, (value: Json) => string> = {
	words: (value) => `${value} words`,
	exit_code: (value) => `Exit code ${value}`,
	approved: (value) => (value ? "Approved" : "Rejected"),
};

const summarise = (json: Json | undefined): string => {
	const event = record(json);
	if (typeof event.text === "string") return `“${event.text}”`;
	return Object.entries(record(event.output ?? event.error))
		.map(([key, value]) => phrases[key]?.(value) ?? `${key}: ${JSON.stringify(value)}`)
		.join(", ");
};

const linesOf = (view: TraceView, step: string) => view.lines.filter((line) => line.source === step);

const representative = (view: TraceView, step: string) => {
	const lines = linesOf(view, step);
	return (
		lines.find((line) => line.text === "agent_text") ??
		lines.find((line) => line.text === "step_complete" || line.text === "step_error")
	);
};

function StepEvent(props: { view: TraceView; step: string }) {
	const line = () => representative(props.view, props.step);
	return (
		<div class="trace-explorer-event" aria-live="polite" aria-atomic="true">
			<b>{props.step}</b>
			<Show when={line()}>
				{(event) => (
					<>
						<code>{event().text}</code>
						<span>{summarise(props.view.events[event().id]?.json)}</span>
					</>
				)}
			</Show>
		</div>
	);
}

function StepDetail(props: { view: TraceView; span: Span }) {
	const lines = () => linesOf(props.view, props.span.id);
	// Derived from the step, so choosing another step drops the chosen line.
	const [line, setLine] = createSignal<string | null>(() => representative(props.view, props.span.id)?.id ?? null);

	return (
		<>
			<div class="trace-explorer-title">
				<b>
					{props.span.id} · {props.span.data?.kind}
				</b>
				<small>
					Selected events · +{props.span.start} to +{props.span.start + props.span.duration} ms
				</small>
			</div>
			<div class="trace-explorer-under">
				<LogViewer
					label={`${props.span.id} events`}
					lines={lines()}
					height={lines().length * LOG_ROW_HEIGHT}
					rowHeight={LOG_ROW_HEIGHT}
					defaultFollow={false}
					lineNumbers={false}
					selected={line()}
					onSelectedChange={(id) => id !== null && setLine(id)}
				/>
				<div aria-live="polite">
					{/* Keyed: JsonTree reads its expanded depth once, so each event needs a new tree. */}
					<Show when={line()} keyed>
						{(id) => (
							<Show when={props.view.events[id]}>
								{(event) => (
									<JsonTree
										label={`${event().label} payload`}
										rootName={String(record(event().json).type)}
										value={event().json}
										defaultExpandDepth={8}
										copy={false}
										wrap
									/>
								)}
							</Show>
						)}
					</Show>
				</div>
			</div>
		</>
	);
}

export default function TraceExplorer(props: TraceExplorerProps) {
	const title = createUniqueId();
	const initial = untrack(() => props.view.spans.find((span) => span.data?.kind === "agent") ?? props.view.spans.at(0));
	const [selected, setSelected] = createSignal(initial?.id ?? "");
	const span = () => props.view.spans.find((candidate) => candidate.id === selected());

	return (
		<section class="trace-explorer not-content" aria-labelledby={title}>
			<div class="trace-explorer-head">
				<div>
					<h3 id={title}>Code review</h3>
					<small>{props.view.note}</small>
				</div>
				<Show when={props.variant === "hero"}>
					<a href={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/concepts/traces/`}>
						Traces
						<IconArrowRight size="1em" />
					</a>
				</Show>
			</div>
			<Waterfall
				label="Scripted code review"
				labelHeader="Step"
				spans={props.view.spans}
				columns={columns}
				selected={selected()}
				onSelectedChange={(id) => id !== null && setSelected(id)}
				selectionFollowsFocus
				formatTime={seconds}
			/>
			<Switch>
				<Match when={props.variant === "hero"}>
					<StepEvent view={props.view} step={selected()} />
				</Match>
				<Match when={span()}>{(current) => <StepDetail view={props.view} span={current()} />}</Match>
			</Switch>
			<small class="trace-explorer-static">Static example. Enable JavaScript to explore it.</small>
		</section>
	);
}
