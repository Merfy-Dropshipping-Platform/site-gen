import { placeholderProduct } from './demo-records';
import { StorefrontBuildError } from './errors';
import type { BuildInputs } from './inputs';
import { z } from 'zod';
import {
  filterKeyOf,
  pageFiltersOf,
  snapshotFilters,
  type FilterContext,
  type ListFilter,
  type SnapshotProduct,
} from './list-filters';
import { LIST_SORTS, listQueryIsEmpty, listQueryString, type ListQuery } from './list-query';
import {
  BLOG_ARTICLES_MAX,
  COLLECTION_PRODUCTS_MAX,
  cardOfRecord,
  money,
  type ArticleCard,
  type Money,
  type ProductCard,
  type ProductOption,
  type ProductRecord,
  type RecordIndex,
} from './records';
import { CATALOG_PAGE_ID, CATALOG_PATH, type ShopRoute } from './routes';
import { sectionRecords } from './section-records';
import type { PageProps, PlacedSection } from './sections-render';

// Список страницы (блок 11 «Секций и SDK», часть 11а; design.md 11.2): карточки этой страницы, номера, выбранное,
// сортировки и значения фильтров. Его получает каждая секция страницы в Astro.props.page.list (Р11а-5).

export const PER_PAGE_SETTING = 'per-page';
export const PER_PAGE_MIN = 2;
export const PER_PAGE_MAX = 24;
// Подписи сортировок — как в каталоге прода. «По популярности» — по остатку (у прода так же), «По новизне» — новые сверху.
export const SORT_LABELS = {
  popular: 'По популярности',
  newest: 'По новизне',
  price_desc: 'По убыванию цены',
  price_asc: 'По возрастанию цены',
} as const;

// Слова счётчика по числу (ru): один, несколько, много. Остальные формы PluralRules (zero, two, other) — «много».
const COUNT_WORDS = {
  products: { one: 'товар', few: 'товара', many: 'товаров' },
  articles: { one: 'статья', few: 'статьи', many: 'статей' },
} as const;
const RU_PLURALS = new Intl.PluralRules('ru');

// «1 товар», «3 товара», «12 товаров»: склонение — данными, в шаблоне склонять нечем (sdk-docs, code.md).
export function countLabelOf(kind: 'products' | 'articles', total: number): string {
  const form = RU_PLURALS.select(total);
  const words = COUNT_WORDS[kind];
  const word = form === 'one' || form === 'few' ? words[form] : words.many;
  return `${total} ${word}`;
}

// Что о товаре знает только сервис product (контракт фильтров каталога, часть 1, п. 4): из ответа product.findAll. Без
// ответа сервиса или не той формы — [] и null: признаки не пересчитываются в сборке (одно определение — SQL сервиса).
export interface ListedDetails {
  // Признаки из LIST_BADGES (sale, new, low_stock, preorder, in_stock), порядок — как у сервиса.
  badges: string[];
  // Скидка в процентах, вниз до целого; скидки нет — null.
  discountPercent: number | null;
  // Суммарный положительный остаток; нет остатка — null.
  stockLeft: number | null;
  tags: string[];
}
export interface ListProductCard extends ProductCard, ListedDetails {
  hasVariants: boolean;
}
export interface PageListLink {
  // null — многоточие.
  page: number | null;
  url: string | null;
  current: boolean;
}
export interface ListFacets {
  price: { min: Money; max: Money } | null;
  groups: { key: string; name: string; values: { value: string; selected: boolean }[] }[];
  // Только у /catalog; у остальных списков — [].
  collections: { slug: string; title: string; selected: boolean }[];
  // Динамичные фильтры одним видом (list-filters.ts): секция рисует их по type.
  filters: ListFilter[];
}
export interface PageList {
  kind: 'products' | 'articles';
  items: ListProductCard[] | ArticleCard[];
  total: number;
  // Число со словом по склонению: «1 товар», «3 товара», «12 товаров»; у статей — «статья», «статьи», «статей».
  totalLabel: string;
  page: number;
  pages: number;
  perPage: number;
  // Адрес списка без номера и параметров: /catalog, /collections/kashemir, у списка секции — адрес страницы.
  url: string;
  prev: string | null;
  next: string | null;
  links: PageListLink[];
  query: ListQuery;
  // У статей — [].
  sorts: { value: string; label: string; selected: boolean }[];
  // У статей — null.
  facets: ListFacets | null;
}

