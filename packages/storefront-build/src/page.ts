import { CONSENT_CSS, CONSENT_HEAD_SCRIPT, CONSENT_ROLE } from '@merfy/shell/behaviors/consent-head';
import {
  readSettingsEdits,
  resolveSettings,
  type PanelSchema,
  type ParsedTheme,
  type TokenMigrations,
} from '@merfy/tokens';
import { sha256 } from './canonical';
import type { BuildFile } from './client-files';
import { globalClasses, pageBundle, placedSections, withoutHidden } from './code';
import { emptyShopHtml, mcpUrlOf } from './empty-shop';
import { entityKey } from './entities';
import { extDepsOf, extValueIndexOf } from './ext-values';
import { pageLocals, shopName } from './head';
import { withImageLoading } from './image-loading';
import { withImageSizes } from './image-sizes';
import { withSingleH1 } from './page-h1';
import type { BuildInputs } from './inputs';
import type { ShopPageLocals } from './locals';
import { checkPageRow, type PageRow } from './manifest';
import { EMPTY_LIST_QUERY, listQueryIsEmpty, listQueryString, type ListQuery } from './list-query';
import { listSourceOf, pageListOf, type ListSource, type ListedPage, type PageList } from './page-list';
import { pageVariantsOf, variantsTagOf, VARIANTS_NOTICE_BYTES } from './page-variants';
import { sectionRecords } from './section-records';
import type { ProductRecord } from './records';
import { catalogUrlOf, pageInfoOf, pageListsOf, recordIndex, routeOf, type ShopRoute } from './routes';
import { recordDepsOf } from './section-records';
import { pageSectionTheme } from './section-tokens';
import {
  LIVE_PAGE,
  renderPlacedSections,
  type PageContent,
  type PageMode,
  type PageProps,
  type PageRender,
  type PlacedSection,
} from './sections-render';
import { checkSeo } from './seo';
import { policyTextHtml } from './policy-text';
import { shopPropsOf } from './shop-props';
import { CHECKOUT_PAGE_IDS, HOME_PAGE, NOINDEX_META, NOINDEX_PAGE_IDS, NOT_FOUND_PAGE_ID } from './special-pages';
import { StorefrontBuildError } from './errors';

// Одна страница магазина (design.md блока 4, Св-1 В): рендерится по запросу без полной сборки и отдаётся строкой в
// формате манифеста и файлом. Полная сборка рендерит каждую страницу так же, поэтому строки совпадают. Шапка, свой
// список секций и подвал (блок 1 «Секций и SDK», часть 4, Р1-4-7) — одним проходом рендера.

// Путь и данные → HTML. В сборке это render рисовальщика (startRenderer), в быстрых тестах — подставная функция.
export type RenderPage = (path: string, locals: ShopPageLocals) => Promise<string>;

export interface ShopTheme {
  // Словарь и значения токенов темы — parseTheme(tokens из theme.json пакета темы).
  tokens: ParsedTheme;
  render: RenderPage;
  // Шаги перевода правок этой версии темы (migrations.json пакета темы, блок 10). Нет — правки читаются как есть.
  migrations?: TokenMigrations;
  // Схема панели, которую тема показывает мерчанту (часть 4, Р1-4-4): поля из theme.json → panel.hidden убраны. По ней
  // читаются правки настроек темы для секций с "uses": ["theme"]. Нет — настроек для секций нет.
  panel?: PanelSchema;
  // Полная панель платформы со словарём этой темы, скрытые темой поля на месте (часть 3в блока 3, design.md блока 3,
  // 3.7): по ней считаются значения настроек. Нет — значения по panel.
  platformPanel?: PanelSchema;
  // Оформление заказа этой версии темы (theme.json → "checkout", 03.11): 'sections' — страницы /checkout и
  // /checkout-result из секций, как корзина; нет — прежние страницы сборки (checkout-pages.ts) с частью checkoutLegacy.
  // Магазины закреплены за версией темы: их прежние версии оформляют заказ по-старому, пока выпуск темы не переведёт.
  checkout?: 'sections';
}

