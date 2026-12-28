// Снимок черновика: одна страница в Chromium (перенесено 28.10 из merfy-mcp `src/nova/look-page.ts`; поправки — zod 4
// и пути пакета). Открывает HTML превью на адресе магазина, ждёт, пока страница догрузится, измеряет её и снимает экраны.
import type { BrowserContext, Page, Route } from 'playwright';
import { z } from 'zod';
import { AXE_IN_PAGE, AXE_RULES, axeScript } from '../checks/browser/semantic';
import { VITALS_INIT, VITALS_LOADED, VITALS_READ } from '../checks/browser/vitals';
import { isAllowedRequest } from './look-guard';
import { layoutSource, parseLayout } from './look-layout';
import { answerCartWrite, checkMarks } from './look-marks';
import { CONFIG_SCRIPT, motionHtmlOf } from './look-motion';
import { motionRunner } from './look-motion-page';
import { SAMPLE_CART_ID, SAMPLE_CART_PARAM, cartBodyOf, parseSample, type LookCartLine } from './look-sample';
import {
  VIEWPORTS,
  type LayoutFinding,
  type LookDevice,
  type PageFacts,
  type PageSession,
  type SectionPlace,
  type Viewport,
} from './look-types';

// Запасной адрес для превью без разбираемого `merfy-config`: имя в зоне `.invalid` никогда не разрешается в сеть.
const FALLBACK_ORIGIN = 'https://preview.merfy.invalid';
const QUIET_NETWORK_MS = 5_000;
const SCROLL_PAUSE_MS = 80;
const MAX_SCROLL_STEPS = 40;
const SHOT_SETTLE_MS = 150;

const ShopConfig = z.object({ shop: z.object({ url: z.url() }) });

