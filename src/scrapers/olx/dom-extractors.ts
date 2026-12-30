/**
 * Extractors that Playwright evaluates inside the page.
 *
 * Playwright serialises these to source and runs them in the browser, where no
 * module scope exists. Each one must therefore be self-contained: no imports,
 * no closures, no calls between them, and NO named inner helper functions
 * (`const fn = ...` / `function fn() {}`) because `tsx`/esbuild with
 * `keepNames: true` wraps named inner functions in a module-scoped `__name()`
 * helper that throws `ReferenceError: __name is not defined` inside Chromium.
 */

/**
 * Extracts visible text from an element while skipping injected `<style>`,
 * `<script>`, `<noscript>`, `<template>`, `<svg>`, and `hidden` elements.
 * Uses a bounded iterative stack to avoid recursion limits on adversarial DOMs.
 */
export const extractCleanText = (el: Element): string => {
  const maxNodes = 10_000;
  if (!el.childNodes || el.childNodes.length === 0) {
    return (el.textContent || '').trim();
  }
  const parts: string[] = [];
  const stack: Array<Element['childNodes'][number]> = [el];
  let visited = 0;
  while (stack.length > 0 && visited < maxNodes) {
    const node = stack.pop()!;
    visited++;
    if (node.nodeType === 3) {
      if (node.textContent) parts.push(node.textContent);
      continue;
    }
    if (node.nodeType !== 1) continue;
    const elem = node as Element;
    if ((elem as HTMLElement).hidden) continue;
    const tag = (elem.tagName || '').toUpperCase();
    if (
      tag === 'STYLE' ||
      tag === 'SCRIPT' ||
      tag === 'NOSCRIPT' ||
      tag === 'TEMPLATE' ||
      tag === 'SVG'
    ) {
      continue;
    }
    const kids = elem.childNodes;
    if (kids && kids.length > 0) {
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push(kids[i]!);
      }
    } else if (!kids && elem.textContent) {
      parts.push(elem.textContent);
    }
  }
  return parts.join('').trim();
};

/**
 * OLX wraps the description in a container that opens with a localised section
 * heading — "Opis", "Descrição", "Descriere", "Описание", "Опис" — either as a
 * direct heading tag (`<h3>`) or inside a leading wrapper `<div><h3>…</h3></div>`.
 * Prefer `[data-testid="description-box-content"]` when present, otherwise drop
 * only the section header bar (preserving rich-HTML body subheadings and
 * `<br>` / block line breaks).
 */