export interface RenderedPage {
  row: PageRow;
  file: BuildFile;
  // Файл бандла страницы _merfy/b/<sha256>.js (часть 5б); нет — бандл встроен в HTML или его нет.
  bundle?: BuildFile;
}

// Чья страница и от чего она зависит. Главная и свои страницы — страницы сайта; страница записи (блок 8, часть 8б) —
// сущности записи: по ней раздача отвечает 301 и 410.
const pageEntity = (inputs: BuildInputs, route: ShopRoute) =>
  route.record?.entity ?? { type: route.entity, id: inputs.site.id };

// Зависимости: записи страницы (сама запись — первой), записи из полей секций (часть 8г) и сайт — шапка и подвал есть
// на каждой странице. Ключ — один раз.
const pageDeps = (inputs: BuildInputs, route: ShopRoute, recordDeps: readonly string[]): string[] => [
  ...new Set([...(route.record?.deps ?? []), ...recordDeps, entityKey('site', inputs.site.id)]),
];

// Вторые адреса (часть 8б: адрес записи по id; блок 11: …/page/1 первой страницы списка) — поле строки только у страницы,
// у которой они есть. Адреса-копии блока 10 (объекты) — не вторые адреса: у копии свой файл и строки манифеста нет.
function aliasesOf(route: ShopRoute): { aliases?: string[] } {
  const aliases = [
    ...(route.record?.aliases ?? []),
    ...(route.aliases ?? []).filter((alias): alias is string => typeof alias === 'string'),
  ];
  return aliases.length === 0 ? {} : { aliases };
}

type Update = [key: string, updatedAt: string];

// Дата правки каждой сущности по ключу, сайта — тоже.
const updateRows = (inputs: BuildInputs): Update[] => [
  [entityKey('site', inputs.site.id), inputs.site.updatedAt],
  ...inputs.data.entities.map((entity): Update => [entityKey(entity.type, entity.id), entity.updatedAt]),
];

// Последняя правка данных страницы — по её зависимостям: из неё lastmod карты сайта (блок 5). Даты в одном формате UTC,
// поэтому порядок строк — это порядок времени.
function dataUpdatedAt(inputs: BuildInputs, deps: readonly string[]): string {
  const updates = new Map(updateRows(inputs));
  const dates = deps.map((key) => updates.get(key) ?? '').sort();
  return dates.at(-1) ?? '';
}

// Настройки темы и данные магазина для секций страницы (Р1-4-4, Р1-4-6). Правки настроек — из ревизии или, в превью
// одного блока, несохранённые из конструктора; неверная правка — умолчание панели, как у стенда темы.
export function pagePropsOf(
  inputs: BuildInputs,
  theme: ShopTheme,
  settingsEdits: unknown = inputs.revision.settings ?? {},
): PageProps {
  // Правки читаются по полям, которые тема показывает мерчанту; значения — по полной панели платформы (часть 3в блока 3,
  // 3.7): поле, скрытое темой, приходит с умолчанием, правка по нему не действует.
  const settings =
    theme.panel === undefined
      ? {}
      : resolveSettings(theme.platformPanel ?? theme.panel, readSettingsEdits(theme.panel, settingsEdits).edits);
  const shop = shopPropsOf(shopName(inputs.site), inputs.data.entities, catalogUrlOf(inputs), inputs.site.signature);
  return { theme: settings, shop, page: HOME_PAGE, extValues: extValueIndexOf(inputs.data.entities) };
}

// Разметка четырёх списков одного прохода — обратно по спискам: шапка, страница, подвал, поверх страницы (блок 12).
function splitContent(content: PageContent, [header = 0, own = 0, footer = 0]: readonly number[]): PageContent {
  const { sections } = content;
  return {
    ...content,
    header: sections.slice(0, header),
    sections: sections.slice(header, header + own),
    footer: sections.slice(header + own, header + own + footer),
    overlay: sections.slice(header + own + footer),
  };
}

