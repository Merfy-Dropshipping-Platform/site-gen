// Проверки вёрстки снимка в настоящем Chromium (28.10): на каждую проверку — страница, где она срабатывает, и страница,
// где не должна (в том числе намеренные наложения, иконки соцсетей, ссылка в абзаце). Пропускается, если браузера
// Playwright нет (`pnpm exec playwright install chromium`). Сети не нужно: картинки — data:-адреса.
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateSync, crc32 } from 'node:zlib';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromiumRenderer } from '../src/look/look-browser';
import { runLayoutChecks } from '../src/look/look-layout';
import { openPage } from '../src/look/look-page';
import { VIEWPORTS, type LayoutFinding, type LookDevice, type PageSession } from '../src/look/look-types';

const hasChromium = existsSync(chromium.executablePath());

// PNG заданного размера одного цвета: нужны натуральные пропорции картинки без файлов и сети.
function png(width: number, height: number, [red, green, blue]: [number, number, number] = [200, 200, 200]): string {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  header.writeUInt8(2, 9);
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: width }, () => [red, green, blue]).flat()),
  ]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const file = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${file.toString('base64')}`;
}

const page = (body: string, css = ''): string =>
  `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>*{box-sizing:border-box}body{margin:0;font:16px/1.4 sans-serif}img{display:block}${css}</style></head>
