// Copied from gresmcp src/html.ts (PLAN.md §10) — HTML → Markdown conversion,
// Readability main-content extraction, htmlFilter chains, page metadata
// harvesting; kept re-diffable against upstream.

import { JSDOM } from "jsdom";
import TurndownService from "turndown";
import { Readability, isProbablyReaderable } from "@mozilla/readability";
import gfmModule from "turndown-plugin-gfm";

const gfm: (service: TurndownService) => void =
  typeof gfmModule === "function"
    ? (gfmModule as unknown as (service: TurndownService) => void)
    : ((gfmModule as { gfm?: (service: TurndownService) => void }).gfm as (service: TurndownService) => void);

const REMOVE_SELECTORS =
  "script, style, noscript, template, iframe, svg, nav, footer, aside, form, button";

const SHELL_MARKER_RE =
  /id=["'](root|app|__next|__nuxt|q-app)["']|data-reactroot|ng-version=/i;
const SHELL_TEXT_THRESHOLD = 250;

let service: TurndownService | undefined;

function turndown(): TurndownService {
  if (!service) {
    service = new TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
      bulletListMarker: "-",
    });
    if (typeof gfm === "function") {
      service.use(gfm);
    }
    service.remove(["button"]);
  }
  return service;
}

export function parseHtmlFilter(spec: string): string[] {
  const steps = spec.split(/\s*->\s*/).map((s) => s.trim()).filter(Boolean);
  if (steps.length === 0) {
    throw new Error(`invalid --html-filter '${spec.trim()}': expected a CSS selector chain, e.g. '#article -> .content'`);
  }
  return steps;
}

export function validateCssSelector(selector: string): void {
  const dom = new JSDOM();
  try {
    dom.window.document.querySelector(selector);
  } catch (err) {
    throw new Error(`invalid CSS selector '${selector}': ${err instanceof Error ? err.message : err}`);
  }
}

function selectChain(scope: Document | Element, steps: string[]): Element[] | undefined {
  for (const step of steps.slice(0, -1)) {
    const next = scope.querySelector(step);
    if (!next) return undefined;
    scope = next;
  }
  const matches = [...scope.querySelectorAll(steps[steps.length - 1]!)];
  return matches.length > 0 ? matches : undefined;
}

function elementsToMarkdown(elements: Element[]): string {
  const parts: string[] = [];
  for (const el of elements) {
    try {
      parts.push(turndown().turndown(el.innerHTML));
    } catch {
      parts.push(el.textContent ?? "");
    }
  }
  return parts.join("\n\n");
}

export interface HtmlDoc {
  markdown: string;
  title?: string;
  description?: string;
  tags?: string[];
  /** primary language subtag, e.g. "en" (from html[lang], content-language or og:locale) */
  lang?: string;
  author?: string;
}

/** reduce a language tag/locale to its primary subtag: "en-US" -> "en", "en_US" -> "en" */
export function normalizeLang(value: string | undefined | null): string | undefined {
  const trimmed = (value ?? "").trim().toLowerCase();
  return trimmed ? trimmed.slice(0, 2) : undefined;
}

export function htmlToMarkdown(
  html: string,
  opts: { filter?: string } = {},
): HtmlDoc {
  const dom = new JSDOM(html);
  const doc = dom.window.document;

  const title =
    doc.title?.trim() || doc.querySelector("h1")?.textContent?.trim() || undefined;
  const description = metaContent(doc, [
    'meta[name="description"]',
    'meta[property="og:description"]',
  ]);
  const tags = collectTags(doc);
  const lang = langFrom(doc);
  const author = authorFrom(doc);

  doc.querySelectorAll(REMOVE_SELECTORS).forEach((el) => el.remove());

  let markdown = "";
  if (opts.filter) {
    const elements = selectChain(doc, parseHtmlFilter(opts.filter));
    if (elements) markdown = elementsToMarkdown(elements);
  } else {
    const root = doc.body ?? doc.documentElement;
    try {
      markdown = turndown().turndown(root.innerHTML);
    } catch {
      markdown = root.textContent ?? "";
    }
  }
  markdown = markdown.replace(/\n{3,}/g, "\n\n").trim();
  return {
    markdown,
    title: title || undefined,
    description: description || undefined,
    tags: tags.length > 0 ? tags : undefined,
    lang,
    author,
  };
}