// Чей список (Р11а-6). pages: built — страницы N собраны (…/page/N), query — следующая страница — адрес с ?page=N.
export type ListSource =
  | {
      kind: 'products';
      url: string;
      pages: 'built' | 'query';
      // Коллекция списка: страница коллекции или поле collection секции; null — все товары магазина.
      collectionId: string | null;
      // true — /catalog: фильтр по коллекциям и «Новые» по умолчанию.
      catalog: boolean;
      perPage: number;
    }
  | { kind: 'articles'; url: string; pages: 'built'; blogId: string; perPage: number };

// Ответ сервиса product для страницы с параметрами списка (план 11а-2): id карточек этой страницы по порядку, всего с
// фильтрами, значения фильтров (цена и группы; коллекции pageListOf читает из записей; filters — как отдал
// product.getFilters, разбирает list-filters.ts). Карточки — из записей сборки по id; id без записи пропускается;
// details — поля товара от сервиса по id (listedDetailsOf).
export interface ListedPage {
  ids: string[];
  total: number;
  facets: (Omit<ListFacets, 'collections' | 'filters'> & { filters?: readonly unknown[] }) | null;
  details?: Readonly<Record<string, ListedDetails>>;
}

export const EMPTY_DETAILS: ListedDetails = Object.freeze({
  badges: [],
  discountPercent: null,
  stockLeft: null,
  tags: [],
});

// Поле не той формы — своё пустое значение, остальные поля товара не теряются; не объект — все пустые.
const detailsSchema = z
  .object({
    badges: z.array(z.string()).catch([]),
    discountPercent: z.number().int().min(0).max(100).nullable().catch(null),
    stockLeft: z.number().int().positive().nullable().catch(null),
    tags: z.array(z.string()).catch([]),
  })
  .catch(() => ({ badges: [], discountPercent: null, stockLeft: null, tags: [] }));

// Поля товара из ответа product.findAll → ListedDetails.
export const listedDetailsOf = (raw: unknown): ListedDetails => detailsSchema.parse(raw);

// id записи из значения поля с записью (section-records): публичные поля или null. У значения пустого поля (правило
// «все товары», allProductsRule) id пустой — это не запись: null, список из всех товаров магазина.
const recordIdOf = (value: object | null): string | null =>
  value !== null && 'id' in value && typeof value.id === 'string' && value.id !== '' ? value.id : null;

const clampPerPage = (value: number): number => Math.max(PER_PAGE_MIN, Math.min(PER_PAGE_MAX, Math.floor(value)));

// Размер страницы (Р11а-7): настройка per-page первой сверху секции; нет — пределы записей блока 8.
function perPageOf(placed: readonly PlacedSection[], fallback: number): number {
  for (const section of placed) {
    const raw = section.settings[PER_PAGE_SETTING];
    if (typeof raw === 'number' && Number.isFinite(raw)) return clampPerPage(raw);
  }
  return fallback;
}

// Первое поле вида collection у секции (Р11а-6): его запись — коллекция списка.
function collectionFieldOf(section: PlacedSection): string | null {
  for (const [id, kind] of Object.entries(section.recordFields ?? {})) {
    if (kind === 'collection') return id;
  }
  return null;
}

// Коллекция секции: запись её поля collection; поле пустое — null (все товары магазина).
function collectionOfSection(section: PlacedSection, props: PageProps): string | null {
  const field = collectionFieldOf(section);
  if (field === null) return null;
  return recordIdOf(sectionRecords(section, props).values[field] ?? null);
}

// Чей список у страницы (Р11а-6): каталог, запись коллекции или блога (и их страницы N — по route.record); иначе —
// первая сверху секция с per-page и её поле collection; нет такой секции — null.
export function listSourceOf(
  inputs: BuildInputs,
  route: ShopRoute,
  placed: readonly PlacedSection[],
  props: PageProps,
): ListSource | null {
  const perPage = perPageOf(placed, COLLECTION_PRODUCTS_MAX);
  if (route.id === CATALOG_PAGE_ID)
    return { kind: 'products', url: CATALOG_PATH, pages: 'built', collectionId: null, catalog: true, perPage };
  if (route.id === 'collection' && route.record?.type === 'collection')
    return {
      kind: 'products',
      url: route.record.path,
      pages: 'built',
      collectionId: route.record.id,
      catalog: false,
      perPage,
    };
  if (route.id === 'blog' && route.record?.type === 'blog')
    return {
      kind: 'articles',
      url: route.record.path,
      pages: 'built',
      blogId: route.record.id,
      perPage: perPageOf(placed, BLOG_ARTICLES_MAX),
    };
  // Страница записи товара, статьи и политики (design.md 11.2): списка нет — список секции с per-page не её.
  if (route.record !== undefined) return null;
  return sectionListSourceOf(route, placed, props);
}