export const extractDescriptionText = (container: Element): string => {
  const maxNodes = 10_000;
  const skipTags = /^(?:STYLE|SCRIPT|NOSCRIPT|TEMPLATE|SVG)$/i;
  const blockTags = /^(?:P|DIV|LI|H[1-6]|TR|BLOCKQUOTE|PRE|SECTION|ARTICLE)$/i;
  const bodyBlockTags = /^(?:P|UL|OL|PRE|TABLE)$/i;
  const sectionHeadings = new Set([
    'opis',
    'descrição',
    'descricao',
    'descriere',
    'описание',
    'опис',
    'description',
  ]);

  const contentBox =
    typeof container.querySelector === 'function'
      ? container.querySelector('[data-testid="description-box-content"]')
      : null;

  let roots: Element[];
  if (contentBox) {
    roots = [contentBox];
  } else {
    let rawChildren = Array.from(container.children || []).filter(
      child => !skipTags.test(child.tagName || '')
    );
    if (rawChildren.length === 1) {
      const onlyKids = Array.from(rawChildren[0]!.children || []).filter(
        child => !skipTags.test(child.tagName || '')
      );
      if (onlyKids.length >= 2 && /^H[1-6]$/i.test(onlyKids[0]!.tagName || '')) {
        rawChildren = onlyKids;
      }
    }

    if (rawChildren.length === 0) {
      roots = [container];
    } else {
      roots = rawChildren.filter((child, index) => {
        if (index !== 0) return true;
        if (/^H[1-6]$/i.test(child.tagName || '')) return false;
        const kids = Array.from(child.children || []).filter(k => !skipTags.test(k.tagName || ''));
        if (kids.length === 0) return true;
        if (kids.length === 1 && /^H[1-6]$/i.test(kids[0]!.tagName || '')) return false;
        if (kids.length <= 3 && !kids.some(k => bodyBlockTags.test(k.tagName || ''))) {
          for (const kid of kids) {
            if (!/^H[1-6]$/i.test(kid.tagName || '')) continue;
            // Cleanly extract heading text skipping injected Emotion <style> tags.
            let label = '';
            if (!kid.childNodes || kid.childNodes.length === 0) {
              label = kid.textContent || '';
            } else {
              const labelParts: string[] = [];
              const labelStack: Array<Element['childNodes'][number]> = [kid];
              let labelVisited = 0;
              while (labelStack.length > 0 && labelVisited < 500) {
                const n = labelStack.pop()!;
                labelVisited++;
                if (n.nodeType === 3) {
                  if (n.textContent) labelParts.push(n.textContent);
                  continue;
                }
                if (n.nodeType !== 1) continue;
                const el = n as Element;
                if ((el as HTMLElement).hidden || skipTags.test(el.tagName || '')) continue;
                if (el.childNodes && el.childNodes.length > 0) {
                  for (let i = el.childNodes.length - 1; i >= 0; i--) {
                    labelStack.push(el.childNodes[i]!);
                  }
                } else if (!el.childNodes && el.textContent) {
                  labelParts.push(el.textContent);
                }
              }
              label = labelParts.join('');
            }
            const normalizedLabel = label.trim().replace(/:$/, '').toLowerCase();
            if (sectionHeadings.has(normalizedLabel)) return false;
          }
        }
        return true;
      });
      if (roots.length === 0) return '';
    }
  }

  const rootTexts: string[] = [];
  let visited = 0;
  for (const root of roots) {
    if (visited >= maxNodes) break;
    const parts: string[] = [];
    const hasChildNodes = Boolean(root.childNodes && root.childNodes.length > 0);
    const hasElementChildren = Boolean(root.children && root.children.length > 0);
    if (!hasChildNodes && !hasElementChildren) {
      const leafText = (root.textContent || '').trim();
      if (leafText) rootTexts.push(leafText);
      continue;
    }

    const stack: Array<Element['childNodes'][number] | Element | string> = [root];
    while (stack.length > 0 && visited < maxNodes) {
      const item = stack.pop()!;
      if (typeof item === 'string') {
        if (parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
          parts.push(item);
        }
        continue;
      }
      visited++;
      if (item.nodeType === 3) {
        const txt = item.textContent || '';
        if (
          txt &&
          !(
            /^[ \t\r\n]+$/.test(txt) &&
            (parts.length === 0 || parts[parts.length - 1]!.endsWith('\n'))
          )
        ) {
          parts.push(txt);
        }
        continue;
      }
      if (item.nodeType !== undefined && item.nodeType !== 1) continue;
      const elem = item as Element;
      if ((elem as HTMLElement).hidden) continue;
      const tag = (elem.tagName || '').toUpperCase();
      if (skipTags.test(tag)) continue;
      if (tag === 'BR') {
        parts.push('\n');
        continue;
      }

      const isBlock = elem !== root && blockTags.test(tag);
      if (isBlock && parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
        parts.push('\n');
      }
      if (isBlock) stack.push('\n');

      const nodes =
        elem.childNodes && elem.childNodes.length > 0
          ? Array.from(elem.childNodes)
          : elem.children && elem.children.length > 0
            ? Array.from(elem.children)
            : null;
      if (nodes) {
        for (let i = nodes.length - 1; i >= 0; i--) {
          stack.push(nodes[i]!);
        }
      } else if (elem.textContent) {
        parts.push(elem.textContent);
      }
    }

    const cleaned = parts
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (cleaned) rootTexts.push(cleaned);
  }

  return rootTexts.join('\n').trim();
};

/**
 * The detail-page price container holds both the amount and a sibling badge
 * ("Negociável", "do negocjacji", ...) that the container's own textContent
 * would glue onto the amount — reading as "340 €Negociável". Prefer the
 * explicit `ad-price` testid, then direct text nodes on the container, then a
 * heading element (`<h3>30 €</h3>`), and finally the cleaned container text.
 */
