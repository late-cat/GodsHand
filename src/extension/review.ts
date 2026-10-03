export {};

const reviewsElement = document.querySelector<HTMLElement>("#reviews");
const statusElement = document.querySelector<HTMLElement>("#status");
const refreshElement = document.querySelector<HTMLButtonElement>("#refresh");
if (!reviewsElement || !statusElement || !refreshElement) throw new Error("Review page is incomplete");
const reviews = reviewsElement;
const status = statusElement;
const refreshButton = refreshElement;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appendText(parent: HTMLElement, tag: "h2" | "p" | "pre", text: string): void {
  const child = document.createElement(tag);
  child.textContent = text;
  parent.append(child);
}

function preview(parent: HTMLElement, value: unknown): void {
  if (!record(value) || typeof value.data !== "string" || value.data.length > 650 * 1024 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data) ||
      typeof value.width !== "number" || typeof value.height !== "number" || value.width <= 0 || value.height <= 0 ||
      typeof value.x !== "number" || typeof value.y !== "number") return;
  const container = document.createElement("div");
  container.className = "preview";
  const image = document.createElement("img");
  image.src = `data:image/jpeg;base64,${value.data}`;
  image.alt = "Redacted captured image. The red circle marks the requested click.";
  image.width = value.width;
  image.height = value.height;
  const point = document.createElement("span");
  point.className = "point";
  point.style.left = `${value.x / value.width * 100}%`;
  point.style.top = `${value.y / value.height * 100}%`;
  container.append(image, point);
  parent.append(container);
}

function decisionButton(parent: HTMLElement, id: string, action: string, label: string): void {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    const buttons = parent.querySelectorAll("button");
    buttons.forEach((control) => { control.disabled = true; });
    void chrome.runtime.sendMessage({ type: "phase5-review", action, id }).then(async (response: unknown) => {
      if (!record(response) || response.ok !== true) throw new Error("Decision unavailable");
      await refresh();
      status.textContent = action === "approve"
        ? "Approved once. Repeat the exact request in your MCP client before it expires."
        : action === "share" ? "Result shared. Your client can now call page_native_result with the receipt ID."
          : "Request denied or result discarded.";
    }).catch(() => {
      status.textContent = "Could not confirm this decision. Refresh and inspect the current state before continuing.";
    });
  });
  parent.append(button);
}

async function refresh(): Promise<void> {
  refreshButton.disabled = true;
  try {
    const response: unknown = await chrome.runtime.sendMessage({ type: "phase5-review", action: "list" });
    if (!record(response) || response.ok !== true || !Array.isArray(response.reviews)) throw new Error("Reviews unavailable");
    reviews.replaceChildren();
    for (const item of response.reviews.slice().reverse()) {
      if (!record(item) || typeof item.id !== "string" || typeof item.state !== "string") continue;
      const article = document.createElement("article");
      appendText(article, "h2", typeof item.title === "string" ? item.title : "Request");
      appendText(article, "p", `Receipt: ${item.id} · State: ${item.state}`);
      appendText(article, "pre", JSON.stringify(item.details ?? {}, null, 2));
      preview(article, item.preview);
      if (item.state === "pending" && typeof item.expiresAt === "number" && item.expiresAt > Date.now()) {
        appendText(article, "p", `Approval expires at ${new Date(item.expiresAt).toLocaleTimeString()}. Visual captures last 60 seconds; target changes, scrolling or navigation may invalidate them. Unrelated DOM updates do not.`);
        decisionButton(article, item.id, "approve", "Approve this exact operation");
        decisionButton(article, item.id, "deny", "Deny");
      } else if (item.state === "approved") {
        appendText(article, "p", "Return to the MCP client and repeat identical arguments with the same operation ID.");
      } else if (item.state === "withheld") {
        appendText(article, "p", "The callback ran. Review the untrusted result below for private data before sharing. Key-based redaction cannot detect free-text secrets. Sharing makes the result available to your MCP client/model; it does not run the callback again.");
        appendText(article, "pre", JSON.stringify(item.result ?? {}, null, 2));
        decisionButton(article, item.id, "share", "Share result with MCP client");
        decisionButton(article, item.id, "discard", "Discard result");
      } else if (item.state === "unknown" || item.state === "running") {
        appendText(article, "p", "The operation may have run. Inspect the website; do not repeat it automatically.");
      }
      reviews.append(article);
    }
    status.textContent = response.reviews.length ? "Local request state refreshed." : "No requests in this worker session. Start a request in your MCP client, then refresh here.";
  } catch {
    status.textContent = "Cannot read local requests. The extension may have restarted. Do not replay an uncertain operation.";
  } finally { refreshButton.disabled = false; }
}

refreshButton.addEventListener("click", () => { void refresh(); });
window.addEventListener("focus", () => { void refresh(); });
void refresh();
