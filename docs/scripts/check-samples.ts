import { check_samples, type SampleFinding } from "@f0rbit/ui/starlight/check-samples";

const report = await check_samples({
	docs: "src/content/docs",
	paths: {
		"@f0rbit/runbook": ["../packages/core/src/index.ts"],
		"@f0rbit/runbook/*": ["../packages/core/src/*"],
		"@f0rbit/runbook-server": ["../packages/server/src/index.ts"],
		"@f0rbit/runbook-git-store": ["../packages/git-store/src/index.ts"],
		"@anthropic-ai/claude-agent-sdk": ["../packages/server/node_modules/@anthropic-ai/claude-agent-sdk"],
		"@f0rbit/corpus": ["../packages/core/node_modules/@f0rbit/corpus"],
		zod: ["../packages/core/node_modules/zod"],
	},
});

const describe = ({ file, line, message }: SampleFinding) => `${file}:${line} ${message}`;
const { samples, checked, skipped, unparsed, findings } = report;

unparsed.forEach((finding) => {
	console.warn(`unparsed ${describe(finding)}`);
});
findings.forEach((finding) => {
	console.error(describe(finding));
});
console.log(
	`${samples} samples: ${checked} checked, ${skipped} skipped, ${unparsed.length} unparsed, ${findings.length} findings`,
);

if (findings.length > 0) process.exit(1);
