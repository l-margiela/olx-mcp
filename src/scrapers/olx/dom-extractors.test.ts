import { describe, it, expect } from 'vitest';

import {
  extractCleanText,
  extractDescriptionText,
  extractDetailPriceText,
  extractGalleryImages,
  extractLocationText,
} from './dom-extractors.js';

interface MockNode {
  nodeType: number;
  tagName?: string;
  textContent: string;
  children?: Element[];
  childNodes?: MockNode[];
  hidden?: boolean;
  attrs?: Record<string, string>;
  getAttribute?: (name: string) => string | null;
  querySelector?: (selector: string) => Element | null;
}

const textNode = (text: string): MockNode => ({
  nodeType: 3,
  textContent: text,
});

const commentNode = (text: string): MockNode => ({
  nodeType: 8,
  textContent: text,
});

/**
 * Real-DOM-shaped element fixture that populates `nodeType: 1`, `children`,
 * `childNodes`, `getAttribute`, and `querySelector` so iterative `childNodes`
 * traversal actually executes in unit tests.
 */
const element = (
  tagName: string,
  text: string,
  mixedChildren: Array<Element | MockNode> = [],
  opts: { readonly hidden?: boolean; readonly attrs?: Record<string, string> } = {}
): Element => {
  const childNodes: MockNode[] =
    mixedChildren.length > 0 ? (mixedChildren as MockNode[]) : text ? [textNode(text)] : [];
  const elemChildren = childNodes.filter(n => n.nodeType === 1) as unknown as Element[];
  const attrs = opts.attrs ?? {};

  const el: MockNode = {
    nodeType: 1,
    tagName,
    hidden: opts.hidden ?? false,
    attrs,
    children: elemChildren,
    childNodes,
    textContent: childNodes.length > 0 ? childNodes.map(c => c.textContent).join('') : text,
    getAttribute: (name: string) => attrs[name] ?? null,
    querySelector: (selector: string) => {
      const stack: MockNode[] = [...childNodes].reverse();
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (cur.nodeType !== 1) continue;
        const curTag = (cur.tagName || '').toLowerCase();
        if (selector === 'address' && curTag === 'address') return cur as unknown as Element;
        if (selector === 'h1, h2, h3, h4, h5, h6' && /^h[1-6]$/.test(curTag)) {
          return cur as unknown as Element;
        }
        const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(selector);
        if (testIdMatch && cur.attrs?.['data-testid'] === testIdMatch[1]) {
          return cur as unknown as Element;
        }
        if (cur.childNodes) {
          for (let i = cur.childNodes.length - 1; i >= 0; i--) {
            stack.push(cur.childNodes[i]!);
          }
        }
      }
      return null;
    },
  };
  return el as unknown as Element;
};

const image = (attrs: Record<string, string>): Element =>
  ({
    getAttribute: (name: string) => attrs[name] ?? null,
  }) as unknown as Element;

describe('Playwright serialization safety', () => {
  it.each([
    ['extractCleanText', extractCleanText],
    ['extractDescriptionText', extractDescriptionText],
    ['extractDetailPriceText', extractDetailPriceText],
    ['extractLocationText', extractLocationText],
    ['extractGalleryImages', extractGalleryImages],
  ])('%s has no module-scoped __name helpers and runs in an isolated scope', (_name, fn) => {
    const source = fn.toString();
    expect(source).not.toContain('__name');
    const isolated = new Function(`"use strict"; return (${source});`)();
    expect(typeof isolated).toBe('function');
  });

  it('executes every isolated extractor cleanly without outer bindings', () => {
    const runIsolated = <T extends (...args: never[]) => unknown>(fn: T): T =>
      new Function(`"use strict"; return (${fn.toString()});`)() as T;

    const clean = runIsolated(extractCleanText);
    const desc = runIsolated(extractDescriptionText);
    const price = runIsolated(extractDetailPriceText);
    const loc = runIsolated(extractLocationText);
    const gallery = runIsolated(extractGalleryImages);

    expect(clean(element('H1', '', [element('STYLE', '.css{color:red}'), textNode('Bike')]))).toBe(
      'Bike'
    );
    expect(
      desc(element('DIV', '', [element('H3', 'Descrição'), element('DIV', 'Great bike')]))
    ).toBe('Great bike');
    expect(price(element('DIV', '', [element('H3', '30 €'), element('P', 'Negociável')]))).toBe(
      '30 €'
    );
    expect(
      loc(element('DIV', '', [element('P', 'Localização'), element('DIV', 'Lisboa, Lumiar')]))
    ).toBe('Lisboa, Lumiar');
    expect(gallery([image({ src: 'https://cdn.olx.pt/a.jpg' })])).toEqual([
      'https://cdn.olx.pt/a.jpg',
    ]);
  });
});

