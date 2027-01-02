import {
  cardOfRecord,
  money,
  recordPath,
  type CollectionRecord,
  type ProductRecord,
  type RecordEntryOf,
} from './records';

// Демо-записи полей товара и коллекции — как у пяти старых тем (theme-base PopularProducts.astro, DEMO_PRODUCTS):
// свитеры синий, жёлтый, красный, зелёный, «Товар», 2 500 ₽. Показываются по метке в значении поля: её ставит
// снимок темы из магазина (sites, theme-snapshot/snapshot-rules.ts) в блоки обычных страниц. Пустое поле в магазине
// без товаров тоже получает демо-запись (placeholderProduct/placeholderCollection) — без цветной картинки, чтобы
// шаблон нарисовал заглушку на токенах цветовой схемы. Метка — не адрес и не id записи: двоеточия в slug нет, с
// товаром мерчанта не совпадёт. `merfy:demo:<n>` — n-й свитер по кругу (поля товара в соседних блоках разного цвета).
// Ссылка демо-товара ведёт на его страницу /product/merfy-demo-<1..4>: маршрут есть в сборке, пока показаны демо-товары.
export const DEMO_RECORD_VALUE = /^merfy:demo(?::(\d{1,3}))?$/;

// Свитер старых тем (theme-base public/placeholders/sweater-*.svg): одна форма, три тона — светлый, основной, тёмный.
interface SweaterTones {
  light: string;
  main: string;
  dark: string;
}

const SWEATERS: readonly SweaterTones[] = [
  { light: '#8ECDFF', main: '#71C0FF', dark: '#45A3EE' },
  { light: '#FFF1A9', main: '#F6DC58', dark: '#EACF48' },
  { light: '#FFA286', main: '#FF8C69', dark: '#ED8769' },
  { light: '#63C9A4', main: '#3EB489', dark: '#3AA27C' },
];

const sweaterSvg = ({ light, main, dark }: SweaterTones): string =>
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" fill="none" preserveAspectRatio="xMidYMid meet">' +
  `<path d="M4.57143 68.5716C4.11429 66.2859 4 61.7144 4 61.7144H14.2857V70.8573H6.85714C6.85714 70.8573 5.02857 70.8573 4.57143 68.5716Z" fill="${light}"/>` +
  `<path d="M10.2857 5.71429C12 2.28557 24 0 24 0H35.4286V77.7143C35.4286 79.9999 33.1429 80 33.1429 80H16C16 80 14.2857 79.9999 14.2857 77.7143L14.2857 61.7144H4C4 61.7144 0 40 0 34.8571C0 29.7143 8.57143 9.143 10.2857 5.71429Z" fill="${main}"/>` +
  `<path d="M69.7143 5.71429C68 2.28557 56 0 56 0H44.5714V18.2857V77.7143C44.5714 79.9999 46.8571 80 46.8571 80H64C64 80 65.7143 79.9999 65.7143 77.7143V61.7142H76C76 61.7142 80 40 80 34.8571C80 29.7143 71.4286 9.143 69.7143 5.71429Z" fill="${main}"/>` +
  `<path d="M40.0019 75.4287V0.000139509L24 0C24 0 24.029 1.71443 24.5735 8.00014C25.1181 14.2859 35.4305 18.2859 35.4305 18.2859V75.4287H40.0019Z" fill="${light}"/>` +
  `<path d="M40.0003 75.4287V0.000139509H56.0022C56.0022 0.000139509 55.9732 1.71443 55.4287 8.00014C54.8842 14.2859 44.5714 18.2857 44.5714 18.2857L44.5718 75.4287H40.0003Z" fill="${dark}"/>` +
  `<path d="M14.2857 68.805V70.8573L14.2857 74.8573L25.1429 63.4287L27.1617 61.1575C28.1508 60.0448 27.3609 58.2859 25.8721 58.2859C25.4059 58.2859 24.9595 58.4745 24.6347 58.8089L21.1429 62.4026L14.8571 68.805H14.2857Z" fill="${light}"/>` +
  `<path d="M65.7143 68.805V70.8571V74.8573L54.8571 63.4287L52.8383 61.1575C51.8492 60.0448 52.6391 58.2859 54.1279 58.2859C54.5941 58.2859 55.0405 58.4745 55.3653 58.8089L58.8571 62.4026L65.1429 68.805H65.7143Z" fill="${dark}"/>` +
  `<path d="M75.4286 68.5713C75.4286 66.2857 76 61.7142 76 61.7142H65.7143V70.8571H73.7143C73.7143 70.8571 75.4286 70.8569 75.4286 68.5713Z" fill="${dark}"/>` +
  '</svg>';

