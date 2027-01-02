import { checkManifest, isDemoProductPath, type StorefrontManifest } from '@merfy/storefront-build';
import {
  manifestKey,
  readObject,
  readPointer,
  robotsText,
  sitemapSummary,
  type ObjectStore,
  type Pointer,
} from '@merfy/storefront-storage';
import { z } from 'zod';
import type { DrawAnswer } from './draw';
import { StorefrontBuilderError, errorText } from './errors';
import type { Log } from './log';
import type { Queryable } from './shop-state';
import { readShop, shopAddress, type Shop } from './snapshot';
import { jsonAnswer } from './stand-preview';

// Обзор SEO магазина новой темы для sites (`GET /seo?shop=<uuid>`): robots.txt,
// сводка карты сайта и число страниц с разметкой товара из живой сборки.
// Только чтение, данные — заново на каждый запрос; раскладку путей и формат
// манифеста знают пакеты хранилища и сборки, не sites.

export const SEO_ROUTE = '/seo';

export interface SeoStateDeps {
  shop: (shopId: string) => Promise<Pick<Shop, 'id' | 'publicUrl'> | null>;
  indexableSetting: (shopId: string) => Promise<boolean | null>;
  pointer: (label: string) => Promise<Pick<Pointer, 'build' | 'paused' | 'pending'> | null>;
  manifest: (shopId: string, build: number) => Promise<StorefrontManifest | null>;
  defaultIndexable: boolean;
  log: Log;
}

export interface SeoState {
  live: number | null;
  paused: boolean;
  pending: number | null;
  indexable: boolean;
  indexableSource: 'site' | 'env';
  robots: string;
  sitemap: {
    url: string;
    groups: Readonly<Record<'pages' | 'products' | 'collections' | 'blog', number>>;
    updatedAt: string | null;
  } | null;
  structuredData: { productPages: number } | null;
}

const TEXT = {
  shop: 'не магазин',
  missing: 'магазин не найден',
  failed: 'обзор SEO не прочитан',
} as const;

const INDEXABLE_SQL = `SELECT settings->'seo'->>'indexable' AS indexable FROM site WHERE id = $1`;

const indexableOf = (value: unknown): boolean | null => {
  if (typeof value === 'object' && value !== null && 'indexable' in value) {
    const raw = (value as { indexable?: unknown }).indexable;
    if (raw === true || raw === 'true') return true;
    if (raw === false || raw === 'false') return false;
  }
  return null;
};

export const seoStateDeps = (db: Queryable, store: ObjectStore, log: Log, defaultIndexable: boolean): SeoStateDeps => ({
  shop: (shopId) => readShop(db, shopId),
  indexableSetting: async (shopId) => {
    const result = await db.query(INDEXABLE_SQL, [shopId]);
    return indexableOf(result.rows[0]);
  },
  pointer: (label) => readPointer(store, label),
  manifest: async (shopId, build) => {
    const value = await readObject(store, manifestKey(shopId, build), checkManifest);
    return value === null ? null : value.value;
  },
  defaultIndexable,
  log,
});

const productPagesOf = (manifest: StorefrontManifest): number =>
  manifest.pages.filter((page) => page.entity.type === 'product' && !isDemoProductPath(page.path)).length;

async function stateOf(deps: SeoStateDeps, shopId: string): Promise<DrawAnswer> {
  const shop = await deps.shop(shopId);
  if (shop === null) return jsonAnswer(404, { problems: [TEXT.missing] });
  const address = shopAddress(shop);
  const setting = await deps.indexableSetting(shopId);
  const indexable = setting ?? deps.defaultIndexable;
  const indexableSource: 'site' | 'env' = setting === null ? 'env' : 'site';
  const robots = robotsText(address.url, indexable);
  const pointer = await deps.pointer(address.label);
  if (pointer === null) {
    const state: SeoState = {
      live: null,
      paused: false,
      pending: null,
      indexable,
      indexableSource,
      robots,
      sitemap: null,
      structuredData: null,
    };
    return jsonAnswer(200, state);
  }
  const manifest = await deps.manifest(shopId, pointer.build);
  if (manifest === null) {
    deps.log('seo-manifest-missing', { shopId, build: pointer.build });
    return jsonAnswer(500, { problems: [TEXT.failed] });
  }
  const summary = sitemapSummary(manifest, address.url);
  const sitemap = indexable
    ? {
        url: new URL('/sitemap.xml', address.url).href,
        groups: summary.counts,
        updatedAt: summary.updatedAt,
      }
    : null;
  const state: SeoState = {
    live: pointer.build,
    paused: pointer.paused,
    pending: pointer.pending,
    indexable,
    indexableSource,
    robots,
    sitemap,
    structuredData: { productPages: productPagesOf(manifest) },
  };
  return jsonAnswer(200, state);
}

// GET /seo?shop=<uuid>: robots.txt, сводка карты и разметка живой сборки.
// Сбой хранилища или базы — 500 и строка журнала.
export async function seoState(deps: SeoStateDeps, rawShop: string | null): Promise<DrawAnswer> {
  const shop = z.uuid().safeParse(rawShop);
  if (!shop.success) return jsonAnswer(400, { problems: [TEXT.shop] });
  try {
    return await stateOf(deps, shop.data);
  } catch (error) {
    if (error instanceof StorefrontBuilderError && error.code === 'shop-invalid')
      return jsonAnswer(404, { problems: [TEXT.missing] });
    deps.log('seo-state-failed', { shopId: shop.data, error: errorText(error) });
    return jsonAnswer(500, { problems: [TEXT.failed] });
  }
}