describe('extractCleanText', () => {
  it('strips Emotion <style>, <script>, <noscript>, <template>, lowercase <svg><style>, comments, and hidden nodes', () => {
    const heading = element('H4', '', [
      element('STYLE', '.css-1wb0haf{margin:0}'),
      element('SCRIPT', 'alert(1)'),
      element('NOSCRIPT', 'enable js'),
      element('TEMPLATE', 'tpl'),
      element('svg', '', [element('style', '.st0{fill:none}')]),
      element('SPAN', 'Hidden badge', [], { hidden: true }),
      commentNode('hydration marker'),
      textNode('  Bicicleta BTT 29  '),
    ]);

    expect(extractCleanText(heading)).toBe('Bicicleta BTT 29');
  });

  it('handles 6,000-deep nested nodes iteratively without overflowing the call stack', () => {
    let inner: Element = element('SPAN', 'Deep text');
    for (let i = 0; i < 6_000; i++) {
      inner = element('DIV', '', [inner]);
    }

    expect(() => extractCleanText(inner)).not.toThrow();
    expect(extractCleanText(inner)).toBe('Deep text');
  });

  it('falls back to textContent on minimal element mocks without childNodes', () => {
    const minimal = { tagName: 'H4', textContent: '  Plain Title  ' } as unknown as Element;
    expect(extractCleanText(minimal)).toBe('Plain Title');
  });
});

describe('extractDescriptionText', () => {
  it('drops the localised section heading OLX renders above the description', () => {
    const container = element('DIV', '', [
      element('H3', 'Opis'),
      element('DIV', 'iPhone 14 Pro 256 GB z gwarancją.'),
    ]);

    expect(extractDescriptionText(container)).toBe('iPhone 14 Pro 256 GB z gwarancją.');
  });

  it('prefers [data-testid="description-box-content"] and preserves <br> and <p> line breaks', () => {
    const container = element('DIV', '', [
      element('DIV', '', [element('H3', 'Descrição')]),
      element(
        'DIV',
        '',
        [
          element('P', '', [textNode('Linha 1'), element('BR', ''), textNode('Linha 2')]),
          element('H4', 'Especificações'),
          element('UL', '', [element('LI', 'Quadro M'), element('LI', 'Roda 29')]),
          element('STYLE', '.css-xyz{display:block}'),
        ],
        { attrs: { 'data-testid': 'description-box-content' } }
      ),
    ]);

    expect(extractDescriptionText(container)).toBe(
      'Linha 1\nLinha 2\nEspecificações\nQuadro M\nRoda 29'
    );
  });

  it('preserves rich-HTML body blocks that contain subheadings instead of dropping them as header bars', () => {
    const container = element('DIV', '', [
      element('DIV', '', [element('H3', 'Opis')]),
      element('DIV', '', [element('H4', 'Specyfikacja'), element('P', '16 GB RAM')]),
      element('DIV', 'Odbiór osobisty w Warszawie.'),
    ]);

    expect(extractDescriptionText(container)).toBe(
      'Specyfikacja\n16 GB RAM\nOdbiór osobisty w Warszawie.'
    );
  });

  it('unwraps a single container div holding both heading and body siblings', () => {
    const container = element('DIV', '', [
      element('DIV', '', [element('H3', 'Descrição'), element('DIV', 'Bicicleta em bom estado.')]),
    ]);

    expect(extractDescriptionText(container)).toBe('Bicicleta em bom estado.');
  });

  it('drops headings wrapped in a header bar (including OLX.ua auto-translation headers) and skips <style>/<svg>', () => {
    const ptContainer = element('DIV', '', [
      element('DIV', '', [element('H3', 'Descrição')]),
      element('STYLE', '.css-123{color:red}'),
      element('svg', '', [element('style', '.st0{fill:none}')]),
      element('DIV', 'Bicicleta em ótimo estado.'),
    ]);
    expect(extractDescriptionText(ptContainer)).toBe('Bicicleta em ótimo estado.');

    const uaContainer = element('DIV', '', [
      element('DIV', '', [
        element('H3', '', [element('STYLE', '.css-h{margin:0}'), textNode('Опис')]),
        element('DIV', 'Автоматичний переклад', [], {
          attrs: { 'data-testid': 'ad-content-translation' },
        }),
      ]),
      element('DIV', 'Стабілізатор у гарному стані.'),
    ]);
    expect(extractDescriptionText(uaContainer)).toBe('Стабілізатор у гарному стані.');
  });

  it('keeps direct-child H1-H6 subheadings at index > 0 and collapses pretty-printed indentation', () => {
    const withDirectSubheading = element('DIV', '', [
      element('H3', 'Opis'),
      element('P', 'Intro'),
      element('H4', 'Specyfikacja'),
      element('P', '16 GB'),
    ]);
    expect(extractDescriptionText(withDirectSubheading)).toBe('Intro\nSpecyfikacja\n16 GB');

    const prettyPrinted = element('DIV', '', [
      element(
        'DIV',
        '',
        [
          textNode('\n  '),
          element('P', 'Line 1'),
          textNode('\n  '),
          element('P', 'Line 2'),
          textNode('\n'),
        ],
        { attrs: { 'data-testid': 'description-box-content' } }
      ),
    ]);
    expect(extractDescriptionText(prettyPrinted)).toBe('Line 1\nLine 2');
  });

  it('returns an empty string when only a section heading is present', () => {
    expect(extractDescriptionText(element('DIV', '', [element('H3', 'Descrição')]))).toBe('');
    expect(
      extractDescriptionText(element('DIV', '', [element('DIV', '', [element('H3', 'Descrição')])]))
    ).toBe('');
    expect(extractDescriptionText(element('DIV', '   '))).toBe('');
  });

  it('falls back to the container text when the markup has no child elements', () => {
    expect(extractDescriptionText(element('DIV', 'Plain description text.'))).toBe(
      'Plain description text.'
    );
  });
});

