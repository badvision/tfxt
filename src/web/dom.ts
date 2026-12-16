/** Minimal DOM builder helpers. */

export interface ElAttrs {
  text?: string;
  class?: string;
  title?: string;
  type?: string;
  value?: string | number;
  min?: number;
  max?: number;
  step?: number;
  accept?: string;
  checked?: boolean;
  oninput?: (ev: Event) => void;
  onchange?: (ev: Event) => void;
  onclick?: (ev: MouseEvent) => void;
  onpointerdown?: (ev: PointerEvent) => void;
  href?: string;
  download?: string;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: ElAttrs = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs.text !== undefined) node.textContent = attrs.text;
  if (attrs.class !== undefined) node.className = attrs.class;
  if (attrs.title !== undefined) node.title = attrs.title;
  if (attrs.type !== undefined) (node as HTMLInputElement).type = attrs.type;
  if (attrs.value !== undefined) (node as HTMLInputElement).value = String(attrs.value);
  if (attrs.min !== undefined) (node as HTMLInputElement).min = String(attrs.min);
  if (attrs.max !== undefined) (node as HTMLInputElement).max = String(attrs.max);
  if (attrs.step !== undefined) (node as HTMLInputElement).step = String(attrs.step);
  if (attrs.checked !== undefined) (node as HTMLInputElement).checked = attrs.checked;
  if (attrs.oninput !== undefined) node.addEventListener('input', attrs.oninput);
  if (attrs.onchange !== undefined) node.addEventListener('change', attrs.onchange);
  if (attrs.onclick !== undefined) node.addEventListener('click', attrs.onclick as EventListener);
  if (attrs.onpointerdown !== undefined) node.addEventListener('pointerdown', attrs.onpointerdown as EventListener);
  if (attrs.href !== undefined) (node as HTMLAnchorElement).href = attrs.href;
  if (attrs.download !== undefined) (node as HTMLAnchorElement).download = attrs.download;
  for (const child of children) node.append(child);
  return node;
}

export function section(title: string, ...children: (Node | string)[]): HTMLElement {
  const box = el('div', { class: 'panel' });
  box.append(el('h2', { text: title }));
  for (const c of children) box.append(c);
  return box;
}

export function row(...children: (Node | string)[]): HTMLElement {
  return el('div', { class: 'row' }, ...children);

}
/** Mean-error chip color: green < 8, yellow < 24, red above. */
export function errorChipColor(mean: number): string {
  return mean < 8 ? '#7ec87e' : mean < 24 ? '#e0c060' : '#e06c75';
}