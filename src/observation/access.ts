import { describeControl } from "./semantic.js";

/** What shuts out people who use a keyboard or a screen reader instead of a mouse and eyes. */
export function accessProblems(): string[] {
  const found: string[] = [];
  const seen = (element: Element): boolean => element.getClientRects().length > 0 && (element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true);
  const label = (element: Element): string => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${[...element.classList].slice(0, 2).map((name) => `.${name}`).join("")}`.slice(0, 60);
  const some = (elements: Element[]): string => elements.slice(0, 4).map(label).join(", ");

  if (!document.documentElement.lang) found.push('The page does not say which language it is in, so screen readers may read it with the wrong voice. Add lang to the <html> tag, such as <html lang="en">');
  const pictures = [...document.images].filter((image) => seen(image) && !image.hasAttribute("alt") && !image.closest("[aria-hidden=true]") && image.getAttribute("role") !== "presentation");
  if (pictures.length > 0) found.push(`${pictures.length} ${pictures.length === 1 ? "image has" : "images have"} no alt text, so a screen reader says nothing or reads the file name: ${pictures.slice(0, 3).map((image) => (image.currentSrc || image.src).split("/").pop()!.slice(0, 40)).join(", ")}. Describe the image in alt, or use alt="" if it is only decoration`);
  const nameless = [...document.querySelectorAll("button, a[href], [role=button], [role=link], [role=tab], [role=menuitem], input:not([type=hidden]), select, textarea")]
    .filter((control) => seen(control) && !control.closest("[aria-hidden=true]") && !describeControl(control).name.trim() && !(control as HTMLInputElement).value?.trim?.());
  if (nameless.length > 0) found.push(`${nameless.length} ${nameless.length === 1 ? "control has" : "controls have"} no name, so a screen reader only says "button" or "link": ${some(nameless)}. Give icon buttons an aria-label, and fields a <label>`);
  // Things a mouse can click that the Tab key never reaches.
  const native = "a[href], button, input, select, textarea, summary, label, [tabindex], [contenteditable=true]";
  // A box around a field or a button passes the click on to it; the keyboard reaches that one directly.
  const wraps = (element: Element): boolean => element.querySelector(native) !== null;
  const mouseOnly = [...document.querySelectorAll<HTMLElement>("[onclick], [role=button], [role=link], [role=tab], [role=checkbox], [role=switch], [role=menuitem]")].filter((element) => seen(element) && !element.matches(native) && !element.closest(native) && !wraps(element));
  const pointing = [...document.querySelectorAll<HTMLElement>("div, span, li, td, img, svg, p")].slice(0, 2_500).filter((element) => seen(element) && !element.closest(native) && !mouseOnly.includes(element)
    && !wraps(element) && getComputedStyle(element).cursor === "pointer" && (element.parentElement === null || getComputedStyle(element.parentElement).cursor !== "pointer"));
  const unreachable = [...mouseOnly, ...pointing];
  if (unreachable.length > 0) found.push(`${unreachable.length} ${unreachable.length === 1 ? "thing that reacts to a click cannot" : "things that react to a click cannot"} be reached with the keyboard: ${some(unreachable)}. Use a <button> or a link, which work with Tab and Enter by themselves`);
  const headings = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].filter(seen).map((heading) => Number(heading.tagName[1]));
  if (headings.length >= 2 && !headings.includes(1)) found.push("The page has headings but no <h1>, so there is no title to jump to");
  const jump = headings.findIndex((level, index) => index > 0 && level > headings[index - 1]! + 1);
  if (jump > 0) found.push(`The headings skip a level (an h${headings[jump - 1]} is followed by an h${headings[jump]}), which makes the outline hard to follow by ear`);
  const scale = document.querySelector('meta[name="viewport" i]')?.getAttribute("content") ?? "";
  if (/user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(\.0+)?\b/i.test(scale)) found.push("Zooming is switched off (user-scalable=no or maximum-scale=1 in the viewport tag), which locks out people who need larger text. Remove that setting");
  const order = [...document.querySelectorAll("[tabindex]")].filter((element) => Number(element.getAttribute("tabindex")) > 0);
  if (order.length > 0) found.push(`${order.length} ${order.length === 1 ? "element has" : "elements have"} a tabindex above 0, which makes the Tab key jump around instead of following the page: ${some(order)}. Use tabindex="0" and the order in the HTML`);
  return found;
}
