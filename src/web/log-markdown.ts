import { element, externalLink, safeExternalUrl, setText } from "./dom.ts";

const INLINE_TOKEN_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const UL_RE = /^[-*]\s+(.+)$/;
const OL_RE = /^\d+\.\s+(.+)$/;
const FENCE_RE = /^```([a-zA-Z0-9_+-]*)\s*$/;
const HR_RE = /^(?:---|___|\*\*\*)\s*$/;

function appendInlineCode(parent: HTMLElement, text: string) {
  let lastIndex = 0;
  const codeRe = /`([^`\n]+)`/g;
  for (let match = codeRe.exec(text); match !== null; match = codeRe.exec(text)) {
    if (match.index > lastIndex) parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    if (match[1] !== undefined) parent.append(element("code", match[1], "md-inline-code"));
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) parent.append(document.createTextNode(text.slice(lastIndex)));
}

function appendInlineMarkdown(parent: HTMLElement, text: string) {
  let lastIndex = 0;
  INLINE_TOKEN_RE.lastIndex = 0;
  for (let match = INLINE_TOKEN_RE.exec(text); match !== null; match = INLINE_TOKEN_RE.exec(text)) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const code = match[1];
    const bold = match[2];
    const linkLabel = match[3];
    const linkTarget = match[4];
    if (code !== undefined) {
      parent.append(element("code", code, "md-inline-code"));
    } else if (bold !== undefined) {
      const strong = element("strong");
      appendInlineCode(strong, bold);
      parent.append(strong);
    } else if (linkLabel !== undefined && linkTarget !== undefined) {
      if (safeExternalUrl(linkTarget)) {
        parent.append(externalLink(linkLabel, linkTarget));
      } else {
        const ref = element("code", linkLabel, "md-file-ref");
        if (linkTarget.startsWith("/") || linkTarget.startsWith("./") || linkTarget.startsWith("../")) {
          ref.title = linkTarget;
        }
        parent.append(ref);
      }
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

export function attachCopyHandler(button: HTMLButtonElement, getText: () => string) {
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) return;
    void clipboard.writeText(getText()).then(
      () => {
        const original = button.textContent ?? "复制";
        setText(button, "已复制");
        button.dataset.copied = "true";
        setTimeout(() => {
          setText(button, original);
          delete button.dataset.copied;
        }, 1200);
      },
      () => {},
    );
  });
}

function renderCodeBlock(code: string, language: string): HTMLElement {
  const wrapper = element("div", undefined, "md-code-block");
  const header = element("div", undefined, "md-code-header");
  header.append(element("span", language || "code", "md-code-lang"));
  const copy = element("button", "复制", "log-copy-btn");
  copy.lang = "zh";
  copy.type = "button";
  attachCopyHandler(copy, () => code);
  header.append(copy);
  const pre = element("pre");
  pre.append(element("code", code));
  wrapper.append(header, pre);
  return wrapper;
}

export function renderSafeMarkdown(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  if (!text) return fragment;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index++;
      continue;
    }

    const fence = FENCE_RE.exec(line.trim());
    if (fence) {
      const lang = fence[1] ?? "";
      const codeLines: string[] = [];
      index++;
      while (index < lines.length && !(lines[index] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[index] ?? "");
        index++;
      }
      if (index < lines.length) index++;
      fragment.append(renderCodeBlock(codeLines.join("\n"), lang));
      continue;
    }

    if (HR_RE.test(line.trim())) {
      fragment.append(element("hr", undefined, "md-hr"));
      index++;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading?.[1] && heading[2]) {
      const level = heading[1].length;
      const node = element("div", undefined, `md-heading md-h${level}`);
      appendInlineMarkdown(node, heading[2].trim());
      fragment.append(node);
      index++;
      continue;
    }

    if (line.trimStart().startsWith("> ")) {
      const quote = element("blockquote", undefined, "md-quote");
      const quoteLines: string[] = [];
      while (index < lines.length && (lines[index] ?? "").trimStart().startsWith("> ")) {
        quoteLines.push((lines[index] ?? "").trimStart().slice(2));
        index++;
      }
      const p = element("p");
      appendInlineMarkdown(p, quoteLines.join("\n"));
      quote.append(p);
      fragment.append(quote);
      continue;
    }

    if (UL_RE.test(line)) {
      const list = element("ul", undefined, "md-list");
      while (index < lines.length) {
        const match = UL_RE.exec(lines[index] ?? "");
        if (!match?.[1]) break;
        const li = element("li");
        appendInlineMarkdown(li, match[1]);
        list.append(li);
        index++;
      }
      fragment.append(list);
      continue;
    }

    if (OL_RE.test(line)) {
      const list = element("ol", undefined, "md-list");
      while (index < lines.length) {
        const match = OL_RE.exec(lines[index] ?? "");
        if (!match?.[1]) break;
        const li = element("li");
        appendInlineMarkdown(li, match[1]);
        list.append(li);
        index++;
      }
      fragment.append(list);
      continue;
    }

    const paraLines: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (
        !current.trim() ||
        FENCE_RE.test(current.trim()) ||
        HEADING_RE.test(current) ||
        UL_RE.test(current) ||
        OL_RE.test(current) ||
        HR_RE.test(current.trim()) ||
        current.trimStart().startsWith("> ")
      ) {
        break;
      }
      paraLines.push(current);
      index++;
    }
    const p = element("p", undefined, "md-p");
    for (let j = 0; j < paraLines.length; j++) {
      if (j > 0) p.append(document.createElement("br"));
      appendInlineMarkdown(p, paraLines[j] ?? "");
    }
    fragment.append(p);
  }

  return fragment;
}
