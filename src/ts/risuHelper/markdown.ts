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

export function renderHelperMarkdown(source: string): string {
  const raw = String(source ?? "");
  if (!raw.trim()) return "";
  const html = md.render(raw);
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ["target", "rel", "data-rh-copy-code"],
  });
}
