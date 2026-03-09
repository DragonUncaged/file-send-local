// Small helpers for building the page.

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text; // device and file names are never parsed as HTML
  return node;
}

export function button(label: string, onClick: () => void, className = ""): HTMLButtonElement {
  const node = el("button", className, label);
  node.type = "button";
  node.onclick = onClick;
  return node;
}

export function icon(name: string): HTMLSpanElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.append(document.createElementNS("http://www.w3.org/2000/svg", "use"));
  const badge = el("span", "badge");
  badge.append(svg);
  setIcon(badge, name);
  return badge;
}

export function setIcon(badge: HTMLElement, name: string): void {
  badge.querySelector("use")!.setAttribute("href", `#icon-${name}`);
}

/** Tells screen readers about a change that is only visible on screen. */
export function announce(text: string): void {
  const line = el("p", "", text);
  $("announcer").append(line);
  setTimeout(() => line.remove(), 5000);
}

/** One of several things in a card, with a button of its own. */
export type Part = { node: HTMLLIElement; name: HTMLElement; contents: HTMLElement; button: HTMLButtonElement };

export function part(label: string, onClick: () => void): Part {
  const node = el("li");
  const about = el("div", "about");
  const name = el("strong");
  const contents = el("p", "muted");
  const control = button(label, onClick);
  about.append(name, contents);
  node.append(about, control);
  return { node, name, contents, button: control };
}

/**
 * Shows one part per item and keeps those that stay, so a press or the focus
 * on one survives the others. fallback takes the focus of a part that goes.
 */
export function showParts<T>(
  list: HTMLElement,
  parts: Map<T, Part>,
  items: readonly T[],
  make: (item: T) => Part,
  fallback: HTMLElement,
): void {
  for (const [item, { node }] of parts) {
    if (items.includes(item)) continue;
    if (node.contains(document.activeElement)) {
      const next = node.nextElementSibling ?? node.previousElementSibling;
      (next?.querySelector("button") ?? fallback).focus();
    }
    node.remove();
    parts.delete(item);
  }
  items.forEach((item, index) => {
    let entry = parts.get(item);
    if (!entry) parts.set(item, (entry = make(item)));
    if (list.children[index] !== entry.node) list.insertBefore(entry.node, list.children[index] ?? null);
  });
}