// Список из секции (Р11а-6): первая сверху секция с per-page и её поле collection.
function sectionListSourceOf(route: ShopRoute, placed: readonly PlacedSection[], props: PageProps): ListSource | null {
  for (const section of placed) {
    const raw = section.settings[PER_PAGE_SETTING];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    return {
      kind: 'products',
      url: route.path,
      pages: 'query',
      collectionId: collectionOfSection(section, props),
      catalog: false,
      perPage: clampPerPage(raw),
    };
  }
  return null;
}

const listProductCardOf = (record: ProductRecord, details: ListedDetails = EMPTY_DETAILS): ListProductCard => ({
  ...cardOfRecord(record),
  hasVariants: record.variants.length > 0,
  badges: [...details.badges],
  discountPercent: details.discountPercent,
  stockLeft: details.stockLeft,
  tags: [...details.tags],
});

// Товары каталога (Р11а-8): RecordIndex.products — новые сверху, как product.list.
const catalogProductsOf = (index: RecordIndex): ProductRecord[] => index.products.map((entry) => entry.record);

// Список читает у входов сборки только сущности: пробный рендер секций (section-samples.ts) собирает его по примерам.
export type ListInputs = { data: Pick<BuildInputs['data'], 'entities'> };

// Товары коллекции (Р11а-8): productIds в порядке мерчанта, только товары с записью.
const collectionDataSchema = z.object({ productIds: z.array(z.string()).catch([]) });

function collectionProductsOf(index: RecordIndex, inputs: ListInputs, collectionId: string): ProductRecord[] {
  const entity = inputs.data.entities.find(
    (candidate) => candidate.type === 'collection' && candidate.id === collectionId,
  );
  const data = entity === undefined ? null : collectionDataSchema.safeParse(entity.data);
  if (data === null || !data.success) return [];
  const found = data.data.productIds.map((id) => index.find('product', id));
  return found.flatMap((entry) => (entry?.type === 'product' ? [entry.record] : []));
}

const demoProductsOf = (perPage: number): ProductRecord[] =>
  Array.from({ length: Math.max(1, perPage) }, (_, position) => placeholderProduct(position));

const productsOf = (
  index: RecordIndex,
  inputs: ListInputs,
  source: Extract<ListSource, { kind: 'products' }>,
): ProductRecord[] => {
  // Магазин без товаров: список страницы показывает демо-карточки, как старые темы,
  // пока мерчант не добавит товары. Записи магазина при этом не меняются.
  if (index.products.length === 0) return demoProductsOf(source.perPage);
  return source.collectionId === null
    ? catalogProductsOf(index)
    : collectionProductsOf(index, inputs, source.collectionId);
};

// Статьи блога (Р11а-8): новые сверху по publishedAt ?? updatedAt, при равенстве — по id (Р8а-14).
const publicationDataSchema = z.object({
  blogId: z.string(),
  publishedAt: z.string().nullable().catch(null),
});

interface PublicationSource {
  id: string;
  updatedAt: string;
  publishedAt: string | null;
}

const publicationsOf = (inputs: ListInputs, blogId: string): PublicationSource[] =>
  inputs.data.entities.flatMap((entity): PublicationSource[] => {
    if (entity.type !== 'publication') return [];
    const data = publicationDataSchema.safeParse(entity.data);
    return data.success && data.data.blogId === blogId
      ? [{ id: entity.id, updatedAt: entity.updatedAt, publishedAt: data.data.publishedAt }]
      : [];
  });

function articleCardsOf(index: RecordIndex, inputs: ListInputs, blogId: string): ArticleCard[] {
  const newest = publicationsOf(inputs, blogId).sort((left, right) => {
    const leftDate = left.publishedAt ?? left.updatedAt;
    const rightDate = right.publishedAt ?? right.updatedAt;
    if (leftDate !== rightDate) return leftDate < rightDate ? 1 : -1;
    return left.id < right.id ? -1 : 1;
  });
  return newest.flatMap((entity) => {
    const found = index.find('article', entity.id);
    return found?.type === 'article' ? [found.record] : [];
  });
}

// Адрес страницы n списка (Р11а-4): при built без параметров — …/page/n (первая — сам адрес), иначе — ?<параметры>.
function pageAddressOf(source: ListSource, query: ListQuery, page: number): string {
  if (source.pages === 'built' && listQueryIsEmpty(query))
    return page === 1 ? source.url : `${source.url}/page/${page}`;
  const params = listQueryString({ ...query, page });
  return params === '' ? source.url : `${source.url}?${params}`;
}

