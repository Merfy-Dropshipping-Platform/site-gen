/**
 * Правила снимка темы из магазина — чистые функции (решение владельца 09.12: «Текст оставляем. А вместо картинок и
 * товаров заглушки, как у нас вот в старых темах было»).
 *
 * Что меняется — по виду поля из манифеста секции (`settings` секции и её типов блоков), не по именам секций:
 *   - image, image-pair — непустая картинка становится заглушкой старых тем (`landscape-image.png` из
 *     packages/theme-base/public/placeholders, её адрес в хранилище — `ctx.placeholderImage`); пустая остаётся пустой;
 *   - video — пусто: видео-заглушки у секций нет, у старых тем на месте видео тоже картинка;
 *   - product, collection, blog, ext-record — выбор записи источника сбрасывается. На главной и своих страницах
 *     (`isDemoList`) товар и коллекция получают метку демо (`DEMO_MARK`): сборка показывает свитеры старых тем, пока
 *     мерчант не выберет своё (решение владельца 10.12: «демо карточки… это тема»). На остальных страницах поле пустое —
 *     правило сборки (товары магазина, packages/storefront-build/src/section-records.ts);
 *   - url — адрес страницы, которая есть в теме, и якорь остаются; адрес товара, коллекции, блога, внешний и почта —
 *     значение по умолчанию поля, если оно ведёт на страницу темы, иначе «/catalog»;
 *   - остальное (тексты, выборы, цвета, отступы, раскладка, меню) — как в источнике.
 * Те же правила — у значений по умолчанию полей в section.json и у `defaultBlocks`: новый экземпляр секции у мерчанта
 * не принесёт картинок и товаров источника. Меню — только пункты на страницы темы. Экземпляры секций, которых нет в
 * снимке (секции расширений), не переносятся. `brand` ревизии (описание бренда источника для ИИ) не переносится.
 */

export const CATALOG_PATH = "/catalog";
export const PLACEHOLDER_IMAGE_FILE =
  "packages/theme-base/public/placeholders/landscape-image.png";

type Json = Record<string, unknown>;

export interface SnapshotContext {
  /** Адрес картинки-заглушки старых тем в хранилище. */
  placeholderImage: string;
  /** Адреса страниц темы без параметров: «/», «/catalog», «/o-nas». */
  pagePaths: ReadonlySet<string>;
}

/** Файлы секции снимка: путь от папки секции → текст. */
export interface SnapshotSection {
  name: string;
  kind: string;
  files: Record<string, string>;
}

export interface FieldSpec {
  id: string;
  kind: string;
  default?: unknown;
}

export interface SectionFields {
  fields: FieldSpec[];
  blocks: Record<string, FieldSpec[]>;
}

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): boolean =>
  typeof value === "string" && value.trim() !== "";

/** Путь адреса без запроса и якоря: «/catalog?sort=new#x» → «/catalog». */
const pathOf = (url: string): string => url.split(/[?#]/)[0] ?? "";

/**
 * Адреса записей, которые есть у каждого магазина: политики (их тексты — в настройках магазина, адреса одинаковые).
 * Товары, коллекции и блоги — записи источника, у мерчанта их нет.
 */
const SHARED_RECORD_PATHS: readonly RegExp[] = [/^\/legal\/[a-z0-9-]+$/];

/** Адрес ведёт на страницу темы: пустой, якорь, путь страницы или адрес политики. */
export function isThemeLink(url: string, ctx: SnapshotContext): boolean {
  if (url === "" || url.startsWith("#")) return true;
  if (!url.startsWith("/") || url.startsWith("//")) return false;
  const path = pathOf(url);
  return (
    ctx.pagePaths.has(path) || SHARED_RECORD_PATHS.some((re) => re.test(path))
  );
}

const media = (value: unknown, ctx: SnapshotContext): unknown =>
  nonEmpty(value) ? ctx.placeholderImage : value;

const imagePair = (value: unknown, ctx: SnapshotContext): unknown =>
  isRecord(value)
    ? { ...value, url1: media(value.url1, ctx), url2: media(value.url2, ctx) }
    : value;

const link = (
  value: unknown,
  field: FieldSpec,
  ctx: SnapshotContext,
): unknown => {
  if (typeof value !== "string" || isThemeLink(value, ctx)) return value;
  const fallback = field.default;
  return typeof fallback === "string" &&
    fallback !== "" &&
    isThemeLink(fallback, ctx)
    ? fallback
    : CATALOG_PATH;
};

const cleared = (): null => null;

/** Значение поля в снимке по виду поля; вида нет в таблице — значение источника. */
const VALUE_RULES: Readonly<
  Record<
    string,
    (value: unknown, field: FieldSpec, ctx: SnapshotContext) => unknown
  >
> = {
  image: (value, _field, ctx) => media(value, ctx),
  "image-pair": (value, _field, ctx) => imagePair(value, ctx),
  video: (value) => (nonEmpty(value) ? "" : value),
  url: link,
  product: cleared,
  collection: cleared,
  blog: cleared,
  "ext-record": cleared,
};

export function snapshotValue(
  value: unknown,
  field: FieldSpec,
  ctx: SnapshotContext,
): unknown {
  const rule = VALUE_RULES[field.kind];
  return rule ? rule(value, field, ctx) : value;
}

/** Значения настроек по полям: поля без правила и ключи без поля — как были. */
export function snapshotSettings(
  settings: unknown,
  fields: readonly FieldSpec[],
  ctx: SnapshotContext,
): Json {
  const source = isRecord(settings) ? settings : {};
  const byId = new Map(fields.map((field) => [field.id, field]));
  return Object.fromEntries(
    Object.entries(source).map(([key, value]) => {
      const field = byId.get(key);
      return [key, field ? snapshotValue(value, field, ctx) : value];
    }),
  );
}

function fieldsOf(entries: unknown): FieldSpec[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown) =>
    isRecord(entry) &&
    typeof entry.id === "string" &&
    isRecord(entry.setting) &&
    typeof entry.setting.kind === "string"
      ? [
          {
            id: entry.id,
            kind: entry.setting.kind,
            default: entry.setting.default,
          },
        ]
      : [],
  );
}

