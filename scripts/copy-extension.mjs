import { cp, mkdir, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { build } from "esbuild";

await rm("dist/extension", { recursive: true, force: true });
await mkdir("dist/extension", { recursive: true });
const { version } = JSON.parse(await readFile("package.json", "utf8"));
const manifest = JSON.parse(await readFile("extension/manifest.json", "utf8"));
await writeFile("dist/extension/manifest.json", `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
await copyFile("extension/options.html", "dist/extension/options.html");
await copyFile("extension/welcome.html", "dist/extension/welcome.html");
await copyFile("extension/theme.css", "dist/extension/theme.css");
await copyFile("extension/session.html", "dist/extension/session.html");
// The website and the guide inside the extension are the same pages.
await cp("docs", "dist/extension/guide", { recursive: true, filter: (path) => !path.endsWith(".nojekyll") && !path.endsWith(".DS_Store") });
await copyFile("extension/icon48.png", "dist/extension/icon48.png");
await copyFile("extension/icon128.png", "dist/extension/icon128.png");

await build({
  entryPoints: ["src/extension/service-worker.ts"],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "chrome120",
  outfile: "dist/extension/service-worker.js",
  minify: true,
  legalComments: "none",
});

await build({
  entryPoints: ["src/extension/page-agent.ts"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  outfile: "dist/extension/page-agent.js",
  minify: true,
  legalComments: "none",
});

await build({
  entryPoints: ["src/extension/options.ts", "src/extension/session.ts", "src/extension/welcome.ts"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  outdir: "dist/extension",
  minify: true,
  legalComments: "none",
});