describe('extractDetailPriceText', () => {
  it('reads only [data-testid="ad-price"] and strips nested Emotion <style>', () => {
    const container = element('DIV', '', [
      element('H3', '', [element('STYLE', '.css-p{font-weight:700}'), textNode('340 €')], {
        attrs: { 'data-testid': 'ad-price' },
      }),
      element('P', 'Negociável'),
    ]);

    expect(extractDetailPriceText(container)).toBe('340 €');
  });

  it('prefers direct text nodes over descendant headings so a heading badge cannot shadow the price', () => {
    const container = element('DIV', '', [textNode('340 €'), element('H6', 'Negociável')]);

    expect(extractDetailPriceText(container)).toBe('340 €');
  });

  it('reads the heading amount when OLX omits data-testid="ad-price" on the detail price <h3>', () => {
    const container = element('DIV', '', [
      element('H3', '', [element('STYLE', '.css-p{}'), textNode('30 €')]),
      element('P', 'Negociável'),
    ]);

    expect(extractDetailPriceText(container)).toBe('30 €');
  });

  it('skips an empty <h3> and falls back to cleaned container text', () => {
    const container = element('DIV', '', [
      element('H3', '', [element('STYLE', '.css-empty{}')]),
      element('SPAN', '2 400 zł'),
    ]);

    expect(extractDetailPriceText(container)).toBe('2 400 zł');
  });

  it('handles partial DOM mocks without querySelector or childNodes safely', () => {
    const partial = { tagName: 'DIV', textContent: '100 lei' } as unknown as Element;
    expect(extractDetailPriceText(partial)).toBe('100 lei');
  });
});