export interface ExtractedPage extends HtmlDoc {
  likelyShell: boolean;
  filterMatched?: boolean;
}

function metaContent(doc: Document, selectors: string[]): string | undefined {
  for (const selector of selectors) {
    const el = doc.querySelector(selector);
    const value = (el?.getAttribute("content") ?? el?.textContent ?? "").trim();
    if (value) return value;
  }
  return undefined;
}

function langFrom(doc: Document): string | undefined {
  const root = doc.documentElement;
  const raw =
    root?.getAttribute("lang")?.trim() ||
    root?.getAttribute("xml:lang")?.trim() ||
    metaContent(doc, ['meta[http-equiv="content-language"]', 'meta[property="og:locale"]']) ||
    "";
  return normalizeLang(raw);
}

const AUTHOR_SELECTORS = [
  'meta[name="author"]',
  'meta[name="dcterms.creator"]',
  'meta[property="article:author"]',
];

const AUTHOR_URL_RE = /^(?:https?:\/\/|www\.)/i;

function authorFrom(doc: Document): string | undefined {
  for (const selector of AUTHOR_SELECTORS) {
    const el = doc.querySelector(selector);
    const value = (el?.getAttribute("content") ?? el?.textContent ?? "").trim();
    if (!value || AUTHOR_URL_RE.test(value)) continue;
    return value;
  }
  return undefined;
}

function collectTags(doc: Document): string[] {
  const tags: string[] = [];
  const keywords = metaContent(doc, ['meta[name="keywords"]']);
  if (keywords) {
    for (const part of keywords.split(",")) {
      const tag = part.trim();
      if (tag) tags.push(tag);
    }
  }
  doc.querySelectorAll('meta[property="og:article:tag"]').forEach((el) => {
    const value = (el.getAttribute("content") ?? "").trim();
    if (value) tags.push(value);
  });
  const seen = new Set<string>();
  return tags.filter((t) => {
    const key = t.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function extractPage(html: string, opts: { filter?: string } = {}): ExtractedPage {
  const dom = new JSDOM(html);
  const doc = dom.window.document;

  const title =
    doc.title?.trim() ||
    doc.querySelector('meta[property="og:title"]')?.getAttribute("content")?.trim() ||
    doc.querySelector("h1")?.textContent?.trim() ||
    undefined;
  const description = metaContent(doc, [
    'meta[name="description"]',
    'meta[property="og:description"]',
  ]);
  const tags = collectTags(doc);
  const lang = langFrom(doc);
  const author = authorFrom(doc);

  doc.querySelectorAll(REMOVE_SELECTORS).forEach((el) => el.remove());

  let markdown = "";
  let filterMatched: boolean | undefined;
  if (opts.filter) {
    const elements = selectChain(doc, parseHtmlFilter(opts.filter));
    filterMatched = elements !== undefined;
    if (elements) markdown = elementsToMarkdown(elements);
  } else {
    try {
      if (isProbablyReaderable(doc)) {
        const article = new Readability(doc).parse();
        if (article?.content) markdown = turndown().turndown(article.content);
      }
    } catch {
      markdown = "";
    }
    if (!markdown.trim()) {
      const root = doc.body ?? doc.documentElement;
      try {
        markdown = turndown().turndown(root.innerHTML);
      } catch {
        markdown = root.textContent ?? "";
      }
    }
  }
  markdown = markdown.replace(/\n{3,}/g, "\n\n").trim();

  const likelyShell = markdown.length < SHELL_TEXT_THRESHOLD && SHELL_MARKER_RE.test(html);
  return {
    markdown,
    title,
    description,
    tags: tags.length > 0 ? tags : undefined,
    lang,
    author,
    likelyShell,
    filterMatched,
  };
}