function parseConfig(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Адрес, на котором страница откроется: `shop.url` из `merfy-config`. Картинки, шрифты и относительные ссылки так
// разрешаются от адреса магазина, как у витрины. Нет конфига или он не разбирается — запасной адрес: страница всё равно
// отрисуется, только относительные ссылки не загрузятся (это видно по битым картинкам в ответе).
export function entryUrlOf(html: string): string {
  const raw = CONFIG_SCRIPT.exec(html)?.[1];
  const parsed = raw === undefined ? null : ShopConfig.safeParse(parseConfig(raw));
  if (!parsed?.success) return `${FALLBACK_ORIGIN}/`;
  const url = new URL(parsed.data.shop.url);
  return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}/` : `${FALLBACK_ORIGIN}/`;
}

// Чтение корзины витрины: `GET <шлюз>/store/carts/<номер снимка>`. Шлюз — любой публичный адрес из конфига страницы.
const CART_READ_PATH = new RegExp(`/store/carts/${SAMPLE_CART_ID}/?$`);
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': '*',
};

// Страница корзины или оформления: в корзине строки товаров магазина (их положило превью, `look-sample.ts`), а не пусто.
// Корзину на шлюзе не создаём — чтение подменяется здесь, магазин и заказы остаются как были.
async function answerCart(route: Route, lines: readonly LookCartLine[]): Promise<boolean> {
  const request = route.request();
  if (!CART_READ_PATH.test(new URL(request.url()).pathname)) return false;
  if (request.method() === 'OPTIONS') {
    await route.fulfill({ status: 204, headers: CORS_HEADERS });
    return true;
  }
  if (request.method() !== 'GET') return false;
  await route.fulfill({
    status: 200,
    headers: CORS_HEADERS,
    contentType: 'application/json',
    body: JSON.stringify(cartBodyOf(lines)),
  });
  return true;
}

// Страница кадров раскадровки (`look-motion.ts`): тот же адрес с параметром и свой HTML — в режиме витрины.
const MOTION_PARAM = 'merfy-look=motion';
// Ядро витрины шлёт сюда сбои секций (`error-log.ts`) — только в режиме витрины, поэтому на странице кадров глушим:
// снимок не должен писать в журнал сбоев магазина.
const SECTION_ERRORS_PATH = /\/storefront\/section-errors\/?$/;

interface MotionEntry {
  url: string;
  html: string;
}

function entryRoute(
  entry: string,
  html: string,
  cart: readonly LookCartLine[] | null,
  writes: string[],
  motion: MotionEntry | null,
): (route: Route) => Promise<void> {
  return async (route) => {
    const url = route.request().url();
    if (url === entry) {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      return;
    }
    if (motion !== null && url === motion.url) {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: motion.html });
      return;
    }
    if (SECTION_ERRORS_PATH.test(new URL(url).pathname)) {
      await route.fulfill({ status: 204, headers: CORS_HEADERS });
      return;
    }
    if (cart !== null && (await answerCart(route, cart))) return;
    if (await answerCartWrite(route, writes)) return;
    if (!isAllowedRequest(url)) {
      await route.abort('blockedbyclient');
      return;
    }
    await route.continue();
  };
}

interface Collector {
  errors: string[];
  failedImages: Set<string>;
}

function collect(page: Page): Collector {
  const collector: Collector = { errors: [], failedImages: new Set() };
  page.on('console', (message) => {
    if (message.type() === 'error') collector.errors.push(message.text());
  });
  page.on('pageerror', (error) => collector.errors.push(error.message));
  page.on('requestfailed', (request) => {
    if (request.resourceType() === 'image') collector.failedImages.add(request.url());
  });
  page.on('response', (response) => {
    if (response.request().resourceType() === 'image' && response.status() >= 400)
      collector.failedImages.add(response.url());
  });
  return collector;
}

// Ожидание тишины в сети: страница с постоянными запросами тишины не дождётся, это не ошибка.
async function waitForQuiet(page: Page): Promise<void> {
  try {
    await page.waitForLoadState('networkidle', { timeout: QUIET_NETWORK_MS });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
  }
}

// Прокручивает страницу до конца шагами в экран: так грузятся отложенные картинки и срабатывают появления по прокрутке.
async function scrollThrough(page: Page): Promise<void> {
  await page.evaluate(
    async ({ pause, maxSteps }) => {
      const step = window.innerHeight;
      const end = Math.min(document.documentElement.scrollHeight, step * maxSteps);
      for (let y = 0; y < end; y += step) {
        window.scrollTo(0, y);
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
      window.scrollTo(0, 0);
    },
    { pause: SCROLL_PAUSE_MS, maxSteps: MAX_SCROLL_STEPS },
  );
}

async function measure(page: Page, collector: Collector): Promise<PageFacts> {
  const dom = await page.evaluate(() => {
    const root = document.documentElement;
    // SVG без своего размера в `<img>` даёт naturalWidth 0 при полной загрузке — битой её не считаем.
    const broken = [...document.images]
      .filter((image) => image.complete && image.naturalWidth === 0 && image.currentSrc !== '')
      .map((image) => image.currentSrc)
      .filter((src) => !src.startsWith('data:') && !/\.svg(\?|#|$)/i.test(src));
    return {
      pageHeight: Math.max(root.scrollHeight, document.body?.scrollHeight ?? 0),
      sideScroll: root.scrollWidth > root.clientWidth,
      broken,
    };
  });
  const brokenImages = new Set([...dom.broken, ...collector.failedImages]).size;
  return { pageHeight: dom.pageHeight, sideScroll: dom.sideScroll, brokenImages, consoleErrors: collector.errors };
}

// Экран с номером `index`: страница прокручивается на `index` высот экрана.
async function shootScreen(page: Page, viewport: Viewport, index: number, quality: number): Promise<Uint8Array> {
  await page.evaluate((y) => window.scrollTo(0, y), index * viewport.height);
  await page.waitForTimeout(SHOT_SETTLE_MS);
  return page.screenshot({ type: 'jpeg', quality, animations: 'disabled' });
}

// Семантика axe-core (`checks/browser/semantic.ts`): скрипт подключается при первом вызове, страницу не меняет.
async function runSemantic(page: Page): Promise<unknown> {
  const ready: unknown = await page.evaluate(() => typeof Reflect.get(window, 'axe') === 'object');
  if (ready !== true) await page.addScriptTag({ content: axeScript() });
  // Строку Playwright только вычисляет, функцию из неё с аргументом не зовёт — вызов пишем сами.
  return page.evaluate(`(${AXE_IN_PAGE})(${JSON.stringify(AXE_RULES)})`);
}

// Проверки вёрстки (`browser/layout-checks.js`) на отрисованной странице нужного устройства.
async function runLayout(page: Page, device: LookDevice, section?: string): Promise<LayoutFinding[]> {
  // Строку Playwright только вычисляет, функцию из неё с аргументом не зовёт — вызов пишем сами.
  const options = section === undefined ? { device } : { device, section };
  const raw: unknown = await page.evaluate(`(${layoutSource()})(${JSON.stringify(options)})`);
  return parseLayout(raw);
}

// Секция в странице по id экземпляра. Сравнение — в коде, а не в селекторе: id приходит снаружи.
const SECTION_FINDER = `
  (id) => [...document.querySelectorAll('[data-section-id]')].find((node) => node.getAttribute('data-section-id') === id)
`;

// Высота, выше которой секция на снимке обрезается: две-три высоты экрана телефона — больше не нужно, вес растёт.
export const SECTION_MAX_HEIGHT = 1_600;

const RawPlaceShape = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  pinned: z.boolean(),
});

// Скрипт страницы: место секции после прокрутки в начало. У обёртки секции нет своей рамки (баннер cookie: внутри
// `fixed`, сама она высотой 0) — берётся объединение видимых потомков. Прибита к экрану, если и сама обёртка, и все
// потомки с рамкой — `fixed` или `sticky` (сама или через предка): координаты тогда экранные, а на нулевой прокрутке
// они же страничные.
const LOCATE_SCRIPT = (section: string): string => `((find, id) => {
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  const wrapper = find(id);
  if (!wrapper) return null;
  const sized = (node) => {
    const rect = node.getBoundingClientRect();
    return rect.width >= 1 && rect.height >= 1;
  };
  const pinnedUp = (node) => {
    for (let at = node; at && at !== document.documentElement; at = at.parentElement) {
      const position = getComputedStyle(at).position;
      if (position === 'fixed' || position === 'sticky') return true;
    }
    return false;
  };
  const boxes = sized(wrapper)
    ? [wrapper]
    : [...wrapper.querySelectorAll('*')].filter((node) => sized(node) && node.checkVisibility());
  if (boxes.length === 0 || !wrapper.checkVisibility()) return null;
  const rects = boxes.map((node) => node.getBoundingClientRect());
  const left = Math.min(...rects.map((rect) => rect.left));
  const top = Math.min(...rects.map((rect) => rect.top));
  const right = Math.max(...rects.map((rect) => rect.right));
  const bottom = Math.max(...rects.map((rect) => rect.bottom));
  return { x: left, y: top, width: right - left, height: bottom - top, pinned: boxes.every(pinnedUp) };
})(${SECTION_FINDER}, ${JSON.stringify(section)})`;

async function locateSection(page: Page, viewport: Viewport, section: string): Promise<SectionPlace | null> {
  const raw: unknown = await page.evaluate(LOCATE_SCRIPT(section));
  if (raw === null) return null;
  const place = RawPlaceShape.parse(raw);
  // В кадр: не шире экрана, левее нуля не выходит; у прибитой — и не ниже экрана. Обрезка по высоте — от верха секции.
  const x = Math.max(0, Math.floor(place.x));
  const right = Math.min(viewport.width, Math.ceil(place.x + place.width));
  const height = Math.max(1, Math.ceil(place.height));
  const capped = Math.min(SECTION_MAX_HEIGHT, place.pinned ? Math.min(height, viewport.height) : height);
  return {
    x,
    y: Math.max(0, Math.floor(place.y)),
    width: Math.max(1, right - x),
    height: capped,
    fullHeight: height,
    pinned: place.pinned,
  };
}

// Снимок секции. Прибитая к экрану — без прокрутки, как есть (её высота не больше экрана). Остальные: страница
// прокручивается к верху секции, липкие и плавающие чужие элементы (шапка, баннер, кнопка) на время снимка скрываются —
// иначе они закрыли бы верх секции, — и снимается область страницы `clip` в координатах документа (`fullPage`): так
// секция выше экрана телефона попадает в кадр целиком, а без `fullPage` Playwright обрезал бы её по высоте экрана.
async function shootSection(page: Page, place: SectionPlace, section: string, quality: number): Promise<Uint8Array> {
  await page.evaluate(
    `((find, id, top, pinned) => {
      window.scrollTo({ top: pinned ? 0 : top, left: 0, behavior: 'instant' });
      const wrapper = find(id);
      if (wrapper && !pinned) {
        const style = document.createElement('style');
        style.id = '__look-hide-style';
        style.textContent = '[data-look-hide]{visibility:hidden !important}';
        document.head.append(style);
        for (const node of document.body.querySelectorAll('*')) {
          if (wrapper.contains(node) || node.contains(wrapper)) continue;
          const position = getComputedStyle(node).position;
          if (position === 'fixed' || position === 'sticky') node.setAttribute('data-look-hide', '');
        }
      }
    })(${SECTION_FINDER}, ${JSON.stringify(section)}, ${place.y}, ${place.pinned})`,
  );
  try {
    await page.waitForTimeout(SHOT_SETTLE_MS);
    const clip = { x: place.x, y: place.y, width: place.width, height: place.height };
    return await page.screenshot({ type: 'jpeg', quality, animations: 'disabled', clip, fullPage: !place.pinned });
  } finally {
    await page.evaluate(() => {
      document.getElementById('__look-hide-style')?.remove();
      for (const node of document.querySelectorAll('[data-look-hide]')) node.removeAttribute('data-look-hide');
    });
  }
}

// Вырезка места находки: страница прокручивается так, чтобы место было в середине экрана (липкая шапка его не закроет),
// элементы находки обводятся на время снимка. `clip` Playwright без `fullPage` считается от верха экрана.
async function shootClip(page: Page, viewport: Viewport, finding: LayoutFinding, quality: number): Promise<Uint8Array> {
  const { clip } = finding;
  const centered = Math.max(0, Math.round(clip.y - (viewport.height - clip.height) / 2));
  const top = finding.fixed ? 0 : centered;
  const scrolled = await page.evaluate(
    ([y, mark]) => {
      window.scrollTo({ top: y, left: 0, behavior: 'instant' });
      const show: unknown = Reflect.get(window, '__lookMark');
      if (typeof show === 'function') show.call(window, mark);
      return window.scrollY;
    },
    [top, finding.mark],
  );
  try {
    await page.waitForTimeout(SHOT_SETTLE_MS);
    const area = { x: clip.x, y: clip.y - scrolled, width: clip.width, height: clip.height };
    return await page.screenshot({ type: 'jpeg', quality, animations: 'disabled', clip: area });
  } finally {
    await page.evaluate(() => {
      const hide: unknown = Reflect.get(window, '__lookUnmark');
      if (typeof hide === 'function') hide.call(window);
    });
  }
}

// `loaded` — между загрузкой и прокруткой: там снимок ставит метку конца загрузки (Web Vitals меряются до неё) и снимает
// замедление ЦП.
async function settlePage(page: Page, entry: string, loaded?: () => Promise<void>): Promise<void> {
  await page.goto(entry, { waitUntil: 'load' });
  await waitForQuiet(page);
  if (loaded !== undefined) await loaded();
  await scrollThrough(page);
  await waitForQuiet(page);
  await page.evaluate(() => document.fonts.ready);
}

// Страница кадров: HTML режима витрины (или причина, почему его нет) и маршрут, по которому его отдаёт контекст.
function motionSetup(html: string, entry: string) {
  const motionHtml = motionHtmlOf(html);
  const url = `${entry}${entry.includes('?') ? '&' : '?'}${MOTION_PARAM}`;
  return { html: motionHtml, entry: url, route: motionHtml.ok ? { url, html: motionHtml.html } : null };
}

export interface OpenOptions {
  // Во сколько раз замедлить ЦП на время загрузки, как Lighthouse замедляет телефон (`cpuRateFor`); 1 — не замедлять.
  cpuRate?: number;
  // Lighthouse по вкладке (`look-audit.ts`); нет — отрисовщик без порта отладки, проверка отвечает отказом.
  audit?: (page: Page, device: LookDevice, waitMs: number) => Promise<unknown>;
}

// Замедление ЦП вкладки на время загрузки: CDP Emulation.setCPUThrottlingRate держится и после перехода на адрес магазина
// (проверено 18.11: работа в 66 мс без замедления — 251 мс при ×4). Возвращает, чем его снять.
async function slowDown(context: BrowserContext, page: Page, rate: number): Promise<() => Promise<void>> {
  if (rate <= 1) return () => Promise.resolve();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
  return async () => {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await cdp.detach();
  };
}

// Новая вкладка на адресе магазина, готовая к снимкам. Наблюдатели Web Vitals — до скриптов страницы: иначе первые сдвиги
// и задачи прошли бы мимо.
async function loadPage(
  context: BrowserContext,
  entry: string,
  cpuRate: number,
): Promise<{ page: Page; collector: Collector }> {
  const page = await context.newPage();
  const collector = collect(page);
  await page.addInitScript(VITALS_INIT);
  const restore = await slowDown(context, page, cpuRate);
  await settlePage(page, entry, async () => {
    await page.evaluate(VITALS_LOADED);
    await restore();
  });
  return { page, collector };
}

// Проверки места `browser` по открытой вкладке (`src/checks/browser/`).
function pageChecks(
  page: Page,
  device: LookDevice,
  { cpuRate = 1, audit }: OpenOptions,
): Pick<PageSession, 'semantic' | 'vitals' | 'lighthouse'> {
  return {
    semantic: () => runSemantic(page),
    vitals: async () => {
      const raw: unknown = await page.evaluate(VITALS_READ);
      return raw !== null && typeof raw === 'object' ? { ...raw, cpuRate } : raw;
    },
    lighthouse: (waitMs) =>
      audit === undefined
        ? Promise.reject(new Error('Lighthouse не подключён к браузеру снимков'))
        : audit(page, device, waitMs),
  };
}

// Открывает страницу под нужный экран и возвращает её готовой к снимкам. Контекст закрывает вызывающий.
export async function openPage(
  context: BrowserContext,
  device: LookDevice,
  html: string,
  options: OpenOptions = {},
): Promise<PageSession> {
  const viewport = VIEWPORTS[device];
  const base = entryUrlOf(html);
  // Корзина снимка: номер в адресе, как у превью конструктора, а строки подставляет `answerCart`.
  const cart = parseSample(html)?.cart?.lines ?? null;
  const entry = cart === null ? base : `${base}?${SAMPLE_CART_PARAM}=${SAMPLE_CART_ID}`;
  const writes: string[] = [];
  const motion = motionSetup(html, entry);
  await context.route('**/*', entryRoute(entry, html, cart, writes, motion.route));
  const { page, collector } = await loadPage(context, entry, options.cpuRate ?? 1);
  const facts = await measure(page, collector);

  return {
    device,
    viewport,
    facts,
    shoot: (index, quality) => shootScreen(page, viewport, index, quality),
    layout: (section) => runLayout(page, device, section),
    ...pageChecks(page, device, options),
    shootClip: (finding, quality) => shootClip(page, viewport, finding, quality),
    locateSection: (section) => locateSection(page, viewport, section),
    shootSection: (place, section, quality) => shootSection(page, place, section, quality),
    marks: (limitMs, section) => checkMarks(page, writes, limitMs, section, collector.errors),
    motion: motionRunner({ context, viewport, html: motion.html, entry: motion.entry, settle: settlePage }),
  };
}