const pageNumbersOf = (page: number, pages: number): (number | null)[] => {
  if (pages <= 7) return Array.from({ length: pages }, (_, n) => n + 1);
  const middle = [page - 1, page, page + 1].filter((n) => n >= 2 && n <= pages - 1);
  return [1, ...(middle[0] > 2 ? [null] : []), ...middle, ...((middle.at(-1) ?? 1) < pages - 1 ? [null] : []), pages];
};

function linksOf(source: ListSource, query: ListQuery, page: number, pages: number): PageListLink[] {
  return pageNumbersOf(page, pages).map(
    (number): PageListLink => ({
      page: number,
      url: number === null ? null : pageAddressOf(source, query, number),
      current: number === page,
    }),
  );
}

const sortsOf = (source: ListSource, query: ListQuery): PageList['sorts'] => {
  if (source.kind !== 'products') return [];
  const selected = query.sort ?? (source.catalog ? 'newest' : null);
  return LIST_SORTS.map((value) => ({ value, label: SORT_LABELS[value], selected: selected === value }));
};

// Ключ группы — name.trim().toLowerCase() с пробелами в _; группа «формат» скрыта (Р11а-9).
const HIDDEN_GROUP_KEY = 'формат';
const groupKeyOf = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, '_');

// Группы вариантов — по опциям всех товаров магазина (Р11а-9): подпись — первое встреченное название, порядок групп —
// по первому появлению, значения — без повторов, по алфавиту.
function groupsOf(records: readonly ProductRecord[], query: ListQuery): ListFacets['groups'] {
  const groups = new Map<string, { name: string; values: Set<string> }>();
  const addOption = (option: ProductOption): void => {
    const key = groupKeyOf(option.name);
    if (key === HIDDEN_GROUP_KEY) return;
    const group = groups.get(key) ?? { name: option.name.trim(), values: new Set<string>() };
    option.values.forEach((value) => group.values.add(value.value));
    groups.set(key, group);
  };
  for (const record of records) {
    record.options.forEach(addOption);
  }
  return [...groups.entries()].map(([key, group]) => ({
    key,
    name: group.name,
    values: [...group.values].sort().map((value) => ({ value, selected: (query.filters[key] ?? []).includes(value) })),
  }));
}

function priceRangeOf(records: readonly ProductRecord[]): ListFacets['price'] {
  const prices = records.map((record) => record.price.amount);
  if (prices.length === 0) return null;
  return { min: money(Math.min(...prices)), max: money(Math.max(...prices)) };
}

// Коллекции — только у /catalog (Р11а-9): все записи коллекций магазина.
function collectionsOf(index: RecordIndex, query: ListQuery): ListFacets['collections'] {
  return index.entries
    .filter((entry) => entry.type === 'collection')
    .map((entry) => ({
      slug: entry.record.slug,
      title: entry.record.title,
      selected: query.collections.includes(entry.record.slug),
    }));
}

type ProductsSource = Extract<ListSource, { kind: 'products' }>;

const collectionEntriesOf = (index: RecordIndex) =>
  index.entries.flatMap((entry) => (entry.type === 'collection' ? [entry] : []));

// Фильтры одним видом (list-filters.ts): ссылки — первая страница этого списка, коллекции по id → адрес записи.
function filterContextOf(index: RecordIndex, query: ListQuery, source: ProductsSource): FilterContext {
  const slugs = new Map(collectionEntriesOf(index).map((entry): [string, string] => [entry.id, entry.record.slug]));
  return {
    query,
    catalog: source.catalog,
    slugOf: (id) => slugs.get(id) ?? null,
    addressOf: (chosen) => pageAddressOf(source, { ...chosen, page: 1 }, 1),
  };
}

// Товар списка для фильтров снимка: цена «от» в рублях, группы без скрытой (Р11а-9) с ключом как у сервиса.
const snapshotProductOf = (record: ProductRecord): SnapshotProduct => ({
  price: record.price.amount / 100,
  groups: record.options
    .filter((option) => groupKeyOf(option.name) !== HIDDEN_GROUP_KEY)
    .map((option) => ({
      key: filterKeyOf(option.name),
      name: option.name.trim(),
      values: option.values.map((value) => value.value),
    })),
});

// Фильтры снимка — по товарам этого списка (у коллекции — её товары), счётчики без выбранного (list-filters.ts).
function snapshotFiltersOf(
  index: RecordIndex,
  query: ListQuery,
  source: ProductsSource,
  records: readonly ProductRecord[],
): ListFilter[] {
  return pageFiltersOf(snapshotFilters(records.map(snapshotProductOf)), filterContextOf(index, query, source));
}

