// @merfy/storefront-build — ключ сборки и манифест магазина новой темы (design.md блока 4): входы и ключ, сборка
// «входы → файлы + манифест», страница по запросу, граф «страница ← данные», рисовальщик темы, отпечатки и сторожа.

// Входы, ключ, сборка
export {
  ENTITY_TYPES,
  STORE_USE_PREFIX,
  checkoutBlockSchema,
  libUseSchema,
  parseBuildInputs,
  storeUseSchema,
  type BuildInputs,
  type CheckoutBlock,
  type CodeInput,
  type CodeInstance,
  type CodeSection,
  type Entity,
  type EntityType,
  type RevisionPage,
  type ShellInput,
} from './inputs';
export { DATA_KEY_VERSION, KEY_VERSION, buildKey, dataKey } from './key';
// Копии картинок (модуль картинок, шаг 3): какие адреса из данных читать маркерами и где маркер лежит — сборщику.
export { imageUrlsIn, markerUrlOf } from './image-urls';
export { entityHashes, entityKey } from './entities';
export { buildStorefront, type BuildReferences, type StorefrontBuild, type ThemeBuild } from './build';
export { pagePropsOf, renderShopPage, type RenderPage, type RenderedPage, type ShopTheme } from './page';
export {
  FOOTER_LIST,
  HEADER_LIST,
  NOT_FOUND_ROUTE,
  OVERLAY_LIST,
  SHOP_ROUTES,
  pageInfoById,
  routeOf,
  type ShopRoute,
} from './routes';
// Страницы записей (блок 8 «Секций и SDK», часть 8б)
export { recordIndex, routeDuplicates, shopRoutes, templateShown, type RouteDuplicate } from './routes';
export { isDemoProductPath } from './demo-records';
// Превью шаблонов записей (часть 8б-2)
export { findPreviewRecord, isRecordType, previewRecordPath } from './routes';
// Каталог, страницы списка и параметры списка (блок 11 «Секций и SDK», часть 11а)
export { CATALOG_PAGE_ID, CATALOG_PATH, catalogUrlOf } from './routes';
export { listSourceAt, type ListRequest } from './page';
export {
  collectionIdsOf,
  // Блок 11, часть 11а-2: источник и список страницы — сборщику (дорисовка и превью одного блока).
  listSourceOf,
  pageListOf,
  // Фильтры каталога, часть 1: поля товара из ответа product.findAll.
  listedDetailsOf,
  type ListFacets,
  type ListProductCard,
  type ListSource,
  type ListedDetails,
  type ListedPage,
  type PageList,
} from './page-list';
export {
  BADGE_LABELS,
  type ListFilter,
  type ListFilterOption,
  type ListOptionsFilter,
  type ListRangeFilter,
} from './list-filters';
export { VARIANTS_ATTRIBUTE, type PageVariants } from './page-variants';
export {
  EMPTY_LIST_QUERY,
  LIST_BADGES,
  LIST_PARAM_NAMES,
  LIST_SORTS,
  filtersRpcArgs,
  listQueryIsEmpty,
  listQueryString,
  parseListQuery,
  productsRpcArgs,
  type FiltersRpcArgs,
  type ListBadge,
  type ListQuery,
  type ProductsRpcArgs,
} from './list-query';
// Поля с записями в секциях (часть 8г): виды полей и правила data — для пакета секций.
export {
  DATA_ENTRIES_MAX,
  DATA_FIELDS_MAX,
  DATA_FROM,
  DATA_NAME,
  RECORD_FIELD_KINDS,
  BLOCK_RECORD_KINDS,
  type BlockRecordFields,
  type BlockRecordKind,
  type RecordFieldKind,
  type SectionDataEntry,
  type SectionRecordValues,
} from './section-records';
// Значения сторов расширений с prerender в HTML секций (20.11): сущность снимка, пределы и что читать у расширений.
export {
  EXT_VALUE_LIMITS,
  EXT_VALUE_TYPE,
  extValueBytes,
  extValueEntity,
  extValueIndexOf,
  extValueWants,
  extValueWantsOf,
  type ExtBinding,
  type ExtBindings,
  type ExtValue,
  type ExtValueLookup,
  type ExtValueWant,
} from './ext-values';
export {
  HOME_PAGE,
  NOINDEX_PATHS,
  NOT_FOUND_PAGE_ID,
  SPECIAL_PAGES,
  SPECIAL_PAGE_IDS,
  SPECIAL_PAGE_SLUGS,
  STATIC_SPECIAL_PAGES,
  type PageInfo,
  type SpecialPage,
} from './special-pages';
// Прежние страницы оформления (блок 10 «Секций и SDK», часть 10а, Р10а-17) — у версий темы без оформления из секций:
// файлы сборки и превью конструктора.
export { CHECKOUT_PAGES, checkoutFiles } from './checkout-pages';
export { REBUILD_EVENT_INPUTS } from './event-inputs';
// Записи магазина (блок 8 «Секций и SDK», часть 8а)
export {
  BLOG_ARTICLES_MAX,
  COLLECTION_PRODUCTS_MAX,
  POLICY_PAGES,
  RECORD_FIELDS,
  RECORD_TYPES,
  money,
  policyTextToHtml,
  recordIndexOf,
  recordPath,
  recordSlug,
  type ArticleCard,
  type ArticleRecord,
  type BlogData,
  type BlogRecord,
  type CollectionData,
  type CollectionRecord,
  type Money,
  type PolicyRecord,
  type ProductCard,
  type ProductData,
  type ProductRecord,
  type PublicationData,
  type RecordEntry,
  type RecordIndex,
  type RecordSeo,
  type RecordType,
} from './records';

