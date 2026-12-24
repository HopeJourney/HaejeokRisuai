/**
 * RisuHelper Native Integration — Safe Markdown Renderer
 * Renders assistant prose using markdown-it + DOMPurify with fenced code cards
 * and safe external links.
 */

import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const md = new MarkdownIt({
  html: false,
  breaks: true,
  linkify: true,
});

// Enforce safe links opening in a new tab
const defaultLinkOpen =
  md.renderer.rules.link_open ||
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = String(tokens[idx].attrGet("href") ?? "");
  if (!/^https?:\/\//i.test(href)) {
    tokens[idx].attrSet("href", "#");
  } else {
    tokens[idx].attrSet("target", "_blank");
    tokens[idx].attrSet("rel", "noopener noreferrer");
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

// Render fenced code blocks as styled cards with language label and copy button
md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const lang = (token.info || "").trim().split(/\s+/)[0] || "text";
  const code = token.content || "";
  const escapedCode = escapeHtml(code);
  const escapedLang = escapeHtml(lang.toUpperCase());

  return (
    `<div class="rh-code-card">` +
    `<div class="rh-code-head">` +
    `<span class="rh-code-lang">${escapedLang}</span>` +
    `<button type="button" class="rh-code-copy" data-rh-copy-code="true">복사</button>` +
    `</div>` +
    `<pre class="rh-code-pre"><code>${escapedCode}</code></pre>` +
    `</div>`
  );
};

const THOUGHT_TOKEN_PREFIX = "RH_THOUGHT_BLOCK_";

/**
 * Extracts `<Thoughts>...</Thoughts>` (plus `<thought>` / `<think>`, case-insensitive,
 * including unclosed blocks during streaming) outside fenced code blocks and replaces them
 * with collapsible `<details>` chain-of-thought blocks.
 */
function extractThoughtBlocks(source: string): {
  processed: string;
  blocks: Array<{ placeholder: string; html: string }>;
} {
  const normalized = source.replace(/\r\n/g, "\n");
  // Split around fenced code blocks so tags inside code examples are untouched
  const fenceRe = /(^[ \t]*`{3,}[^\n]*\n[\s\S]*?^[ \t]*`{3,}[ \t]*$)/gm;
  const parts = normalized.split(fenceRe);
  const blocks: Array<{ placeholder: string; html: string }> = [];

  const renderThoughtHtml = (inner: string, unclosed: boolean): string => {
    const trimmed = inner.trim();
    const innerHtml = trimmed ? md.render(trimmed) : "";
    const summaryLabel = unclosed ? "생각의 사슬 (생성 중...)" : "생각의 사슬 (Thoughts)";
    return (
      `<details class="rh-thoughts">` +
      `<summary class="rh-thoughts-summary">${summaryLabel}</summary>` +
      `<div class="rh-thoughts-body">${innerHtml}</div>` +
      `</details>`
    );
  };

  const closedTagRe = /<(thoughts?|think)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  const openTagRe = /<(thoughts?|think)(?:\s[^>]*)?>([\s\S]*)$/i;

  const processedParts = parts.map((segment, idx) => {
    // Odd indices are matched fenced code blocks
    if (idx % 2 === 1) return segment;

    let out = segment.replace(closedTagRe, (_m, _tag: string, inner: string) => {
      const placeholder = `${THOUGHT_TOKEN_PREFIX}${blocks.length}_END`;
      blocks.push({ placeholder, html: renderThoughtHtml(inner, false) });
      return `\n\n${placeholder}\n\n`;
    });

    // Handle an unclosed <Thoughts> tag (e.g. while streaming)
    if (openTagRe.test(out)) {
      out = out.replace(openTagRe, (_m, _tag: string, inner: string) => {
        const placeholder = `${THOUGHT_TOKEN_PREFIX}${blocks.length}_END`;
        blocks.push({ placeholder, html: renderThoughtHtml(inner, true) });
        return `\n\n${placeholder}\n\n`;
      });
    }

    return out;
  });

  return { processed: processedParts.join(""), blocks };
}

export function renderHelperMarkdown(source: string): string {
  const raw = String(source ?? "");
  if (!raw.trim()) return "";
  const { processed, blocks } = extractThoughtBlocks(raw);
  let html = md.render(processed);
  for (const blk of blocks) {
    html = html
      .replace(`<p>${blk.placeholder}</p>`, blk.html)
      .replace(blk.placeholder, blk.html);
  }
  return DOMPurify.sanitize(html, {
    ADD_TAGS: ["details", "summary"],
    ADD_ATTR: ["open", "target", "rel", "data-rh-copy-code"],
  });
}