/** Поля секции и её типов блоков из манифеста. */
export function sectionFieldsOf(manifest: unknown): SectionFields {
  const m = isRecord(manifest) ? manifest : {};
  const blocks = isRecord(m.blocks) ? m.blocks : {};
  return {
    fields: fieldsOf(m.settings),
    blocks: Object.fromEntries(
      Object.entries(blocks).map(([type, spec]) => [
        type,
        fieldsOf(isRecord(spec) ? spec.settings : undefined),
      ]),
    ),
  };
}

/** Поле с новым значением по умолчанию по тем же правилам. */
function withDefault(entry: unknown, ctx: SnapshotContext): unknown {
  const [field] = fieldsOf([entry]);
  if (!field || !isRecord(entry) || !isRecord(entry.setting)) return entry;
  const next = snapshotValue(field.default, field, ctx);
  return next === field.default
    ? entry
    : { ...entry, setting: { ...entry.setting, default: next } };
}

const withDefaults = (entries: unknown, ctx: SnapshotContext): unknown =>
  Array.isArray(entries)
    ? entries.map((entry) => withDefault(entry, ctx))
    : entries;

/** Манифест секции с заглушками в значениях по умолчанию полей, блоков и `defaultBlocks`. */
export function snapshotManifest(manifest: Json, ctx: SnapshotContext): Json {
  const { blocks: blockFields } = sectionFieldsOf(manifest);
  const next: Json = { ...manifest };
  if ("settings" in manifest)
    next.settings = withDefaults(manifest.settings, ctx);
  if (isRecord(manifest.blocks))
    next.blocks = Object.fromEntries(
      Object.entries(manifest.blocks).map(([type, spec]) => [
        type,
        isRecord(spec)
          ? { ...spec, settings: withDefaults(spec.settings, ctx) }
          : spec,
      ]),
    );
  if (Array.isArray(manifest.defaultBlocks))
    next.defaultBlocks = manifest.defaultBlocks.map((block: unknown) =>
      isRecord(block) && typeof block.type === "string"
        ? {
            ...block,
            settings: snapshotSettings(
              block.settings,
              blockFields[block.type] ?? [],
              ctx,
            ),
          }
        : block,
    );
  return next;
}

/**
 * Файлы секции снимка: section.json — с заглушками по умолчанию. Ничего не поменялось — тот же текст файла (отпечаток
 * исходника не меняется). Нечитаемый section.json — файлы как есть: сборщик сам откажет с причиной.
 */
export function snapshotFiles(
  files: Record<string, string>,
  ctx: SnapshotContext,
): Record<string, string> {
  const raw = files["section.json"];
  if (raw === undefined) return files;
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch {
    return files;
  }
  if (!isRecord(manifest)) return files;
  const next = snapshotManifest(manifest, ctx);
  if (JSON.stringify(next) === JSON.stringify(manifest)) return files;
  return { ...files, "section.json": `${JSON.stringify(next, null, 2)}\n` };
}

/** Адреса страниц ревизии без параметров (`/product/:slug` — шаблон записи, не страница). */
export function pagePathsOf(document: Json): Set<string> {
  const pages = Array.isArray(document.pages) ? document.pages : [];
  return new Set(
    pages.flatMap((page: unknown) =>
      isRecord(page) &&
      typeof page.slug === "string" &&
      !page.slug.includes(":")
        ? [page.slug]
        : [],
    ),
  );
}

/** Пункт меню остаётся, когда ведёт на страницу темы; вложенные — по тому же правилу. */
function menuItems(items: unknown, ctx: SnapshotContext): unknown[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item: unknown) => {
    if (!isRecord(item) || typeof item.url !== "string" || item.url === "")
      return [];
    if (!isThemeLink(item.url, ctx)) return [];
    return [
      {
        ...item,
        ...("items" in item ? { items: menuItems(item.items, ctx) } : {}),
      },
    ];
  });
}

