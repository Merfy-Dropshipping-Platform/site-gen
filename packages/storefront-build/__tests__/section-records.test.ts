import { describe, expect, it } from 'vitest';
import { demoCollection, demoProduct, placeholderCollection, placeholderProduct } from '../src/demo-records';
import { sectionInputTag } from '../src/input-tag';
import { parseBuildInputs, type BuildInputs, type Entity } from '../src/inputs';
import { renderShopPage, type ShopTheme } from '../src/page';
import { cardOfRecord, money, recordIndexOf, type RecordEntry, type RecordType } from '../src/records';
import {
  menusWithRecordPaths,
  recordDepsOf,
  sectionData,
  sectionRecords,
  type RecordFieldKind,
} from '../src/section-records';
import {
  NO_PAGE_PROPS,
  type PageProps,
  type PlacedSection,
  type SectionRenderRequest,
  type SettingValues,
} from '../src/sections-render';
import { errorOf, rawInputs } from './support';
import {
  A1,
  B1,
  C1,
  ID,
  P1,
  P2,
  RECORD_HASH,
  SITE_KEY,
  article,
  blog,
  collection,
  placed,
  policy,
  product,
  recordInputs,
  recordPage,
} from './support-records';
import { fakeRender, novaTokens } from './support-theme';

// Записи полей секции (блок 8 «Секций и SDK», часть 8г; design.md 8.9): выбранная запись, запись страницы и «как на
// проде» на других страницах; ссылки меню по id — основным адресом; data — в тег входных данных.
const theme: ShopTheme = { tokens: novaTokens, render: fakeRender };
// Товары — в порядке product.list, новые сверху: плед новее шарфа, хотя его id больше.
const ENTITIES: Entity[] = [
  product(P2, { title: 'Плед', handle: 'pled', price: 350000, collectionIds: [] }),
  product(P1),
  collection(C1),
  blog(B1),
  article(A1),
  policy('privacy', 'Мы бережём данные покупателей'),
];
const INDEX = recordIndexOf(ENTITIES);
const FIELDS: Readonly<Record<string, RecordFieldKind>> = {
  product: 'product',
  collection: 'collection',
  posts: 'blog',
  policy: 'policy',
};
const card = (settings: SettingValues, data?: PlacedSection['data']): PlacedSection => ({
  id: 'card-1',
  name: 'shop:product-card',
  hash: '',
  settings,
  recordFields: FIELDS,
  ...(data === undefined ? {} : { data }),
});
const EMPTY = { product: null, collection: '', posts: null, policy: null };
const NONE = { product: null, collection: null, posts: null, policy: null };
const entry = (type: RecordType, id: string): RecordEntry | null => INDEX.find(type, id);
const depsOf = (type: RecordType, id: string): string[] => entry(type, id)?.deps ?? [];
const HOME: PageProps = { ...NO_PAGE_PROPS, records: INDEX };
function pageOf(type: RecordType, id: string): PageProps {
  const found = entry(type, id);
  return { ...HOME, page: { id: type, path: found?.path ?? null, record: found?.record ?? null } };
}
// Карточка товара — та же, что у товаров коллекции записей (records.ts): сверка, что обе берутся одной функцией.
const cardOf = (found: RecordEntry | null) => (found?.type === 'product' ? cardOfRecord(found.record) : null);
const jsonOf = (tag: string): unknown => JSON.parse(tag.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, ''));