// Картинка — data:-адрес (img-src политики разрешает data:, csp.ts): у сборки нет своего хранилища картинок, а адрес
// без пробелов не ломает списки фото через пробел (data-photos у карточек секций).
const SWEATER_IMAGES = SWEATERS.map((tones) => `data:image/svg+xml,${encodeURIComponent(sweaterSvg(tones))}`);

// Карточек в демо-коллекции — как у старых тем.
export const DEMO_PRODUCTS_COUNT = 4;

const DEMO_PRICE = 250_000;

export const DEMO_PRODUCT_PATH_PREFIX = '/product/merfy-demo-';
const DEMO_PRODUCT_SLUG_PREFIX = 'merfy-demo-';
// Четыре демо-товара (свитеры по кругу): у каждого своя страница /product/merfy-demo-<1..4>.
const demoSlot = (position: number): number =>
  ((position % DEMO_PRODUCTS_COUNT) + DEMO_PRODUCTS_COUNT) % DEMO_PRODUCTS_COUNT;
const demoProductSlug = (position: number): string => `${DEMO_PRODUCT_SLUG_PREFIX}${demoSlot(position) + 1}`;

/** Адрес страницы демо-товара: /product/merfy-demo-<1..4>; true — это не товар мерчанта. */
export const isDemoProductPath = (path: string): boolean => /^\/product\/merfy-demo-[1-9]\d*$/.test(path);

const productOf = (position: number, images: string[]): ProductRecord => {
  const slug = demoProductSlug(position);
  return {
    id: slug,
    title: 'Товар',
    slug,
    url: recordPath.product(slug),
    description: '',
    price: money(DEMO_PRICE),
    compareAtPrice: null,
    images,
    available: true,
    preorder: false,
    options: [],
    variants: [],
    collections: [],
    updatedAt: '',
  };
};

export function demoProduct(position: number): ProductRecord {
  const image = SWEATER_IMAGES[demoSlot(position)] ?? '';
  return productOf(position, [image]);
}

// Автоматический демо-режим пустого магазина (товаров мерчанта ещё нет): товар без фото.
// Шаблон секции сам рисует заглушку на токенах темы (`bg-muted`, `text-muted-foreground`),
// поэтому она подстраивается под цветовую схему дизайна; свитеры остаются у метки merfy:demo.
export function placeholderProduct(position: number): ProductRecord {
  return productOf(position, []);
}

const collectionOf = (products: readonly ProductRecord[], title: string): CollectionRecord => {
  const cards = products.map((product) => cardOfRecord(product));
  return {
    id: '',
    title,
    slug: '',
    url: '/catalog',
    description: '',
    images: [],
    productsCount: cards.length,
    products: cards,
  };
};

export function demoCollection(): CollectionRecord {
  const products = Array.from({ length: DEMO_PRODUCTS_COUNT }, (_, position) => demoProduct(position));
  return collectionOf(products, '');
}

export function placeholderCollection(): CollectionRecord {
  const products = Array.from({ length: DEMO_PRODUCTS_COUNT }, (_, position) => placeholderProduct(position));
  return collectionOf(products, 'Коллекция');
}

// Страница демо-товара (запись шаблона product): в пустом магазине — заглушка без фото, в магазине с меткой merfy:demo —
// свитер по номеру. Запись не входит в индекс записей магазина: только маршрут /product/merfy-demo-<1..4>.
export function demoProductEntry(position: number, placeholder: boolean): RecordEntryOf<'product'> {
  const record = placeholder ? placeholderProduct(position) : demoProduct(position);
  return {
    type: 'product',
    id: record.id,
    path: record.url,
    aliases: [],
    entity: { type: 'product', id: record.id },
    record,
    seo: { title: record.title, description: record.description, image: record.images[0] ?? null },
    deps: [],
    updatedAt: record.updatedAt,
  };
}

export const demoProductEntries = (placeholder: boolean): RecordEntryOf<'product'>[] =>
  Array.from({ length: DEMO_PRODUCTS_COUNT }, (_, position) => demoProductEntry(position, placeholder));

const DEMO_OF: Readonly<Record<string, (position: number) => object>> = {
  product: demoProduct,
  collection: () => demoCollection(),
};

// Демо-запись поля по метке или null: не метка, или вид поля без демо (блог, политика).
export function demoRecordOf(kind: string, value: unknown): object | null {
  const make = DEMO_OF[kind];
  const marked = typeof value === 'string' ? DEMO_RECORD_VALUE.exec(value) : null;
  if (make === undefined || marked === null) return null;
  return make(Number(marked[1] ?? 0));
}