// Код секций (блок 7) и бандл страницы (блок 5 «Секций и SDK», часть 5б)
export { NO_ASSETS, type CodeAssets } from './code';
// Блок 15 «Секций и SDK», часть 15д: части мест блоков расширений по местам включённых расширений — для сборщика.
export { EVERY_PAGE_EXT_POINT_PARTS, partsOfExtPoints } from './ext-points';
export {
  BUNDLE_DIR,
  BUNDLE_INLINE_MAX_BYTES,
  PAGE_SCRIPT_WARN_BYTES,
  type CodeNotice,
  type CodeNoticed,
} from './bundle';
export { SECTION_INPUT_MAX_BYTES } from './input-tag';

// Секции SDK 1: рендер экземпляров и CSS секций (блок 1 «Секций и SDK»)
export {
  EMPTY_PAGE_CONTENT,
  LIVE_PAGE,
  NO_SECTIONS,
  PAGE_SECTIONS_BYTES,
  RENDER_STAGES,
  WRAPPER_CLASS,
  renderPlacedSections,
  renderSection,
  type MenuTree,
  type MenuTreeItem,
  type PageContent,
  type PageMode,
  type PageProps,
  type PageRender,
  type PlacedSection,
  type RenderBlock,
  type RenderSection,
  type RenderStage,
  type SectionFailed,
  type SectionFailure,
  type SectionRenderRequest,
  type SectionsRender,
  type SectionValue,
  type SettingValues,
  type WrapperView,
} from './sections-render';
export { htmlClasses, sectionCss } from './section-css';
export { type ShopProps } from './shop-props';
// Примеры данных магазина для пробного рендера секций (блок 2 «Секций и SDK») и тестов пакета секций.
export {
  SAMPLE_ENTITIES,
  SAMPLE_IDS,
  SAMPLE_PAGES,
  SAMPLE_RECORDS,
  SAMPLE_SHOP,
  SAMPLE_THEME,
  sampleBlockRecords,
  sampleRecord,
  sampleRecordValues,
} from './section-samples';
export { SHELL_DIST, readShellBuild, type ShellBuild, type ShellKit } from './shell';

// Манифест, граф, build.json
export {
  MANIFEST_VERSION,
  PAGE_ENTITY_TYPES,
  checkManifest,
  checkPageRow,
  manifestSchema,
  type PageEntityType,
  type PageRow,
  type StorefrontManifest,
} from './manifest';
export { changedEntities, dependentPages } from './graph';
export { buildJsonOf } from './build-json';

// Журнал версий темы (блок 10)
export {
  changelogProblems,
  changelogSchema,
  lookTokensBetween,
  parseChangelog,
  searchFlaggedBetween,
  type Changelog,
  type ChangelogEntry,
} from './changelog';

// Рисовальщик темы
export { buildRendererBundle, type RendererBundle } from './theme-build';
export { STAND_PAGE_PATH, startRenderer, type Renderer } from './renderer';
export { readClientFiles, type BuildFile } from './client-files';
export type { ShopPageHead, ShopPageLocals, StandPageHead, StandPageLocals } from './locals';

// Стенд темы в превью конструктора (блок 8)
export {
  previewTokens,
  standLocals,
  type PreviewTokens,
  type StandBuild,
  type StandInputs,
  type StandTheme,
  type StandView,
} from './stand';
export { FONT_LIBRARY_HASH, FONT_REGISTRY } from './fonts';
export type { FontFileEntry, FontRegistry } from '@merfy/tokens';
export { shopFonts } from './head';
export { PREVIEW_AGENT } from './preview-agent';
export { PREVIEW_SECTIONS_AGENT } from './preview-sections-agent';
export { previewCode, type PreviewCode } from './preview-bundle';

// Отпечатки, версии тем, сторожа
export { PLATFORM_RENDER_FILES, THEME_FILES, platformRenderHash, themeRenderFiles } from './render-files';
export {
  THEME_VERSION_TEXT,
  checkThemeVersion,
  parseThemeVersions,
  readThemeState,
  readThemeVersions,
  themeVersionStatus,
  type ThemeState,
  type ThemeVersionStatus,
  type ThemeVersions,
} from './theme-version';
export { RENDER_GUARD_RULES, readShopSources, renderGuardProblems, type SourceFile } from './render-guard';
export { SEO_LIMIT_BYTES, checkSeo, seoProblems } from './seo';
export { canonicalJson, hashOf, sha256 } from './canonical';
export { StorefrontBuildError, type StorefrontBuildErrorCode } from './errors';

// Один Tailwind для проверки классов и сборки (блок 4 «Секций и SDK», Р4-3).
export { classSystem, type ClassSystem } from './tailwind-system';

// Токены секций в сборке и превью (блок 4 «Секций и SDK», Р4-10, Р4-11).
export { pageSectionTheme, shopSectionTokensCss, type TokenedSection } from './section-tokens';
