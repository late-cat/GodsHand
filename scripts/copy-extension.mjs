import { mkdir, copyFile } from "node:fs/promises";

await mkdir("dist/extension", { recursive: true });
await copyFile("extension/manifest.json", "dist/extension/manifest.json");
await copyFile("extension/options.html", "dist/extension/options.html");