export const extractDetailPriceText = (container: Element): string => {
  const maxNodes = 10_000;
  const skipTags = /^(?:STYLE|SCRIPT|NOSCRIPT|TEMPLATE|SVG)$/i;
  const hasQuery = typeof container.querySelector === 'function';

  const candidates: Array<
    { readonly kind: 'element'; readonly el: Element } | { readonly kind: 'ownText' }
  > = [];
  const adPrice = hasQuery ? container.querySelector('[data-testid="ad-price"]') : null;
  if (adPrice) candidates.push({ kind: 'element', el: adPrice });
  candidates.push({ kind: 'ownText' });
  const heading = hasQuery ? container.querySelector('h1, h2, h3, h4, h5, h6') : null;
  if (heading && heading !== adPrice) candidates.push({ kind: 'element', el: heading });
  candidates.push({ kind: 'element', el: container });

  for (const candidate of candidates) {
    if (candidate.kind === 'ownText') {
      const ownText = Array.from(container.childNodes || [])
        .filter(node => node.nodeType === 3)
        .map(node => node.textContent || '')
        .join('')
        .trim();
      if (ownText) return ownText;
      continue;
    }

    const target = candidate.el;
    let text = '';
    if (!target.childNodes || target.childNodes.length === 0) {
      text = (target.textContent || '').trim();
    } else {
      const parts: string[] = [];
      const stack: Array<Element['childNodes'][number]> = [target];
      let visited = 0;
      while (stack.length > 0 && visited < maxNodes) {
        const node = stack.pop()!;
        visited++;
        if (node.nodeType === 3) {
          if (node.textContent) parts.push(node.textContent);
          continue;
        }
        if (node.nodeType !== 1) continue;
        const elem = node as Element;
        if ((elem as HTMLElement).hidden) continue;
        if (skipTags.test(elem.tagName || '')) continue;
        const kids = elem.childNodes;
        if (kids && kids.length > 0) {
          for (let i = kids.length - 1; i >= 0; i--) {
            stack.push(kids[i]!);
          }
        } else if (!kids && elem.textContent) {
          parts.push(elem.textContent);
        }
      }
      text = parts.join('').trim();
    }
    if (text) return text;
  }

  return '';
};

/**
 * The map section opens with a localised heading — rendered as `<h2>`, `<p>`,
 * or a wrapper block ("Localização", "Lokalizacja", "Локация", "Localitate",
 * "Locație", "Місцезнаходження") — that textContent would prepend to the value.
 * Prefer `<address>`, and otherwise walk the subtree iteratively, dropping
 * heading tags and leaf heading labels while keeping sibling text and blocks.
 */
