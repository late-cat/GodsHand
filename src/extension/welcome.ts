import { ask, type Overview } from "./session-client.js";

const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const toggle = element<HTMLInputElement>("on");

async function refresh(): Promise<void> {
  const view = await ask<Overview>("overview");
  toggle.checked = view.on;
  document.body.dataset.access = !view.on ? "off" : view.connected ? "ready" : "waiting";
  element("state").textContent = view.connected ? "Your editor is connected." : "Waiting for your editor. This changes by itself once it connects.";
}

toggle.onchange = () => { void chrome.storage.local.set({ on: toggle.checked, access: "all" }).then(refresh).catch(() => undefined); };
element("copy").onclick = () => {
  void navigator.clipboard.writeText(element("command").textContent ?? "").then(() => { element("copy").textContent = "Copied"; setTimeout(() => { element("copy").textContent = "Copy"; }, 2_000); });
};
void refresh().catch(() => undefined);
setInterval(() => { void refresh().catch(() => undefined); }, 1_500);