describe('записи полей секции', () => {
  it('выбрана запись — она: по id или адресу, у политики — по типу; на шаблоне своего вида — тоже она', () => {
    const chosen = { product: P2, collection: 'kashemir', posts: 'novosti', policy: 'privacy' };
    const expected = {
      product: entry('product', P2)?.record,
      collection: entry('collection', C1)?.record,
      posts: entry('blog', B1)?.record,
      policy: entry('policy', 'privacy')?.record,
    };
    expect(sectionRecords(card(chosen), HOME).values).toEqual(expected);
    const onProduct = sectionRecords(card({ ...chosen, product: 'pled' }), pageOf('product', P1));
    expect(onProduct.values.product).toEqual(expected.product);
  });

  it('пусто на шаблоне своего вида — запись страницы', () => {
    expect(sectionRecords(card(EMPTY), pageOf('product', P2)).values.product).toEqual(entry('product', P2)?.record);
    expect(sectionRecords(card(EMPTY), pageOf('collection', C1)).values.collection).toEqual(
      entry('collection', C1)?.record,
    );
    expect(sectionRecords(card(EMPTY), pageOf('blog', B1)).values.posts).toEqual(entry('blog', B1)?.record);
    expect(sectionRecords(card(EMPTY), pageOf('policy', 'privacy')).values.policy).toEqual(
      entry('policy', 'privacy')?.record,
    );
  });

  it('пусто на других страницах — как на проде: товары по порядку входов, записи всех блогов; политики нет', () => {
    const fromCollection = entry('collection', C1);
    const fromBlog = entry('blog', B1);
    expect(fromCollection?.type === 'collection' && fromCollection.record.products[0]).toEqual(
      cardOf(entry('product', P1)),
    );
    const { values } = sectionRecords(card(EMPTY), HOME);
    expect(values.product).toEqual(entry('product', P2)?.record);
    expect(values.collection).toEqual({
      id: '',
      title: '',
      slug: '',
      url: '',
      description: '',
      images: [],
      productsCount: 2,
      products: [cardOf(entry('product', P2)), cardOf(entry('product', P1))],
    });
    expect(values.posts).toEqual({
      id: '',
      title: '',
      handle: '',
      url: '',
      articlesCount: 1,
      articles: fromBlog?.type === 'blog' ? fromBlog.record.articles : [],
    });
    expect(values.policy).toBeNull();
  });

  it('записи нет, другой вид, нет индекса — null; в пустом магазине — демо-товар и коллекция', () => {
    const missing = { product: 'missing', collection: 'sharf', posts: 'missing', policy: 'refund' };
    expect(sectionRecords(card(missing), HOME).values).toEqual(NONE);
    expect(sectionRecords(card({ product: P2 }), NO_PAGE_PROPS).values).toEqual(NONE);
    const bare = { ...NO_PAGE_PROPS, records: recordIndexOf([policy('privacy', 'Текст')]) };
    expect(sectionRecords(card(EMPTY), bare).values).toEqual({
      product: placeholderProduct(0),
      collection: placeholderCollection(),
      posts: null,
      policy: null,
    });
  });

  it('deps — записи, которые показала секция, без повторов; запись страницы — нет: она уже в строке страницы', () => {
    const all = [...depsOf('product', P2), ...depsOf('product', P1), ...depsOf('article', A1)];
    expect(sectionRecords(card({ ...EMPTY, product: P2 }), HOME).deps).toEqual([
      ...new Set([...depsOf('product', P2), ...all]),
    ]);
    expect(sectionRecords(card(EMPTY), pageOf('product', P2)).deps).toEqual([...new Set(all)]);
    const only: PlacedSection = { ...card({ product: P2 }), recordFields: { product: 'product' } };
    const plain: PlacedSection = { id: 'hero-1', name: 'shop:hero', hash: '', settings: {} };
    expect(recordDepsOf([only, plain], HOME)).toEqual([`product:${P2}`]);
  });

  it('статьи «записей всех блогов» несут дату словами, как статьи выбранного блога', () => {
    const { values } = sectionRecords(card(EMPTY), HOME);
    const articles = values.posts !== null && 'articles' in values.posts ? values.posts.articles : [];
    expect(articles).toMatchObject([{ publishedAt: '2026-10-19T10:00:00.000Z', publishedText: '19 октября 2026 г.' }]);
  });

  it('лимиты: 24 товара и 12 статей, счётчики — все', () => {
    const many = [
      ...Array.from({ length: 30 }, (_, n) => product(ID(1000 + n), { handle: `sharf-${n}`, collectionIds: [] })),
      blog(B1),
      ...Array.from({ length: 15 }, (_, n) => article(ID(2000 + n), { slug: `linen-${n}` })),
    ];
    const { values } = sectionRecords(card(EMPTY), { ...NO_PAGE_PROPS, records: recordIndexOf(many) });
    expect(values.collection).toHaveProperty('products.length', 24);
    expect(values.collection).toHaveProperty('productsCount', 30);
    expect(values.posts).toHaveProperty('articles.length', 12);
    expect(values.posts).toHaveProperty('articlesCount', 15);
  });

  it('ссылки меню на записи по id — основным адресом, на всех трёх уровнях; без индекса — то же меню', () => {
    const leaf = { label: 'Кашемир', url: `/collections/${C1}`, items: [] };
    const middle = { label: 'Шарф', url: '/product/sharf', items: [leaf] };
    const menus = {
      main: {
        title: 'Меню',
        items: [
          { label: 'Плед', url: `/product/${P2}`, items: [middle] },
          { label: 'О нас', url: '/o-nas', items: [] },
        ],
      },
    };
    expect(menusWithRecordPaths(menus, INDEX)).toEqual({
      main: {
        title: 'Меню',
        items: [
          {
            label: 'Плед',
            url: '/product/pled',
            items: [{ ...middle, items: [{ ...leaf, url: '/collections/kashemir' }] }],
          },
          { label: 'О нас', url: '/o-nas', items: [] },
        ],
      },
    });
    expect(menusWithRecordPaths(menus, undefined)).toBe(menus);
  });

  it('data — только объявленные поля записи; записи нет — null; тег входных данных — с data', () => {
    const data = {
      product: { from: 'settings.product', fields: ['id', 'title', 'price'] },
      page: { from: 'page.record', fields: ['title', 'url'] },
    };
    const onCollection = pageOf('collection', C1);
    const values = sectionRecords(card({ product: P2 }), onCollection).values;
    expect(sectionData({ data }, onCollection.page, values)).toEqual({
      product: { id: P2, title: 'Плед', price: money(350000) },
      page: { title: 'Кашемир', url: '/collections/kashemir' },
    });
    const missing = sectionRecords(card({ product: 'missing' }), HOME).values;
    expect(sectionData({ data }, HOME.page, missing)).toEqual({ product: null, page: null });
    const scripted: PlacedSection = { ...card({ product: P2 }, data), script: true };
    const tag = sectionInputTag(scripted, sectionRecords(scripted, HOME).data);
    expect(jsonOf(tag)).toMatchObject({
      data: { product: { id: P2, title: 'Плед', price: money(350000) }, page: null },
    });
  });
});