// Разметка трёх списков страницы. Страница политики, пока в шаблоне «Политика» нет видимых секций (блок 8, В8-1 А): в
// <main> — текст от платформы. Исключение — только у политик: пустой шаблон другой записи страниц не даёт (routes.ts,
// templateShown). Отдельной функцией: renderShopPage с бандлом 5б остаётся в пределе 30 строк.
function pageContentOf(
  rendered: PageContent,
  lists: readonly (readonly PlacedSection[])[],
  route: ShopRoute,
  inputs: BuildInputs,
): PageContent {
  // Копии картинок (image-sizes.ts): srcset у <img> нашего хранилища — раньше порядка загрузки, чтобы предзагрузка главной
  // картинки взяла из <img> и srcset, и sizes. Порядок загрузки (image-loading.ts) — по готовой разметке трёх списков:
  // главная картинка — в <main>. Один h1 на страницу (page-h1.ts) — по той же разметке.
  const content = withSingleH1(
    withImageLoading(
      withImageSizes(
        splitContent(
          rendered,
          lists.map((list) => list.length),
        ),
        inputs.images,
      ),
    ),
  );
  if (route.record?.type === 'policy' && (lists[1] ?? []).length === 0)
    return { ...content, sections: [policyTextHtml(route.record.record)] };
  // Ни одной секции на странице (ни шапки, ни подвала): заглушка «работайте через MCP» (empty-shop.ts).
  if (lists.every((list) => list.length === 0)) return { ...content, sections: [emptyShopHtml(mcpUrlOf(inputs))] };
  return content;
}

// Разметка страницы с бандлом (часть 5б): бандл — по тем же видимым экземплярам, его тег — в <head> после стилей
// секций. Возврат — HTML и файл бандла (нет — null: бандл встроен в HTML или его нет).
async function renderWithBundle(
  shown: BuildInputs,
  route: ReturnType<typeof routeOf>,
  theme: ShopTheme,
  page: PageRender,
  pageContent: PageContent,
): Promise<{ html: string; bundle: Awaited<ReturnType<typeof pageBundle>> }> {
  const bundle = await pageBundle(shown, route.id, page, pageContent);
  const withBundle = { ...pageContent, bundleTag: `${pageContent.headTags ?? ''}${bundle?.tag ?? ''}` };
  // Страницу 404 (часть 7а) тема рисует маршрутом главной: адрес /404 Astro держит за своей страницей ошибки и маршрут
  // [slug].astro не вызывает. Канонический адрес в head — /404: его считает pageLocals по route.
  const drawPath = route.id === NOT_FOUND_PAGE_ID ? '/' : route.path;
  const html = await theme.render(drawPath, pageLocals(shown, route, theme.tokens, theme.migrations, withBundle));
  return { html, bundle };
}

// page — как рендерить секции: модули, функция рендера и режим. По умолчанию — опубликованный сайт без процесса
// рендера: страница без секций рендерится, страница с секцией — ошибка.
// Строки @theme токенов секций страницы (блок 4, Р4-10): классы токенов секций получают CSS вместе со словарём.
const sectionThemeOf = (inputs: BuildInputs, placed: readonly PlacedSection[]): string =>
  pageSectionTheme(
    inputs.code.sections,
    placed.map((entry) => entry.name),
  );

// Строка манифеста страницы: путь, файл, сущность и её зависимости, время обновления данных.
function pageRowOf(
  inputs: BuildInputs,
  route: ShopRoute,
  content: Buffer,
  recordDeps: readonly string[],
  list: PageList | null,
): PageRow {
  const entity = pageEntity(inputs, route);
  const deps = pageDeps(inputs, route, recordDeps);
  return checkPageRow({
    path: route.path,
    file: route.file,
    hash: sha256(content),
    entity,
    deps,
    dataUpdatedAt: dataUpdatedAt(inputs, deps),
    ...aliasesOf(route),
    // Список страницы (блок 11, Р11а-11) — номер; у страницы без списка поля нет.
    ...(list === null ? {} : { list: { page: list.page } }),
  });
}

// Параметры списка страницы (план 11а-2): выбранное и ответ сервиса product; нет — список из записей сборки.
export interface ListRequest {
  query: ListQuery;
  listed: ListedPage | null;
}