<body>${body}</body></html>`;

const renderer = new ChromiumRenderer();
afterAll(() => renderer.close());

async function codesOn(html: string, device: LookDevice = 'mobile'): Promise<string[]> {
  const rendered = await renderer.open({ html, devices: [device] });
  try {
    const [session] = rendered.sessions;
    if (session === undefined) throw new Error('нет экрана');
    return (await session.layout()).map((finding) => finding.code);
  } finally {
    await rendered.close();
  }
}

interface Case {
  name: string;
  html: string;
  device?: LookDevice;
  // Какие коды должны быть среди находок; `none` — никаких находок вообще; `!код` — этого кода среди находок нет.
  expected: string;
}

const IMG_A = png(40, 40);
const wideImg = png(80, 40);

// Карточки в ряд: общий CSS.
const CARDS_CSS =
  '.row{display:flex;gap:12px;padding:0 16px}.card{flex:1;border:1px solid #888;background:#fff}.card p{margin:8px}';

// ---- row-orphan и stack-tall (28.11): разметка двух дефектов из прогона и соседние раскладки, где молчим ----

const repeat = (count: number, html: string): string => Array.from({ length: count }, () => html).join('');

// Сетка секции «Вместе удобнее»: 1 колонка → 2 → 4 (md и lg), дети — карточки товаров и знаки «+» между ними.
const BUNDLE_CSS =
  '.wrap{max-width:1200px;margin:0 auto;padding:0 16px}.g{display:grid;grid-template-columns:1fr;gap:16px;align-items:stretch}' +
  '@media(min-width:768px){.g{grid-template-columns:repeat(2,1fr)}}@media(min-width:1024px){.g{grid-template-columns:repeat(4,1fr);gap:8px}}' +
  '.c{display:flex;flex-direction:column;min-width:0;border:1px solid #888;background:#fff;padding:12px}' +
  '.c img{width:100%;aspect-ratio:4/5;object-fit:cover}.c h3{margin:12px 0}.c button{height:44px;width:100%}' +
  '.plus{display:flex;align-items:center;justify-content:center;font-size:30px}';
const BUNDLE_CARD = `<article class="c"><img src="${IMG_A}" alt="Шарф"><h3>Шарф</h3><button type="button">В корзину</button></article>`;
const PLUS = '<div class="plus"><span>+</span></div>';
const bundle = (css = ''): string =>
  page(
    `<merfy-section data-section="bundle-offer" data-section-id="bundle-1"><div class="wrap"><div class="g">${[BUNDLE_CARD, PLUS, BUNDLE_CARD, PLUS, BUNDLE_CARD].join('')}</div></div></merfy-section>`,
    BUNDLE_CSS + css,
  );

// Плитки «Коллекции плиткой»: 1 колонка → 2 (sm) → 5 (lg).
const TILES_CSS =
  '.g{display:grid;grid-template-columns:1fr;gap:16px;padding:0 16px}@media(min-width:1024px){.g{grid-template-columns:repeat(5,1fr)}}' +
  '.g2{grid-template-columns:repeat(2,1fr)}' +
  '.t{display:flex;flex-direction:column;border:1px solid #888;background:#fff;color:inherit;text-decoration:none}' +
  '.t img{width:100%;aspect-ratio:4/5;object-fit:cover}.t h3{margin:12px;font-size:20px}';
const TILE = `<a class="t" href="#"><img src="${IMG_A}" alt="Шарфы"><h3>Шарфы</h3></a>`;
const tiles = (count: number, gridClass = 'g'): string =>
  page(
    `<merfy-section data-section="collections-tiles" data-section-id="tiles-1"><div class="${gridClass}">${repeat(count, TILE)}</div></merfy-section>`,
    TILES_CSS,
  );

// Простые блоки без картинок и кнопок: чтобы не срабатывали другие проверки, кроме проверяемой.
const BLOCKS_CSS =
  '.g{display:grid;gap:16px;padding:0 16px}.g1{grid-template-columns:1fr}.g2{grid-template-columns:repeat(2,1fr)}' +
  '.g3{grid-template-columns:repeat(3,1fr)}.g4{grid-template-columns:repeat(4,1fr)}.k{border:1px solid #888;background:#fff;height:120px}' +
  '.k p{margin:8px}.full{grid-column:1/-1;height:80px}.stack{display:flex;flex-direction:column;gap:16px;padding:0 16px}';
const K = '<div class="k"><p>Шарф</p></div>';
const blocks = (grid: string, inner: string, attrs = ''): string =>
  page(`<div class="g ${grid}"${attrs}>${inner}</div>`, BLOCKS_CSS);
const stack = (heights: number[], tag = 'div', attrs = ''): string =>
  page(
    `<${tag} class="stack"${attrs}>${heights.map((h) => `<div class="k" style="height:${h}px"><p>Блок</p></div>`).join('')}</${tag}>`,
    BLOCKS_CSS,
  );

const ORPHAN_CASES: Case[] = [
  {
    name: 'row-orphan: «Вместе удобнее» — три карточки и два «+» в сетке на 4 колонки, третья одна во втором ряду',
    device: 'desktop',
    expected: 'row-orphan',
    html: bundle(),
  },
  {
    name: 'row-orphan: знак «+» меньше 48 px и по центру ряда не выпадает из счёта',
    device: 'desktop',
    expected: 'row-orphan',
    html: bundle('.plus{align-self:center;width:30px;height:30px}'),
  },
  {
    name: 'row-orphan: три в ряд и ещё одна карточка снизу',
    device: 'desktop',
    expected: 'row-orphan',
    html: blocks('g3', repeat(4, K)),
  },
  {
    name: 'row-orphan: и на телефоне (три колонки, четвёртая одна)',
    expected: 'row-orphan',
    html: blocks('g3', repeat(4, K)),
  },
  {
    name: 'row-orphan: нет — тот же «Вместе удобнее» на телефоне, одна колонка',
    expected: '!row-orphan',
    html: bundle(),
  },
  {
    name: 'row-orphan: нет — ряд листается вбок (overflow-x: auto)',
    device: 'desktop',
    expected: '!row-orphan',
    html: blocks('g3', repeat(4, K), ' style="overflow-x:auto"'),
  },
  {
    name: 'row-orphan: нет — карусель платформы (data-behavior="carousel")',
    device: 'desktop',
    expected: '!row-orphan',
    html: blocks('g3', repeat(4, K), ' data-behavior="carousel"'),
  },
  {
    name: 'row-orphan: нет — список длиннее 12 (13 карточек по 3)',
    device: 'desktop',
    expected: '!row-orphan',
    html: blocks('g3', repeat(13, K)),
  },
  {
    name: 'row-orphan: нет — один ребёнок на всю ширину после рядов (подпись)',
    device: 'desktop',
    expected: '!row-orphan',
    html: blocks('g3', `${repeat(3, K)}<div class="k full"><p>Смотреть все</p></div>`),
  },
  {
    name: 'row-orphan: нет — три карточки и кнопка под ними',
    device: 'desktop',
    expected: '!row-orphan',
    html: blocks(
      'g3',
      `${repeat(3, K)}<button type="button" style="grid-column:1/-1;height:44px">Смотреть все</button>`,
    ),
  },
  {
    name: 'row-orphan: нет — 3 + 3 карточки',
    device: 'desktop',
    expected: '!row-orphan',
    html: blocks('g3', repeat(6, K)),
  },
  {
    name: 'row-orphan: нет — 4 + 2 карточки',
    device: 'desktop',
    expected: '!row-orphan',
    html: blocks('g4', repeat(6, K)),
  },
  {
    name: 'row-orphan: нет — сетка 2×N на телефоне',
    expected: '!row-orphan',
    html: tiles(6, 'g g2'),
  },
  {
    name: 'row-orphan: нет — на телефоне в две колонки пять карточек (в ряду меньше трёх)',
    expected: '!row-orphan',
    html: blocks('g2', repeat(5, K)),
  },
];

const STACK_CASES: Case[] = [
  {
    name: 'stack-tall: «Коллекции плиткой» — пять плиток столбиком на несколько экранов телефона',
    expected: 'stack-tall',
    html: tiles(5),
  },
  {
    name: 'stack-tall: нет — те же плитки на компьютере (пять колонок)',
    device: 'desktop',
    expected: 'none',
    html: tiles(5),
  },
  {
    name: 'stack-tall: нет — сетка плиток 2×N на телефоне',
    expected: 'none',
    html: tiles(6, 'g g2'),
  },
  {
    name: 'stack-tall: нет — каталог из 24 карточек в одну колонку (больше 8)',
    expected: 'none',
    html: blocks('g1', repeat(24, K)),
  },
  {
    name: 'stack-tall: нет — девять высоких блоков (больше 8)',
    expected: 'none',
    html: stack(Array.from({ length: 9 }, () => 440)),
  },
  {
    name: 'stack-tall: нет — три высоких блока (меньше 4)',
    expected: 'none',
    html: stack([800, 800, 800]),
  },
  {
    name: 'stack-tall: нет — четыре блока занимают меньше 2,5 экрана',
    expected: 'none',
    html: stack([400, 400, 400, 400]),
  },
  {
    name: 'stack-tall: нет — блоки разной высоты',
    expected: 'none',
    html: stack([300, 500, 700, 400, 600]),
  },
  {
    name: 'stack-tall: нет — строки FAQ из шести вопросов (ниже четверти экрана)',
    expected: 'none',
    html: page(
      `<div class="faq">${repeat(6, '<div class="q"><p>Как оформить заказ?</p></div>')}</div>`,
      '.faq{padding:0 16px}.q{border:1px solid #888;padding:14px}.q p{margin:0}',
    ),
  },
  {
    name: 'stack-tall: нет — блоки внутри формы',
    expected: 'none',
    html: stack(
      Array.from({ length: 5 }, () => 440),
      'form',
    ),
  },
  {
    name: 'stack-tall: нет — ряд листается вбок (overflow-x: auto)',
    expected: 'none',
    html: stack(
      Array.from({ length: 5 }, () => 440),
      'div',
      ' style="overflow-x:auto"',
    ),
  },
  {
    name: 'stack-tall: нет — карусель платформы (data-behavior="carousel")',
    expected: 'none',
    html: stack(
      Array.from({ length: 5 }, () => 440),
      'div',
      ' data-behavior="carousel"',
    ),
  },
];

// ---- button-plain (29.11): геометрия кнопки без вида кнопки ----

const BTN_CSS =
  '.wrap{padding:24px 16px;background:#fff}.btn{display:inline-flex;height:44px;align-items:center;justify-content:center;padding:0 24px;border:0;background:transparent;color:#111;font:inherit;text-decoration:none}' +
  '.border-width-button{border-width:0}.row3{display:flex;gap:8px}';
const btnPage = (inner: string, css = '', wrapStyle = ''): string =>
  page(
    `<merfy-section data-section="cta" data-section-id="cta-1"><div class="wrap" style="${wrapStyle}">${inner}</div></merfy-section>`,
    BTN_CSS + css,
  );
// Реальный случай: рамка кнопки в теме 0, фон равен фону страницы.
const PLAIN_BUTTON = '<a class="btn border-width-button" href="#">Показать ещё</a>';
const plainNo = (name: string, inner: string, css = '', wrapStyle = ''): Case => ({
  name: `button-plain: нет — ${name}`,
  expected: '!button-plain',
  html: btnPage(inner, css, wrapStyle),
});
const NAV_WRAPPERS: Array<[string, string, string]> = [
  ['nav', '<nav>', '</nav>'],
  ['header', '<header>', '</header>'],
  ['footer', '<footer>', '</footer>'],
  ['role=navigation', '<div role="navigation">', '</div>'],
  ['role=tablist', '<div role="tablist">', '</div>'],
  ['role=menu', '<div role="menu">', '</div>'],
];

const PLAIN_CASES: Case[] = [
  {
    name: 'button-plain: ссылка с геометрией кнопки, рамка 0, фон равен фону страницы («Показать ещё»), телефон',
    expected: 'button-plain',
    html: btnPage(PLAIN_BUTTON),
  },
  {
    name: 'button-plain: то же на компьютере',
    device: 'desktop',
    expected: 'button-plain',
    html: btnPage(PLAIN_BUTTON),
  },
  {
    name: 'button-plain: <button> с фоном oklch, равным белой странице',
    expected: 'button-plain',
    html: btnPage('<button type="button" class="btn" style="background:oklch(1 0 0)">Ещё</button>'),
  },
  {
    name: 'button-plain: фон отличается от страницы на 5 из 255 — заливки глазом нет',
    expected: 'button-plain',
    html: btnPage('<a class="btn" href="#" style="background:#fafafa">Показать ещё</a>'),
  },
  {
    name: 'button-plain: на тёмной плоскости без заливки и рамки',
    expected: 'button-plain',
    html: btnPage('<a class="btn" href="#" style="color:#fff">Показать ещё</a>', '', 'background:#222'),
  },
  {
    name: 'button-plain: две одинаковые кнопки рядом (группа начинается с трёх)',
    expected: 'button-plain',
    html: btnPage(`<div class="row3">${repeat(2, '<a class="btn" href="#">Показать ещё</a>')}</div>`),
  },
  plainNo(
    'второстепенная кнопка: заливка — смесь 6 % цвета текста в фон (токен secondary)',
    '<a class="btn" href="#" style="background:color-mix(in srgb,#111 6%,#fff)">Подробнее</a>',
  ),
  plainNo(
    'заливка с прозрачностью поверх фона страницы',
    '<a class="btn" href="#" style="background:rgb(0 0 0/0.06)">Подробнее</a>',
  ),
  plainNo('рамка 1 px', '<a class="btn" href="#" style="border:1px solid #111">Подробнее</a>'),
  plainNo('рамка 1 px цветом oklch', '<a class="btn" href="#" style="border:1px solid oklch(0.3 0 0)">Подробнее</a>'),
  plainNo(
    'текстовая ссылка без полей, даже высотой 44 px',
    '<a class="btn" href="#" style="padding:0">Смотреть все →</a>',
  ),
  plainNo('поля меньше 12 px', '<a class="btn" href="#" style="padding:0 8px">Подробнее</a>'),
  plainNo('высота меньше 36 px', '<a class="btn" href="#" style="height:32px">Подробнее</a>'),
  ...NAV_WRAPPERS.map(([name, open, close]) =>
    plainNo(`ссылка внутри ${name}`, `${open}<a class="btn" href="#">Каталог</a>${close}`),
  ),
  plainNo('role=tab', '<button type="button" role="tab" class="btn">Описание</button>'),
  plainNo('aria-expanded', '<button type="button" class="btn" aria-expanded="false">Подробнее</button>'),
  plainNo('summary', '<details><summary role="button" class="btn">Вопрос</summary></details>'),
  plainNo(
    'кнопка только со значком',
    '<button type="button" class="btn" aria-label="Закрыть"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 2l12 12M14 2L2 14" stroke="#111"/></svg></button>',
  ),
  plainNo(
    'три одинаковых соседа (чипы, номера страниц)',
    `<div class="row3">${repeat(3, '<a class="btn" href="#">Шарфы</a>')}</div>`,
  ),
  plainNo(
    'три одинаковых пункта списка в обёртках',
    `<ul>${repeat(3, '<li><a class="btn" href="#">Шарфы</a></li>')}</ul>`,
  ),
  plainNo('подчёркнутая ссылка', '<a class="btn" href="#" style="text-decoration:underline">Подробнее</a>'),
  plainNo(
    'подчёркнут вложенный текст',
    '<a class="btn" href="#"><span style="text-decoration:underline">Подробнее</span></a>',
  ),
  plainNo('тень', '<a class="btn" href="#" style="box-shadow:0 1px 3px rgba(0,0,0,.4)">Подробнее</a>'),
  plainNo('фон-градиент', '<a class="btn" href="#" style="background-image:linear-gradient(#eee,#ddd)">Подробнее</a>'),
  plainNo(
    'заливка у вложенного элемента',
    '<a class="btn" href="#"><span style="background:#ddd;padding:4px 8px">Подробнее</span></a>',
  ),
  plainNo(
    'заливка псевдоэлементом',
    '<a class="btn pf" href="#" style="position:relative;isolation:isolate">Подробнее</a>',
    '.pf::before{content:"";position:absolute;inset:0;background:#ddd;z-index:-1}',
  ),
  plainNo(
    'прозрачный фон с видимой рамкой поверх фото',
    `<img src="${IMG_A}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"><a class="btn" href="#" style="position:relative;border:1px solid #fff;color:#fff">Подробнее</a>`,
    '',
    'position:relative;height:200px',
  ),
  plainNo(
    'без рамки поверх фото (сомнительно: подложка — картинка)',
    `<img src="${IMG_A}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"><a class="btn" href="#" style="position:relative;color:#fff">Подробнее</a>`,
    '',
    'position:relative;height:200px',
  ),
  plainNo(
    'прозрачный фон с видимой рамкой поверх цветной плоскости',
    '<a class="btn" href="#" style="border:1px solid #fff;color:#fff">Подробнее</a>',
    '',
    'background:#2a7a4b',
  ),
  plainNo(
    'ссылка-карточка с картинкой внутри',
    `<a class="btn" href="#" style="height:auto;flex-direction:column;padding:16px"><img src="${IMG_A}" alt="" style="width:100px"><span>Шарф</span></a>`,
  ),
  plainNo('aria-hidden', '<a class="btn" href="#" aria-hidden="true" tabindex="-1">Показать ещё</a>'),
];

// ---- card-void (29.11): плитка растянута по соседям, а фото осталось прежнего размера ----

const VOID_CSS =
  '.g12{display:grid;grid-template-columns:1fr;gap:16px;padding:0 16px;max-width:1200px;margin:0 auto}' +
  '@media(min-width:768px){.g12{grid-template-columns:repeat(12,1fr)}.s6{grid-column:span 6}.s3{grid-column:span 3}.r2{grid-row:span 2}}' +
  '@media(max-width:767px){.g12.m2{grid-template-columns:repeat(2,1fr);gap:16px}.m2 .r2{grid-row:span 2}}' +
  '.vt{display:flex;width:100%;flex-direction:column;overflow:hidden;border:1px solid #888;background:#eee;border-radius:8px;color:#111;text-decoration:none}' +
  '.ph{width:100%;aspect-ratio:4/5}.ph img{width:100%;height:100%;object-fit:cover}.ph.fill{flex:1;min-height:0;aspect-ratio:auto}.ph.fill~.tx{flex:none}' +
  '.tx{display:flex;flex:1;flex-direction:column;border-top:1px solid #888;padding:16px}.tx h3{margin:0;font-size:18px}.tx span{margin-top:auto}';
const vTile = (cls: string, photoCls = 'ph', title = 'Шарфы'): string =>
  `<a class="vt ${cls}" href="#"><div class="${photoCls}"><img src="${IMG_A}" alt=""></div><div class="tx"><h3>${title}</h3><span>12 товаров</span></div></a>`;
const voidPage = (inner: string, gridClass = 'g12', css = ''): string =>
  page(
    `<merfy-section data-section="collections" data-section-id="collections-1"><div class="${gridClass}">${inner}</div></merfy-section>`,
    VOID_CSS + css,
  );
const LONG = 'Очень длинное название коллекции, которое переносится на несколько строк и тянет карточку вниз. '.repeat(
  3,
);

const VOID_CASES: Case[] = [
  {
    name: 'card-void: плитка на две строки сетки (row-span-2) с фото обычного размера — пустое поле между заголовком и счётчиком',
    device: 'desktop',
    expected: 'card-void',
    html: voidPage(vTile('s6 r2') + vTile('s6') + vTile('s6')),
  },
  {
    name: 'card-void: то же на телефоне — две колонки, плитка на два ряда',
    expected: 'card-void',
    html: voidPage(vTile('r2') + vTile('') + vTile(''), 'g12 m2'),
  },
  {
    name: 'card-void: нет — тот же код на телефоне в одну колонку (плитки не растянуты)',
    expected: '!card-void',
    html: voidPage(vTile('s6 r2') + vTile('s6') + vTile('s6')),
  },
  {
    name: 'card-void: нет — ряд карточек одной высоты, низ на mt-auto, пустоты до 200 px (названия разной длины)',
    device: 'desktop',
    expected: '!card-void',
    html: voidPage(
      vTile('s3', 'ph', 'Шарфы') +
        vTile('s3', 'ph', LONG.slice(0, 60)) +
        vTile('s3', 'ph', LONG.slice(0, 110)) +
        vTile('s3'),
    ),
  },
  {
    name: 'card-void: нет — плакат: цветная плоскость с крупным словом без картинки на два ряда',
    device: 'desktop',
    expected: '!card-void',
    html: voidPage(
      '<a class="vt s6 r2" href="#" style="background:#222;color:#fff"><div class="tx" style="border:0"><h3 style="font-size:96px">SALE</h3><span>скидки</span></div></a>' +
        vTile('s6') +
        vTile('s6'),
    ),
  },
  {
    name: 'card-void: нет — первый экран в две колонки: фото на всю колонку и текст рядом',
    device: 'desktop',
    expected: '!card-void',
    html: page(
      `<div style="display:grid;grid-template-columns:1fr 1fr;min-height:700px"><div class="vt" style="border-radius:0"><img src="${IMG_A}" alt="" style="width:100%;height:100%;object-fit:cover"></div><div class="vt" style="padding:24px;border-radius:0"><h3>Заголовок</h3><p>Текст рядом с фото</p></div></div>`,
      VOID_CSS,
    ),
  },
  {
    name: 'card-void: нет — фото заполняет растянутую плитку целиком',
    device: 'desktop',
    expected: '!card-void',
    html: voidPage(vTile('s6 r2', 'ph fill') + vTile('s6') + vTile('s6')),
  },
  {
    name: 'card-void: нет — отзывы: короткий с маленьким аватаром рядом с длинным',
    device: 'desktop',
    expected: '!card-void',
    html: voidPage(
      `<div class="vt s6" style="padding:16px"><p>${LONG}</p></div><div class="vt s6" style="padding:16px"><img src="${IMG_A}" alt="" style="width:48px;height:48px;border-radius:50%"><p>Отлично</p></div>`,
    ),
  },
];

// ---- image-cropped и image-fit-mixed (29.11): фото в рядах карточек ----

const IMG_ROW_CSS =
  '.ir{display:grid;grid-template-columns:repeat(2,1fr);gap:12px;padding:0 16px;max-width:1200px;margin:0 auto}' +
  '@media(min-width:768px){.ir{grid-template-columns:repeat(3,1fr);gap:16px}}' +
  '.ic{display:block;color:#111;text-decoration:none}.ic h3{margin:8px 0;font-size:16px}' +
  '.fr{width:100%;aspect-ratio:4/5;overflow:hidden}.fr img{width:100%;height:100%;object-fit:cover}.fr.ct img{object-fit:contain}' +
  '.bx{background:#eee;border-radius:8px;padding:16px}' +
  '.av{width:120px;height:120px;border-radius:50%;overflow:hidden}.av img{width:100%;height:100%;object-fit:cover}';
const FILE_WIDE = png(60, 40);
const FILE_TALL = png(40, 60);
const FILE_ULTRA = png(160, 90);
const FILE_BROKEN = 'data:image/png;base64,AAAA';
// Те же пропорции, но края снимка белые (студийное фото на белом) или тёмные (фон съёмки).
const WHITE: [number, number, number] = [255, 255, 255];
const DARK: [number, number, number] = [40, 40, 40];
const WHITE_WIDE = png(60, 40, WHITE);
const WHITE_TALL = png(40, 60, WHITE);
const WHITE_ULTRA = png(160, 90, WHITE);
const DARK_WIDE = png(60, 40, DARK);
const DARK_TALL = png(40, 60, DARK);
const DARK_ULTRA = png(160, 90, DARK);
interface ImgRowOptions {
  frame?: string;
  boxed?: boolean;
  css?: string;
  frameStyle?: string;
}
const imgRow = (
  files: string[],
  { frame = 'fr', boxed = false, css = '', frameStyle = '' }: ImgRowOptions = {},
): string =>
  page(
    `<merfy-section data-section="collections-grid" data-section-id="grid-1"><div class="ir">${files
      .map((src) => {
        const inner = `<div class="${frame}" style="${frameStyle}"><img src="${src}" alt=""></div>`;
        return `<a class="ic" href="#">${boxed ? `<div class="bx">${inner}</div>` : inner}<h3>Шарфы</h3></a>`;
      })
      .join('')}</div></merfy-section>`,
    IMG_ROW_CSS + css,
  );

// Баннеры: широкий снимок как фон, заголовок и подпись поверх него.
const BANNER_CSS =
  '.bn{position:relative;display:block;height:380px;overflow:hidden;color:#fff}.bn img{width:100%;height:100%;object-fit:cover}' +
  '.bn div{position:absolute;left:24px;top:24px}.bn h2{margin:0;font-size:32px}.bn p{margin:8px 0 0}';
const BANNER_COLUMN = 'display:flex;flex-direction:column;gap:24px;max-width:1280px;margin:0 auto';
const BANNER_ROW = 'display:flex;gap:24px;max-width:1280px;margin:0 auto;padding:0 16px';
const banners = (count: number, wrapStyle: string): string =>
  `<div style="${wrapStyle}">${Array.from(
    { length: count },
    () =>
      `<a class="bn" href="#" style="flex:1"><img src="${FILE_ULTRA}" alt=""><div><h2>Акции недели</h2><p>Скидки до 30 процентов на всё</p></div></a>`,
  ).join('')}</div>`;

const IMAGE_CASES: Case[] = [
  {
    name: 'image-cropped: плитки 4:5 с горизонтальными снимками 3:2 — видна половина кадра (компьютер)',
    device: 'desktop',
    expected: 'image-cropped',
    html: imgRow([FILE_WIDE, FILE_WIDE, FILE_WIDE]),
  },
  {
    name: 'image-cropped: то же на телефоне в две колонки',
    expected: 'image-cropped',
    html: imgRow([FILE_WIDE, FILE_WIDE, FILE_WIDE, FILE_WIDE]),
  },
  {
    name: 'image-cropped: высокие снимки в горизонтальной рамке',
    device: 'desktop',
    expected: 'image-cropped',
    html: imgRow([FILE_TALL, FILE_TALL, FILE_TALL], { frameStyle: 'aspect-ratio:3/2' }),
  },
  {
    name: 'image-cropped: нет — одиночное фото с любой обрезкой',
    device: 'desktop',
    expected: '!image-cropped',
    html: imgRow([FILE_WIDE]),
  },
  {
    name: 'image-cropped: нет — карточки 4:5 с квадратными снимками (видно 80 %)',
    device: 'desktop',
    expected: '!image-cropped',
    html: imgRow([IMG_A, IMG_A, IMG_A]),
  },
  {
    name: 'image-cropped: нет — object-contain',
    device: 'desktop',
    expected: '!image-cropped',
    html: imgRow([FILE_WIDE, FILE_WIDE, FILE_WIDE], { frame: 'fr ct' }),
  },
  {
    name: 'image-cropped: нет — снимки не загружены',
    device: 'desktop',
    expected: '!image-cropped',
    html: imgRow([FILE_BROKEN, FILE_BROKEN, FILE_BROKEN]),
  },
  {
    name: 'image-cropped: нет — сильно обрезан один снимок из четырёх',
    device: 'desktop',
    expected: '!image-cropped',
    html: imgRow([IMG_A, IMG_A, IMG_A, FILE_ULTRA], { css: '.ir{grid-template-columns:repeat(4,1fr)}' }),
  },
  {
    name: 'image-cropped: нет — рамка меньше 120 px',
    device: 'desktop',
    expected: '!image-cropped',
    html: imgRow([FILE_WIDE, FILE_WIDE, FILE_WIDE], { css: '.ir{display:flex}.ic{width:100px}' }),
  },
  {
    name: 'image-cropped: нет — круглый аватар в широкой карточке',
    device: 'desktop',
    expected: '!image-cropped',
    html: imgRow([FILE_ULTRA, FILE_ULTRA, FILE_ULTRA], { frame: 'av' }),
  },
  {
    name: 'image-fit-mixed: лента карточек, снимки разных пропорций в серой рамке 4:5 с object-contain (компьютер)',
    device: 'desktop',
    expected: 'image-fit-mixed',
    html: imgRow([FILE_WIDE, FILE_TALL, FILE_ULTRA], { frame: 'fr ct', boxed: true }),
  },
  {
    name: 'image-fit-mixed: то же на телефоне (рамка от 160 px)',
    expected: 'image-fit-mixed',
    html: imgRow([FILE_WIDE, FILE_TALL, FILE_ULTRA, FILE_TALL], {
      frame: 'fr ct',
      boxed: true,
      css: '.bx{padding:4px}',
    }),
  },
  {
    name: 'image-fit-mixed: нет — все снимки одних пропорций с одинаковыми полями',
    device: 'desktop',
    expected: '!image-fit-mixed',
    html: imgRow([FILE_WIDE, FILE_WIDE, FILE_WIDE], { frame: 'fr ct', boxed: true }),
  },
  {
    name: 'image-fit-mixed: нет — ряд с object-cover',
    device: 'desktop',
    expected: '!image-fit-mixed',
    html: imgRow([FILE_WIDE, FILE_TALL, FILE_ULTRA], { boxed: true }),
  },
  {
    name: 'image-fit-mixed: нет — маленькие рамки (ряд логотипов)',
    device: 'desktop',
    expected: '!image-fit-mixed',
    html: imgRow([FILE_WIDE, FILE_TALL, FILE_ULTRA], {
      frame: 'fr ct',
      boxed: true,
      css: '.ir{display:flex}.ic{width:120px}.bx{padding:8px}',
    }),
  },
  // набор, а не ряд (30.11)
  {
    name: 'image-cropped: нет — на телефоне два широких фото в последнем ряду, у остальных шести кадр цел (медиана набора)',
    expected: '!image-cropped',
    html: imgRow([IMG_A, IMG_A, IMG_A, IMG_A, IMG_A, IMG_A, FILE_WIDE, FILE_WIDE]),
  },
  {
    name: 'image-cropped: карточки столбиком на телефоне — набор из одной колонки',
    expected: 'image-cropped',
    html: imgRow([FILE_WIDE, FILE_WIDE, FILE_WIDE, FILE_WIDE], { css: '.ir{grid-template-columns:1fr}' }),
  },
  {
    name: 'image-cropped: лента, где окно карусели (overflow hidden) срезало все слайды, кроме первого, — слайды за краем считаются',
    expected: 'image-cropped',
    html: imgRow(
      Array.from({ length: 8 }, () => FILE_WIDE),
      { css: '.ir{display:flex;overflow:hidden}.ic{flex:0 0 200px}' },
    ),
  },
  {
    name: 'image-cropped: нет — стопка разных блоков на всю ширину (рамки разного размера) не набор карточек',
    device: 'desktop',
    expected: '!image-cropped',
    html: page(
      `<div><div style="width:100%"><img src="${FILE_WIDE}" alt="" style="width:100%;height:200px;object-fit:cover"></div><div style="width:100%"><img src="${FILE_WIDE}" alt="" style="width:100%;height:520px;object-fit:cover"></div></div>`,
    ),
  },
  // фото карточки, а не фон и не полоса (30.11)
  ...(['desktop', 'mobile'] as const).map(
    (device): Case => ({
      name: `image-cropped: нет — два баннера столбиком, текст лежит поверх фото (${device})`,
      device,
      expected: '!image-cropped',
      html: page(banners(2, BANNER_COLUMN), BANNER_CSS),
    }),
  ),
  {
    name: 'image-cropped: нет — два баннера в ряд, текст поверх фото',
    device: 'desktop',
    expected: '!image-cropped',
    html: page(banners(2, BANNER_ROW), BANNER_CSS),
  },
  ...(['desktop', 'mobile'] as const).map(
    (device): Case => ({
      name: `image-cropped: нет — блоки «фото + текст» столбиком, рамка-полоса (${device})`,
      device,
      expected: '!image-cropped',
      html: page(
        `<div style="max-width:1000px;margin:0 auto">${Array.from(
          { length: 3 },
          () =>
            `<div style="margin-bottom:24px"><img src="${FILE_ULTRA}" alt="" style="width:100%;height:${device === 'mobile' ? 150 : 300}px;object-fit:cover"><h3>Заголовок блока</h3><p>Пара строк текста под фото.</p></div>`,
        ).join('')}</div>`,
      ),
    }),
  ),
  {
    name: 'image-cropped: товарные карточки — значок поверх фото, название и цена под ним, фото обрезано',
    device: 'desktop',
    expected: 'image-cropped',
    html: imgRow([FILE_WIDE, FILE_WIDE, FILE_WIDE], { css: '.ic{position:relative}' }).replace(
      /<h3>Шарфы<\/h3>/g,
      '<span style="position:absolute;top:8px;left:8px;background:#e11;color:#fff;padding:2px 6px;font-size:12px">−18 %</span><h3>Шарф шерстяной длинное название</h3><p>1 990 ₽</p>',
    ),
  },
  {
    name: 'image-cropped: галерея без текста, фото обрезаны',
    device: 'desktop',
    expected: 'image-cropped',
    html: page(
      `<div class="ir">${Array.from({ length: 3 }, () => `<div class="fr"><img src="${FILE_WIDE}" alt=""></div>`).join('')}</div>`,
      IMG_ROW_CSS,
    ),
  },
  // поля, которых не видно (30.11): студийное фото на белом
  {
    name: 'image-fit-mixed: нет — белые снимки разных пропорций на белой плашке (полей не видно)',
    device: 'desktop',
    expected: '!image-fit-mixed',
    html: imgRow([WHITE_WIDE, WHITE_TALL, WHITE_ULTRA], { frame: 'fr ct', boxed: true, css: '.bx{background:#fff}' }),
  },
  {
    name: 'image-fit-mixed: нет — белые снимки на светлой плашке с mix-blend-mode: multiply',
    device: 'desktop',
    expected: '!image-fit-mixed',
    html: imgRow([WHITE_WIDE, WHITE_TALL, WHITE_ULTRA], {
      frame: 'fr ct',
      boxed: true,
      css: '.bx{background:#eee}.fr img{mix-blend-mode:multiply}',
    }),
  },
  {
    name: 'image-fit-mixed: тёмные края снимков на белой плашке — поля видны',
    device: 'desktop',
    expected: 'image-fit-mixed',
    html: imgRow([DARK_WIDE, DARK_TALL, DARK_ULTRA], { frame: 'fr ct', boxed: true, css: '.bx{background:#fff}' }),
  },
  {
    name: 'image-fit-mixed: тёмные края на светлой плашке с multiply — поля видны',
    device: 'desktop',
    expected: 'image-fit-mixed',
    html: imgRow([DARK_WIDE, DARK_TALL, DARK_ULTRA], {
      frame: 'fr ct',
      boxed: true,
      css: '.bx{background:#eee}.fr img{mix-blend-mode:multiply}',
    }),
  },
  {
    name: 'image-fit-mixed: белые снимки на заметно другой плашке без multiply — поля видны',
    device: 'desktop',
    expected: 'image-fit-mixed',
    html: imgRow([WHITE_WIDE, WHITE_TALL, WHITE_ULTRA], { frame: 'fr ct', boxed: true, css: '.bx{background:#ddd}' }),
  },
];

const CASES: Case[] = [
  // ---- row-unequal ----
  {
    name: 'row-unequal: фото в карточках разной высоты',
    expected: 'row-unequal',
    html: page(
      `<merfy-section data-section="products" data-section-id="products-1"><div class="row">