// Магазин без товаров: пустые товар и коллекция получают демо-записи без цветных картинок —
// шаблон секции рисует заглушку на токенах цветовой схемы. С товарами магазина правила выше не меняются.
describe('магазин без товаров — демо-записи вместо пустоты', () => {
  const EMPTY_HOME: PageProps = {
    ...NO_PAGE_PROPS,
    records: recordIndexOf([blog(B1), policy('privacy', 'Текст')]),
  };

  it('пустые поля — демо-товар и коллекция «Коллекция» с четырьмя карточками без фото', () => {
    const records = sectionRecords(card(EMPTY), EMPTY_HOME);
    expect(records.values.product).toEqual(placeholderProduct(0));
    expect(records.values.collection).toEqual(placeholderCollection());
    expect(records.values.product).toMatchObject({ title: 'Товар', images: [] });
    expect(records.values.collection).toMatchObject({
      title: 'Коллекция',
      images: [],
      productsCount: 4,
    });
    expect(records.deps).toEqual([]);
  });

  it('плитки галереи и коллекций получают демо-записи и не зависят от товаров', () => {
    const gallery: PlacedSection = {
      id: 'gallery-1',
      name: 'shop:gallery',
      hash: '',
      settings: {},
      blocks: [{ id: 'tile-1', type: 'tile', settings: {} }],
      blockRecordFields: { tile: { product: 'product', collection: 'collection' } },
    };
    const blocks = sectionRecords(gallery, EMPTY_HOME).blocks;
    expect(blocks['tile-1']).toEqual({
      product: placeholderProduct(0),
      collection: placeholderCollection(),
    });
  });

  it('выбранная коллекция без товаров в пустом магазине получает демо-карточки, имя остаётся', () => {
    const emptyCollection: PageProps = {
      ...NO_PAGE_PROPS,
      records: recordIndexOf([collection(C1, { productIds: [] })]),
    };
    const value = sectionRecords(card({ ...EMPTY, collection: C1 }), emptyCollection).values.collection;
    expect(value).toMatchObject({ title: 'Кашемир', description: 'Тёплые шарфы', productsCount: 4 });
    expect(value).toHaveProperty('products.length', 4);
    expect(sectionRecords(card({ ...EMPTY, product: 'missing' }), emptyCollection).values.product).toEqual(
      placeholderProduct(0),
    );
  });

  it('в магазине с товарами пустая коллекция и отсутствующая запись — как раньше', () => {
    const withProduct = recordIndexOf([product(P1, { collectionIds: [] }), collection(C1, { productIds: [] })]);
    const props: PageProps = { ...NO_PAGE_PROPS, records: withProduct };
    const found = withProduct.find('collection', C1);
    expect(sectionRecords(card({ ...EMPTY, collection: C1 }), props).values.collection).toEqual(
      found?.type === 'collection' ? found.record : null,
    );
    expect(sectionRecords(card({ ...EMPTY, collection: 'missing' }), props).values.collection).toBeNull();
  });
});

