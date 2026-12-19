import { describeControl } from "./semantic.js";

/** What goes wrong on a phone-sized screen. Called while the page is shown at that size. */
export function phoneProblems(): string[] {
  const found: string[] = [];
  const seen = (element: Element): boolean => {
    const { width, height, bottom, right } = element.getBoundingClientRect();
    return width > 0 && height > 0 && bottom > 0 && right > 0 && (element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true);
  };
  const called = (element: Element): string => (describeControl(element).name || element.textContent || element.tagName.toLowerCase()).replace(/\s+/g, " ").trim().slice(0, 40);
  const label = (element: Element): string => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${[...element.classList].slice(0, 2).map((name) => `.${name}`).join("")}`.slice(0, 80);

  if (!document.querySelector('meta[name="viewport" i]')) found.push('The page has no <meta name="viewport"> tag, so phones show it zoomed out like a desktop page. Add <meta name="viewport" content="width=device-width, initial-scale=1">');
  // A phone zooms out to fit a page that is too wide, and innerWidth grows with it. The width the page was laid out for does not.
  const width = document.documentElement.clientWidth;
  const overflow = document.documentElement.scrollWidth - width;
  if (overflow > 4) {
    const widest = [...document.body.querySelectorAll("*")].filter(seen).map((element) => ({ element, right: element.getBoundingClientRect().right })).filter(({ right }) => right > width + 4)
      .sort((a, b) => b.right - a.right).find(({ element }) => ![...element.children].some((child) => child.getBoundingClientRect().right > width + 4));
    found.push(`The page is ${overflow}px wider than a phone screen, so it scrolls sideways${widest ? `. It is pushed out by ${label(widest.element)}` : ""}`);
  }
  const controls = [...document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=checkbox], [role=switch]")].filter(seen);
  const small = controls.filter((element) => {
    let { width: w, height: h } = element.getBoundingClientRect();
    // A text field is as easy to tap as the box drawn around it, which is often a wrapper.
    if (element.matches("input, select, textarea")) {
      const around = (element.parentElement?.closest("label, [class*=form-field i], [class*=input i], [class*=field i]") ?? (element.parentElement === document.body ? null : element.parentElement))?.getBoundingClientRect();
      if (around && around.height < 120 && around.width < innerWidth) { w = Math.max(w, around.width); h = Math.max(h, around.height); }
    }
    // A link inside a sentence is as tall as its line; that is how text works.
    if (element.tagName === "A" && getComputedStyle(element).display.startsWith("inline") && (element.parentElement?.textContent?.trim().length ?? 0) > (element.textContent?.trim().length ?? 0) + 20) return false;
    return w < 30 || h < 30;
  });
  if (small.length > 0) found.push(`${small.length} ${small.length === 1 ? "control is" : "controls are"} too small to tap reliably with a finger (under 30px): ${small.slice(0, 5).map((element) => `"${called(element)}" ${Math.round(element.getBoundingClientRect().width)}×${Math.round(element.getBoundingClientRect().height)}`).join(", ")}. Aim for 44px`);
  const cut = controls.filter((element) => { const { left, right } = element.getBoundingClientRect(); return right > width + 2 || left < -2; });
  if (cut.length > 0) found.push(`${cut.length} ${cut.length === 1 ? "control lies" : "controls lie"} partly outside the screen: ${cut.slice(0, 5).map((element) => `"${called(element)}"`).join(", ")}`);
  const zooming = [...document.querySelectorAll<HTMLElement>("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea")].filter((field) => seen(field) && parseFloat(getComputedStyle(field).fontSize) < 16);
  if (zooming.length > 0) found.push(`${zooming.length} ${zooming.length === 1 ? "field has" : "fields have"} text under 16px, so iPhones zoom in when it is tapped: "${called(zooming[0]!)}"`);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let tiny = 0; let example = "";
  for (let count = 0; walker.nextNode() && count < 3_000; count += 1) {
    const parent = walker.currentNode.parentElement;
    const words = walker.currentNode.textContent?.trim() ?? "";
    if (!parent || words.length < 4 || !seen(parent) || parseFloat(getComputedStyle(parent).fontSize) >= 11) continue;
    tiny += 1; example ||= words.slice(0, 40);
  }
  if (tiny > 0) found.push(`${tiny} ${tiny === 1 ? "piece of text is" : "pieces of text are"} under 11px, too small to read on a phone: "${example}"`);
  return found;
}