<div class="card"><img src="${IMG_A}" style="width:100%;height:100px"><p>Шарф</p></div>
<div class="card"><img src="${IMG_A}" style="width:100%;height:140px"><p>Шарф</p></div>
<div class="card"><img src="${IMG_A}" style="width:100%;height:100px"><p>Шарф</p></div></div></merfy-section>`,
      CARDS_CSS + '.row{align-items:flex-start}',
    ),
  },
  {
    name: 'row-unequal: карточки с рамкой разной высоты (низ не выровнен)',
    expected: 'row-unequal',
    html: page(
      '<div class="row"><div class="card"><p>Коротко</p><p>Две строки</p></div><div class="card"><p>Длинный текст карточки, который занимает несколько строк и тянет её вниз</p></div></div>',
      CARDS_CSS + '.row{align-items:flex-start}',
    ),
  },
  {
    name: 'row-unequal: нет — фото с aspect-ratio, карточки растянуты',
    expected: 'none',
    html: page(
      `<div class="row">${[1, 2]
        .map(
          (n) =>
            `<div class="card"><img src="${IMG_A}" style="width:100%;aspect-ratio:4/5;object-fit:cover"><p>${'Шарф '.repeat(n)}</p></div>`,
        )
        .join('')}</div>`,
      CARDS_CSS,
    ),
  },
  {
    name: 'row-unequal: нет — колонки текста без рамки разной длины',
    expected: 'none',
    html: page(
      '<div class="row" style="align-items:flex-start"><div style="flex:1"><p>Коротко</p></div><div style="flex:1"><p>Намного более длинный текст колонки, который не видно по рамке, потому что рамки нет вовсе</p></div></div>',
      '.row{display:flex;gap:12px;padding:0 16px}',
    ),
  },
  {
    name: 'row-unequal: нет — аккордеоны раскрыты по-разному',
    expected: 'none',
    html: page(
      '<div class="row"><details class="card" open><summary>Вопрос</summary><p>Ответ длинный<br>в две строки<br>и ещё</p></details><details class="card"><summary>Вопрос</summary><p>Ответ</p></details></div>',
      CARDS_CSS + '.row{align-items:flex-start}',
    ),
  },
  // ---- row-not-filling ----
  {
    name: 'row-not-filling: 8 полосок по 20 px в ряду на всю ширину',
    expected: 'row-not-filling',
    html: page(
      `<div class="bars">${'<i class="bar"></i>'.repeat(8)}</div>`,
      '.bars{display:flex;gap:4px;padding:0 16px;width:100%}.bar{display:block;width:20px;height:3px;background:#222}',
    ),
  },
  {
    name: 'row-not-filling: нет — полоски flex-1 на всю ширину',
    expected: 'none',
    html: page(
      `<div class="bars">${'<i class="bar"></i>'.repeat(8)}</div>`,
      '.bars{display:flex;gap:4px;padding:0 16px;width:100%}.bar{display:block;flex:1;height:3px;background:#222}',
    ),
  },
  {
    name: 'row-not-filling: нет — точки-индикаторы по центру',
    expected: 'none',
    html: page(
      `<div class="dots">${'<span class="dot" role="tab"></span>'.repeat(5)}</div>`,
      '.dots{display:flex;gap:6px;justify-content:center}.dot{display:block;width:8px;height:8px;border-radius:50%;background:#222}',
    ),
  },
  {
    name: 'row-not-filling: полоски с role="tab" выше 12 px тоже считаются',
    expected: 'row-not-filling',
    html: page(
      `<div class="bars">${'<button role="tab" class="bar" aria-label="Сторис"></button>'.repeat(4)}</div>`,
      '.bars{display:flex;gap:4px;padding:0 16px;width:100%}.bar{display:block;width:40px;height:20px;border:0;background:#222}',
    ),
  },
  // ---- overflow-x ----
  {
    name: 'overflow-x: блок шире экрана на телефоне',
    expected: 'overflow-x',
    html: page(
      '<merfy-section data-section="promo" data-section-id="promo-1"><div style="width:600px;height:40px;background:#c00">Акция</div></merfy-section>',
    ),
  },
  {
    name: 'overflow-x: нет — карусель с прокруткой внутри экрана',
    expected: 'none',
    html: page(
      '<div style="overflow-x:auto"><div style="display:flex;width:900px"><div style="width:300px;height:40px;background:#ccc"></div><div style="width:300px;height:40px;background:#aaa"></div><div style="width:300px;height:40px;background:#888"></div></div></div>',
    ),
  },
  {
    name: 'overflow-x: на компьютере не запускается',
    device: 'desktop',
    expected: 'none',
    html: page('<div style="width:2000px;height:40px;background:#c00">Акция</div>'),
  },
  // ---- text-clipped ----
  {
    name: 'text-clipped: заголовок обрезан фиксированной высотой',
    expected: 'text-clipped',
    html: page(
      '<merfy-section data-section="hero" data-section-id="hero-1"><h2 style="height:24px;overflow:hidden;margin:16px;font-size:20px">Очень длинный заголовок, который не помещается в одну строку на экране телефона</h2></merfy-section>',
    ),
  },
  {
    name: 'text-clipped: нет — line-clamp',
    expected: 'none',
    html: page(
      '<p style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin:16px">Длинный абзац, который обрезается по двум строкам намеренно, потому что стоит line-clamp, и в нём достаточно слов, чтобы занять больше двух строк на экране телефона.</p>',
    ),
  },
  {
    name: 'text-clipped: нет — многоточие',
    expected: 'none',
    html: page(
      '<p style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:16px">Длинная строка, которая обрезается многоточием, потому что не помещается в ширину экрана телефона</p>',
    ),
  },
  {
    name: 'text-clipped: нет — карусель показывает следующую карточку краем',
    expected: 'none',
    html: page(
      '<div style="overflow:hidden"><div style="display:flex;gap:16px;width:900px"><div style="width:300px;padding:16px;background:#eee"><h3>Первая карточка</h3></div><div style="width:300px;padding:16px;background:#ddd"><h3>Вторая карточка с длинным названием</h3></div></div></div>',
    ),
  },
  // ---- overlap ----
  {
    name: 'overlap: две кнопки лежат друг на друге',
    expected: 'overlap',
    html: page(
      '<div style="position:relative;height:120px;margin:16px"><button style="position:absolute;left:0;top:0;width:140px;height:48px">Купить</button><button style="position:absolute;left:80px;top:10px;width:140px;height:48px">В корзину</button></div>',
    ),
  },
  {
    name: 'overlap: крестик на заголовке',
    expected: 'overlap',
    html: page(
      // Крестик над началом заголовка: первая строка начинается у левого края в любом шрифте. Справа (right:60px) наложение
      // зависело от ширины шрифта — конец первой строки на телефоне ложился впритык к крестику и в CI на Linux не находился.
      '<div style="position:relative;margin:16px"><h2 style="margin:0">Подписка на новости магазина</h2><button aria-label="Закрыть" style="position:absolute;left:24px;top:0;width:44px;height:44px">×</button></div>',
    ),
  },
  {
    name: 'overlap: нет — текст поверх фото первого экрана и кнопка под ним',
    expected: 'none',
    html: page(
      `<div style="position:relative;height:300px"><img src="${IMG_A}" style="width:100%;height:300px;object-fit:cover" alt=""><h1 style="position:absolute;left:16px;top:60px;margin:0;color:#fff">Тёплые шарфы</h1><p style="position:absolute;left:16px;top:120px;margin:0;color:#fff">Новая коллекция</p><a href="/c" style="position:absolute;left:16px;top:200px;display:block;min-height:48px;padding:12px 24px;background:#fff">Смотреть</a></div>`,
    ),
  },
  {
    name: 'overlap: нет — иконки соцсетей в ряд',
    expected: 'none',
    html: page(
      `<div style="display:flex;gap:8px;padding:16px">${['vk', 'tg', 'ok', 'yt']
        .map(
          (n) =>
            `<a href="/${n}" aria-label="${n}" style="display:flex;width:48px;height:48px;align-items:center;justify-content:center"><svg width="24" height="24"><circle cx="12" cy="12" r="10"/></svg></a>`,
        )
        .join('')}</div>`,
    ),
  },
  {
    name: 'overlap: нет — кнопка «в избранное» на фото-ссылке карточки',
    expected: 'none',
    html: page(
      `<div style="position:relative;margin:16px;width:200px"><a href="/p"><img src="${IMG_A}" style="width:200px;height:200px" alt=""></a><button aria-label="В избранное" style="position:absolute;right:8px;top:8px;width:48px;height:48px">♥</button></div>`,
    ),
  },
  // ---- image-distorted ----
  {
    name: 'image-distorted: картинка 2:1 втиснута в квадрат',
    expected: 'image-distorted',
    html: page(`<img src="${wideImg}" style="width:200px;height:200px;margin:16px" alt="">`),
  },
  {
    name: 'image-distorted: нет — object-fit cover',
    expected: 'none',
    html: page(`<img src="${wideImg}" style="width:200px;height:200px;object-fit:cover;margin:16px" alt="">`),
  },
  {
    name: 'image-distorted: нет — пропорции сохранены',
    expected: 'none',
    html: page(`<img src="${wideImg}" style="width:200px;height:auto;margin:16px" alt="">`),
  },
  // ---- tap-small, text-small, columns-many ----
  {
    name: 'tap-small: кнопка 32 px',
    expected: 'tap-small',
    html: page('<button style="height:32px;margin:16px;padding:0 16px">Купить</button>'),
  },
  {
    name: 'tap-small: нет — кнопка 48 px и ссылка внутри абзаца',
    expected: 'none',
    html: page(
      '<button style="height:48px;margin:16px;padding:0 16px">Купить</button><p style="margin:16px;font-size:16px">Читайте <a href="/terms">условия доставки</a> перед заказом.</p>',
    ),
  },
  {
    name: 'tap-small: на компьютере не запускается',
    device: 'desktop',
    expected: 'none',
    html: page('<button style="height:32px;margin:16px;padding:0 16px">Купить</button>'),
  },
  {
    name: 'text-small: подпись 10 px',
    expected: 'text-small',
    html: page('<p style="margin:16px;font-size:10px">Доставка по всей России от двух дней</p>'),
  },
  {
    name: 'text-small: нет — 12 px и крупнее',
    expected: 'none',
    html: page('<p style="margin:16px;font-size:12px">Доставка по России</p><p style="font-size:16px">Текст</p>'),
  },
  {
    name: 'text-small: на компьютере не запускается',
    device: 'desktop',
    expected: 'none',
    html: page('<p style="margin:16px;font-size:10px">Доставка по всей России от двух дней</p>'),
  },
  {
    name: 'columns-many: три колонки карточек с фото на телефоне',
    expected: 'columns-many',
    html: page(
      `<div class="row">${[1, 2, 3].map(() => `<div class="card"><img src="${IMG_A}" style="width:100%;aspect-ratio:1;object-fit:cover"><p>Шарф</p></div>`).join('')}</div>`,
      CARDS_CSS,
    ),
  },
  {
    name: 'columns-many: нет — две колонки',
    expected: 'none',
    html: page(
      `<div class="row">${[1, 2].map(() => `<div class="card"><img src="${IMG_A}" style="width:100%;aspect-ratio:1;object-fit:cover"><p>Шарф</p></div>`).join('')}</div>`,
      CARDS_CSS,
    ),
  },
  {
    name: 'columns-many: нет — три фото без текста (галерея)',
    expected: 'none',
    html: page(
      `<div class="row">${[1, 2, 3].map(() => `<div class="card"><img src="${IMG_A}" style="width:100%;aspect-ratio:1;object-fit:cover"></div>`).join('')}</div>`,
      CARDS_CSS,
    ),
  },
  ...ORPHAN_CASES,
  ...STACK_CASES,
  ...PLAIN_CASES,
  ...VOID_CASES,
  ...IMAGE_CASES,
];

describe.skipIf(!hasChromium)('проверки вёрстки · настоящий Chromium', () => {
  it.each(CASES)(
    '$name',
    async ({ html, expected, device }) => {
      const codes = await codesOn(html, device ?? 'mobile');
      if (expected === 'none') expect(codes).toEqual([]);
      else if (expected.startsWith('!')) expect(codes).not.toContain(expected.slice(1));
      else expect(codes).toContain(expected);
    },
    60_000,
  );

  it('находка несёт секцию, место и русский текст «что не так · как починить»', async () => {
    const html = CASES.find((item) => item.name.startsWith('row-unequal: фото'))?.html ?? '';
    const rendered = await renderer.open({ html, devices: ['mobile'] });
    try {
      const [session] = rendered.sessions;
      const found = (await session?.layout()) ?? [];
      const first = found.find((finding) => finding.code === 'row-unequal');
      expect(first?.section).toBe('products-1');
      expect(first?.text).toMatch(/разной высоты.* · .*aspect-/);
      expect(first?.clip.width).toBeGreaterThan(300);
    } finally {
      await rendered.close();
    }
  }, 60_000);

  const TEXT_CASES: Array<[string, LookDevice, string, string, RegExp]> = [
    [
      'row-orphan',
      'desktop',
      bundle(),
      'bundle-1',
      /5 элементов по 4 в ряд: последний остался один.* · .*md:grid-cols-3.*«\+»/,
    ],
    [
      'stack-tall',
      'mobile',
      tiles(5),
      'tiles-1',
      /5 одинаковых блоков стоят столбиком и занимают [\d,]+ экрана.* · .*grid-cols-2.*carousel/,
    ],
    [
      'button-plain',
      'mobile',
      btnPage(PLAIN_BUTTON),
      'cta-1',
      /Кнопка «Показать ещё» \d+×44 px с полями 24 px выглядит как текст.* · .*bg-secondary text-secondary-foreground.*bg-primary text-primary-foreground.*border border-foreground, заменив border-width-button.*px-0.*underline/,
    ],
    [
      'card-void',
      'desktop',
      voidPage(vTile('s6 r2') + vTile('s6') + vTile('s6')),
      'collections-1',
      /пустое поле высотой \d+ px \(\d+ % её высоты\).* · .*flex-1 min-h-0.*shrink-0.*size-full object-cover.*md:col-span-6 рядом с md:col-span-3.*row-span, h-full/,
    ],
    [
      'image-cropped',
      'desktop',
      imgRow([FILE_WIDE, FILE_WIDE, FILE_WIDE]),
      'grid-1',
      /Фото в 3 карточках обрезаны рамкой 3\d\d×4\d\d px: видно около 53 % кадра.* · .*aspect-\[3\/2\] w-full, img — size-full object-cover/,
    ],
    [
      'image-fit-mixed',
      'desktop',
      imgRow([FILE_WIDE, FILE_TALL, FILE_ULTRA], { frame: 'fr ct', boxed: true }),
      'grid-1',
      /Фото в 3 карточках вписаны в рамки \d+×\d+ px по-разному: занимают от 45 % до 83 % рамки.* · .*size-full object-cover, рамке — aspect-\[3\/2\] w-full/,
    ],
  ];
  it.each(TEXT_CASES)(
    '%s: находка называет секцию и несёт «что не так · как починить»',
    async (code, device, html, section, text) => {
      const rendered = await renderer.open({ html, devices: [device] });
      try {
        const found = (await rendered.sessions[0]?.layout()) ?? [];
        const own = found.find((finding) => finding.code === code);
        expect(own?.section).toBe(section);
        expect(own?.text).toMatch(text);
      } finally {
        await rendered.close();
      }
    },
    60_000,
  );

  it('card-void: раскладка по совету (крупная плитка шире соседей, фото заполняет её высоту) не даёт ни card-void, ни row-unequal', async () => {
    const fixed = voidPage(vTile('s6 r2', 'ph fill') + repeat(4, vTile('s3')));
    const codes = await codesOn(fixed, 'desktop');
    expect(codes).not.toContain('card-void');
    expect(codes).not.toContain('row-unequal');
  }, 60_000);

  it('card-void: находка не зависит от места секции — выше растянутой плитки стоит больше 60 высоких карточек', async () => {
    const above = `<merfy-section data-section="catalog" data-section-id="catalog-1"><div class="g12">${repeat(70, vTile('s3'))}</div></merfy-section>`;
    const tiles = `<merfy-section data-section="collections" data-section-id="collections-1"><div class="g12">${vTile('s6 r2') + vTile('s6') + vTile('s6')}</div></merfy-section>`;
    const rendered = await renderer.open({ html: page(above + tiles, VOID_CSS), devices: ['desktop'] });
    try {
      const found = (await rendered.sessions[0]?.layout()) ?? [];
      expect(found.filter((finding) => finding.code === 'card-void').map((finding) => finding.section)).toEqual([
        'collections-1',
      ]);
    } finally {
      await rendered.close();
    }
  }, 60_000);

  it('card-void: нет — «карточка» с поддеревом больше 150 элементов — целый блок страницы, её не разбирают', async () => {
    const heavy = `<a class="vt s6 r2" href="#"><div class="ph"><img src="${IMG_A}" alt=""></div><div class="tx"><h3>Шарфы</h3><span>12 товаров</span>${'<i hidden></i>'.repeat(160)}</div></a>`;
    expect(await codesOn(voidPage(heavy + vTile('s6') + vTile('s6')), 'desktop')).not.toContain('card-void');
  }, 60_000);

  it('image-cropped и image-fit-mixed: одна сетка — один вердикт и один совет на компьютере и телефоне', async () => {
    const asked = async (html: string, code: string, device: LookDevice): Promise<string> => {
      const rendered = await renderer.open({ html, devices: [device] });
      try {
        const found = (await rendered.sessions[0]?.layout()) ?? [];
        return found.find((finding) => finding.code === code)?.text ?? '';
      } finally {
        await rendered.close();
      }
    };
    const aspect = (text: string): string | undefined => /aspect-\[\d+\/\d+\]|aspect-square/.exec(text)?.[0];
    const cards = [FILE_WIDE, FILE_WIDE, FILE_TALL, FILE_WIDE, FILE_WIDE, FILE_WIDE, FILE_TALL, FILE_WIDE];
    const mixed = [FILE_WIDE, FILE_TALL, FILE_ULTRA, FILE_WIDE, FILE_TALL, FILE_ULTRA, FILE_WIDE, FILE_TALL];
    const pairs: Array<[string, string]> = [
      [imgRow(cards), 'image-cropped'],
      [imgRow(mixed, { frame: 'fr ct', boxed: true, css: '.bx{padding:4px}' }), 'image-fit-mixed'],
    ];
    for (const [html, code] of pairs) {
      const desktop = await asked(html, code, 'desktop');
      const mobile = await asked(html, code, 'mobile');
      expect(desktop).not.toBe('');
      expect(mobile).not.toBe('');
      expect(aspect(mobile)).toBe(aspect(desktop));
      expect(desktop).not.toContain('ряда');
    }
  }, 120_000);

  it('image-cropped и image-fit-mixed: рамка с пропорциями из совета и object-cover не даёт ни одной из них', async () => {
    const files = [FILE_WIDE, FILE_TALL, FILE_ULTRA];
    const asked = async (html: string, code: string): Promise<string> => {
      const rendered = await renderer.open({ html, devices: ['desktop'] });
      try {
        const found = (await rendered.sessions[0]?.layout()) ?? [];
        return found.find((finding) => finding.code === code)?.text ?? '';
      } finally {
        await rendered.close();
      }
    };
    const cropped = await asked(imgRow([FILE_WIDE, FILE_WIDE, FILE_TALL]), 'image-cropped');
    const mixed = await asked(imgRow(files, { frame: 'fr ct', boxed: true }), 'image-fit-mixed');
    for (const text of [cropped, mixed]) {
      const [, width, height] = /aspect-\[(\d+)\/(\d+)\]/.exec(text) ?? [];
      expect(width).toBeDefined();
      const fixed = imgRow(files, { boxed: true, frameStyle: `aspect-ratio:${width}/${height}` });
      const codes = await codesOn(fixed, 'desktop');
      expect(codes).not.toContain('image-cropped');
      expect(codes).not.toContain('image-fit-mixed');
    }
  }, 60_000);

  it('вырезка — JPEG именно того места, куда указывает находка (картинка ниже первого экрана)', async () => {
    const green = png(80, 40, [0, 160, 0]);
    const html = page(
      `<div style="height:1500px;background:#eee">пустое место</div><img src="${green}" style="width:200px;height:200px;margin:0 20px" alt=""><div style="height:600px"></div>`,
    );
    const rendered = await renderer.open({ html, devices: ['mobile'] });
    try {
      const result = await runLayoutChecks(rendered.sessions);
      const [finding] = result.findings;
      expect(finding?.code).toBe('image-distorted');
      expect(finding?.image).not.toBeNull();
      expect(finding?.clip?.y).toBeGreaterThan(1_400);
      const center = await pixelAtCenter(finding?.image ?? '');
      expect(center.green).toBeGreaterThan(120);
      expect(center.red).toBeLessThan(60);
      expect(result.clipBytes).toBeGreaterThan(0);
    } finally {
      await rendered.close();
    }
  }, 60_000);

  it('выход за экран: виновник — блок страницы, а не содержимое плавающего баннера (оно страницу не прокручивает)', async () => {
    const html = page(
      '<div style="width:500px;height:30px;background:#c00">Акция</div><div style="position:fixed;left:0;bottom:0;width:100%;padding:16px;background:#fff"><div style="width:420px;height:30px;background:#ccc">Мы используем cookie</div></div><div style="height:2000px"></div>',
    );
    const rendered = await renderer.open({ html, devices: ['mobile'] });
    try {
      const found = (await rendered.sessions[0]?.layout()) ?? [];
      const overflow = found.filter((finding) => finding.code === 'overflow-x');
      expect(overflow).toHaveLength(1);
      expect(overflow[0]?.text).toContain('на 110 px');
      expect(overflow[0]?.fixed).toBe(false);
    } finally {
      await rendered.close();
    }
  }, 60_000);

  it('находка внутри плавающего баннера: вырезка снимается без прокрутки, на самом баннере', async () => {
    const orange = png(80, 40, [230, 120, 0]);
    const html = page(
      `<div style="height:3000px"></div><div style="position:fixed;left:0;bottom:0;width:100%;height:120px;background:#fff"><img src="${orange}" style="width:200px;height:200px;margin:0 20px;position:absolute;bottom:0" alt=""></div>`,
    );
    const rendered = await renderer.open({ html, devices: ['mobile'] });
    try {
      const result = await runLayoutChecks(rendered.sessions);
      const finding = result.findings.find((item) => item.code === 'image-distorted');
      expect(finding?.image).not.toBeNull();
      const center = await pixelAtCenter(finding?.image ?? '');
      expect(center.red).toBeGreaterThan(150);
      expect(center.green).toBeGreaterThan(70);
      expect(center.blue).toBeLessThan(80);
    } finally {
      await rendered.close();
    }
  }, 60_000);

  it('страница с сотнями элементов проверяется быстро', async () => {
    const cards = Array.from(
      { length: 400 },
      (_, n) => `<div class="card"><p>Карточка ${n}</p><a href="/p${n}">Подробнее</a></div>`,
    ).join('');
    const html = page(`<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">${cards}</div>`, CARDS_CSS);
    const rendered = await renderer.open({ html, devices: ['mobile'] });
    try {
      const started = Date.now();
      await rendered.sessions[0]?.layout();
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await rendered.close();
    }
  }, 60_000);
});