// Метка «демо» темы из магазина (demo-records.ts): свитеры старых тем вместо товаров мерчанта, пока мерчант не выбрал
// товар или коллекцию. Без метки — правила выше, как раньше.
describe('демо-записи по метке темы из магазина', () => {
  it('демо-коллекция — четыре разных свитера «Товар» за 2 500 ₽, ссылка на страницу демо-товара', () => {
    const demo = demoCollection();
    expect(demo.products.map((item) => [item.title, item.price.amount, item.url])).toEqual(
      [1, 2, 3, 4].map((n) => ['Товар', 250_000, `/product/merfy-demo-${n}`]),
    );
    expect(new Set(demo.products.map((item) => item.image)).size).toBe(4);
    expect(demo.products[0]?.image).toMatch(/^data:image\/svg\+xml,%3Csvg[^ ]+$/);
  });

  it('коллекция с меткой — демо, а не товары магазина; deps нет; в блоке — тоже демо', () => {
    expect(sectionRecords(card({ ...EMPTY, collection: 'merfy:demo' }), HOME).values.collection).toEqual(
      demoCollection(),
    );
    const onlyCollection = {
      ...card({ collection: 'merfy:demo' }),
      recordFields: { collection: 'collection' as const },
    };
    expect(sectionRecords(onlyCollection, HOME).deps).toEqual([]);
    const gallery: PlacedSection = {
      id: 'gallery-1',
      name: 'shop:gallery',
      hash: '',
      settings: {},
      blocks: [{ id: 'tile-1', type: 'tile', settings: { collection: 'merfy:demo' } }],
      blockRecordFields: { tile: { collection: 'collection' } },
    };
    expect(sectionRecords(gallery, HOME).blocks['tile-1']?.collection).toEqual(demoCollection());
  });

  it('товар с меткой — свитер по номеру по кругу', () => {
    const productOf = (value: string) => sectionRecords(card({ ...EMPTY, product: value }), HOME).values.product;
    expect(productOf('merfy:demo')).toEqual(demoProduct(0));
    expect(productOf('merfy:demo:2')).toEqual(demoProduct(2));
    expect(demoProduct(2).images).not.toEqual(demoProduct(0).images);
    expect(demoProduct(4).images).toEqual(demoProduct(0).images);
  });

  it('без метки — как раньше: пусто — товары магазина, выбрано — запись; метка у блога и политики — не демо', () => {
    const plain = sectionRecords(card(EMPTY), HOME).values;
    expect(plain.collection).not.toEqual(demoCollection());
    expect(plain.collection).toMatchObject({ productsCount: 2 });
    expect(plain.product).toEqual(entry('product', P2)?.record);
    expect(sectionRecords(card({ ...EMPTY, collection: 'kashemir' }), HOME).values.collection).toEqual(
      entry('collection', C1)?.record,
    );
    const marked = sectionRecords(card({ ...EMPTY, posts: 'merfy:demo', policy: 'merfy:demo' }), HOME).values;
    expect(marked.posts).toBeNull();
    expect(marked.policy).toBeNull();
    expect(sectionRecords(card({ ...EMPTY, product: 'merfy:demo:x' }), HOME).values.product).toBeNull();
  });

  it('метка работает и без индекса записей (превью без товаров)', () => {
    expect(sectionRecords(card({ ...EMPTY, collection: 'merfy:demo' }), NO_PAGE_PROPS).values.collection).toEqual(
      demoCollection(),
    );
  });
});

