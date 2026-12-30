import { describe, expect, it, vi } from 'vitest';
import type { StorefrontManifest } from '@merfy/storefront-build';
import { SEO_ROUTE, seoState, type SeoStateDeps } from '../src/seo-state';

const SHOP = '3a9626f7-390d-4a66-bca5-a3b806ca6c1b';

const manifest = {
  pages: [
    {
      path: '/',
      entity: { type: 'site', id: 'home' },
      dataUpdatedAt: '2026-12-30T09:00:00.000Z',
    },
    {
      path: '/product/kedy',
      entity: { type: 'product', id: 'p-1' },
      dataUpdatedAt: '2026-12-30T10:00:00.000Z',
    },
    {
      path: '/product/krossovki',
      entity: { type: 'product', id: 'p-2' },
      dataUpdatedAt: '2026-12-29T10:00:00.000Z',
    },
    {
      path: '/collections/obuv',
      entity: { type: 'collection', id: 'c-1' },
      dataUpdatedAt: '2026-12-28T10:00:00.000Z',
    },
    {
      path: '/cart',
      entity: { type: 'site', id: 'cart' },
      dataUpdatedAt: '2026-12-28T10:00:00.000Z',
    },
  ],
} as unknown as StorefrontManifest;

function depsOf(patch: Partial<SeoStateDeps> = {}) {
  const pointer = vi.fn(() => Promise.resolve({ build: 7, paused: false, pending: null }));
  const log = vi.fn();
  const deps: SeoStateDeps = {
    shop: (id) => Promise.resolve({ id, publicUrl: 'https://nova-shop.dev.merfy.ru' }),
    indexableSetting: () => Promise.resolve(null),
    pointer,
    manifest: () => Promise.resolve(manifest),
    defaultIndexable: true,
    log,
    ...patch,
  };
  return { deps, pointer, log };
}

const jsonOf = (body: string): Record<string, unknown> => JSON.parse(body);

describe('seoState', () => {
  it('маршрут /seo', () => {
    expect(SEO_ROUTE).toBe('/seo');
  });

  it('отдаёт robots, группы карты и число страниц товаров живой сборки', async () => {
    const { deps } = depsOf({ indexableSetting: () => Promise.resolve(true) });

    const answer = await seoState(deps, SHOP);

    expect(answer.status).toBe(200);
    expect(answer.headers?.['Cache-Control']).toBe('no-store');
    expect(jsonOf(answer.body)).toEqual({
      live: 7,
      paused: false,
      pending: null,
      indexable: true,
      indexableSource: 'site',
      robots: 'User-agent: *\nAllow: /\n\nSitemap: https://nova-shop.dev.merfy.ru/sitemap.xml\n',
      sitemap: {
        url: 'https://nova-shop.dev.merfy.ru/sitemap.xml',
        groups: { pages: 1, products: 2, collections: 1, blog: 0 },
        updatedAt: '2026-12-30T10:00:00.000Z',
      },
      structuredData: { productPages: 2 },
    });
    expect(deps.pointer).toHaveBeenCalledWith('nova-shop');
  });

  it('закрытый от поиска магазин: robots закрыт, карты нет, разметка остаётся', async () => {
    const { deps } = depsOf({ indexableSetting: () => Promise.resolve(false) });

    const answer = await seoState(deps, SHOP);
    const body = jsonOf(answer.body);

    expect(body.robots).toBe('User-agent: *\nDisallow: /\n');
    expect(body.sitemap).toBeNull();
    expect(body.indexable).toBe(false);
    expect(body.indexableSource).toBe('site');
    expect(body.structuredData).toEqual({ productPages: 2 });
  });

  it('без указателя (магазин ещё не собран) отдаёт live: null и robots по настройке', async () => {
    const { deps } = depsOf({ pointer: () => Promise.resolve(null) });

    const answer = await seoState(deps, SHOP);
    const body = jsonOf(answer.body);

    expect(body).toMatchObject({
      live: null,
      paused: false,
      pending: null,
      indexable: true,
      indexableSource: 'env',
      sitemap: null,
      structuredData: null,
    });
    expect(body.robots).toContain('Allow: /');
  });

  it('id не uuid — 400; магазин без адреса — 404', async () => {
    const { deps, pointer } = depsOf();

    expect((await seoState(deps, 'abc')).status).toBe(400);
    expect(pointer).not.toHaveBeenCalled();

    const missing = depsOf({ shop: (id) => Promise.resolve({ id, publicUrl: null }) });
    expect((await seoState(missing.deps, SHOP)).status).toBe(404);
  });

  it('живой сборки нет в хранилище — 500 и строка журнала', async () => {
    const { deps, log } = depsOf({ manifest: () => Promise.resolve(null) });

    const answer = await seoState(deps, SHOP);

    expect(answer.status).toBe(500);
    expect(log).toHaveBeenCalledWith('seo-manifest-missing', { shopId: SHOP, build: 7 });
  });

  it('хранилище упало — 500 и строка журнала', async () => {
    const { deps, log } = depsOf({ pointer: () => Promise.reject(new Error('boom')) });

    const answer = await seoState(deps, SHOP);

    expect(answer.status).toBe(500);
    expect(log).toHaveBeenCalledWith('seo-state-failed', { shopId: SHOP, error: 'boom' });
  });
});
