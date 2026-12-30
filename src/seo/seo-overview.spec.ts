import { buildSeoOverview, type SeoOverviewSite } from "./seo-overview";
import type { BuilderSeoState } from "../storefront-preview/storefront-builder.client";

const SITE: SeoOverviewSite = {
  id: "site-1",
  name: "Shag Shoes",
  status: "published",
  publicUrl: "https://shag.merfy.ru",
  branding: {
    seo: {
      title: " Кеды и кроссовки ",
      description: "Обувь для города",
      keywords: "кеды, кроссовки",
    },
  },
  settings: {
    seo: {
      indexable: true,
      robots: {
        rules: [{ path: "/products/opt-", note: "служебные варианты" }],
      },
      verification: { yandex: "abc123", google: "" },
    },
  },
};

const BUILDER: BuilderSeoState = {
  live: 42,
  paused: false,
  pending: null,
  indexable: true,
  indexableSource: "site",
  robots: "User-agent: *\nAllow: /\n\nSitemap: https://shag.merfy.ru/sitemap.xml\n",
  sitemap: {
    url: "https://shag.merfy.ru/sitemap.xml",
    groups: { pages: 4, products: 12, collections: 3, blog: 2 },
    updatedAt: "2026-12-30T10:00:00.000Z",
  },
  structuredData: { productPages: 12 },
};

describe("buildSeoOverview", () => {
  it("собирает адрес, индексацию, SEO главной, robots, карту и разметку", () => {
    const overview = buildSeoOverview(SITE, BUILDER);

    expect(overview.address).toEqual({
      url: "https://shag.merfy.ru",
      host: "shag.merfy.ru",
      temporary: true,
    });
    expect(overview.indexing).toEqual({
      indexable: true,
      source: "site",
      liveBuild: 42,
      paused: false,
      pendingBuild: null,
    });
    expect(overview.mainSeo).toEqual({
      title: "Кеды и кроссовки",
      description: "Обувь для города",
      keywords: "кеды, кроссовки",
    });
    expect(overview.robots).toEqual({
      file: BUILDER.robots,
      rules: [{ path: "/products/opt-", note: "служебные варианты" }],
    });
    expect(overview.sitemap).toEqual({
      url: "https://shag.merfy.ru/sitemap.xml",
      groups: [
        { key: "pages", count: 4 },
        { key: "products", count: 12 },
        { key: "collections", count: 3 },
        { key: "blog", count: 2 },
      ],
      updatedAt: "2026-12-30T10:00:00.000Z",
    });
    expect(overview.structuredData).toEqual({ productPages: 12 });
    expect(overview.verification).toEqual({ yandex: true, google: false });
  });

  it("без живой сборки отдаёт настройки магазина и пустые карту/разметку", () => {
    const overview = buildSeoOverview(SITE, null);

    expect(overview.indexing).toEqual({
      indexable: true,
      source: "site",
      liveBuild: null,
      paused: false,
      pendingBuild: null,
    });
    expect(overview.robots.file).toBeNull();
    expect(overview.sitemap).toEqual({
      url: null,
      groups: null,
      updatedAt: null,
    });
    expect(overview.structuredData).toEqual({ productPages: null });
  });

  it("не считает временным свой домен и терпит пустые настройки", () => {
    const overview = buildSeoOverview(
      {
        id: "site-2",
        name: "Shop",
        status: "draft",
        publicUrl: "https://shop.example.com",
        branding: null,
        settings: null,
      },
      null,
    );

    expect(overview.address).toEqual({
      url: "https://shop.example.com",
      host: "shop.example.com",
      temporary: false,
    });
    expect(overview.indexing.indexable).toBeNull();
    expect(overview.mainSeo).toEqual({ title: "", description: "", keywords: "" });
    expect(overview.robots.rules).toEqual([]);
    expect(overview.verification).toEqual({ yandex: false, google: false });
  });
});
