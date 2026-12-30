/**
 * Клиент сборщика витрин для превью конструктора (design.md блока 8
 * «Каркаса витрины», «Превью»). Превью магазина новой темы рисует сборщик —
 * тем же рисовальщиком темы, что и магазин (в образе sites рисовальщика нет,
 * он только в образе сборщика, блок 6). sites отдаёт его ответы как есть по
 * нынешним адресам превью и puck-config.
 *
 * Адрес — STOREFRONT_BUILDER_URL (внутренний адрес приложения сборщика в
 * Coolify, порт 8080). Не задан — превью новой темы отвечает 503 и говорит,
 * какой переменной нет; нынешние темы это не задевает.
 */
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export const BUILDER_URL_VARIABLE = "STOREFRONT_BUILDER_URL";
const TIMEOUT_MS = 10_000;

export interface BuilderAnswer {
  status: number;
  contentType: string;
  body: string;
}

const NO_BUILDER: BuilderAnswer = {
  status: 503,
  contentType: "text/plain; charset=utf-8",
  body: `превью новой темы не настроено: нет ${BUILDER_URL_VARIABLE}`,
};

const UNREACHABLE: BuilderAnswer = {
  status: 502,
  contentType: "text/plain; charset=utf-8",
  body: "сборщик витрин не ответил",
};

/** Указатель магазина в хранилище витрин (сборщик: GET /pointer). */
export interface ShopPointer {
  /** Номер выложенной сборки. */
  build: number;
  /** Выкладка магазина на паузе. */
  paused: boolean;
  /** Номер сборки, которая ждёт снятия паузы. */
  pending: number | null;
}

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function shopPointerOf(value: unknown): ShopPointer | null {
  if (typeof value !== "object" || value === null) return null;
  const { build, paused, pending } = value as Record<string, unknown>;
  if (!isNumber(build) || typeof paused !== "boolean") return null;
  if (pending !== null && !isNumber(pending)) return null;
  return { build, paused, pending };
}

/** Сводка SEO живой сборки магазина (сборщик: GET /seo). */
export interface BuilderSeoState {
  live: number | null;
  paused: boolean;
  pending: number | null;
  indexable: boolean;
  indexableSource: "site" | "env";
  robots: string;
  sitemap: {
    url: string;
    groups: Readonly<Record<"pages" | "products" | "collections" | "blog", number>>;
    updatedAt: string | null;
  } | null;
  structuredData: { productPages: number } | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNumberOrNull = (value: unknown): value is number | null =>
  value === null || isNumber(value);

type SitemapKey = 'pages' | 'products' | 'collections' | 'blog';
const SITEMAP_KEYS: readonly SitemapKey[] = ['pages', 'products', 'collections', 'blog'];

type SitemapResult =
  | { readonly ok: true; readonly value: BuilderSeoState['sitemap'] }
  | { readonly ok: false };

function builderSitemapOf(value: unknown): SitemapResult {
  if (value === null) return { ok: true, value: null };
  if (!isRecord(value)) return { ok: false };
  const { url, groups, updatedAt } = value;
  if (typeof url !== 'string' || !isRecord(groups)) return { ok: false };
  if (updatedAt !== null && typeof updatedAt !== 'string') return { ok: false };
  const counts: Partial<Record<SitemapKey, number>> = {};
  for (const key of SITEMAP_KEYS) {
    const count = groups[key];
    if (!isNumber(count)) return { ok: false };
    counts[key] = count;
  }
  return {
    ok: true,
    value: {
      url,
      groups: counts as Record<SitemapKey, number>,
      updatedAt,
    },
  };
}

function builderSeoStateOf(value: unknown): BuilderSeoState | null {
  if (!isRecord(value)) return null;
  const {
    live,
    paused,
    pending,
    indexable,
    indexableSource,
    robots,
    sitemap,
    structuredData,
  } = value;
  if (!isNumberOrNull(live) || typeof paused !== 'boolean') return null;
  if (!isNumberOrNull(pending)) return null;
  if (typeof indexable !== 'boolean') return null;
  if (indexableSource !== 'site' && indexableSource !== 'env') return null;
  if (typeof robots !== 'string') return null;
  const parsedSitemap = builderSitemapOf(sitemap);
  if (!parsedSitemap.ok) return null;
  if (structuredData !== null) {
    if (!isRecord(structuredData)) return null;
    const pages = structuredData.productPages;
    if (!isNumber(pages)) return null;
    return {
      live,
      paused,
      pending,
      indexable,
      indexableSource,
      robots,
      sitemap: parsedSitemap.value,
      structuredData: { productPages: pages },
    };
  }
  return {
    live,
    paused,
    pending,
    indexable,
    indexableSource,
    robots,
    sitemap: parsedSitemap.value,
    structuredData: null,
  };
}

@Injectable()
export class StorefrontBuilderClient {
  private readonly baseUrl: string;

  constructor(config: ConfigService) {
    this.baseUrl = (config.get<string>(BUILDER_URL_VARIABLE) ?? "").replace(
      /\/+$/,
      "",
    );
  }

  /**
   * Указатель магазина: что сейчас выложено и стоит ли выкладка на паузе.
   * Сборщика нет в настройках, он недоступен, молчит дольше таймаута, у магазина
   * нет указателя или ответ не по формату — null (текущее состояние неизвестно).
   */
  async pointerOf(siteId: string): Promise<ShopPointer | null> {
    const answer = await this.call("/pointer", { shop: siteId });
    if (answer.status !== 200) return null;
    try {
      const value: unknown = JSON.parse(answer.body);
      return shopPointerOf(value);
    } catch {
      return null;
    }
  }

  /**
   * Обзор SEO магазина из живой сборки: robots.txt, карта и разметка товаров.
   * Сборщика нет, он недоступен или ответ не по форме — null.
   */
  async seoOf(siteId: string): Promise<BuilderSeoState | null> {
    const answer = await this.call("/seo", { shop: siteId });
    if (answer.status !== 200) return null;
    try {
      return builderSeoStateOf(JSON.parse(answer.body));
    } catch {
      return null;
    }
  }

  /** GET или POST к сборщику; сборщик молчит дольше 10 с или недоступен — 502. */
  async call(
    path: string,
    query: Record<string, string>,
    body?: string,
    timeoutMs = TIMEOUT_MS,
  ): Promise<BuilderAnswer> {
    if (this.baseUrl === "") return NO_BUILDER;
    const url = `${this.baseUrl}${path}?${new URLSearchParams(query).toString()}`;
    const init: RequestInit = {
      method: body === undefined ? "GET" : "POST",
      body,
      headers:
        body === undefined ? undefined : { "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    };
    try {
      const response = await fetch(url, init);
      const contentType =
        response.headers.get("content-type") ?? "text/plain; charset=utf-8";
      return {
        status: response.status,
        contentType,
        body: await response.text(),
      };
    } catch {
      return UNREACHABLE;
    }
  }
}