// Поля с записями в блоках (базовые секции, 29.10): «Тип» элемента «Галереи» — товар или коллекция, как на проде.
describe('записи полей блоков', () => {
  const gallery = (blocks: PlacedSection['blocks']): PlacedSection => ({
    id: 'gallery-1',
    name: 'shop:gallery',
    hash: '',
    settings: {},
    blocks,
    blockRecordFields: { tile: { product: 'product', collection: 'collection' } },
  });

  it('выбрана запись — она в блоке; пусто — правило поля секции; тип без полей с записями — блока нет', () => {
    const records = sectionRecords(
      gallery([
        { id: 'tile-1', type: 'tile', settings: { product: P1, collection: 'kashemir' } },
        { id: 'tile-2', type: 'tile', settings: {} },
        { id: 'note-1', type: 'note', settings: { product: P1 } },
      ]),
      HOME,
    );
    expect(records.blocks['tile-1']).toEqual({
      product: entry('product', P1)?.record,
      collection: entry('collection', C1)?.record,
    });
    expect(records.blocks['tile-2']?.product).toEqual(entry('product', P2)?.record);
    expect(records.blocks).not.toHaveProperty('note-1');
    expect(records.values).toEqual({});
    expect(records.deps).toEqual(expect.arrayContaining([...depsOf('product', P1), ...depsOf('collection', C1)]));
  });

  it('у секции без blockRecordFields — пусто, как раньше', () => {
    const plain = {
      ...gallery([{ id: 'tile-1', type: 'tile', settings: { product: P1 } }]),
      blockRecordFields: undefined,
    };
    expect(sectionRecords(plain, HOME).blocks).toEqual({});
  });

  it('во входах сборки: blockRecordFields — только товар и коллекция', () => {
    const inputs = recordInputs(ENTITIES);
    const section = inputs.code.sections[0];
    if (section === undefined) throw new Error('нет секции во входах');
    const withBlocks = (kind: string): unknown => ({
      ...inputs,
      code: { ...inputs.code, sections: [{ ...section, blockRecordFields: { tile: { item: kind } } }] },
    });
    expect(parseBuildInputs(withBlocks('collection')).code.sections[0]?.blockRecordFields).toEqual({
      tile: { item: 'collection' },
    });
    expect(() => parseBuildInputs(withBlocks('blog'))).toThrow();
  });
});

describe('записи полей в странице магазина и во входах сборки', () => {
  const RECORD_CARD = 'shop:record-card';
  const withCard = (inputs: BuildInputs): BuildInputs => ({
    ...inputs,
    code: {
      ...inputs.code,
      sections: [
        ...inputs.code.sections,
        {
          name: RECORD_CARD,
          kind: 'section',
          hash: RECORD_HASH,
          render: RECORD_HASH,
          script: null,
          recordFields: { product: 'product' },
        },
      ],
    },
  });

  it('запрос рендера — records по полям секции; строка страницы — их deps; без полей — без records', async () => {
    const instance = { id: 'card-1', section: RECORD_CARD, settings: { product: P2 } };
    const inputs = withCard(recordInputs(ENTITIES, { home: [instance, placed('plain-1')] }));
    const requests: SectionRenderRequest[] = [];
    const { row } = await renderShopPage(inputs, '/', theme, recordPage(requests));
    expect(requests.map((request) => request.records)).toEqual([{ product: entry('product', P2)?.record }, undefined]);
    expect(row.deps).toEqual([`product:${P2}`, SITE_KEY]);
  });

  it('входы: recordFields и data секции — по схеме; другой вид или имя data не по правилу — inputs-invalid', () => {
    const section = { name: RECORD_CARD, kind: 'section', hash: RECORD_HASH, render: RECORD_HASH, script: null };
    const withSection = (extra: object): unknown =>
      rawInputs((raw) =>
        Object.assign(raw, { code: { sections: [{ ...section, ...extra }], pages: {}, globals: [] } }),
      );
    const keys = {
      recordFields: { product: 'product' },
      data: { product: { from: 'settings.product', fields: ['id'] } },
    };
    expect(parseBuildInputs(withSection(keys)).code.sections[0]).toMatchObject(keys);
    expect(errorOf(() => parseBuildInputs(withSection({ recordFields: { product: 'article' } }))).code).toBe(
      'inputs-invalid',
    );
    const badName = { data: { 'main-photo': { from: 'page.record', fields: ['id'] } } };
    expect(errorOf(() => parseBuildInputs(withSection(badName))).code).toBe('inputs-invalid');
  });
});
