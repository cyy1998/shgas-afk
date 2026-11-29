export function safeExternalUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch {
    return undefined;
  }
}

export function setText<T extends Pick<Node, "textContent">>(node: T, text: string): T {
  node.textContent = text;
  return node;
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) setText(node, text);
  if (className) node.className = className;
  return node;
}

export function externalLink(text: string, value?: string | null) {
  const url = value && safeExternalUrl(value);
  if (!url) return element("span", text);
  const link = element("a", text);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}