export function snapshotMenus(menus: unknown, ctx: SnapshotContext): unknown {
  if (!Array.isArray(menus)) return menus;
  return menus.map((menu: unknown) =>
    isRecord(menu) ? { ...menu, items: menuItems(menu.items, ctx) } : menu,
  );
}

/**
 * Метка демо-записи сборки (storefront-build src/demo-records.ts): свитеры старых тем вместо товаров мерчанта, пока
 * мерчант сам не выбрал товар или коллекцию в блоке. `merfy:demo:<n>` у товара — n-й свитер по кругу.
 */
export const DEMO_MARK = "merfy:demo";

const DEMO_VALUES: Readonly<Record<string, (position: number) => string>> = {
  product: (position) => `${DEMO_MARK}:${position}`,
  collection: () => DEMO_MARK,
};

/**
 * Списки обычных страниц, где выбор товаров и коллекций — демо: главная и свои страницы. На страницах товара, каталога,
 * коллекции, в шапке и в корзине поле пустое — там настоящие товары, как у старых тем.
 */
export const isDemoList = (key: string): boolean =>
  key === "home" || key.startsWith("page-custom-");

/** Метки демо в полях товара и коллекции одного списка; номер свитера идёт по списку подряд. */
type DemoMarks = (settings: Json, fields: readonly FieldSpec[]) => Json;

const noMarks: DemoMarks = (settings) => settings;

function demoMarks(): DemoMarks {
  let position = 0;
  return (settings, fields) => ({
    ...settings,
    ...Object.fromEntries(
      fields.flatMap((field) => {
        const make = DEMO_VALUES[field.kind];
        return make ? [[field.id, make(position++)]] : [];
      }),
    ),
  });
}

function snapshotInstance(
  instance: Json,
  fields: SectionFields,
  ctx: SnapshotContext,
  marks: DemoMarks,
): Json {
  const next: Json = {
    ...instance,
    settings: marks(
      snapshotSettings(instance.settings, fields.fields, ctx),
      fields.fields,
    ),
  };
  if (Array.isArray(instance.blocks))
    next.blocks = instance.blocks.map((block: unknown) => {
      if (!isRecord(block) || typeof block.type !== "string") return block;
      const blockFields = fields.blocks[block.type] ?? [];
      return {
        ...block,
        settings: marks(
          snapshotSettings(block.settings, blockFields, ctx),
          blockFields,
        ),
      };
    });
  return next;
}

/** Списки секций: экземпляры только секций снимка, их значения — по правилам. */
export function snapshotLists(
  sections: unknown,
  fieldsByName: ReadonlyMap<string, SectionFields>,
  ctx: SnapshotContext,
): Json {
  const lists = isRecord(sections) ? sections : {};
  return Object.fromEntries(
    Object.entries(lists).map(([key, list]) => {
      const marks = isDemoList(key) ? demoMarks() : noMarks;
      return [
        key,
        Array.isArray(list)
          ? list.flatMap((instance: unknown) => {
              if (!isRecord(instance) || typeof instance.section !== "string")
                return [];
              const fields = fieldsByName.get(instance.section);
              return fields
                ? [snapshotInstance(instance, fields, ctx, marks)]
                : [];
            })
          : list,
      ];
    }),
  );
}

/** Ключи ревизии, которые в снимок не идут: описание бренда источника и счётчик правок. */
const DROPPED_KEYS: readonly string[] = ["brand", "lockVersion"];

export interface SnapshotInput {
  document: Json;
  sections: readonly SnapshotSection[];
  placeholderImage: string;
}

export interface Snapshot {
  document: Json;
  sections: SnapshotSection[];
}

/** Снимок темы: ревизия и секции источника по правилам выше. */
export function takeSnapshot(input: SnapshotInput): Snapshot {
  const ctx: SnapshotContext = {
    placeholderImage: input.placeholderImage,
    pagePaths: pagePathsOf(input.document),
  };
  const sections = input.sections.map((section) => ({
    ...section,
    files: snapshotFiles(section.files, ctx),
  }));
  const fieldsByName = new Map(
    input.sections.map((section) => [
      section.name,
      sectionFieldsOf(parseManifest(section.files)),
    ]),
  );
  const document = Object.fromEntries(
    Object.entries(input.document).filter(
      ([key]) => !DROPPED_KEYS.includes(key),
    ),
  );
  return {
    document: {
      ...document,
      sections: snapshotLists(input.document.sections, fieldsByName, ctx),
      ...("menus" in input.document
        ? { menus: snapshotMenus(input.document.menus, ctx) }
        : {}),
    },
    sections,
  };
}

function parseManifest(files: Record<string, string>): unknown {
  try {
    return JSON.parse(files["section.json"] ?? "null");
  } catch {
    return null;
  }
}