describe.skipIf(!hasChromium)('снимок одной секции · настоящий Chromium', () => {
  const section = (id: string, style: string, inner = ''): string =>
    `<merfy-section data-section="block" data-section-id="${id}" style="display:block;${style}">${inner}</merfy-section>`;

  async function onPage<T>(html: string, work: (session: PageSession) => Promise<T>): Promise<T> {
    const rendered = await renderer.open({ html, devices: ['mobile'] });
    try {
      const [session] = rendered.sessions;
      if (session === undefined) throw new Error('нет экрана');
      return await work(session);
    } finally {
      await rendered.close();
    }
  }

  it('высокая секция ниже экрана: вся в кадре (выше экрана телефона), липкая шапка её не закрывает', async () => {
    const html = page(
      `<header style="position:sticky;top:0;height:60px;background:#d00">шапка</header>` +
        `<div style="height:1000px;background:#ccc"></div>` +
        section(
          'mid-1',
          'height:1200px',
          '<div style="height:600px;background:#0a0"></div><div style="height:600px;background:#00c"></div>',
        ) +
        `<div style="height:2000px;background:#ccc"></div>`,
    );

    await onPage(html, async (session) => {
      const place = await session.locateSection('mid-1');
      expect(place).toMatchObject({ y: 1060, height: 1200, fullHeight: 1200, pinned: false });
      if (place === null) return;
      const image = Buffer.from(await session.shootSection(place, 'mid-1', 80)).toString('base64');
      const probe = await jpegProbe(image, [
        [0.5, 0.05],
        [0.5, 0.95],
      ]);
      expect(probe.height).toBe(1200);
      expect(probe.width).toBe(390);
      // Верх — зелёный (не красная шапка поверх), низ — синий.
      expect(probe.colors[0]?.green).toBeGreaterThan(120);
      expect(probe.colors[0]?.red).toBeLessThan(60);
      expect(probe.colors[1]?.blue).toBeGreaterThan(120);
    });
  }, 60_000);

  it('секция выше предела — в кадре верх, полная высота в месте; последняя секция страницы снимается целиком', async () => {
    const html = page(
      section('tall-1', 'height:2400px;background:#0a0') + section('last-1', 'height:300px;background:#c60'),
    );

    await onPage(html, async (session) => {
      const tall = await session.locateSection('tall-1');
      expect(tall).toMatchObject({ height: 1_600, fullHeight: 2_400 });
      const last = await session.locateSection('last-1');
      if (tall === null || last === null) throw new Error('нет секций');
      const probe = await jpegProbe(Buffer.from(await session.shootSection(last, 'last-1', 80)).toString('base64'), [
        [0.5, 0.5],
      ]);
      expect(probe.height).toBe(300);
      expect(probe.colors[0]?.red).toBeGreaterThan(150);
      const topProbe = await jpegProbe(Buffer.from(await session.shootSection(tall, 'tall-1', 80)).toString('base64'), [
        [0.5, 0.5],
      ]);
      expect(topProbe.height).toBe(1_600);
    });
  }, 60_000);

  it('баннер поверх страницы (обёртка без высоты, внутри fixed) и липкая шапка — снимаются по месту, без прокрутки', async () => {
    const html = page(
      `<header data-section="header" data-section-id="header-1" style="position:sticky;top:0;height:70px;background:#d00">шапка</header>` +
        `<div style="height:3000px;background:#ccc"></div>` +
        section(
          'cookie-1',
          '',
          '<div style="position:fixed;left:0;bottom:0;width:100%;height:120px;background:#e07800">cookie</div>',
        ),
    );

    await onPage(html, async (session) => {
      const banner = await session.locateSection('cookie-1');
      expect(banner).toMatchObject({ pinned: true, height: 120, y: 844 - 120 });
      const header = await session.locateSection('header-1');
      expect(header).toMatchObject({ pinned: true, y: 0, height: 70 });
      if (banner === null || header === null) return;
      const orange = await jpegProbe(
        Buffer.from(await session.shootSection(banner, 'cookie-1', 80)).toString('base64'),
        [[0.5, 0.5]],
      );
      expect(orange.colors[0]?.red).toBeGreaterThan(180);
      expect(orange.colors[0]?.blue).toBeLessThan(60);
      const red = await jpegProbe(Buffer.from(await session.shootSection(header, 'header-1', 80)).toString('base64'), [
        [0.5, 0.5],
      ]);
      expect(red.colors[0]?.red).toBeGreaterThan(150);
      expect(red.colors[0]?.green).toBeLessThan(60);
    });
  }, 60_000);

  it('нет такой секции, скрытая стилями, id с кавычкой — null', async () => {
    const html = page(section('hero-1', 'height:200px') + section('gone-1', 'display:none') + section('a', 'height:0'));

    await onPage(html, async (session) => {
      expect(await session.locateSection('hero-2')).toBeNull();
      expect(await session.locateSection('gone-1')).toBeNull();
      expect(await session.locateSection('a')).toBeNull();
      expect(await session.locateSection('"] , [data-section-id="hero-1')).toBeNull();
      expect(await session.locateSection('hero-1')).not.toBeNull();
    });
  }, 60_000);

  it('проверки вёрстки с id секции дают находки только её — чужие не вытесняют', async () => {
    const green = png(80, 40, [0, 160, 0]);
    const squashed = (height: number) =>
      `<img src="${green}" style="width:200px;height:${height}px;margin:0 20px" alt="">`;
    // Семь секций с сильным искажением и восьмая со слабым: проверки отдают шесть сильнейших (по одной на секцию).
    const html = page(
      ['a-1', 'b-1', 'c-1', 'd-1', 'e-1', 'f-1', 'g-1']
        .map((id) => section(id, 'padding:8px', squashed(200)))
        .join('') + section('last-1', 'padding:8px', squashed(150)),
    );

    await onPage(html, async (session) => {
      const all = await session.layout();
      expect(all.map((finding) => finding.section)).not.toContain('last-1');
      const own = await session.layout('last-1');
      expect(own.map((finding) => [finding.code, finding.section])).toEqual([['image-distorted', 'last-1']]);
      expect(await session.layout('absent-1')).toEqual([]);
    });
  }, 60_000);
});