// Чей список у страницы по адресу (план 11а-2 — до запроса к сервису product). Нет страницы — page-unknown.
export function listSourceAt(inputs: BuildInputs, path: string, theme: ShopTheme, mode?: PageMode): ListSource | null {
  const route = routeOf(path, inputs, mode ?? 'live');
  const shown = withoutHidden(inputs);
  const props = { ...pagePropsOf(shown, theme), page: pageInfoOf(route), records: recordIndex(shown) };
  return listSourceOf(shown, route, placedSections(shown, route.id), props);
}

// Номер страницы списка: из запроса, а если он первый — из адреса (страница N).
function listQueryOf(list: ListRequest | undefined, route: ShopRoute): ListQuery {
  if (list === undefined) return { ...EMPTY_LIST_QUERY, page: route.list?.page ?? 1 };
  return { ...list.query, page: list.query.page === 1 ? (route.list?.page ?? 1) : list.query.page };
}

// page.list страницы (Р11а-5): по источнику списка и запросу; нет списка — null.
function pageListAt(
  shown: BuildInputs,
  route: ShopRoute,
  placed: readonly PlacedSection[],
  base: PageProps,
  list: ListRequest | undefined,
): PageList | null {
  const source = listSourceOf(shown, route, placed, base);
  if (source === null) return null;
  return pageListOf(recordIndex(shown), shown, source, listQueryOf(list, route), list?.listed ?? null);
}

// Значение поля с записью — товар (публичные поля ProductRecord, records.ts): группы и сочетания на месте.
const isProductRecord = (value: object | null): value is ProductRecord =>
  value !== null && 'options' in value && 'variants' in value && 'images' in value;

// Товары страницы (блок 11, Р11а-12): запись страницы, если это товар, и записи полей вида product её секций, без
// повторов по id.
function pageProductsOf(route: ShopRoute, placed: readonly PlacedSection[], props: PageProps): ProductRecord[] {
  const pageProduct = route.record?.type === 'product' ? [route.record.record] : [];
  const fieldProducts = placed.flatMap((section) =>
    Object.entries(section.recordFields ?? {})
      .filter(([, kind]) => kind === 'product')
      .map(([id]) => sectionRecords(section, props).values[id] ?? null)
      .flatMap((value): ProductRecord[] => (isProductRecord(value) ? [value] : [])),
  );
  const byId = new Map([...pageProduct, ...fieldProducts].map((product) => [product.id, product]));
  return [...byId.values()];
}