export const extractLocationText = (container: Element): string => {
  const maxNodes = 10_000;
  const skipTags = /^(?:STYLE|SCRIPT|NOSCRIPT|TEMPLATE|SVG)$/i;
  const blockTags = /^(?:P|DIV|LI|ADDRESS|SECTION|ARTICLE|TR)$/i;
  const headingLabels = new Set([
    'localização',
    'localizacao',
    'lokalizacja',
    'локация',
    'localitate',
    'locație',
    'locatie',
    'locaţie',
    'місцезнаходження',
    'местоположение',
    'location',
  ]);

  const address =
    typeof container.querySelector === 'function' ? container.querySelector('address') : null;
  if (address) {
    if (!address.childNodes || address.childNodes.length === 0) {
      const text = (address.textContent || '').trim();
      if (text) return text;
    } else {
      const parts: string[] = [];
      const stack: Array<Element['childNodes'][number]> = [address];
      let visited = 0;
      while (stack.length > 0 && visited < maxNodes) {
        const node = stack.pop()!;
        visited++;
        if (node.nodeType === 3) {
          if (node.textContent) parts.push(node.textContent);
          continue;
        }
        if (node.nodeType !== 1) continue;
        const elem = node as Element;
        if ((elem as HTMLElement).hidden) continue;
        if (skipTags.test(elem.tagName || '')) continue;
        const kids = elem.childNodes;
        if (kids && kids.length > 0) {
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
        } else if (!kids && elem.textContent) {
          parts.push(elem.textContent);
        }
      }
      const text = parts.join('').trim();
      if (text) return text;
    }
  }

  const hasChildNodes = Boolean(container.childNodes && container.childNodes.length > 0);
  const hasChildren = Boolean(container.children && container.children.length > 0);
  if (!hasChildNodes && !hasChildren) {
    const plain = (container.textContent || '').trim();
    return headingLabels.has(plain.replace(/:$/, '').toLowerCase()) ? '' : plain;
  }

  const parts: string[] = [];
  const stack: Array<Element['childNodes'][number] | Element | string> = [container];
  let visited = 0;
  while (stack.length > 0 && visited < maxNodes) {
    const item = stack.pop()!;
    if (typeof item === 'string') {
      if (parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
        parts.push(item);
      }
      continue;
    }
    visited++;
    if (item.nodeType === 3) {
      const text = item.textContent || '';
      const raw = text.trim();
      if (raw && headingLabels.has(raw.replace(/:$/, '').toLowerCase())) continue;
      if (text) parts.push(text);
      continue;
    }
    if (item.nodeType !== undefined && item.nodeType !== 1) continue;
    const elem = item as Element;
    if ((elem as HTMLElement).hidden) continue;
    const tag = (elem.tagName || '').toUpperCase();
    if (skipTags.test(tag)) continue;

    if (elem !== container) {
      if (/^H[1-6]$/.test(tag)) continue;
      const nonStyleElementKids = Array.from(elem.children || []).filter(
        k => !skipTags.test(k.tagName || '')
      );
      const childNodeElements = Array.from(elem.childNodes || []).filter(
        n => n.nodeType === 1 && !skipTags.test((n as Element).tagName || '')
      );
      if (nonStyleElementKids.length === 0 && childNodeElements.length === 0) {
        let leafText = '';
        if (!elem.childNodes || elem.childNodes.length === 0) {
          leafText = elem.textContent || '';
        } else {
          const leafParts: string[] = [];
          for (let i = 0; i < elem.childNodes.length; i++) {
            const child = elem.childNodes[i]!;
            if (child.nodeType === 3 && child.textContent) leafParts.push(child.textContent);
          }
          leafText = leafParts.join('');
        }
        const leafLabel = leafText.trim().replace(/:$/, '').toLowerCase();
        if (headingLabels.has(leafLabel)) continue;
      }
    }

    const isBlock = elem !== container && blockTags.test(tag);
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
      parts.push('\n');
    }
    if (isBlock) stack.push('\n');

    const nodes =
      elem.childNodes && elem.childNodes.length > 0
        ? Array.from(elem.childNodes)
        : elem.children && elem.children.length > 0
          ? Array.from(elem.children)
          : null;
    if (nodes) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        stack.push(nodes[i]!);
      }
    } else if (elem.textContent) {
      const raw = elem.textContent.trim();
      if (raw && !headingLabels.has(raw.replace(/:$/, '').toLowerCase())) {
        parts.push(elem.textContent);
      }
    }
  }

  const lines = parts
    .join('')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !headingLabels.has(line.replace(/:$/, '').toLowerCase()));
  return lines.join('\n');
};

/**
 * Gallery sources, in page order. Evaluates `src` then `data-src` per image so
 * lazy-loaded placeholder `src` values (`data:` URIs or `no_thumbnail.*.svg`)
 * fall through to a real `data-src` photo URL instead of shadowing it.
 */
export const extractGalleryImages = (images: Element[]): string[] => {
  const seen = new Set<string>();
  const noThumbPattern = /\/no_thumbnail(?:\.[^/?#]+)?\.svg$/i;

  for (const image of images) {
    const candidates = [image.getAttribute('src'), image.getAttribute('data-src')];
    for (const raw of candidates) {
      const trimmed = raw?.trim() || '';
      if (!trimmed) continue;
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (parsed.username || parsed.password) continue;
      if (noThumbPattern.test(parsed.pathname)) continue;
      seen.add(parsed.href);
      break;
    }
  }

  return Array.from(seen);
};
