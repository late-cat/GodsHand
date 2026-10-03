import { mkdir, copyFile, rm } from "node:fs/promises";
import { build } from "esbuild";

await rm("dist/extension", { recursive: true, force: true });
await mkdir("dist/extension", { recursive: true });
await copyFile("extension/manifest.json", "dist/extension/manifest.json");
await copyFile("extension/options.html", "dist/extension/options.html");
await copyFile("extension/review.html", "dist/extension/review.html");
await copyFile("extension/session.html", "dist/extension/session.html");
await copyFile("extension/icon48.png", "dist/extension/icon48.png");
await copyFile("extension/icon128.png", "dist/extension/icon128.png");

await build({
  entryPoints: ["src/extension/service-worker.ts"],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "chrome120",
  outfile: "dist/extension/service-worker.js",
  sourcemap: true,
  legalComments: "none",
});

await build({
  entryPoints: ["src/extension/page-agent.ts"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  outfile: "dist/extension/page-agent.js",
  sourcemap: true,
  legalComments: "none",
});

await build({
  entryPoints: ["src/extension/options.ts", "src/extension/review.ts", "src/extension/session.ts"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  outdir: "dist/extension",
  sourcemap: true,
  legalComments: "none",
});