// Значения фильтров из сборки (Р11а-9): цена и группы — по всем товарам магазина, коллекции — у каталога; filters — по
// товарам этого списка.
function facetsOf(
  index: RecordIndex,
  query: ListQuery,
  source: ProductsSource,
  records: readonly ProductRecord[],
): ListFacets {
  // В пустом магазине значения фильтров считаются по демо-выборке списка, а не по пустым записям.
  const allRecords = index.products.length === 0 ? records : index.products.map((entry) => entry.record);
  return {
    price: priceRangeOf(allRecords),
    groups: groupsOf(allRecords, query),
    collections: source.catalog ? collectionsOf(index, query) : [],
    filters: snapshotFiltersOf(index, query, source, records),
  };
}

// Карточки этой страницы без ответа сервиса: срез списка сборки.
const sliceOf = <T>(all: readonly T[], page: number, perPage: number): T[] =>
  all.slice((page - 1) * perPage, page * perPage);

// Карточки по ответу сервиса (Р11а-3): id без записи пропускается.
function listedCardsOf(index: RecordIndex, source: ListSource, listed: ListedPage): PageList['items'] {
  if (source.kind === 'articles') {
    return listed.ids.flatMap((id) => {
      const found = index.find('article', id);
      return found?.type === 'article' ? [found.record] : [];
    });
  }
  return listed.ids.flatMap((id) => {
    const found = index.find('product', id);
    return found?.type === 'product' ? [listProductCardOf(found.record, listed.details?.[id])] : [];
  });
}

// Значения фильтров страницы: с ответом сервиса — его цена, группы и filters, коллекции — из записей (Р11а-9).
function facetsOfPage(
  index: RecordIndex,
  query: ListQuery,
  source: ListSource,
  listed: ListedPage | null,
  records: readonly ProductRecord[],
): ListFacets | null {
  if (source.kind === 'articles') return null;
  if (listed === null) return facetsOf(index, query, source, records);
  if (listed.facets === null) return null;
  const { filters = [], ...facets } = listed.facets;
  return {
    ...facets,
    collections: collectionsOf(index, query),
    filters: pageFiltersOf(filters, filterContextOf(index, query, source)),
  };
}

// Карточки этой страницы: с ответом сервиса — по его id, без — срез списка сборки.
function itemsOf(
  index: RecordIndex,
  source: ListSource,
  query: ListQuery,
  listed: ListedPage | null,
  products: readonly ListProductCard[],
  articles: readonly ArticleCard[],
): PageList['items'] {
  if (listed !== null) return listedCardsOf(index, source, listed);
  if (source.kind === 'products') return sliceOf(products, query.page, source.perPage);
  return sliceOf(articles, query.page, source.perPage);
}

// page.list страницы: query — выбранное (номер — query.page); listed — ответ сервиса product или null (список из
// записей сборки). Номер больше последнего — StorefrontBuildError('page-unknown').
export function pageListOf(
  index: RecordIndex,
  inputs: ListInputs,
  source: ListSource,
  query: ListQuery,
  listed: ListedPage | null,
): PageList {
  const records = source.kind === 'products' ? productsOf(index, inputs, source) : [];
  const products = records.map((record) => listProductCardOf(record));
  const articles = source.kind === 'articles' ? articleCardsOf(index, inputs, source.blogId) : [];
  // В пустом магазине ответ product service пуст — его запрос с фильтром не должен убирать демо-карточки.
  const effectiveListed = source.kind === 'products' && index.products.length === 0 ? null : listed;
  const total = effectiveListed?.total ?? products.length + articles.length;
  const pages = Math.max(1, Math.ceil(total / source.perPage));
  if (query.page > pages) throw new StorefrontBuildError('page-unknown', 'страница списка больше последней');
  return {
    kind: source.kind,
    items: itemsOf(index, source, query, effectiveListed, products, articles),
    total,
    totalLabel: countLabelOf(source.kind, total),
    pages,
    page: query.page,
    perPage: source.perPage,
    url: source.url,
    prev: query.page > 1 ? pageAddressOf(source, query, query.page - 1) : null,
    next: query.page < pages ? pageAddressOf(source, query, query.page + 1) : null,
    links: linksOf(source, query, query.page, pages),
    query,
    sorts: sortsOf(source, query),
    facets: facetsOfPage(index, query, source, effectiveListed, records),
  };
}

// id коллекций по адресам из collection=… (каталог): адрес без записи пропускается.
export function collectionIdsOf(index: RecordIndex, slugs: readonly string[]): string[] {
  const collections = index.entries.filter((entry) => entry.type === 'collection');
  return [
    ...new Set(
      slugs.flatMap((slug) => collections.filter((entry) => entry.record.slug === slug).map((entry) => entry.id)),
    ),
  ];
}