interface Probe {
  width: number;
  height: number;
  colors: Array<{ red: number; green: number; blue: number }>;
}

// Размер JPEG и цвета в точках `[доля ширины, доля высоты]`.
async function jpegProbe(base64: string, points: Array<[number, number]>): Promise<Probe> {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const tab = await browser.newPage();
    return await tab.evaluate(
      async ({ data, at }) => {
        const image = new Image();
        image.src = `data:image/jpeg;base64,${data}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d');
        context?.drawImage(image, 0, 0);
        const colors = at.map(([fx, fy]) => {
          const pixel = context?.getImageData(Math.floor(image.width * fx), Math.floor(image.height * fy), 1, 1).data;
          return { red: pixel?.[0] ?? 0, green: pixel?.[1] ?? 0, blue: pixel?.[2] ?? 0 };
        });
        return { width: image.width, height: image.height, colors };
      },
      { data: base64, at: points },
    );
  } finally {
    await browser.close();
  }
}

// Цвет центра JPEG: картинка рисуется в соседней вкладке, пиксель читается с холста.
async function pixelAtCenter(base64: string): Promise<{ red: number; green: number; blue: number }> {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const tab = await browser.newPage();
    const pixel = await tab.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/jpeg;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context?.drawImage(image, 0, 0);
      return Array.from(
        context?.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1).data ?? [],
      );
    }, base64);
    return { red: pixel[0] ?? 0, green: pixel[1] ?? 0, blue: pixel[2] ?? 0 };
  } finally {
    await browser.close();
  }
}

// ---- card-void: мелкие плитки (живая проба 29.11, 292×427 px, пустота 171 px = 40 %) ----

// Одна высокая плитка (фото во всю высоту) и четыре мелких, растянутых по высоте ряда: у мелких фото сверху (пропорции
// `photo`), название, а счётчик внизу — пустое поле между ними.
const smallTiles = (rowHeight: number, photo: string): string =>
  voidPage(
    vTile('s6 r2', 'ph fill') + repeat(4, vTile('s3', 'ph sm')),
    'g12',
    `.g12{grid-auto-rows:${rowHeight}px}.ph.sm{aspect-ratio:${photo};overflow:hidden}`,
  );

async function voidTextOf(html: string): Promise<string> {
  const rendered = await renderer.open({ html, devices: ['desktop'] });
  try {
    const found = (await rendered.sessions[0]?.layout()) ?? [];
    return found.find((finding) => finding.code === 'card-void')?.text ?? '';
  } finally {
    await rendered.close();
  }
}

// ---- ленивые фото ленты (живая проба 29.11): набор не зависит от того, сколько слайдов окно уже загрузило ----

// Картинки отдаёт настоящий сервер на петле, а страница видит их по публичному имени `img.test` (правило разрешения
// имён браузера): так запросы проходят тот же фильтр адресов, что и у снимка, а `loading="lazy"` работает как у магазина.
const LAZY_HOST = 'img.test';
const dataBytes = (dataUrl: string): Buffer => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
const PHOTO_BYTES: Record<string, Buffer> = { '/tall.png': dataBytes(FILE_TALL), '/wide.png': dataBytes(FILE_WIDE) };

let photoServer: Server | undefined;
let photoPort = 0;
const requested: string[] = [];

const photoHandler = (request: IncomingMessage, response: ServerResponse): void => {
  const path = new URL(request.url ?? '/', 'http://x').pathname;
  requested.push(path);
  const bytes = PHOTO_BYTES[path];
  // /hang.png не отвечает вовсе — картинка, которая не успевает за предел времени проверки.
  if (bytes === undefined) return;
  setTimeout(() => response.writeHead(200, { 'content-type': 'image/png' }).end(bytes), 120);
};

// Лента 240-пиксельных слайдов в окне прокрутки: фото ленивые, рамка одна (4:5); у первых `tall` снимков вертикальные,
// у остальных горизонтальные (на них рамка обрезает кадр). Окно на компьютере показывает около пяти слайдов, на
// телефоне — полтора, остальные браузер не грузит.
const lazyStrip = (files: string[]): string =>
  `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<script id="merfy-config" type="application/json">{"shop":{"url":"http://${LAZY_HOST}:${photoPort}"}}</script>
<style>*{box-sizing:border-box}body{margin:0;font:16px/1.4 sans-serif}img{display:block}${IMG_ROW_CSS}.ir{display:flex;overflow-x:auto;gap:12px}.ic{flex:0 0 240px}</style></head>
<body><merfy-section data-section="collections-grid" data-section-id="strip-1"><div class="ir">${files
    .map(
      (file, index) =>
        `<a class="ic" href="#"><div class="fr"><img loading="lazy" src="${file}?n=${index}" alt=""></div><h3>Шарфы</h3></a>`,
    )
    .join('')}</div></merfy-section></body></html>`;

async function stripFindings(html: string, device: LookDevice): Promise<LayoutFinding[]> {
  const browser = await chromium.launch({
    args: [
      '--no-sandbox',
      `--host-resolver-rules=MAP ${LAZY_HOST} 127.0.0.1`,
      // Страница по «публичному» имени не может открыть петлю (защита частных сетей) — в тесте иначе картинок не будет.
      '--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,LocalNetworkAccessChecks,PrivateNetworkAccessForWorkers',
    ],
  });
  const mobile = device === 'mobile';
  const context = await browser.newContext({
    viewport: VIEWPORTS[device],
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: 1,
  });
  try {
    const session = await openPage(context, device, html);
    return await session.layout();
  } finally {
    await browser.close();
  }
}

const countOf = (finding: LayoutFinding | undefined): number =>
  Number(/Фото в (\d+) карточках/.exec(finding?.text ?? '')?.[1] ?? 0);
const croppedOf = (found: LayoutFinding[]): LayoutFinding | undefined =>
  found.find((finding) => finding.code === 'image-cropped');

describe.skipIf(!hasChromium)('image-cropped · ленивые фото ленты', () => {
  beforeAll(async () => {
    photoServer = createServer(photoHandler);
    await new Promise<void>((resolve) => photoServer?.listen(0, '127.0.0.1', resolve));
    const address: AddressInfo | string | null | undefined = photoServer.address();
    photoPort = typeof address === 'object' && address !== null ? address.port : 0;
  });
  afterAll(() => {
    photoServer?.closeAllConnections();
    photoServer?.close();
  });

  const twelve = [...Array.from({ length: 2 }, () => '/tall.png'), ...Array.from({ length: 10 }, () => '/wide.png')];

  it('в набор идут все 12 слайдов, а не те, что окно успело загрузить: вердикт и совет одни на компьютере и телефоне', async () => {
    const html = lazyStrip(twelve);
    const desktop = croppedOf(await stripFindings(html, 'desktop'));
    const mobile = croppedOf(await stripFindings(html, 'mobile'));
    expect(countOf(desktop)).toBe(12);
    expect(countOf(mobile)).toBe(12);
    expect(mobile?.text).toBe(desktop?.text);
  }, 60_000);

  it('картинка, которая не отдаётся дольше предела, не роняет проверку и не идёт в набор', async () => {
    const started = Date.now();
    const found = croppedOf(await stripFindings(lazyStrip([...twelve, '/hang.png']), 'mobile'));
    expect(countOf(found)).toBe(12);
    expect(requested).toContain('/hang.png');
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);
});

describe.skipIf(!hasChromium)('card-void · мелкие плитки', () => {
  it('находка: плитки 280×427 px, под названием пустое поле ≈ 160 px (38 % высоты)', async () => {
    const text = await voidTextOf(smallTiles(427, '3/2'));
    expect(text).toMatch(/В карточке 280×427 px пустое поле высотой 1[5-6]\d px \(3[7-9] %/);
  }, 60_000);

  it('нет: полоса 120 px при той же карточке 280×427 px (меньше minVoid)', async () => {
    expect(await voidTextOf(smallTiles(427, '5/4'))).toBe('');
  }, 60_000);

  it('нет: полоса 147 px, но это меньше 30 % высоты карточки 280×600 px', async () => {
    expect(await voidTextOf(smallTiles(600, '3/4'))).toBe('');
  }, 60_000);
});
