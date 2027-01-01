import { check_glyphs } from "@f0rbit/ui/starlight/check-glyphs";

const { files, findings } = await check_glyphs({ dir: "dist" });

findings.forEach(({ file, line, glyph, text }) => {
	console.error(`${file}:${line} ${glyph} ${text}`);
});
console.log(`${files} files: ${findings.length} glyphs`);

if (findings.length > 0) process.exit(1);