// Экранирование значения атрибута тега: &, ", <, > (meta content, договор SEO).
const META_ESCAPES: Record<string, string> = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' };
const escapeMetaValue = (text: string): string => text.replace(/[&"<>]/g, (char) => META_ESCAPES[char] ?? char);

// Теги страницы (блок 11, Р11а-13): noindex, follow и merfy-list с каноническим видом параметров — у страницы с
// непустыми параметрами списка; noindex — у служебной страницы (special-pages.json, index: false); JSON вариантов
// товаров страницы. Пусто — ''.
function headTagsOf(
  route: ShopRoute,
  placed: readonly PlacedSection[],
  props: PageProps,
  list: ListRequest | undefined,
  page: PageRender,
): string {
  const listMeta =
    list !== undefined && !listQueryIsEmpty(list.query)
      ? `<meta name="robots" content="noindex, follow"><meta name="merfy-list" content="${escapeMetaValue(listQueryString(list.query))}">`
      : '';
  const meta = NOINDEX_PAGE_IDS.has(route.id) || route.noindex === true ? NOINDEX_META : listMeta;
  const tag = variantsTagOf(pageVariantsOf(pageProductsOf(route, placed, props)));
  const bytes = Buffer.byteLength(tag, 'utf8');
  if (bytes > VARIANTS_NOTICE_BYTES)
    page.notice?.(route.id, {
      code: 'page-variants-heavy',
      section: '',
      bytes,
      message: `JSON вариантов страницы — ${bytes} байт`,
    });
  return `${meta}${consentHeadOf(placed)}${tag}`;
}

// Баннер cookie с первого кадра (19.11): скрипт и стиль в <head> страницы, где стоит секция с ролью баннера, — и в
// превью, и на витрине (устройство — consent-head.ts в ядре; CSP — по хешу скрипта, csp.ts).
const CONSENT_HEAD = `<script>${CONSENT_HEAD_SCRIPT}</script><style id="merfy-consent">${CONSENT_CSS}</style>`;
const consentHeadOf = (placed: readonly PlacedSection[]): string =>
  placed.some((section) => section.role === CONSENT_ROLE) ? CONSENT_HEAD : '';

// Зависимости списка — карточки этой страницы (Р11а-8): их правки меняют страницу.
function listDepsOf(list: PageList | null): string[] {
  if (list === null) return [];
  const keys = list.items.map((item) => (list.kind === 'products' ? `product:${item.id}` : `publication:${item.id}`));
  return [...new Set(keys)];
}

// Разметка секций страницы и её props (блоки 7–8, 11): базовые props страницы, список страницы (page.list, Р11а-5) и
// разметка видимых секций одним проходом.
async function renderSectionsOf(
  shown: BuildInputs,
  route: ShopRoute,
  theme: ShopTheme,
  page: PageRender,
  lists: readonly (readonly PlacedSection[])[],
  list: ListRequest | undefined,
): Promise<{ rendered: PageContent; props: PageProps; pageList: PageList | null; placed: readonly PlacedSection[] }> {
  // Страница секций (часть 7а): id и адрес этой страницы; записи магазина — полям с записями (часть 8г).
  const base = { ...pagePropsOf(shown, theme), page: pageInfoOf(route), records: recordIndex(shown) };
  // Список страницы (блок 11 «Секций и SDK», часть 11а): у каждой секции в page.list; нет — ключа нет (Р11а-5).
  const pageList = pageListAt(shown, route, lists[1] ?? [], base, list);
  const props = pageList === null ? base : { ...base, page: { ...base.page, list: pageList } };
  const placed = lists.flat();
  const rendered = await renderPlacedSections(
    placed,
    theme.tokens.dictionary,
    { ...page, props },
    sectionThemeOf(shown, placed),
    globalClasses(shown),
  );
  return { rendered, props, pageList, placed };
}

export async function renderShopPage(
  inputs: BuildInputs,
  path: string,
  theme: ShopTheme,
  page: PageRender = LIVE_PAGE,
  list?: ListRequest,
): Promise<RenderedPage> {
  // Превью конструктора (часть 8б-2) — маршруты превью: страницы всех шаблонов и примеры; сборка — только записи с
  // показанным шаблоном.
  const route = routeOf(path, inputs, page.mode);
  // Прежняя версия темы (без "checkout": "sections") оформление из секций не рисует: её Astro-страница ждёт
  // locals.checkout, файлы оформления пишет checkout-pages.ts — и дорисовка по запросу их не перепишет.
  if (CHECKOUT_PAGE_IDS.has(route.id) && theme.checkout !== 'sections')
    throw new StorefrontBuildError('page-unknown', 'оформление этой версии темы — не из секций', { path });
  // Скрытые экземпляры убираются здесь, до рендера (п. 22): разметка, CSS секций и скрипты бандла — по видимым.
  const shown = withoutHidden(inputs);
  const lists = pageListsOf(route.id).map((list) => placedSections(shown, list));
  const state = await renderSectionsOf(shown, route, theme, page, lists, list);
  const { props, pageList, placed } = state;
  // Теги списка и JSON вариантов (блок 11, часть 11а) — в <head> перед бандлом.
  const pageContent = {
    ...pageContentOf(state.rendered, lists, route, inputs),
    headTags: headTagsOf(route, placed, props, list, page),
  };
  // Сквозные настройки темы — те же значения, что у секций в Astro.props.theme: с PageContent они идут в theme.settings
  // конфига (блок 9 «Секций и SDK», часть 9б; Р9б-14).
  const withTheme = { ...pageContent, themeSettings: props.theme };
  const { html, bundle } = await renderWithBundle(shown, route, theme, page, withTheme);
  checkSeo(route.path, html);
  const content = Buffer.from(html, 'utf8');
  const deps = [...recordDepsOf(placed, props), ...listDepsOf(pageList), ...extDepsOf(placed, props.extValues)];
  const row = pageRowOf(inputs, route, content, deps, pageList);
  const file = bundle?.file ?? null;
  return { row, file: { path: route.file, content }, ...(file === null ? {} : { bundle: file }) };
}
