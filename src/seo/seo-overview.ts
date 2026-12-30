import type { BuilderSeoState } from "../storefront-preview/storefront-builder.client";

// Обзор SEO магазина для кабинета и Визи (GET /api/sites/:id/seo).
//
// Источники: строка магазина (адрес, статус, SEO главной, настройки) и живая
// сборка витрины (robots.txt, карта сайта, разметка товаров). Ничего не меняет.

export interface SeoOverviewSite {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly publicUrl?: string | null;
  readonly branding?: unknown;
  readonly settings?: unknown;
}

export interface SeoOverview {
  readonly siteId: string;
  readonly name: string;
  readonly status: string;
  readonly address: {
    readonly url: string | null;
    readonly host: string | null;
    readonly temporary: boolean;
  };
  readonly indexing: {
    readonly indexable: boolean | null;
    readonly source: "site" | "env" | null;
    readonly liveBuild: number | null;
    readonly paused: boolean;
    readonly pendingBuild: number | null;
  };
  readonly mainSeo: {
    readonly title: string;
    readonly description: string;
    readonly keywords: string;
  };
  readonly robots: {
    readonly file: string | null;
    readonly rules: ReadonlyArray<{ readonly path: string; readonly note: string }>;
  };
  readonly sitemap: {
    readonly url: string | null;
    readonly groups: ReadonlyArray<{
      readonly key: "pages" | "products" | "collections" | "blog";
      readonly count: number;
    }> | null;
    readonly updatedAt: string | null;
  };
  readonly structuredData: {
    readonly productPages: number | null;
  };
  readonly verification: {
    readonly yandex: boolean;
    readonly google: boolean;
  };
}

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const textOf = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const booleanOf = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null;

const addressOf = (
  publicUrl: string | null | undefined,
): SeoOverview["address"] => {
  const raw = textOf(publicUrl);
  if (raw === "") return { url: null, host: null, temporary: false };
  try {
    const parsed = new URL(raw.includes("://") ? raw : `https://${raw}`);
    const host = parsed.hostname.toLowerCase();
    return {
      url: `https://${host}`,
      host,
      temporary: host.endsWith(".merfy.ru"),
    };
  } catch {
    return { url: null, host: null, temporary: false };
  }
};

const rulesOf = (seo: Record<string, unknown>): SeoOverview["robots"]["rules"] => {
  const robots = recordOf(seo.robots);
  const rules = Array.isArray(robots.rules) ? robots.rules : [];
  return rules.flatMap((item) => {
    const rule = recordOf(item);
    const path = textOf(rule.path);
    return path === "" ? [] : [{ path, note: textOf(rule.note) }];
  });
};

export const buildSeoOverview = (
  site: SeoOverviewSite,
  builder: BuilderSeoState | null,
): SeoOverview => {
  const branding = recordOf(site.branding);
  const mainSeo = recordOf(branding.seo);
  const settings = recordOf(site.settings);
  const seo = recordOf(settings.seo);
  const verification = recordOf(seo.verification);
  const siteIndexable = booleanOf(seo.indexable);
  const indexable = builder?.indexable ?? siteIndexable;
  const source: SeoOverview["indexing"]["source"] =
    builder?.indexableSource ?? (siteIndexable === null ? null : "site");
  const sitemap = builder?.sitemap ?? null;
  const groups = sitemap === null
    ? null
    : (["pages", "products", "collections", "blog"] as const).map((key) => ({
        key,
        count: sitemap.groups[key],
      }));
  return {
    siteId: site.id,
    name: site.name,
    status: site.status,
    address: addressOf(site.publicUrl),
    indexing: {
      indexable,
      source,
      liveBuild: builder?.live ?? null,
      paused: builder?.paused ?? false,
      pendingBuild: builder?.pending ?? null,
    },
    mainSeo: {
      title: textOf(mainSeo.title),
      description: textOf(mainSeo.description),
      keywords: textOf(mainSeo.keywords),
    },
    robots: {
      file: builder?.robots ?? null,
      rules: rulesOf(seo),
    },
    sitemap: {
      url: sitemap?.url ?? null,
      groups,
      updatedAt: sitemap?.updatedAt ?? null,
    },
    structuredData: {
      productPages: builder?.structuredData?.productPages ?? null,
    },
    verification: {
      yandex: textOf(verification.yandex) !== "",
      google: textOf(verification.google) !== "",
    },
  };
};