describe('extractLocationText', () => {
  it('reads the <address> block cleanly and strips injected <style>/<svg>', () => {
    const container = element('DIV', '', [
      element('H2', 'Localização'),
      element('ADDRESS', '', [
        element('STYLE', '.css-loc{}'),
        element('svg', '', [element('style', '.st0{fill:red}')]),
        element('P', 'Massamá E Monte Abraão, Lisboa'),
      ]),
    ]);

    expect(extractLocationText(container)).toBe('Massamá E Monte Abraão, Lisboa');
  });

  it('drops nested wrapper headings and keeps sibling text or nested address blocks', () => {
    const nested = element('DIV', '', [
      element('DIV', '', [element('P', 'Localização')]),
      element('DIV', 'Alhadas, Figueira da Foz'),
    ]);
    expect(extractLocationText(nested)).toBe('Alhadas, Figueira da Foz');

    const singleWrapper = element('DIV', '', [
      element('DIV', '', [element('P', 'Localização'), element('DIV', 'Alhadas, Figueira da Foz')]),
    ]);
    expect(extractLocationText(singleWrapper)).toBe('Alhadas, Figueira da Foz');

    const bareTextSibling = element('DIV', '', [
      element('P', 'Localização'),
      textNode('Alhadas, Figueira da Foz'),
    ]);
    expect(extractLocationText(bareTextSibling)).toBe('Alhadas, Figueira da Foz');
  });

  it('joins non-heading sibling blocks by newlines', () => {
    const container = element('DIV', '', [
      element('H2', 'Lokalizacja'),
      element('DIV', 'Warszawa'),
      element('DIV', 'Mokotów'),
    ]);

    expect(extractLocationText(container)).toBe('Warszawa\nMokotów');
  });

  it('returns empty string for unhydrated headings across all supported locales (including cedilla Locaţie and leaf <span>)', () => {
    expect(extractLocationText(element('DIV', '', [element('P', 'Localização')]))).toBe('');
    expect(extractLocationText(element('DIV', '', [element('P', 'Localitate')]))).toBe('');
    expect(
      extractLocationText(
        element('DIV', '', [
          element('SPAN', '', [element('STYLE', '.css-l{}'), textNode('Locaţie:')]),
        ])
      )
    ).toBe('');
    expect(extractLocationText(element('DIV', '', [element('P', 'Локация')]))).toBe('');
    expect(extractLocationText(element('DIV', '', [element('P', 'Місцезнаходження')]))).toBe('');
    expect(extractLocationText(element('DIV', 'Localização'))).toBe('');
  });

  it('preserves spaces between inline sibling elements in extractLocationText', () => {
    const inlineLoc = element('DIV', '', [
      element('SPAN', 'Lisboa'),
      textNode(' '),
      element('SPAN', 'Centro'),
    ]);
    expect(extractLocationText(inlineLoc)).toBe('Lisboa Centro');
  });

  it('uses plain container text when there are no child elements and it is not a heading', () => {
    expect(extractLocationText(element('DIV', 'Plain location text.'))).toBe(
      'Plain location text.'
    );
  });
});

describe('extractGalleryImages', () => {
  it('reads the source of every gallery image and trims whitespace', () => {
    const images = [
      image({ src: '  https://cdn.olx.pl/a.jpg  ' }),
      image({ src: 'https://cdn.olx.pl/b.jpg' }),
    ];

    expect(extractGalleryImages(images)).toEqual([
      'https://cdn.olx.pl/a.jpg',
      'https://cdn.olx.pl/b.jpg',
    ]);
  });

  it('falls through placeholder src (data: or no_thumbnail) to a valid data-src photo URL', () => {
    const images = [
      image({
        src: '/app/static/media/no_thumbnail.15f456ec5.svg',
        'data-src': 'https://cdn.olx.pt/lazy-real-1.jpg',
      }),
      image({
        src: 'data:image/gif;base64,R0lGOD',
        'data-src': 'https://cdn.olx.pt/lazy-real-2.jpg',
      }),
    ];

    expect(extractGalleryImages(images)).toEqual([
      'https://cdn.olx.pt/lazy-real-1.jpg',
      'https://cdn.olx.pt/lazy-real-2.jpg',
    ]);
  });

  it('deduplicates repeated slides and drops placeholders, malformed URLs, and URLs with embedded credentials', () => {
    const images = [
      image({ src: 'data:image/gif;base64,R0lGOD' }),
      image({ src: '/app/static/media/no_thumbnail.15f456ec5.svg' }),
      image({ src: 'https://www.olx.pt/app/static/media/no_thumbnail.15f456ec5.svg' }),
      image({ src: 'https://user:pass@cdn.olx.pt/secret.jpg' }),
      image({ src: 'https://not a valid url' }),
      image({}),
      image({ src: 'https://cdn.olx.pl/real.jpg' }),
      image({ src: 'https://cdn.olx.pl/real.jpg' }),
    ];

    expect(extractGalleryImages(images)).toEqual(['https://cdn.olx.pl/real.jpg']);
  });

  it('returns an empty list for a listing with no photos', () => {
    expect(extractGalleryImages([])).toEqual([]);
  });
});
