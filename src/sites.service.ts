/**
 * SitesDomainService — ядро доменной логики сервиса «Сайты».
 *
 * Задачи:
 * - CRUD сайтов в границах тенанта (organization)
 * - Работа с доменами: привязка и верификация (DNS TXT‑челендж)
 * - Публикация: запуск сборки (build) и деплоя (deploy)
 * - Заморозка/разморозка сайтов на основании статуса биллинга
 * - Публикация доменных событий (best‑effort), чтобы другие сервисы могли реагировать
 *
 * Примечания по идиоматике и отказоустойчивости:
 * - Все операции проверяют границы тенанта: siteId всегда валидируется по tenantId.
 * - Идемпотентность: операции создают/обновляют записи атомарно, повторные вызовы безопасны.
 * - События публикуются в fire‑and‑forget режиме — сбои в брокере не блокируют основной сценарий.
 */
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { firstValueFrom, timeout, catchError, of } from "rxjs";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as fsp from "fs/promises";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { and, eq, ilike, isNull, or, sql } from "drizzle-orm";
import {
  COOLIFY_RMQ_SERVICE,
  COOLIFY_RPC_TIMEOUT_MS,
  PG_CONNECTION,
  CENTRAL_PROXY_APP_SENTINEL,
} from "./constants";
import { buildSiteHost } from "./common/site-domain";
import * as schema from "./db/schema";
import { SiteGeneratorService } from "./generator/generator.service";
import { SitesEventsService } from "./events/events.service";
import { DeploymentsService } from "./deployments/deployments.service";
import { S3StorageService } from "./storage/s3.service";
import { DomainClient } from "./domain";
import { BillingClient, isStorefrontSuspended } from "./billing/billing.client";
import { BuildQueuePublisher } from "./rabbitmq/build-queue.service";
import { ActivityLogPublisher } from "./activity-log/activity-log.publisher";
import { insertDefaultBlog } from "./publications/blogs.service";
import { StorefrontHandoff } from "./storefront-handoff/storefront-handoff.service";
import {
  finishedBuildStatus,
  parseStorefrontBuildNumber,
  pendingBuildStatus,
  settlePausedStatus,
  type StorefrontBuildStatus,
} from "./storefront-handoff/storefront-build-status";
import { StorefrontBuilderClient } from "./storefront-preview/storefront-builder.client";
import { buildSeoOverview, type SeoOverview } from "./seo/seo-overview";
import { StoreContentService, resolveStoreContent } from "./content/store-content.service";
import { rewriteCurrent } from "./content/rewrite-current";
import { toStoreContentSite } from "./content/store-content.port";
import { constructorStaleBase } from "./content/constructor-stale-base";
import type { Writer } from "./content/writer";
import type {
  HistoryCursor,
  StaleBasePolicy,
  StoreContentSite,
  UndoScope,
  WriteActor,
  WriteSource,
} from "./content/store-content.port";

function slugify(input: string) {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

/**
 * JSON.stringify с рекурсивной сортировкой ключей объектов. Нужно для
 * стабильного сравнения branding: Postgres нормализует порядок ключей jsonb,
 * поэтому наивный JSON.stringify давал бы «отличие» на no-op-сохранении и лишний
 * (безобидный, но напрасный) republish.
 */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const obj = val as Record<string, unknown>;
      return Object.keys(obj)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = obj[k];
          return acc;
        }, {});
    }
    return val;
  });
}

/** Подпись под подвалом из настроек магазина (themeBrandName); не вписана — пустая строка. */
function themeBrandNameOf(settings: { themeBrandName?: unknown } | null | undefined): string {
  const value = settings?.themeBrandName;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Темы, для которых переключение НА них применяет полный канон верстальщиков
 * (defaults/<theme>.json, либо PageResolver+theme.json fallback для rose):
 * дизайн/раскладка/палитра/хром + товарные секции заполняются с нуля.
 * Spec 109-flux-parity (подход B). Только известные темы с валидным каноном —
 * неизвестная тема (typo/кастом) НЕ пересеивается.
 */
export const THEMES_RESEED_ON_SWITCH = new Set<string>([
  // rose возвращён: defaults/rose.json теперь несёт собственные light-схемы
  // (scheme-1=белый, из rose theme.json) → reseed больше не получает
  // LEGACY_SEED_SCHEMES (scheme-1=чёрный) → нет «сайт чернеет».
  "rose",
  "vanilla",
  "bloom",
  "satin",
  "flux",
]);

/**
 * Чистое решение «пересеивать ли ревизию при апдейте темы» (без БД — тестируется
 * изолированно). Сохраняет legacy-правила (новый сайт / нет themeSettings /
 * resetContent) и добавляет правило 109: реальный свитч НА тему из allowlist.
 *
 * @deprecated Смена темы в PATCH `update()`. Замена — команда `SetTheme`
 * (`sites.cmd.set_theme`, src/store/theme-switch/). Шлюз переходит на неё
 * в куске 3.5, код удаляется в уборке 3.9 (план этапа 3).
 */
export function shouldReseedOnThemeSwitch(p: {
  hasCurrentRevision: boolean;
  hasThemeSettings: boolean;
  resetContent: boolean;
  prevThemeId: string | null;
  nextThemeId: string;
}): boolean {
  // Новый сайт без ревизии — посеять дефолты.
  if (!p.hasCurrentRevision) return true;
  // Ревизия без themeSettings (legacy-сид) — посеять, чтобы появились colorSchemes.
  if (!p.hasThemeSettings) return true;
  // Явный запрос сброса контента.
  if (p.resetContent) return true;
  // Spec 109: реальный свитч НА тему из allowlist → полный канон верстальщиков.
  // Тот же themeId (re-save) правки НЕ сбрасывает.
  if (
    THEMES_RESEED_ON_SWITCH.has(p.nextThemeId) &&
    p.prevThemeId !== p.nextThemeId
  ) {
    return true;
  }
  return false;
}

/**
 * Переносит страницы МЕРЧАНТА в свежепосеянную ревизию темы.
 *
 * Баг владельца (18.09, дословно): «При создании страницы в подпункте Страницы
 * во вкладке Онлайн-магазин, при смене темы магазина удаляются все созданные до
 * этого страницы». Причина: смена темы на любую из пяти (все они в
 * `THEMES_RESEED_ON_SWITCH`) пересеивает ревизию целиком — `buildInitialRevision`
 * отдаёт канон верстальщиков, и он становится текущей ревизией. Канон не знает
 * ничего о страницах, которые мерчант создал сам, поэтому они исчезали вместе со
 * своим содержимым. Потеря тихая: ни ошибки, ни предупреждения.
 *
 * Пересев темы обязан менять ДИЗАЙН, а не удалять КОНТЕНТ мерчанта. Поэтому
 * страницы, созданные пользователем (`source === 'user'` / `isCustom === true`),
 * переезжают в новую ревизию вместе со своим `pagesData`. Страницы темы
 * (главная, каталог, корзина, служебные) берутся из канона новой темы — ради
 * этого пересев и делается.
 *
 * Чистая функция без БД — тестируется изолированно, как соседний
 * `shouldReseedOnThemeSwitch`. Сторож: `theme-switch-keeps-user-pages.spec.ts`.
 *
 * @deprecated Смена темы в PATCH `update()`. Замена — команда `SetTheme`
 * (`sites.cmd.set_theme`, src/store/theme-switch/). Шлюз переходит на неё
 * в куске 3.5, код удаляется в уборке 3.9 (план этапа 3).
 */
export function carryOverUserPages(prevData: unknown, nextData: unknown): unknown {
  const prev = (prevData ?? {}) as Record<string, any>;
  const next = (nextData ?? {}) as Record<string, any>;
  const prevPages = Array.isArray(prev.pages) ? prev.pages : [];
  const nextPages = Array.isArray(next.pages) ? next.pages : [];
  if (!prevPages.length) return next;

  const isUserPage = (pg: any): boolean =>
    Boolean(pg) && (pg.source === "user" || pg.isCustom === true);

  // Страница темы с тем же id/slug уже есть в каноне — второй раз не добавляем,
  // иначе в списке страниц появились бы дубли.
  const taken = new Set<string>();
  for (const pg of nextPages) {
    if (pg?.id) taken.add(String(pg.id));
    if (pg?.slug) taken.add(String(pg.slug));
  }

  const carried = prevPages.filter(
    (pg: any) =>
      isUserPage(pg) &&
      !taken.has(String(pg?.id ?? "")) &&
      !taken.has(String(pg?.slug ?? "")),
  );
  if (!carried.length) return next;

  const prevPagesData = (prev.pagesData ?? {}) as Record<string, unknown>;
  const nextPagesData = { ...((next.pagesData ?? {}) as Record<string, unknown>) };
  for (const pg of carried) {
    const id = String(pg.id);
    if (prevPagesData[id] !== undefined) nextPagesData[id] = prevPagesData[id];
  }

  return { ...next, pages: [...nextPages, ...carried], pagesData: nextPagesData };
}

/**
 * Пункты меню магазина переживают смену темы — всегда, как страницы мерчанта.
 *
 * Баг 27 документа «баги шапки и меню» и баг 7 документа «баги бокового меню»:
 * «настроенные пункты меню пропадают после переключения темы; ожидаемо —
 * сохраняются, тот же флоу, что для страниц». Пересев ревизии при смене themeId
 * отдаёт канон новой темы, и шапка приходила со своим заводским списком.
 *
 * Первая версия (21.09) переносила меню, только если мерчант его ПРАВИЛ:
 * сравнивала список с сидом прежней темы. Эвристика подменяла меню, совпавшее с
 * заводским, — у flux заводское меню своё («Полноразмерные наушники», «TWS…»),
 * у остальных четырёх общее, и при переходах через flux пункты менялись сами.
 * Решение владельца 23.09: меню — данные магазина, как страницы, и переезжает
 * всегда. Заводское меню новой темы достаётся только новому магазину.
 *
 * Меню у всех страниц одно (его сводит `unifyHeaderWithHome` от главной),
 * поэтому список берём с главной и раскладываем во ВСЕ шапки пересеянной
 * ревизии. Пустой список не переносим: пустое меню порты тем рисуют своим
 * демо-меню, переносить нечего.
 *
 * @deprecated Смена темы в PATCH `update()`. Замена — команда `SetTheme`
 * (`sites.cmd.set_theme`, src/store/theme-switch/). Шлюз переходит на неё
 * в куске 3.5, код удаляется в уборке 3.9 (план этапа 3).
 */
export function carryOverMenuLinks(
  prevData: unknown,
  nextData: unknown,
): unknown {
  const navOf = (data: unknown): unknown[] | null => {
    const pages = ((data ?? {}) as Record<string, any>).pagesData;
    if (!pages || typeof pages !== "object") return null;
    const headerNav = (page: any): unknown[] | null => {
      const content = Array.isArray(page?.content) ? page.content : [];
      const header = content.find((block: any) => block?.type === "Header");
      const links = header?.props?.navigationLinks;
      return Array.isArray(links) ? links : null;
    };
    // Источник правды — главная (так сводит unifyHeaderWithHome); остальные
    // страницы — только если на главной шапки нет.
    const fromHome = headerNav((pages as Record<string, any>).home);
    if (fromHome) return fromHome;
    for (const page of Object.values(pages as Record<string, any>)) {
      const links = headerNav(page);
      if (links) return links;
    }
    return null;
  };

  const merchantNav = navOf(prevData);
  if (!merchantNav || merchantNav.length === 0) return nextData;

  const next = (nextData ?? {}) as Record<string, any>;
  const pages = next.pagesData;
  if (!pages || typeof pages !== "object") return nextData;

  let changed = false;
  const nextPages: Record<string, unknown> = {};
  for (const [pageId, page] of Object.entries(pages as Record<string, any>)) {
    const content = Array.isArray(page?.content) ? page.content : null;
    if (!content) {
      nextPages[pageId] = page;
      continue;
    }
    let pageChanged = false;
    const nextContent = content.map((block: any) => {
      if (block?.type !== "Header" || !block?.props) return block;
      pageChanged = true;
      return { ...block, props: { ...block.props, navigationLinks: merchantNav } };
    });
    nextPages[pageId] = pageChanged ? { ...page, content: nextContent } : page;
    changed = changed || pageChanged;
  }
  return changed ? { ...next, pagesData: nextPages } : nextData;
}

/**
 * Тема магазина в выборках для кабинета: выбранная тема из магазина (`catalog_theme_id`), иначе `theme_id`. Так
 * магазин на основе nova показывает карточку Taimen, а не Nova (drizzle/0042).
 */
const chosenThemeJoin = () =>
  sql`${schema.theme.id} = coalesce(${schema.site.catalogThemeId}, ${schema.site.themeId})`;

/** Что нужно, чтобы поставить маршрут хостинга магазина. */
interface HostingTarget {
  siteId: string;
  slug: string | null | undefined;
  projectUuid: string | null | undefined;
}

@Injectable()
export class SitesDomainService {
  private readonly logger = new Logger(SitesDomainService.name);
  private static readonly MAX_THEME_BYTES = 512 * 1024; // 512KB
  /** Окно коалесценции republish при сохранении branding (см. scheduleBrandingRepublish). */
  private static readonly BRANDING_REPUBLISH_DEBOUNCE_MS = 8_000;
  /** Активные debounce-таймеры republish по siteId (branding-save). */
  private readonly brandingRepublishTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  /** siteId с идущей publish() — не даём перекрывающимся сборкам гоняться за S3-префиксом. */
  private readonly brandingRepublishInFlight = new Set<string>();
  /** siteId, которым нужна ещё одна пересборка после текущей (правки прилетели во время сборки). */
  private readonly brandingRepublishPending = new Set<string>();

  constructor(
    @Inject(PG_CONNECTION)
    private readonly db: NodePgDatabase<typeof schema>,
    @Inject(COOLIFY_RMQ_SERVICE)
    private readonly coolifyClient: ClientProxy,
    private readonly generator: SiteGeneratorService,
    private readonly events: SitesEventsService,
    private readonly deployments: DeploymentsService,
    private readonly storage: S3StorageService,
    private readonly domainClient: DomainClient,
    private readonly billingClient: BillingClient,
    private readonly buildQueue: BuildQueuePublisher,
    // PR5: best-effort fan-out to the activity-log journal. Mirrors
    // sites.site.published into the owner-facing log. Never throws.
    // Optional so the existing sites.service.spec / freeze-unfreeze /
    // store-api-integration test harnesses that hand-construct
    // SitesDomainService do not need to be rewritten.
    @Optional()
    private readonly activityLogPublisher?: ActivityLogPublisher,
    // Волна 1 порта контента (src/content/): одна дверь load/save для
    // ревизии. Optional — как activityLogPublisher выше — чтобы существующие
    // тесты, которые собирают SitesDomainService напрямую (site-create-theme.
    // characterization, golden, revision-create-cas, sites.service.spec и
    // др.), не нужно было переписывать; без DI-инъекции геттер storeContent
    // ниже сам строит DocumentAdapter на этом же this.db.
    @Optional()
    private readonly injectedStoreContent?: StoreContentService,
    // Сборщик витрин (блок 6): события имени и домена магазина новой темы.
    // Optional — по той же причине, что и выше.
    @Optional()
    private readonly storefrontHandoff?: StorefrontHandoff,
    // Указатель магазина в хранилище витрин — через сборщик (статус сборки с
    // итогом paused). Optional — по той же причине, что и выше.
    @Optional()
    private readonly storefrontBuilder?: StorefrontBuilderClient,
  ) {}

  // Тип — конкретный класс, не порт StoreContent: R1 добавил на сервис
  // удобные обёртки (createRevision, buildInitialRevision) сверх контракта
  // порта (load/save/history/get/rollback), и этому классу они тоже нужны.
  private storeContentInstance?: StoreContentService;

  /** Ленивый фолбэк: вне Nest-контейнера (тесты) строит DocumentAdapter сам
   * (фабрика — content/store-content.service.ts, общая с PreviewController). */
  private get storeContent(): StoreContentService {
    return (this.storeContentInstance ??= resolveStoreContent(this.injectedStoreContent, this.db));
  }

  /**
   * Вызов Coolify Worker через RPC.
   * Возвращает { success: true, ...data } или { success: false, message: string }
   */
  private async callCoolify<T = any>(pattern: string, data: any): Promise<T> {
    const result = await firstValueFrom(
      this.coolifyClient.send(pattern, data).pipe(
        timeout(COOLIFY_RPC_TIMEOUT_MS),
        catchError((err) =>
          of({ success: false, message: err?.message || "rpc_timeout" }),
        ),
      ),
    );
    return result as T;
  }

  async listAllForDev(): Promise<
    Array<{ id: string; name: string; themeId: string | null; tenantId: string; storageSlug: string | null; createdAt: Date | null }>
  > {
    return this.db
      .select({
        id: schema.site.id,
        name: schema.site.name,
        themeId: schema.site.themeId,
        tenantId: schema.site.tenantId,
        storageSlug: schema.site.storageSlug,
        createdAt: schema.site.createdAt,
      })
      .from(schema.site)
      .orderBy(schema.site.name);
  }

  async list(tenantId: string, limit = 50, cursor?: string) {
    // Cursor‑пагинация зарезервирована для будущей версии; сейчас возвращаем первые N записей
    const rows = await this.db
      .select({
        id: schema.site.id,
        name: schema.site.name,
        slug: schema.site.slug,
        status: schema.site.status,
        themeId: schema.site.themeId,
        catalogThemeId: schema.site.catalogThemeId,
        publicUrl: schema.site.publicUrl,
        branding: schema.site.branding,
        settings: schema.site.settings,
        createdAt: schema.site.createdAt,
        // Даты САМОГО магазина. Список отдавал только `createdAt` магазина и
        // обе даты ТЕМЫ, поэтому карточка темы в админке показывала «Добавлено»
        // и «Последнее обновление» из жизни темы в системе — одинаковые у всех
        // магазинов с этой темой. `updatedAt` магазина при этом живой: он
        // обновляется в `createRevision` при каждом сохранении контента.
        updatedAt: schema.site.updatedAt,
        themeAppliedAt: schema.site.themeAppliedAt,
        // JOIN: theme data
        theme: {
          id: schema.theme.id,
          name: schema.theme.name,
          slug: schema.theme.slug,
          previewDesktop: schema.theme.previewDesktop,
          previewMobile: schema.theme.previewMobile,
          badge: schema.theme.badge,
          // Даты темы — карточка «Активная тема» в админке показывает
          // «Добавлено» / «Последнее обновление». Без них в выборке фронт
          // рисовал прочерки (пользователь #17).
          createdAt: schema.theme.createdAt,
          updatedAt: schema.theme.updatedAt,
        },
      })
      .from(schema.site)
      .leftJoin(schema.theme, chosenThemeJoin())
      .where(
        and(
          eq(schema.site.tenantId, tenantId),
          sql`${schema.site.deletedAt} IS NULL`,
        ),
      )
      .limit(limit);

    // Transform null theme objects to null (when no theme is selected)
    const items = rows.map((row) => ({
      ...row,
      theme: row.theme?.id ? row.theme : null,
    }));

    return { items, nextCursor: null };
  }

  async get(tenantId: string, siteId: string) {
    const [row] = await this.db
      .select({
        id: schema.site.id,
        tenantId: schema.site.tenantId,
        name: schema.site.name,
        slug: schema.site.slug,
        status: schema.site.status,
        themeId: schema.site.themeId,
        catalogThemeId: schema.site.catalogThemeId,
        currentRevisionId: schema.site.currentRevisionId,
        createdAt: schema.site.createdAt,
        updatedAt: schema.site.updatedAt,
        themeAppliedAt: schema.site.themeAppliedAt,
        publicUrl: schema.site.publicUrl,
        storageSlug: schema.site.storageSlug,
        coolifyAppUuid: schema.site.coolifyAppUuid,
        coolifyProjectUuid: schema.site.coolifyProjectUuid,
        domainId: schema.site.domainId,
        branding: schema.site.branding,
        settings: schema.site.settings,
        // Волна 1 порта контента: какой адаптер StoreContent обслуживает
        // ревизию этого магазина (см. content/store-content.port.ts).
        contentModel: schema.site.contentModel,
        // JOIN: theme data
        theme: {
          id: schema.theme.id,
          name: schema.theme.name,
          slug: schema.theme.slug,
          description: schema.theme.description,
          previewDesktop: schema.theme.previewDesktop,
          previewMobile: schema.theme.previewMobile,
          templateId: schema.theme.templateId,
          badge: schema.theme.badge,
          tags: schema.theme.tags,
          // Даты темы — карточка «Активная тема» в админке показывает
          // «Добавлено» / «Последнее обновление». Без них в выборке фронт
          // рисовал прочерки (пользователь #17).
          createdAt: schema.theme.createdAt,
          updatedAt: schema.theme.updatedAt,
        },
      })
      .from(schema.site)
      .leftJoin(schema.theme, chosenThemeJoin())
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      );
    if (!row) return null;
    return {
      ...row,
      theme: row.theme?.id ? row.theme : null,
    };
  }

  /**
   * Обзор SEO магазина (кабинет и Визи): адрес, индексация, SEO главной,
   * robots.txt, карта сайта и разметка живой сборки. Только чтение.
   */
  async seoOverview(
    tenantId: string,
    siteId: string,
  ): Promise<SeoOverview | null> {
    const site = await this.get(tenantId, siteId);
    if (!site) return null;
    const builder = this.storefrontBuilder
      ? await this.storefrontBuilder.seoOf(siteId).catch((e: unknown) => {
          this.logger.warn(
            `seo overview: сборщик не ответил для ${siteId}: ${
              e instanceof Error ? e.message : e
            }`,
          );
          return null;
        })
      : null;
    return buildSeoOverview(site, builder);
  }

  async getBySlug(slug: string) {
    const [row] = await this.db
      .select({
        id: schema.site.id,
        tenantId: schema.site.tenantId,
        name: schema.site.name,
        slug: schema.site.slug,
        status: schema.site.status,
        themeId: schema.site.themeId,
        catalogThemeId: schema.site.catalogThemeId,
        publicUrl: schema.site.publicUrl,
        branding: schema.site.branding,
        createdAt: schema.site.createdAt,
        updatedAt: schema.site.updatedAt,
        themeAppliedAt: schema.site.themeAppliedAt,
        // JOIN: theme data
        theme: {
          id: schema.theme.id,
          name: schema.theme.name,
          slug: schema.theme.slug,
          templateId: schema.theme.templateId,
          badge: schema.theme.badge,
          // Даты темы — карточка «Активная тема» в админке показывает
          // «Добавлено» / «Последнее обновление». Без них в выборке фронт
          // рисовал прочерки (пользователь #17).
          createdAt: schema.theme.createdAt,
          updatedAt: schema.theme.updatedAt,
        },
      })
      .from(schema.site)
      .leftJoin(schema.theme, chosenThemeJoin())
      .where(
        and(
          or(eq(schema.site.slug, slug), ilike(schema.site.slug, slug)),
          sql`${schema.site.deletedAt} IS NULL`,
        ),
      )
      .limit(1);

    if (!row) return null;
    return {
      ...row,
      theme: row.theme?.id ? row.theme : null,
    };
  }

  /**
   * Получить магазин по ID (публичный доступ, без проверки tenantId)
   * Используется orders service для создания корзины
   */
  async getById(siteId: string) {
    const [row] = await this.db
      .select({
        id: schema.site.id,
        tenantId: schema.site.tenantId,
        name: schema.site.name,
        slug: schema.site.slug,
        status: schema.site.status,
        themeId: schema.site.themeId,
        catalogThemeId: schema.site.catalogThemeId,
        publicUrl: schema.site.publicUrl,
        storageSlug: schema.site.storageSlug,
        branding: schema.site.branding,
        // Настройки магазина (checkout contactMethod/customerNameMode/addressRequired).
        // Зеркалит проекцию list/get — публичный чекаут читает их через
        // sites.get_shop RPC → gateway /public/sites/:shopId/settings.
        settings: schema.site.settings,
        createdAt: schema.site.createdAt,
        updatedAt: schema.site.updatedAt,
        themeAppliedAt: schema.site.themeAppliedAt,
        theme: {
          id: schema.theme.id,
          name: schema.theme.name,
          slug: schema.theme.slug,
          templateId: schema.theme.templateId,
          badge: schema.theme.badge,
          // Даты темы — карточка «Активная тема» в админке показывает
          // «Добавлено» / «Последнее обновление». Без них в выборке фронт
          // рисовал прочерки (пользователь #17).
          createdAt: schema.theme.createdAt,
          updatedAt: schema.theme.updatedAt,
        },
      })
      .from(schema.site)
      .leftJoin(schema.theme, chosenThemeJoin())
      .where(
        and(eq(schema.site.id, siteId), sql`${schema.site.deletedAt} IS NULL`),
      )
      .limit(1);

    if (!row) return null;
    return {
      ...row,
      theme: row.theme?.id ? row.theme : null,
    };
  }

  /**
   * Fast signup path: creates the site row + default revision synchronously
   * (~100ms) and emits `sites.site.created` so downstream consumers (e.g.
   * user-service team-sync) can react immediately. External provisioning
   * (REG.RU subdomain, Coolify project) is NOT performed here —
   * `publicUrl`/`storageSlug`/`domainId`/`coolifyProjectUuid` remain null
   * until a subsequent `finishProvisioning()` call populates them.
   *
   * Pair with `triggerAsyncProvisioning()` from the caller (see
   * `user.listener.ts`) to kick off the slow path via RMQ. For admin/cron
   * paths that need the final publicUrl synchronously, use the `create()`
   * facade instead.
   *
   * @deprecated Замена — команда `CreateStore` (`sites.cmd.create_store`,
   * src/store/commands/create-store.command.ts). Регистрация уже на ней; шлюз
   * переходит в куске 3.5, код удаляется в уборке 3.9 (план этапа 3).
   */
  async reserve(params: {
    tenantId: string;
    actorUserId: string;
    name: string;
    slug?: string;
    companyName?: string;
    skipCoolify?: boolean;
    themeId?: string;
  }): Promise<{ id: string; publicUrl: null }> {
    // Проверяем лимит сайтов по тарифу
    const currentSiteCount = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.site)
      .where(
        and(
          eq(schema.site.tenantId, params.tenantId),
          sql`${schema.site.deletedAt} IS NULL`,
          sql`${schema.site.status} != 'archived'`,
        ),
      )
      .then((rows) => rows[0]?.count ?? 0);

    const canCreate = await this.billingClient.canCreateSite(
      params.tenantId,
      currentSiteCount,
    );
    if (!canCreate.allowed) {
      this.logger.warn(
        `Site creation blocked for tenant ${params.tenantId}: ${canCreate.reason}, limit=${canCreate.limit}, current=${currentSiteCount}`,
      );
      throw new Error(
        canCreate.reason === "account_frozen"
          ? "account_frozen"
          : "shops_limit_reached",
      );
    }

    // Генерация уникального slug в рамках одного tenant (читаемые суффиксы при коллизиях)
    const id = randomUUID();
    let effectiveSlug = params.slug?.trim();
    if (!effectiveSlug) {
      effectiveSlug = slugify(params.name);
    }

    // ensure uniqueness within tenant by suffixing -n
    let candidate = effectiveSlug;
    let n = 1;
    while (true) {
      const existing = await this.db
        .select({ id: schema.site.id })
        .from(schema.site)
        .where(
          and(
            eq(schema.site.tenantId, params.tenantId),
            ilike(schema.site.slug, candidate),
          ),
        )
        .limit(1);
      if (existing.length === 0) break;
      candidate = `${effectiveSlug}-${n++}`;
    }

    const now = new Date();
    const effectiveThemeId = params.themeId?.trim() || "rose";

    // Insert site with null provisioning fields — finishProvisioning fills them later
    await this.db.insert(schema.site).values({
      id,
      tenantId: params.tenantId,
      name: params.name,
      slug: candidate,
      status: "draft",
      createdAt: now,
      updatedAt: now,
      createdBy: params.actorUserId,
      updatedBy: params.actorUserId,
      domainId: undefined,
      publicUrl: undefined,
      storageSlug: undefined,
      coolifyProjectUuid: undefined,
      themeId: effectiveThemeId,
    });

    // Блог «Новости» — вместе с магазином. Сбой не роняет создание: список
    // блогов и первая запись досоздадут его сами.
    try {
      await insertDefaultBlog(this.db, {
        siteId: id,
        organizationId: params.tenantId,
      });
    } catch (e) {
      this.logger.warn(
        `Failed to create default blog for site ${id}: ${e instanceof Error ? e.message : e}`,
      );
    }

    // Default revision is theme content from bundled JSON — local, fast, no network.
    // Must happen synchronously so the theme editor has content from t=0.
    try {
      const defaultContent = await this.buildInitialRevision(effectiveThemeId);
      if (defaultContent) {
        await this.createRevision({
          tenantId: params.tenantId,
          siteId: id,
          data: defaultContent,
          meta: { title: params.name || "Мой магазин" },
          actorUserId: params.actorUserId,
          setCurrent: true,
        });
      }
    } catch (e) {
      this.logger.warn(
        `Failed to create default revision for site ${id} (site reserved anyway): ${e instanceof Error ? e.message : e}`,
      );
    }

    this.events.emit("sites.site.created", {
      tenantId: params.tenantId,
      siteId: id,
      name: params.name,
      slug: candidate,
      publicUrl: null,
    });

    return { id, publicUrl: null };
  }

  /**
   * Fire-and-forget: publishes `sites.site.provision_requested` on the
   * sites queue. The same service consumes it via `@EventPattern` in
   * `SitesMicroserviceController` and invokes `finishProvisioning()`.
   *
   * Used by the signup flow so the user's HTTP response is not blocked
   * by the 3s REG.RU saga. The RMQ hop provides crash-safety: if site-gen
   * is restarted between reserve and provision, the broker redelivers the
   * message.
   *
   * @deprecated Никем не вызывается: регистрация идёт через `CreateStore`,
   * провижининг ведёт сага рождения (src/store/lifecycle/). Удаляется вместе с
   * обработчиком `sites.site.provision_requested` в уборке 3.9 (план этапа 3).
   */
  triggerAsyncProvisioning(
    siteId: string,
    tenantId: string,
    companyName?: string,
  ): void {
    this.events.emit("sites.site.provision_requested", {
      siteId,
      tenantId,
      companyName,
    });
  }

  /**
   * Slow provisioning path (idempotent): generates the REG.RU subdomain
   * (~3s via domain-service), creates the Coolify project (~200ms),
   * UPDATEs the site row with resolved URL fields, records siteDomainHistory,
   * and emits `sites.site.provisioned`.
   *
   * Safe to call multiple times for the same siteId — short-circuits via a
   * SELECT on the site row if both `domainId` AND `coolifyProjectUuid` are
   * already populated. Partial failures (one step succeeded, another did
   * not) leave the row in an inconsistent state which the cron reaper at
   * `site-provisioning.scheduler.ts` picks up and retries.
   *
   * Called by:
   *   - `create()` facade synchronously (admin RPC + site-provisioning cron)
   *   - `@EventPattern('sites.site.provision_requested')` handler (signup)
   */
  async finishProvisioning(
    siteId: string,
    tenantId: string,
    companyName?: string,
    skipCoolify?: boolean,
  ): Promise<{
    publicUrl: string | undefined;
    /**
     * Что не получилось в ЭТОМ вызове: домен (REG.RU через domain-сервис) и/или
     * проект Coolify. Раньше это уходило только в лог; сага рождения (этап 3)
     * кладёт причину в `lifecycle_error`. Старые вызывающие поле игнорируют.
     */
    failures?: Partial<Record<"domain" | "project", string>>;
  }> {
    const existingRows = await this.db
      .select({
        domainId: schema.site.domainId,
        publicUrl: schema.site.publicUrl,
        storageSlug: schema.site.storageSlug,
        coolifyProjectUuid: schema.site.coolifyProjectUuid,
      })
      .from(schema.site)
      .where(eq(schema.site.id, siteId))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      this.logger.warn(
        `finishProvisioning: site ${siteId} not found, skipping`,
      );
      return { publicUrl: undefined };
    }

    // Idempotency: fully provisioned → no-op
    if (existing.domainId && existing.coolifyProjectUuid) {
      return { publicUrl: existing.publicUrl ?? undefined };
    }
    const failures: Partial<Record<"domain" | "project", string>> = {};

    let domainId: string | undefined = existing.domainId ?? undefined;
    let publicUrl: string | undefined = existing.publicUrl ?? undefined;
    let storageSlug: string | undefined = existing.storageSlug ?? undefined;
    let coolifyProjectUuid: string | undefined =
      existing.coolifyProjectUuid ?? undefined;

    // Generate subdomain + create/get Coolify project in parallel — they're
    // independent external calls. Errors per-task are still logged as warn and
    // the reaper retries missing fields, preserving the previous behavior.
    const needsDomain = !skipCoolify && !domainId;
    const needsProject = !skipCoolify && !coolifyProjectUuid;

    const provisioningStartedAt = Date.now();
    const [domainSettled, projectSettled] = await Promise.allSettled([
      needsDomain
        ? this.domainClient.generateSubdomain(tenantId, siteId)
        : Promise.resolve(null),
      needsProject
        ? this.getOrCreateTenantProject(tenantId, companyName)
        : Promise.resolve(null),
    ]);

    if (needsDomain) {
      if (domainSettled.status === "fulfilled" && domainSettled.value) {
        const domainResult = domainSettled.value;
        domainId = domainResult.id;
        const subdomain = domainResult.name;
        publicUrl = this.storage.getSitePublicUrlBySubdomain(subdomain);
        storageSlug = this.storage.extractSubdomainSlug(subdomain);
        this.logger.log(
          `finishProvisioning: generated subdomain ${subdomain} (id: ${domainId}) for site ${siteId} tenant ${tenantId}`,
        );
      } else if (domainSettled.status === "rejected") {
        const reason = domainSettled.reason;
        failures.domain =
          reason instanceof Error ? reason.message : String(reason);
        this.logger.warn(
          `finishProvisioning: Domain Service failed for site ${siteId}: ${failures.domain}`,
        );
      }
    }

    if (needsProject) {
      if (projectSettled.status === "fulfilled" && projectSettled.value) {
        coolifyProjectUuid = projectSettled.value;
        this.logger.log(
          `finishProvisioning: Coolify project ${coolifyProjectUuid} ready for tenant ${tenantId} site ${siteId}`,
        );
      } else if (projectSettled.status === "rejected") {
        const reason = projectSettled.reason;
        failures.project =
          reason instanceof Error ? reason.message : String(reason);
        this.logger.warn(
          `finishProvisioning: Coolify project failed for site ${siteId}: ${failures.project}`,
        );
      }
    }

    this.logger.log(
      `finishProvisioning: parallel provisioning for site ${siteId} took ${Date.now() - provisioningStartedAt}ms (domain=${needsDomain}, project=${needsProject})`,
    );

    // Условная запись (этап 3, М1): поле пишется, только если его ещё никто
    // не записал. Два провижинера на одной строке (истекла аренда доводчика,
    // событие + reaper) — побеждает первый; второй свою находку не пишет,
    // оставляет в логе (его поддомен — сирота в domain-сервисе) и дальше
    // работает со значениями победителя. Частичная запись по-прежнему ок —
    // недостающее доделает следующий проход.
    const lost = await this.writeProvisioningIfEmpty(siteId, {
      domain: this.obtained(needsDomain, domainSettled)
        ? { domainId, publicUrl, storageSlug }
        : null,
      project: this.obtained(needsProject, projectSettled)
        ? { coolifyProjectUuid }
        : null,
    });
    if (lost.length) {
      this.logger.warn(
        `finishProvisioning: site ${siteId} проиграл гонку за ${lost.join(", ")} — поле уже записал другой провижинер; своё не записано (domainId=${domainId}, coolifyProjectUuid=${coolifyProjectUuid})`,
      );
      ({ domainId, publicUrl, storageSlug, coolifyProjectUuid } =
        await this.readProvisioning(siteId));
    }

    // Record initial domain in history — SELECT-before-INSERT guard
    // (no unique constraint on siteDomainHistory(siteId, domainId)). Проиграл
    // домен — историю пишет победитель, второй не дублирует.
    if (domainId && publicUrl && !lost.includes("domain")) {
      const subdomainName = publicUrl
        .replace(/^https?:\/\//, "")
        .replace(/\/$/, "");
      const historyExists = await this.db
        .select({ id: schema.siteDomainHistory.id })
        .from(schema.siteDomainHistory)
        .where(
          and(
            eq(schema.siteDomainHistory.siteId, siteId),
            eq(schema.siteDomainHistory.domainId, domainId),
          ),
        )
        .limit(1);
      if (historyExists.length === 0) {
        await this.db.insert(schema.siteDomainHistory).values({
          id: randomUUID(),
          siteId,
          domainName: subdomainName,
          domainId,
          type: "generated",
          status: "active",
          attachedAt: new Date(),
        });
      }
    }

    // Emit provisioned event only when something actually resolved
    if (domainId || coolifyProjectUuid) {
      this.events.emit("sites.site.provisioned", {
        tenantId,
        siteId,
        publicUrl,
        storageSlug,
        domainId,
        coolifyProjectUuid,
      });
    }

    return { publicUrl, failures };
  }

  /** Вызов провижининга был нужен и вернул значение. */
  private obtained(
    needed: boolean,
    settled: PromiseSettledResult<unknown>,
  ): boolean {
    return needed && settled.status === "fulfilled" && Boolean(settled.value);
  }

  /**
   * Пишет группы полей провижининга, только если их поле-признак ещё пусто
   * (`domain_id` / `coolify_project_uuid`). Возвращает группы, где запись
   * опоздала: поле уже записал кто-то другой.
   */
  private async writeProvisioningIfEmpty(
    siteId: string,
    parts: {
      domain: {
        domainId?: string;
        publicUrl?: string;
        storageSlug?: string;
      } | null;
      project: { coolifyProjectUuid?: string } | null;
    },
  ): Promise<Array<"domain" | "project">> {
    const groups = [
      { name: "domain", guard: schema.site.domainId, values: parts.domain },
      {
        name: "project",
        guard: schema.site.coolifyProjectUuid,
        values: parts.project,
      },
    ] as const;
    const lost: Array<"domain" | "project"> = [];
    for (const group of groups) {
      if (!group.values) continue;
      const written = await this.db
        .update(schema.site)
        .set({ ...group.values, updatedAt: new Date() })
        .where(and(eq(schema.site.id, siteId), isNull(group.guard)))
        .returning({ id: schema.site.id });
      if (!written.length) lost.push(group.name);
    }
    return lost;
  }

  /** Поля провижининга строки как есть — после проигранной гонки. */
  private async readProvisioning(siteId: string): Promise<{
    domainId?: string;
    publicUrl?: string;
    storageSlug?: string;
    coolifyProjectUuid?: string;
  }> {
    const [row] = await this.db
      .select({
        domainId: schema.site.domainId,
        publicUrl: schema.site.publicUrl,
        storageSlug: schema.site.storageSlug,
        coolifyProjectUuid: schema.site.coolifyProjectUuid,
      })
      .from(schema.site)
      .where(eq(schema.site.id, siteId))
      .limit(1);
    return {
      domainId: row?.domainId ?? undefined,
      publicUrl: row?.publicUrl ?? undefined,
      storageSlug: row?.storageSlug ?? undefined,
      coolifyProjectUuid: row?.coolifyProjectUuid ?? undefined,
    };
  }

  /**
   * Маршрут хостинга магазина — шаг `route` саги рождения (этап 3, кусок 3.1).
   *
   * То же, что reaper делал для старых магазинов (`migrateOrphanedSites`, шаг
   * 3): роутер центрального прокси или per-site app. Идемпотентно: app уже
   * записан — ничего не делает. Запись условная (`coolify_app_uuid IS NULL`) —
   * не перетирает app, который успела записать параллельная публикация.
   * Провал не бросает — возвращает причину, её сага кладёт в `lifecycle_error`.
   */
  /** Маршрут магазина — центральный прокси, а не приложение на магазин (`SITES_USE_CENTRAL_PROXY`). */
  usesCentralProxy(): boolean {
    return this.deployments.centralProxyEnabled;
  }

  async ensureSiteHosting(
    siteId: string,
  ): Promise<{ coolifyAppUuid: string | null; error?: string }> {
    const [site] = await this.db
      .select({
        coolifyAppUuid: schema.site.coolifyAppUuid,
        coolifyProjectUuid: schema.site.coolifyProjectUuid,
        publicUrl: schema.site.publicUrl,
        storageSlug: schema.site.storageSlug,
      })
      .from(schema.site)
      .where(eq(schema.site.id, siteId))
      .limit(1);
    if (!site) return { coolifyAppUuid: null, error: "site_not_found" };
    if (site.coolifyAppUuid) return { coolifyAppUuid: site.coolifyAppUuid };

    const slug =
      site.storageSlug ||
      (site.publicUrl
        ? this.storage.extractSubdomainSlug(site.publicUrl)
        : null);
    const hosting = await this.resolveSiteHosting({
      siteId,
      slug,
      projectUuid: site.coolifyProjectUuid,
    });
    if (!hosting.coolifyAppUuid) return hosting;

    await this.db
      .update(schema.site)
      .set({ coolifyAppUuid: hosting.coolifyAppUuid, updatedAt: new Date() })
      .where(
        and(eq(schema.site.id, siteId), isNull(schema.site.coolifyAppUuid)),
      );
    return hosting;
  }

  /**
   * Роутер центрального прокси (SITES_USE_CENTRAL_PROXY) или per-site static
   * app в проекте тенанта. Общий код reaper и саги; в строку не пишет —
   * возвращает app для записи или причину провала. Режимы — таблица
   * `hostingModes`, провал любого — одной веткой ниже.
   */
  private async resolveSiteHosting(params: HostingTarget): Promise<{
    coolifyAppUuid: string | null;
    error?: string;
  }> {
    if (!params.slug)
      return { coolifyAppUuid: null, error: "no storage slug yet" };
    const mode = this.deployments.centralProxyEnabled
      ? "centralProxy"
      : "perSite";
    try {
      const coolifyAppUuid = await this.hostingModes[mode]({
        ...params,
        slug: params.slug,
      });
      this.logger.log(
        `Site ${params.siteId}: hosting (${mode}) ready for ${buildSiteHost(params.slug)} — app ${coolifyAppUuid}`,
      );
      return { coolifyAppUuid };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.logger.warn(
        `Site ${params.siteId}: hosting (${mode}) error: ${error}`,
      );
      return { coolifyAppUuid: null, error };
    }
  }

  /**
   * Как магазин получает маршрут хостинга. Возвращает `coolifyAppUuid` или
   * бросает с причиной.
   *   centralProxy — Phase 3: Traefik dynamic-роутер на общий прокси вместо
   *                  per-site контейнера; sentinel закрывает сайт от повтора;
   *   perSite      — static site app в проекте тенанта в Coolify.
   */
  private readonly hostingModes: Record<
    "centralProxy" | "perSite",
    (target: HostingTarget & { slug: string }) => Promise<string>
  > = {
    centralProxy: async ({ siteId, slug }) => {
      await this.deployments.ensureCentralRouter(slug, {
        newTheme: await this.isNewThemeShop(siteId),
      });
      return CENTRAL_PROXY_APP_SENTINEL;
    },
    perSite: async ({ slug, projectUuid }) => {
      if (!projectUuid) throw new Error("no coolify project yet");
      const created = await this.callCoolify<{
        success: boolean;
        appUuid?: string;
        message?: string;
      }>("coolify.create_static_site_app", {
        projectUuid,
        name: `site-${slug}`,
        subdomain: buildSiteHost(slug),
        sitePath: `sites/${slug}`,
      });
      if (!created.success || !created.appUuid)
        throw new Error(created.message || "coolify_app_create_failed");
      return created.appUuid;
    },
  };

  /**
   * Backward-compat facade: synchronously creates AND provisions a site.
   * Used by the admin RPC (`sites.create_site`) and the site-provisioning
   * cron fallback — both of which expect `publicUrl` in the response.
   *
   * The signup flow must NOT use this — it calls `reserve()` +
   * `triggerAsyncProvisioning()` to keep signup fast (~300ms instead of
   * 3500ms).
   *
   * @deprecated Замена — команда `CreateStore` (`sites.cmd.create_store`).
   * RPC `sites.create_site` шлюз переводит на команду в куске 3.5, код
   * удаляется в уборке 3.9 (план этапа 3).
   */
  async create(params: {
    tenantId: string;
    actorUserId: string;
    name: string;
    slug?: string;
    companyName?: string;
    skipCoolify?: boolean;
    themeId?: string;
  }): Promise<{ id: string; publicUrl: string | undefined }> {
    const { id } = await this.reserve(params);
    const { publicUrl } = await this.finishProvisioning(
      id,
      params.tenantId,
      params.companyName,
      params.skipCoolify,
    );
    return { id, publicUrl };
  }

  async update(params: {
    tenantId: string;
    siteId: string;
    patch: any;
    actorUserId?: string;
  }) {
    const updates: Partial<typeof schema.site.$inferInsert> = {};
    // Снимок темы/статуса ДО апдейта: нужен чтобы поймать реальную смену темы у
    // уже опубликованного сайта и запустить пересборку live (см. блок ниже).
    const [existingSite] = await this.db
      .select({
        themeId: schema.site.themeId,
        status: schema.site.status,
        // settings нужны для shallow-merge частичного settings-патча (см. ниже)
        settings: schema.site.settings,
        // branding нужен для change-detection republish при сохранении favicon/лого/цветов
        branding: schema.site.branding,
      })
      .from(schema.site)
      .where(
        and(
          eq(schema.site.id, params.siteId),
          eq(schema.site.tenantId, params.tenantId),
        ),
      )
      .limit(1);
    const prevThemeId = existingSite?.themeId ?? null;
    if (typeof params.patch?.name === "string" && params.patch.name.trim()) {
      updates.name = params.patch.name.trim();
    }
    if (params.patch?.slug) {
      const effectiveSlug = String(params.patch.slug).trim();
      if (effectiveSlug) {
        // ensure uniqueness
        let candidate = effectiveSlug;
        let n = 1;
        while (true) {
          const existing = await this.db
            .select({ id: schema.site.id })
            .from(schema.site)
            .where(
              and(
                eq(schema.site.tenantId, params.tenantId),
                ilike(schema.site.slug, candidate),
                sql`${schema.site.id} != ${params.siteId}`,
              ),
            )
            .limit(1);
          if (existing.length === 0) break;
          candidate = `${effectiveSlug}-${n++}`;
        }
        updates.slug = candidate;
      }
    }
    // Handle themeId (new) or theme (legacy, for backward compatibility during migration)
    let nextThemeId: string | null | undefined;
    if (typeof params.patch?.themeId === "string") {
      nextThemeId = params.patch.themeId || null;
      updates.themeId = nextThemeId;
    } else if (params.patch?.theme?.id) {
      // Legacy: accept { theme: { id: 'rose' } } and extract themeId
      nextThemeId = params.patch.theme.id;
      updates.themeId = nextThemeId;
    }
    // Дата выбора темы мерчантом. Карточка темы в админке показывала
    // `theme.createdAt` — момент появления темы В СИСТЕМЕ, один на всех, —
    // поэтому «Добавлено» было одинаковым у каждого магазина с этой темой.
    //
    // Пишем ТОЛЬКО при фактической смене: повторное сохранение настроек с тем
    // же themeId не должно двигать дату, иначе она превратится в «последнее
    // сохранение» и потеряет смысл.
    if (
      nextThemeId !== undefined &&
      nextThemeId !== (existingSite?.themeId ?? null)
    ) {
      updates.themeAppliedAt = nextThemeId ? new Date() : null;
      // Смена темы старым путём снимает выбор темы из магазина (drizzle/0042).
      updates.catalogThemeId = null;
    }
    // Handle branding (logo + цвета + favicons) — shallow-merge, НЕ replace
    // (зеркалит settings-merge ниже). Частичный сейв цветов/лого из BrandingModal
    // НЕ должен затирать branding.favicons, записанные server-authoritative
    // favicon-эндпоинтом: иначе stale-снапшот FE-кэша ['sites'] клобберил бы
    // только что загруженный фавикон. branding === null|undefined очищает блок.
    let brandingChanged = false;
    if ("branding" in (params.patch ?? {})) {
      const incoming = params.patch.branding;
      const base = (existingSite?.branding as Record<string, unknown>) ?? {};
      let nextBranding: Record<string, unknown> | null;
      if (incoming === null || incoming === undefined) {
        nextBranding = null;
      } else {
        const merged: Record<string, unknown> = { ...base, ...incoming };
        // seo — DEEP-merge по ключам (title/description/keywords): SEO-блок шлёт
        // партиал ОДНОГО поля, и top-level replace терял бы соседние seo-поля при
        // последовательных сохранениях (тихая потеря). favicons/logo/цвета остаются
        // top-level replace (их пишет server-authoritative RMW полным объектом).
        if (
          incoming.seo &&
          typeof incoming.seo === "object" &&
          base.seo &&
          typeof base.seo === "object"
        ) {
          merged.seo = {
            ...(base.seo as Record<string, unknown>),
            ...(incoming.seo as Record<string, unknown>),
          };
        }
        nextBranding = merged;
      }
      updates.branding = nextBranding;
      // change-detection сравнивает ЭФФЕКТИВНЫЙ (merged) branding, а не сырой
      // partial: partial всегда != full existing → republish палил бы вхолостую.
      brandingChanged =
        stableStringify(existingSite?.branding ?? null) !==
        stableStringify(nextBranding ?? null);
    }
    // Handle settings (checkout config, etc.) — shallow-merge, НЕ replace.
    // Частичный сейв (напр. только addressRequired) не должен затирать другие
    // ключи (requireCustomerAuth, contactMethod, customerNameMode): мёржим
    // входящий объект в текущие настройки сайта. settings === null (или
    // undefined) очищает блок целиком.
    let signatureChanged = false;
    if ("settings" in (params.patch ?? {})) {
      const incoming = params.patch.settings;
      if (incoming === null || incoming === undefined) {
        updates.settings = null;
      } else {
        updates.settings = {
          ...(existingSite?.settings ?? {}),
          ...incoming,
        };
      }
      // Подпись под подвалом — вход сборки новой темы (site.signature): смена пересобирает витрину.
      signatureChanged =
        themeBrandNameOf(existingSite?.settings) !==
        themeBrandNameOf(updates.settings);
    }

    updates.updatedAt = new Date();
    if (params.actorUserId) updates.updatedBy = params.actorUserId;

    const [row] = await this.db
      .update(schema.site)
      .set(updates)
      .where(
        and(
          eq(schema.site.id, params.siteId),
          eq(schema.site.tenantId, params.tenantId),
        ),
      )
      .returning({ id: schema.site.id });

    // Rose-style re-seed: при смене themeId пересеиваем revision из defaults/{theme}.json
    // если текущая revision не содержит themeSettings (сайт-новичок, которого
    // переключили с темы-дефолта, где themeSettings не сеялся).
    // Это гарантирует что merchant-уровень colorSchemes + pagesData соответствуют
    // новой теме — без этого :root получает fallback scheme из theme.json, и контент
    // остаётся в старой семантике scheme-IDs.
    if (row && typeof nextThemeId === "string" && nextThemeId) {
      try {
        const [current] = await this.db
          .select({
            id: schema.site.id,
            currentRevisionId: schema.site.currentRevisionId,
          })
          .from(schema.site)
          .where(eq(schema.site.id, params.siteId))
          .limit(1);
        const currentRevId = current?.currentRevisionId;
        let hasThemeSettings = false;
        // Данные текущей ревизии нужны дважды: для hasThemeSettings и для
        // переноса страниц мерчанта в пересеянную ревизию. Сырое содержимое
        // (без миграций/досева) — легаси-путь пересева сравнивает и переносит
        // документ ровно как он хранится, тем же приёмом, что откат
        // (DocumentAdapter.rollback, asStored: true).
        let prevRevisionData: unknown = null;
        if (currentRevId) {
          // `loadOrNull`, не голый
          // `.catch(() => null)` — тот гасил бы и сбой базы, а не только
          // «ревизии нет», и пересев тихо потерял бы страницы мерчанта
          // (hasThemeSettings/prevRevisionData читались бы как «пусто»).
          const loaded = await this.storeContent.loadOrNull(params.siteId, {
            revisionId: currentRevId,
            site: { themeId: null, publicUrl: null, currentRevisionId: currentRevId },
            asStored: true,
          });
          const d = (loaded?.document ?? {}) as Record<string, unknown>;
          prevRevisionData = loaded?.document ?? null;
          const ts = (d as any).themeSettings;
          hasThemeSettings = Boolean(
            ts &&
              typeof ts === "object" &&
              Array.isArray((ts as any).colorSchemes) &&
              (ts as any).colorSchemes.length > 0,
          );
        }
        const shouldReseed = shouldReseedOnThemeSwitch({
          hasCurrentRevision: Boolean(currentRevId),
          hasThemeSettings,
          resetContent: (params.patch as any)?.resetContent === true,
          prevThemeId,
          nextThemeId,
        });
        if (shouldReseed) {
          const defaultContent = await this.buildInitialRevision(nextThemeId);
          if (defaultContent) {
            // Канон новой темы + страницы, созданные мерчантом (см.
            // carryOverUserPages): смена темы меняет дизайн, а не удаляет
            // контент. Без этого «Онлайн-магазин → Страницы» пустел при каждом
            // переключении темы.
            // Страницы мерчанта + его пункты меню: меню магазина переезжает
            // всегда (см. carryOverMenuLinks, решение владельца 23.09).
            const withPages = carryOverUserPages(prevRevisionData, defaultContent);
            const seededData = carryOverMenuLinks(prevRevisionData, withPages);
            await this.createRevision({
              tenantId: params.tenantId,
              siteId: params.siteId,
              data: seededData,
              meta: { title: "Theme reseed" },
              actorUserId: params.actorUserId,
              setCurrent: true,
            });
            this.logger.log(
              `theme-switch reseed: site=${params.siteId} theme=${nextThemeId}`,
            );
          }
        }
      } catch (e) {
        this.logger.warn(
          `theme-switch reseed failed for ${params.siteId}: ${e instanceof Error ? e.message : e}`,
        );
      }
    }

    // Смена темы у уже опубликованного сайта: themeId меняется только в БД, но
    // live (статика в MinIO/nginx) собрана со старой темой и сам по себе не
    // пересоберётся — событие sites.site.updated это no-op, а флаг needsRebuild
    // никто не читает. Поэтому при РЕАЛЬНОЙ смене themeId опубликованного сайта
    // запускаем пересборку через тот же publish() (URL/Coolify/build pipeline).
    // Best-effort и неблокирующе: сборка идёт асинхронно, RPC смены темы не висит
    // на многоминутном билде. Черновики не трогаем — они подхватят тему при явной
    // публикации; frozen (past_due) не пересобираем.
    if (
      row &&
      typeof nextThemeId === "string" &&
      nextThemeId &&
      nextThemeId !== prevThemeId &&
      existingSite?.status === "published"
    ) {
      this.logger.log(
        `theme-switch republish: site=${params.siteId} ${prevThemeId ?? "none"}→${nextThemeId}`,
      );
      void this.publish({
        tenantId: params.tenantId,
        siteId: params.siteId,
        mode: "production",
      }).catch((e) => {
        this.logger.error(
          `theme-switch republish failed for ${params.siteId}: ${e instanceof Error ? e.message : e}`,
        );
      });
    }

    // Сохранение branding (favicon/лого/цвета) у опубликованного сайта: live
    // собран со старым брендингом и сам не пересоберётся (sites.site.updated —
    // no-op). Мирроринг theme-switch republish выше, но с debounce по siteId: FE
    // шлёт отдельный PATCH на КАЖДЫЙ вариант фавикона → без коалесценции это N
    // пересборок за сессию правки. Гейт status==='published' как у theme-switch
    // (черновики подхватят брендинг при явной публикации). Дедуп: если тема уже
    // сменилась (publish дёрнут выше синхронно) — branding-ветку пропускаем.
    const themeAlreadyRepublished =
      typeof nextThemeId === "string" && nextThemeId && nextThemeId !== prevThemeId;
    if (
      row &&
      existingSite?.status === "published" &&
      !themeAlreadyRepublished &&
      brandingChanged
    ) {
      void this.republishBranding(params.tenantId, params.siteId);
    }

    if (row)
      this.events.emit("sites.site.updated", {
        tenantId: params.tenantId,
        siteId: params.siteId,
        patch: params.patch ?? {},
      });
    if (row && typeof params.patch?.name === "string")
      void this.storefrontHandoff?.notify(
        params.siteId,
        "shop-name-change",
        "SitesDomainService.update",
      );
    if (row && signatureChanged)
      void this.storefrontHandoff?.notify(
        params.siteId,
        "branding-change",
        "SitesDomainService.update",
      );
    return Boolean(row);
  }

  /** Магазин новой темы? Сборщика витрин нет или сбой базы — «нет»: старый путь. */
  private async isNewThemeShop(siteId: string): Promise<boolean> {
    return (await this.storefrontHandoff?.isNewTheme(siteId)) === true;
  }

  /**
   * Брендинг опубликованного сайта сменился. Магазин новой темы — сразу событие
   * сборщику витрин (блок 6): правки склеивает он, таймер не нужен. Нынешние
   * темы — debounced republish, как раньше.
   */
  private async republishBranding(
    tenantId: string,
    siteId: string,
  ): Promise<void> {
    if (await this.storefrontHandoff?.isNewTheme(siteId))
      return this.storefrontHandoff?.notify(
        siteId,
        "branding-change",
        "SitesDomainService.update",
      );
    this.scheduleBrandingRepublish(tenantId, siteId);
  }

  /**
   * Debounced republish после сохранения branding. Сбрасывает предыдущий таймер
   * по siteId — серия быстрых сохранений (4 фавикона по одному) коалесцируется в
   * одну пересборку live. Best-effort и неблокирующе, как theme-switch republish;
   * .unref() чтобы pending-таймер не держал event loop при остановке процесса.
   */
  private scheduleBrandingRepublish(tenantId: string, siteId: string): void {
    const existing = this.brandingRepublishTimers.get(siteId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(
      () => this.fireBrandingRepublish(tenantId, siteId),
      SitesDomainService.BRANDING_REPUBLISH_DEBOUNCE_MS,
    );
    if (typeof timer.unref === "function") timer.unref();
    this.brandingRepublishTimers.set(siteId, timer);
  }

  /**
   * Запуск debounced republish — но НЕ параллельно уже идущей публикации того же
   * сайта: перекрывающиеся publish() гонятся за S3-префиксом sites/<slug>/
   * (removePrefix()+uploadDirectory() не атомарны). Если сборка идёт — помечаем
   * pending и до-пересобираем ОДИН раз после её завершения (догнать новейший branding).
   */
  private fireBrandingRepublish(tenantId: string, siteId: string): void {
    this.brandingRepublishTimers.delete(siteId);
    if (this.brandingRepublishInFlight.has(siteId)) {
      this.brandingRepublishPending.add(siteId);
      return;
    }
    this.brandingRepublishInFlight.add(siteId);
    this.logger.log(`branding republish (debounced): site=${siteId}`);
    void this.publish({ tenantId, siteId, mode: "production" })
      .catch((e) => {
        this.logger.error(
          `branding republish failed for ${siteId}: ${e instanceof Error ? e.message : e}`,
        );
      })
      .finally(() => {
        this.brandingRepublishInFlight.delete(siteId);
        if (this.brandingRepublishPending.delete(siteId)) {
          this.scheduleBrandingRepublish(tenantId, siteId);
        }
      });
  }

  async softDelete(tenantId: string, siteId: string) {
    // Мягкое удаление: отметка deletedAt без разрушения данных (возможен restore)
    const [row] = await this.db
      .update(schema.site)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      )
      .returning({ id: schema.site.id });
    if (row) {
      this.events.emit("sites.site.deleted", { tenantId, siteId, soft: true });
      // Best-effort: включить maintenance у провайдера
      try {
        await this.callCoolify("coolify.toggle_maintenance", {
          appUuid: siteId,
          enabled: true,
        });
      } catch {}
    }
    return Boolean(row);
  }

  async hardDelete(tenantId: string, siteId: string) {
    // Сначала получаем publicUrl для определения S3 prefix
    const [siteRow] = await this.db
      .select({ id: schema.site.id, publicUrl: schema.site.publicUrl, storageSlug: schema.site.storageSlug })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      );

    // Жёсткое удаление: удаление данных из БД и локальных артефактов (если есть)
    const [row] = await this.db
      .delete(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      )
      .returning({ id: schema.site.id });

    if (row) {
      this.events.emit("sites.site.deleted", { tenantId, siteId, soft: false });

      // Очистка локальных артефактов
      try {
        const artifactsDir = path.join(process.cwd(), "artifacts", siteId);
        await fsp.rm(artifactsDir, { recursive: true, force: true });
      } catch {}

      // Best-effort: удалить статику из S3/MinIO
      try {
        if (await this.storage.isEnabled()) {
          const bucket = await this.storage.ensureBucket();
          const prefix = siteRow?.storageSlug
            ? `sites/${siteRow.storageSlug}/`
            : siteRow?.publicUrl
              ? this.storage.getSitePrefixBySubdomain(siteRow.publicUrl)
              : `sites/${tenantId}/${siteId}/`;
          await this.storage.removePrefix(bucket, prefix);
        }
      } catch {}
    }
    return Boolean(row);
  }

  async attachDomain(params: {
    tenantId: string;
    siteId: string;
    domain: string;
    actorUserId: string;
  }) {
    // Проверяем принадлежность сайта текущему tenant
    const site = await this.get(params.tenantId, params.siteId);
    if (!site) throw new Error("site_not_found");

    // Делегируем создание домена в domain-сервис (DNS-проверки, токен, IP)
    const domainResult = await this.domainClient.addExternalDomain(
      params.domain,
      params.siteId,
    );

    const id = randomUUID();
    const token = domainResult.instructions?.txtRecord?.value ?? "";
    try {
      await this.db.insert(schema.siteDomain).values({
        id,
        siteId: params.siteId,
        domain: params.domain,
        status: "pending",
        verificationToken: token,
        verificationType: "dns",
        createdAt: new Date(),
      });
    } catch (e: any) {
      const message = e?.message?.toLowerCase?.() ?? "";
      if (message.includes("duplicate") || message.includes("unique")) {
        throw new Error("domain_already_in_use");
      }
      throw e;
    }
    this.events.emit("sites.domain.attached", {
      tenantId: params.tenantId,
      siteId: params.siteId,
      domain: params.domain,
    });
    return {
      id,
      challenge: domainResult.instructions?.txtRecord
        ? { type: "dns", name: domainResult.instructions.txtRecord.name, value: domainResult.instructions.txtRecord.value }
        : undefined,
      instructions: domainResult.instructions,
    };
  }

  /**
   * verifyDomain — устаревший метод, оставлен как заглушка.
   * Реальная верификация (TXT) и активация (A-record) теперь происходят
   * через domain-сервис напрямую (gateway → domain.verify_ownership / domain.activate).
   * При успешной активации domain-сервис публикует DomainDnsReadyEvent →
   * site-gen получает событие domain_ready → вызывает switchDomain.
   */
  async verifyDomain(params: {
    tenantId: string;
    siteId: string;
    domain?: string;
    token?: string;
  }) {
    const site = await this.get(params.tenantId, params.siteId);
    if (!site) throw new Error("site_not_found");
    if (!params.domain) {
      throw new Error("domain_required");
    }

    // Проверяем наличие записи в siteDomain
    const [record] = await this.db
      .select({
        id: schema.siteDomain.id,
        status: schema.siteDomain.status,
      })
      .from(schema.siteDomain)
      .where(
        and(
          eq(schema.siteDomain.siteId, params.siteId),
          eq(schema.siteDomain.domain, params.domain),
        ),
      );
    if (!record) return false;

    // Верификация делегирована domain-сервису.
    // switchDomain будет вызван автоматически через событие domain_ready.
    return record.status === "verified";
  }

  async publish(params: {
    tenantId: string;
    siteId: string;
    mode?: "draft" | "production";
    /** Кто нажал «Опубликовать»: идёт в событие сборщику (`publishedBy`) и в журнал; системные вызовы — без него. */
    actorUserId?: string;
  }) {
    const site = await this.get(params.tenantId, params.siteId);
    if (!site) throw new Error("site_not_found");

    let coolifyAppUuid = site.coolifyAppUuid;
    let finalUrl = site.publicUrl;

    // 1. Определить публичный URL (если не установлен — генерируем subdomain).
    // Фикс 25.10: поддомен выдаёт domain-сервис по (tenantId, siteId) — каждому
    // магазину организации свой. Локальная генерация от tenantId давала второму
    // магазину адрес первого.
    if (!finalUrl) {
      const domainResult = await this.domainClient.generateSubdomain(
        params.tenantId,
        params.siteId,
      );
      const subdomain = domainResult.name;
      const slug = this.storage.extractSubdomainSlug(subdomain);
      finalUrl = this.storage.getSitePublicUrlBySubdomain(subdomain);

      await this.db
        .update(schema.site)
        .set({
          publicUrl: finalUrl,
          ...(!site.domainId ? { domainId: domainResult.id } : {}),
          ...(!site.storageSlug ? { storageSlug: slug } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.site.id, params.siteId),
            eq(schema.site.tenantId, params.tenantId),
          ),
        );

      this.logger.log(
        `Generated subdomain on publish: ${subdomain}, publicUrl: ${finalUrl}`,
      );
    }

    const effectiveStorageSlug =
      site.storageSlug ?? this.storage.extractSubdomainSlug(finalUrl!);
    // Магазин новой темы собирает сборщик витрин (блок 6), а его временный
    // домен ведёт в раздачу новых тем (владелец 11.10).
    const newTheme = await this.isNewThemeShop(params.siteId);

    // 2. Fire Coolify app creation in background (parallel with build)
    let coolifyPromise: Promise<void> | null = null;
    if (!coolifyAppUuid && finalUrl && this.deployments.centralProxyEnabled) {
      // Phase 3: central proxy — никакого per-site Coolify-app. Пишем Traefik
      // dynamic-роутер на общий прокси и помечаем сайт sentinel'ом, чтобы
      // провижн-шедулер не считал его «осиротевшим» и не плодил контейнер.
      coolifyPromise = (async () => {
        try {
          await this.deployments.ensureCentralRouter(effectiveStorageSlug, {
            newTheme,
          });
          coolifyAppUuid = CENTRAL_PROXY_APP_SENTINEL;
          await this.db
            .update(schema.site)
            .set({ coolifyAppUuid, updatedAt: new Date() })
            .where(
              and(
                eq(schema.site.id, params.siteId),
                eq(schema.site.tenantId, params.tenantId),
              ),
            );
          this.logger.log(
            `Central proxy: ensured Traefik router for ${buildSiteHost(effectiveStorageSlug)} (no per-site app)`,
          );
        } catch (e) {
          this.logger.warn(
            `Central proxy router ensure failed: ${e instanceof Error ? e.message : e}`,
          );
        }
      })();
    } else if (!coolifyAppUuid && finalUrl) {
      coolifyPromise = (async () => {
        try {
          const projectUuid =
            site.coolifyProjectUuid ||
            (await this.getOrCreateTenantProject(params.tenantId));

          if (!projectUuid) {
            this.logger.warn(
              "Failed to get Coolify project, skipping Coolify app creation",
            );
            return;
          }

          const sitePath = `sites/${effectiveStorageSlug}`;

          this.logger.log(
            `Creating Coolify static site app for ${buildSiteHost(effectiveStorageSlug)}`,
          );
          const coolifyResult = await this.callCoolify<{
            success: boolean;
            appUuid?: string;
            url?: string;
            message?: string;
          }>("coolify.create_static_site_app", {
            projectUuid,
            name: `site-${effectiveStorageSlug}`,
            subdomain: buildSiteHost(effectiveStorageSlug),
            sitePath,
          });

          if (coolifyResult.success && coolifyResult.appUuid) {
            coolifyAppUuid = coolifyResult.appUuid;
            await this.db
              .update(schema.site)
              .set({
                coolifyAppUuid,
                coolifyProjectUuid: projectUuid,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.site.id, params.siteId),
                  eq(schema.site.tenantId, params.tenantId),
                ),
              );
            this.logger.log(
              `Created Coolify app ${coolifyAppUuid} in project ${projectUuid} for site ${params.siteId}`,
            );
          }
        } catch (e) {
          this.logger.warn(
            `Failed to create Coolify app (site will still be built): ${e instanceof Error ? e.message : e}`,
          );
        }
      })();
    } else if (newTheme && finalUrl && this.deployments.centralProxyEnabled) {
      // Маршрут нынешних тем переписывает перевыкладка (DeploymentsService.deploy),
      // а у магазина новой темы её нет — маршрут его временного домена пишет
      // каждая публикация: так он переходит в раздачу новых тем и после смены темы.
      coolifyPromise = this.deployments
        .ensureCentralRouter(effectiveStorageSlug, { newTheme })
        .then(
          () => undefined,
          (e: unknown) =>
            this.logger.warn(
              `New theme router ensure failed: ${e instanceof Error ? e.message : e}`,
            ),
        );
    }

    // 3. Build: queued (async) or synchronous depending on feature flags
    const queueEnabled =
      (process.env.BUILD_QUEUE_CONSUMER_ENABLED ?? "false").toLowerCase() ===
      "true";

    if (queueEnabled) {
      // === QUEUED BUILD PATH ===
      let priority = 1;
      try {
        const entitlements = await this.billingClient.getEntitlements(
          params.tenantId,
        );
        const plan = (entitlements.planName ?? "").toLowerCase();
        priority = plan && plan !== "free" && plan !== "trial" ? 10 : 1;
      } catch {
        // Default to low priority on billing error
      }

      // Wait for Coolify app creation before returning to avoid race with migrateOrphanedSites
      if (coolifyPromise) {
        await coolifyPromise;
      }

      // Магазин новой темы собирает сборщик витрин (блок 6): событие уходит
      // после записи статуса и адреса ниже, ответ — номер его сборки.
      if (!newTheme)
        await this.buildQueue.queueBuild({
          tenantId: params.tenantId,
          siteId: params.siteId,
          mode: params.mode,
          priority,
          trigger: "publish",
        });

      await this.db
        .update(schema.site)
        .set({
          status: "published",
          ...(finalUrl ? { publicUrl: finalUrl } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.site.id, params.siteId),
            eq(schema.site.tenantId, params.tenantId),
          ),
        );

      const queuedBuildId = newTheme
        ? await this.storefrontBuildId(params.siteId, params.actorUserId)
        : "queued";

      this.events.emit("sites.site.published", {
        tenantId: params.tenantId,
        siteId: params.siteId,
        url: finalUrl,
        queued: true,
      });

      // PR5: activity-log fan-out (queued-build path). Owner-facing
      // journal records the publish moment; the build itself completes
      // asynchronously in the worker.
      this.activityLogPublisher?.emit({
        sourceService: "site-gen",
        category: "site",
        action: "published",
        severity: "info",
        organizationId: params.tenantId,
        siteId: params.siteId,
        actorType: "user",
        actorUserId: params.actorUserId ?? null,
        objectType: "site",
        objectId: params.siteId,
        objectRef: finalUrl ?? null,
        payload: {
          meta: {
            url: finalUrl ?? null,
            queued: true,
            buildId: queuedBuildId,
          },
        },
      });

      this.logger.log(
        `Published site ${params.siteId} (queued build, priority=${priority}) at ${finalUrl}`,
      );
      return {
        url: finalUrl,
        buildId: queuedBuildId,
        artifactUrl: "",
        queued: true,
      };
    }

    // === SYNCHRONOUS BUILD PATH (legacy) ===
    // Магазин новой темы собирает сборщик витрин (блок 6): старой сборки и
    // перевыкладки nginx нет, событие уходит после записи статуса ниже.
    // Build runs in parallel with Coolify app creation
    const built = newTheme
      ? { buildId: "", artifactUrl: "" }
      : await this.generator.build({
          tenantId: params.tenantId,
          siteId: params.siteId,
          mode: params.mode,
        });
    const { artifactUrl } = built;

    // Wait for Coolify creation to finish (if it was running)
    if (coolifyPromise) {
      await coolifyPromise;
    }

    // Trigger Coolify nginx redeploy so the running container picks up the
    // freshly built artifact from MinIO. Без этого build пишет файлы в bucket,
    // но nginx serves старый snapshot до restart (live визуально не обновляется
    // даже после успешной публикации).
    if (coolifyAppUuid && !newTheme) {
      try {
        await this.deployments.deploy({
          tenantId: params.tenantId,
          siteId: params.siteId,
          buildId: built.buildId,
          artifactUrl,
        });
      } catch (e) {
        this.logger.warn(
          `Coolify nginx redeploy failed (build OK but live not updated): ${e instanceof Error ? e.message : e}`,
        );
      }
    }

    // Обновить статус сайта + publicUrl. Указатель текущей ревизии НЕ трогаем
    // (этап 2): сборка и так собирала текущую, а автосейв, записанный во
    // время сборки, иначе молча перестал бы быть текущим. Двигает указатель
    // только порт StoreContent.
    await this.db
      .update(schema.site)
      .set({
        status: "published",
        ...(finalUrl ? { publicUrl: finalUrl } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.site.id, params.siteId),
          eq(schema.site.tenantId, params.tenantId),
        ),
      );

    const buildId = newTheme
      ? await this.storefrontBuildId(params.siteId, params.actorUserId)
      : built.buildId;

    this.events.emit("sites.site.published", {
      tenantId: params.tenantId,
      siteId: params.siteId,
      buildId,
      url: finalUrl,
    });

    // PR5: activity-log fan-out (synchronous-build legacy path). Mirrors
    // the same envelope as the queued path so the journal looks identical
    // regardless of which build branch ran.
    this.activityLogPublisher?.emit({
      sourceService: "site-gen",
      category: "site",
      action: "published",
      severity: "info",
      organizationId: params.tenantId,
      siteId: params.siteId,
      actorType: "user",
      actorUserId: params.actorUserId ?? null,
      objectType: "site",
      objectId: params.siteId,
      objectRef: finalUrl ?? null,
      payload: {
        meta: {
          url: finalUrl ?? null,
          buildId,
        },
      },
    });

    this.logger.log(`Published site ${params.siteId} at ${finalUrl}`);
    return { url: finalUrl, buildId, artifactUrl };
  }

  /**
   * Публикация магазина новой темы — с очередью и без: событие сборщику витрин
   * (блок 6) и номер его сборки строкой. Сборщик не ответил за
   * STOREFRONT_BUILD_REPLY_MS (по умолчанию 3 с) — "queued": событие уже в его
   * очереди, магазин соберётся, когда сборщик до него дойдёт.
   */
  private async storefrontBuildId(
    siteId: string,
    publishedBy?: string,
  ): Promise<string> {
    const build = await this.storefrontHandoff?.requestBuild(
      siteId,
      "SitesDomainService.publish",
      publishedBy,
    );
    return typeof build === "number" ? String(build) : "queued";
  }

  // Revisions API — тонкие обёртки (R1, `merfy-mcp/docs/plans/2026-09-30-
  // revisions-clean.md`): сайт по tenantId ищет ЭТОТ сервис (как и раньше,
  // порт своего SELECT по schema.site не делает — см. store-content.port.ts),
  // сама работа с таблицей ревизий — в content/ (store-content.service.ts,
  // document.adapter.ts). Обёртки остаются: RPC-контроллер
  // (sites.microservice.controller.ts) и тесты собирают его напрямую с ОДНИМ
  // аргументом (SitesDomainService) — без обёрток пришлось бы менять сигнатуру
  // конструктора контроллера и переписывать эти тесты (вне объёма ревизий).
  async listRevisions(
    tenantId: string,
    siteId: string,
    limit = 50,
    before?: HistoryCursor,
  ) {
    const site = await this.get(tenantId, siteId);
    if (!site) throw new Error("site_not_found");
    return this.storeContent.history(siteId, {
      site: toStoreContentSite(site),
      limit,
      before,
    });
  }

  /** Разница двух версий (R3) — список операций движка (см. content/operations). */
  async diffRevisions(tenantId: string, siteId: string, from: string, to: string) {
    const site = await this.get(tenantId, siteId);
    if (!site) throw new Error("site_not_found");
    return this.storeContent.diff(siteId, from, to, {
      site: toStoreContentSite(site),
    });
  }

  async getRevision(tenantId: string, siteId: string, revisionId: string) {
    const site = await this.get(tenantId, siteId);
    if (!site) throw new Error("site_not_found");
    const item = await this.storeContent.get(siteId, revisionId, {
      site: toStoreContentSite(site),
    });
    return { item };
  }

  /**
   * Канон темы (создание магазина, сага рождения, смена темы) — см.
   * `content/canon.ts`. Публичный с этапа 3: тот же источник у `reserve()`/
   * `update()` здесь и у команды `SetTheme` (src/store/).
   */
  async buildInitialRevision(themeId: string): Promise<any> {
    return this.storeContent.buildInitialRevision(themeId);
  }

  async createRevision(params: {
    tenantId: string;
    siteId: string;
    data: any;
    meta?: any;
    actorUserId?: string;
    setCurrent?: boolean;
    expectedCurrentRevisionId?: string | null;
    /**
     * B17: включает серверный фильтр сида (revision-write-filter). Ставится
     * ТОЛЬКО на внешнем пути сохранения (конструктор → sites.revisions.create).
     * Внутренние вызовы (создание сайта, reseed при смене темы) пишут
     * эталонный контент темы намеренно и фильтроваться не должны.
     */
    filterSeededPages?: boolean;
    /**
     * База записи — ревизия, которую видел пишущий (этап 2, И2). Задана —
     * запись от базы: устарела → слияние по `mergePolicy`. Не задана — запись
     * вслепую (создание магазина, пересев при смене темы), где
     * `expectedCurrentRevisionId` — прежний жёсткий CAS (до этапа 2).
     */
    base?: string | null;
    actor?: WriteActor;
    source?: WriteSource;
    mergePolicy?: StaleBasePolicy;
    /** Ключ от повторов записи (К3): повтор отдаёт сохранённый ответ с `replayed: true`. */
    idempotencyKey?: string;
    /**
     * Запись из конструктора/MCP: база — ревизия, которую видел клиент.
     * Слияние или жёсткий CAS выбирает сам сервис по теме магазина (nova —
     * всегда слияние; прочие — по флагу шлюза), см.
     * `content/constructor-stale-base.ts`. Заменяет `base`/`expectedCurrentRevisionId`.
     */
    constructorBase?: {
      seen: string | null | undefined;
      mergeOnStale: boolean;
    };
  }) {
    const site = await this.get(params.tenantId, params.siteId);
    if (!site) throw new Error("site_not_found");
    const { constructorBase, ...rest } = params;
    return this.storeContent.createRevision(params.siteId, {
      ...rest,
      ...(constructorBase
        ? constructorStaleBase(
            site.themeId,
            constructorBase.mergeOnStale,
            constructorBase.seen,
            params.actor,
          )
        : {}),
      site: toStoreContentSite(site),
    });
  }

  /**
   * Откат (этап 2, И6): новая ревизия — ТОЧНАЯ копия выбранной версии, со
   * сверкой «текущая = та, что видел клиент» — см. `content/document.
   * adapter.ts` (`rollback`). Сменилась (автосейв успел раньше) — `revision_
   * conflict` (409), в базе ничего нового. Выбранная версия и так текущая —
   * ничего не пишется.
   */
  async setCurrentRevision(params: {
    tenantId: string;
    siteId: string;
    revisionId: string;
    actorUserId?: string;
    /**
     * База отката — текущая ревизия, которую видел клиент (шлюз начнёт
     * передавать в 2.5). Не передана — текущая на момент чтения. `null` —
     * «ревизии нет»: явное значение, не подменяется текущей.
     */
    base?: string | null;
    /** Кто откатывает (К1): агент ставит свои метки вместо `merchant/rollback`. */
    writer?: Writer;
  }) {
    const site = await this.get(params.tenantId, params.siteId);
    if (!site) throw new Error("site_not_found");
    return this.storeContent.rollback(params.siteId, {
      ...params,
      site: toStoreContentSite(site),
    });
  }

  /**
   * Отменить записи агента с ревизии `since`, не трогая правки мерчанта
   * (этап 6 Визи, Ч2) — см. `content/undo-agent.ts`. Одна новая ревизия
   * (`actor: agent`, тот же `source`, `restoredFrom: since`) или «ничего не
   * изменилось» (`revisionId: null`).
   */
  async undoAgentRevisions(params: {
    tenantId: string;
    siteId: string;
    since: string;
    source: WriteSource;
    scope?: UndoScope;
    actorUserId?: string;
    idempotencyKey?: string;
  }) {
    const site = await this.get(params.tenantId, params.siteId);
    if (!site) throw new Error("site_not_found");
    const { siteId, ...rest } = params;
    return this.storeContent.undoAgent(siteId, {
      ...rest,
      site: toStoreContentSite(site),
    });
  }

  async freezeTenant(tenantId: string) {
    const now = new Date();
    const res = await this.db
      .update(schema.site)
      .set({
        prevStatus: sql`${schema.site.status}` as any,
        status: "frozen",
        frozenAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.site.tenantId, tenantId),
          sql`${schema.site.deletedAt} IS NULL`,
          sql`${schema.site.status} != 'frozen'`,
        ),
      )
      .returning({
        id: schema.site.id,
        coolifyAppUuid: schema.site.coolifyAppUuid,
      });
    this.events.emit("sites.tenant.frozen", { tenantId, count: res.length });

    // Best-effort включить maintenance у провайдера для всех сайтов (параллельно)
    const sitesWithCoolify = res.filter(
      (row) =>
        row.coolifyAppUuid &&
        row.coolifyAppUuid !== CENTRAL_PROXY_APP_SENTINEL,
    );
    if (sitesWithCoolify.length > 0) {
      const results = await Promise.allSettled(
        sitesWithCoolify.map((row) =>
          this.callCoolify("coolify.toggle_maintenance", {
            appUuid: row.coolifyAppUuid,
            enabled: true,
          }),
        ),
      );
      const failed = results.filter((r) => r.status === "rejected").length;
      if (failed > 0) {
        this.logger.warn(
          `freezeTenant: ${failed}/${sitesWithCoolify.length} Coolify maintenance toggles failed`,
        );
      } else {
        this.logger.log(
          `freezeTenant: enabled maintenance for ${sitesWithCoolify.length} sites`,
        );
      }
    }

    return { affected: res.length };
  }

  async unfreezeTenant(tenantId: string) {
    const res = await this.db
      .update(schema.site)
      .set({
        status: sql`COALESCE(${schema.site.prevStatus}, 'draft')`,
        prevStatus: null as any,
        frozenAt: null as any,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.site.tenantId, tenantId),
          eq(schema.site.status, "frozen"),
        ),
      )
      .returning({
        id: schema.site.id,
        coolifyAppUuid: schema.site.coolifyAppUuid,
        publicUrl: schema.site.publicUrl,
        storageSlug: schema.site.storageSlug,
      });
    this.events.emit("sites.tenant.unfrozen", { tenantId, count: res.length });

    // Best-effort: отключить maintenance mode и перезапустить контейнеры
    const sitesWithCoolify = res.filter(
      (row) =>
        row.coolifyAppUuid &&
        row.coolifyAppUuid !== CENTRAL_PROXY_APP_SENTINEL,
    );
    if (sitesWithCoolify.length > 0) {
      // 1. Сначала отключаем maintenance mode (включённый при заморозке)
      const maintenanceResults = await Promise.allSettled(
        sitesWithCoolify.map((row) =>
          this.callCoolify("coolify.toggle_maintenance", {
            appUuid: row.coolifyAppUuid,
            enabled: false,
          }),
        ),
      );
      const maintenanceFailed = maintenanceResults.filter(
        (r) => r.status === "rejected",
      ).length;
      if (maintenanceFailed > 0) {
        this.logger.warn(
          `unfreezeTenant: ${maintenanceFailed}/${sitesWithCoolify.length} Coolify maintenance toggles failed`,
        );
      } else {
        this.logger.log(
          `unfreezeTenant: disabled maintenance for ${sitesWithCoolify.length} sites`,
        );
      }

      // 2. Перезапускаем контейнеры (на случай если они были остановлены или в плохом состоянии)
      const restartResults = await Promise.allSettled(
        sitesWithCoolify.map((row) =>
          this.callCoolify("coolify.restart_application", {
            appUuid: row.coolifyAppUuid,
          }),
        ),
      );
      const restartFailed = restartResults.filter(
        (r) => r.status === "rejected",
      ).length;
      if (restartFailed > 0) {
        this.logger.warn(
          `unfreezeTenant: ${restartFailed}/${sitesWithCoolify.length} Coolify restarts failed`,
        );
      } else {
        this.logger.log(
          `unfreezeTenant: restarted ${sitesWithCoolify.length} site containers`,
        );
      }
    }

    // Best-effort: проверить наличие контента и сгенерировать если отсутствует
    if (res.length > 0 && (await this.storage.isEnabled())) {
      const buildPromises = res.map(async (site) => {
        try {
          const prefix = site.storageSlug
            ? `sites/${site.storageSlug}/`
            : site.publicUrl
              ? this.storage.getSitePrefixBySubdomain(site.publicUrl)
              : `sites/${tenantId}/${site.id}/`;

          // Проверяем наличие index.html
          const check = await this.storage.checkSiteFiles(prefix);
          if (!check.hasIndex) {
            this.logger.log(
              `unfreezeTenant: site ${site.id} has no content, triggering build...`,
            );
            const buildResult = await this.generator.build({
              tenantId,
              siteId: site.id,
              mode: "production",
            });
            this.logger.log(
              `unfreezeTenant: built site ${site.id}, artifact: ${buildResult.artifactUrl}`,
            );
            return { siteId: site.id, built: true };
          }
          return { siteId: site.id, built: false, reason: "content_exists" };
        } catch (e) {
          this.logger.warn(
            `unfreezeTenant: failed to check/build site ${site.id}: ${e instanceof Error ? e.message : e}`,
          );
          return { siteId: site.id, built: false, error: true };
        }
      });

      const buildResults = await Promise.allSettled(buildPromises);
      const builtCount = buildResults.filter(
        (r) => r.status === "fulfilled" && r.value.built,
      ).length;
      if (builtCount > 0) {
        this.logger.log(
          `unfreezeTenant: auto-built ${builtCount}/${res.length} sites without content`,
        );
      }
    }

    // Автопубликация draft сайтов ТОЛЬКО при реальной разморозке (frozen→live
    // этим вызовом). Раньше вызов был безусловным и на каждом reconcile-тике
    // форс-публиковал намеренные черновики любого live-тенанта; для погашенного
    // canceled/suspended он теперь недостижим (reconcile в unfreeze-ветку не идёт).
    if (res.length > 0) {
      await this.autoPublishDraftSites(tenantId);
    }

    return { affected: res.length };
  }

  /**
   * Автоматически публикует все draft сайты тенанта.
   * Вызывается при разморозке (активации подписки).
   */
  async autoPublishDraftSites(tenantId: string) {
    try {
      // Находим все draft сайты тенанта
      const draftSites = await this.db
        .select({
          id: schema.site.id,
          name: schema.site.name,
          publicUrl: schema.site.publicUrl,
        })
        .from(schema.site)
        .where(
          and(
            eq(schema.site.tenantId, tenantId),
            eq(schema.site.status, "draft"),
            sql`${schema.site.deletedAt} IS NULL`,
          ),
        );

      if (draftSites.length === 0) {
        this.logger.debug(
          `autoPublishDraftSites: no draft sites for tenant ${tenantId}`,
        );
        return { published: 0 };
      }

      this.logger.log(
        `autoPublishDraftSites: publishing ${draftSites.length} draft sites for tenant ${tenantId}`,
      );

      const publishResults = await Promise.allSettled(
        draftSites.map(async (site) => {
          try {
            await this.publish({
              tenantId,
              siteId: site.id,
              mode: "production",
            });
            this.logger.log(
              `autoPublishDraftSites: published site ${site.id} (${site.name})`,
            );
            return { siteId: site.id, success: true };
          } catch (e) {
            this.logger.warn(
              `autoPublishDraftSites: failed to publish site ${site.id}: ${e instanceof Error ? e.message : e}`,
            );
            return { siteId: site.id, success: false };
          }
        }),
      );

      const successCount = publishResults.filter(
        (r) => r.status === "fulfilled" && r.value.success,
      ).length;

      this.logger.log(
        `autoPublishDraftSites: published ${successCount}/${draftSites.length} sites for tenant ${tenantId}`,
      );

      return { published: successCount, total: draftSites.length };
    } catch (e) {
      this.logger.error(
        `autoPublishDraftSites error: ${e instanceof Error ? e.message : e}`,
      );
      return { published: 0, error: true };
    }
  }

  /**
   * Получает или создаёт Coolify Project для тенанта.
   *
   * Каждая компания (tenant) получает отдельный Project в Coolify.
   * Это обеспечивает изоляцию сайтов разных компаний.
   *
   * @param tenantId - UUID тенанта
   * @param companyName - название компании (опционально, для именования проекта)
   * @returns UUID Coolify Project
   */
  async getOrCreateTenantProject(
    tenantId: string,
    companyName?: string,
  ): Promise<string> {
    // 1. Проверяем локальный кэш в БД
    const [cached] = await this.db
      .select({
        coolifyProjectUuid: schema.tenantProject.coolifyProjectUuid,
      })
      .from(schema.tenantProject)
      .where(eq(schema.tenantProject.tenantId, tenantId))
      .limit(1);

    if (cached?.coolifyProjectUuid) {
      this.logger.debug(
        `Found cached project ${cached.coolifyProjectUuid} for tenant ${tenantId}`,
      );
      return cached.coolifyProjectUuid;
    }

    // 2. Создаём или находим проект в Coolify через RPC
    const projectName = companyName || `tenant-${tenantId.slice(0, 8)}`;
    const rpcResult = await this.callCoolify<{
      success: boolean;
      projectUuid?: string;
      message?: string;
    }>("coolify.get_or_create_project", { tenantId, companyName: projectName });

    if (!rpcResult.success || !rpcResult.projectUuid) {
      throw new Error(rpcResult.message || "coolify_project_create_failed");
    }

    const coolifyProjectUuid = rpcResult.projectUuid;

    // 3. Сохраняем в локальный кэш
    await this.db
      .insert(schema.tenantProject)
      .values({
        id: randomUUID(),
        tenantId,
        coolifyProjectUuid,
        coolifyProjectName: projectName,
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: schema.tenantProject.tenantId,
        set: { coolifyProjectUuid, coolifyProjectName: projectName },
      });

    this.logger.log(
      `Created/found Coolify project ${coolifyProjectUuid} for tenant ${tenantId}`,
    );
    return coolifyProjectUuid;
  }

  /**
   * Проверяет доступность сайта для публичного доступа.
   */
  async checkSiteAvailability(tenantId: string, siteId: string) {
    const site = await this.fetchSiteForAvailabilityCheck(tenantId, siteId);
    if (!site) {
      return this.buildUnavailableResponse("site_not_found");
    }

    const entitlements = await this.billingClient.getEntitlements(tenantId);
    const checks = {
      // Key on the storefront-suspend signal ({frozen, canceled}), not raw
      // `frozen` — which is false for a terminal `canceled`, so this endpoint
      // reported a churned storefront as available (and, once frozen, gave the
      // wrong 'site_not_published' reason instead of the suspend reason).
      billingAllowed: !isStorefrontSuspended(entitlements),
      isPublished: site.status === "published",
      isDeployed: Boolean(site.coolifyAppUuid),
    };

    const reason = this.determineUnavailabilityReason(checks);
    const available = reason === undefined;

    return {
      available,
      exists: true,
      ...checks,
      publicUrl: site.publicUrl,
      reason,
    };
  }

  private async fetchSiteForAvailabilityCheck(
    tenantId: string,
    siteId: string,
  ) {
    const [site] = await this.db
      .select({
        id: schema.site.id,
        status: schema.site.status,
        publicUrl: schema.site.publicUrl,
        coolifyAppUuid: schema.site.coolifyAppUuid,
      })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      )
      .limit(1);

    return site ?? null;
  }

  private determineUnavailabilityReason(checks: {
    billingAllowed: boolean;
    isPublished: boolean;
    isDeployed: boolean;
  }): string | undefined {
    if (!checks.billingAllowed) return "account_frozen";
    if (!checks.isPublished) return "site_not_published";
    if (!checks.isDeployed) return "site_not_deployed";
    return undefined;
  }

  private buildUnavailableResponse(reason: string) {
    return {
      available: false,
      exists: false,
      billingAllowed: false,
      isPublished: false,
      isDeployed: false,
      publicUrl: null,
      reason,
    };
  }

  /**
   * Выполняет HTTP health check сайта — проверяет что publicUrl отвечает HTTP 200.
   * Возвращает { available, statusCode, latencyMs }.
   */
  async healthCheck(
    tenantId: string,
    siteId: string,
  ): Promise<{
    available: boolean;
    statusCode?: number;
    latencyMs: number;
    publicUrl: string | null;
    error?: string;
  }> {
    const site = await this.fetchSiteForAvailabilityCheck(tenantId, siteId);
    if (!site) {
      return {
        available: false,
        latencyMs: 0,
        publicUrl: null,
        error: "site_not_found",
      };
    }

    if (!site.publicUrl) {
      return {
        available: false,
        latencyMs: 0,
        publicUrl: null,
        error: "no_public_url",
      };
    }

    const start = Date.now();
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000); // 10s timeout

      const response = await fetch(site.publicUrl, {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent": "Merfy-HealthCheck/1.0",
        },
      });

      clearTimeout(timeout);
      const latencyMs = Date.now() - start;

      return {
        available: response.ok,
        statusCode: response.status,
        latencyMs,
        publicUrl: site.publicUrl,
      };
    } catch (e: any) {
      const latencyMs = Date.now() - start;
      const errorMessage =
        e?.name === "AbortError"
          ? "timeout"
          : (e?.cause?.code ?? e?.message ?? "fetch_failed");

      this.logger.warn(
        `Health check failed for site ${siteId}: ${errorMessage}`,
      );

      return {
        available: false,
        latencyMs,
        publicUrl: site.publicUrl,
        error: errorMessage,
      };
    }
  }

  /**
   * Bulk health check — проверяет все сайты тенанта.
   * Возвращает сводку и детализацию по каждому сайту.
   */
  async healthCheckAll(tenantId: string): Promise<{
    total: number;
    healthy: number;
    unhealthy: number;
    sites: Array<{
      siteId: string;
      name: string;
      status: string;
      available: boolean;
      publicUrl: string | null;
      latencyMs?: number;
      error?: string;
    }>;
  }> {
    // Получаем все сайты тенанта
    const sites = await this.db
      .select({
        id: schema.site.id,
        name: schema.site.name,
        status: schema.site.status,
        publicUrl: schema.site.publicUrl,
      })
      .from(schema.site)
      .where(eq(schema.site.tenantId, tenantId));

    const results: Array<{
      siteId: string;
      name: string;
      status: string;
      available: boolean;
      publicUrl: string | null;
      latencyMs?: number;
      error?: string;
    }> = [];

    let healthy = 0;
    let unhealthy = 0;

    for (const site of sites) {
      // Только опубликованные сайты проверяем через HTTP
      if (site.status === "published" && site.publicUrl) {
        const check = await this.healthCheck(tenantId, site.id);
        results.push({
          siteId: site.id,
          name: site.name,
          status: site.status,
          available: check.available,
          publicUrl: site.publicUrl,
          latencyMs: check.latencyMs,
          error: check.error,
        });
        if (check.available) {
          healthy++;
        } else {
          unhealthy++;
        }
      } else {
        // Не опубликованные — считаем unavailable, но не ошибкой
        results.push({
          siteId: site.id,
          name: site.name,
          status: site.status,
          available: false,
          publicUrl: site.publicUrl,
          error: site.status === "frozen" ? "frozen" : "not_published",
        });
        unhealthy++;
      }
    }

    return {
      total: sites.length,
      healthy,
      unhealthy,
      sites: results,
    };
  }

  /**
   * Очищает mock данные из кэша tenant_project и сбрасывает coolifyProjectUuid в сайтах.
   */
  async clearMockCache(): Promise<void> {
    // Удаляем mock записи из tenant_project
    await this.db
      .delete(schema.tenantProject)
      .where(
        sql`${schema.tenantProject.coolifyProjectUuid} LIKE 'mock-project-%'`,
      );

    // Сбрасываем mock coolifyProjectUuid в сайтах. Только у старых магазинов
    // (lifecycle IS NULL): строки саги рождения ведёт доводчик (этап 3, И7), и
    // готовый магазин с обнулённым проектом он бы уже не подобрал.
    await this.db
      .update(schema.site)
      .set({ coolifyProjectUuid: null, updatedAt: new Date() })
      .where(
        sql`${schema.site.coolifyProjectUuid} LIKE 'mock-project-%' AND ${schema.site.lifecycle} IS NULL`,
      );

    this.logger.log("Cleared all mock cache data");
  }

  /**
   * Миграция: создаёт subdomain и Coolify проект для сайтов без publicUrl или coolifyProjectUuid.
   * Вызывается один раз для исправления сайтов, созданных до фикса DomainModule.
   */
  async migrateOrphanedSites(): Promise<{
    migrated: number;
    failed: number;
    details: string[];
  }> {
    const details: string[] = [];
    let migrated = 0;
    let failed = 0;

    // Сначала очищаем mock кэш
    await this.clearMockCache();

    // Находим сайты без domainId, coolifyProjectUuid ИЛИ coolifyAppUuid.
    // domainId — authoritative marker: publicUrl/storageSlug derive from the
    // domain record, so `domainId IS NULL` covers all not-yet-provisioned cases
    // (including sites reserved by the async signup flow).
    // Только старые магазины (`lifecycle IS NULL`): магазины, рождённые командой
    // CreateStore, ведёт доводчик саги (src/store/lifecycle/) — reaper и
    // доводчик не делят строки (этап 3, И7).
    const orphanedSites = await this.db
      .select({
        id: schema.site.id,
        tenantId: schema.site.tenantId,
        name: schema.site.name,
        publicUrl: schema.site.publicUrl,
        storageSlug: schema.site.storageSlug,
        coolifyProjectUuid: schema.site.coolifyProjectUuid,
        coolifyAppUuid: schema.site.coolifyAppUuid,
      })
      .from(schema.site)
      .where(
        sql`${schema.site.deletedAt} IS NULL AND ${schema.site.lifecycle} IS NULL AND ${schema.site.coolifyAppUuid} IS DISTINCT FROM ${CENTRAL_PROXY_APP_SENTINEL} AND (${schema.site.domainId} IS NULL OR ${schema.site.coolifyProjectUuid} IS NULL OR ${schema.site.coolifyAppUuid} IS NULL)`,
      );

    this.logger.log(
      `Found ${orphanedSites.length} sites to migrate (no domainId, coolifyProjectUuid, or coolifyAppUuid)`,
    );

    for (const site of orphanedSites) {
      try {
        const updates: Partial<typeof schema.site.$inferInsert> = {
          updatedAt: new Date(),
        };

        // 1. Генерируем subdomain если нет
        if (!site.publicUrl) {
          const domainResult = await this.domainClient.generateSubdomain(
            site.tenantId,
            site.id,
          );
          const subdomain = domainResult.name;
          const publicUrl = this.storage.getSitePublicUrlBySubdomain(subdomain);
          updates.domainId = domainResult.id;
          updates.publicUrl = publicUrl;
          updates.storageSlug = this.storage.extractSubdomainSlug(subdomain);
          this.logger.log(
            `Site ${site.id}: generated subdomain ${subdomain}, publicUrl: ${publicUrl}`,
          );
        }

        // 2. Создаём Coolify проект если нет. NB: project — это лишь группировка
        // в Coolify (без контейнера), безвреден и в central-proxy режиме. Back-fill
        // реального project'а ГАСИТ churn от clearMockCache: иначе mock-project
        // сайты вечно числятся орфанами по `coolify_project_uuid IS NULL`.
        let projectUuid = site.coolifyProjectUuid;
        if (!projectUuid) {
          projectUuid = await this.getOrCreateTenantProject(
            site.tenantId,
            site.name,
          );
          updates.coolifyProjectUuid = projectUuid;
          this.logger.log(
            `Site ${site.id}: created Coolify project ${projectUuid}`,
          );
        }

        // 3. Создаём Coolify Application (nginx-minio-proxy) если нет
        // Re-read from DB to avoid race with concurrent publish()
        const freshSite = await this.db
          .select({ coolifyAppUuid: schema.site.coolifyAppUuid })
          .from(schema.site)
          .where(eq(schema.site.id, site.id))
          .then((r) => r[0]);
        const currentCoolifyAppUuid = freshSite?.coolifyAppUuid || site.coolifyAppUuid;

        const finalPublicUrl = site.publicUrl || updates.publicUrl;
        const slug = site.storageSlug || updates.storageSlug
          || (finalPublicUrl ? this.storage.extractSubdomainSlug(finalPublicUrl) : null);
        if (!currentCoolifyAppUuid) {
          // Общий с шагом `route` саги рождения код (этап 3): роутер
          // центрального прокси или per-site app. Провал — без app, reaper
          // повторит на следующем тике, как и раньше.
          const hosting = await this.resolveSiteHosting({
            siteId: site.id,
            slug,
            projectUuid,
          });
          if (hosting.coolifyAppUuid)
            updates.coolifyAppUuid = hosting.coolifyAppUuid;
        }

        // 4. Обновляем сайт
        await this.db
          .update(schema.site)
          .set(updates)
          .where(eq(schema.site.id, site.id));

        migrated++;
        details.push(
          `✓ Site ${site.id} (${site.name}): migrated, publicUrl=${finalPublicUrl}, coolifyProject=${projectUuid}, coolifyApp=${updates.coolifyAppUuid || site.coolifyAppUuid || "N/A"}`,
        );
      } catch (e) {
        failed++;
        const error = e instanceof Error ? e.message : String(e);
        details.push(`✗ Site ${site.id} (${site.name}): ${error}`);
        this.logger.error(`Failed to migrate site ${site.id}: ${error}`);
      }
    }

    this.logger.log(
      `Migration complete: ${migrated} migrated, ${failed} failed`,
    );
    return { migrated, failed, details };
  }

  /**
   * Диагностика состояния сайтов для отладки.
   */
  async debugSitesState() {
    const sites = await this.db
      .select({
        id: schema.site.id,
        tenantId: schema.site.tenantId,
        name: schema.site.name,
        status: schema.site.status,
        publicUrl: schema.site.publicUrl,
        coolifyProjectUuid: schema.site.coolifyProjectUuid,
        coolifyAppUuid: schema.site.coolifyAppUuid,
        deletedAt: schema.site.deletedAt,
      })
      .from(schema.site);

    const summary = {
      total: sites.length,
      active: sites.filter((s) => !s.deletedAt).length,
      deleted: sites.filter((s) => s.deletedAt).length,
      withPublicUrl: sites.filter((s) => s.publicUrl && !s.deletedAt).length,
      withProject: sites.filter((s) => s.coolifyProjectUuid && !s.deletedAt)
        .length,
      withApp: sites.filter((s) => s.coolifyAppUuid && !s.deletedAt).length,
      needsMigration: sites.filter(
        (s) =>
          !s.deletedAt &&
          (!s.publicUrl || !s.coolifyProjectUuid || !s.coolifyAppUuid),
      ).length,
    };

    return {
      summary,
      sites: sites.map((s) => ({
        id: s.id,
        name: s.name,
        tenantId: s.tenantId?.slice(0, 8),
        status: s.status,
        publicUrl: s.publicUrl,
        coolifyProjectUuid: s.coolifyProjectUuid,
        coolifyAppUuid: s.coolifyAppUuid,
        isDeleted: Boolean(s.deletedAt),
      })),
    };
  }

  // ==================== Site Products (локальные товары) ====================

  /**
   * Получить все товары сайта.
   */
  /**
   * Товары сайта постранично (`DEBT-21`).
   *
   * Список растёт вместе с каталогом — его импортируют пачками от поставщиков,
   * и без предела ответ упирается в лимит клиента: агент получает обрезанную
   * выдачу и считает её полной. Предел по умолчанию мягкий: прежние вызовы без
   * параметров продолжают работать, только перестают тянуть всё разом.
   */
  async listSiteProducts(
    siteId: string,
    tenantId: string,
    paging?: { limit?: number; offset?: number },
  ) {
    // Проверяем что сайт принадлежит тенанту
    const [site] = await this.db
      .select({ id: schema.site.id })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      )
      .limit(1);

    if (!site) {
      throw new Error("site_not_found");
    }

    const where = and(
      eq(schema.siteProduct.siteId, siteId),
      eq(schema.siteProduct.isActive, true),
    );

    // Предел держим в разумных границах: слишком большой возвращает нас к
    // исходной беде, слишком малый заставляет агента ходить кругами.
    const limit = Math.min(Math.max(paging?.limit ?? 100, 1), 250);
    const offset = Math.max(paging?.offset ?? 0, 0);

    const [products, [counted]] = await Promise.all([
      this.db
        .select()
        .from(schema.siteProduct)
        .where(where)
        .orderBy(schema.siteProduct.sortOrder)
        .limit(limit)
        .offset(offset),
      // Общее число нужно, чтобы вызывающий знал, есть ли следующая страница:
      // без него «вернулось ровно limit» неотличимо от «это всё».
      this.db
        .select({ value: sql<number>`count(*)::int` })
        .from(schema.siteProduct)
        .where(where),
    ]);

    return { items: products, total: Number(counted?.value ?? 0), limit, offset };
  }

  /**
   * Получить товары для генерации (без проверки tenantId — внутренний метод).
   */
  async getProductsForBuild(siteId: string) {
    const products = await this.db
      .select()
      .from(schema.siteProduct)
      .where(
        and(
          eq(schema.siteProduct.siteId, siteId),
          eq(schema.siteProduct.isActive, true),
        ),
      )
      .orderBy(schema.siteProduct.sortOrder);

    return products.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description ?? undefined,
      price: p.price / 100, // копейки → рубли для фронта
      compareAtPrice: p.compareAtPrice ? p.compareAtPrice / 100 : undefined,
      images: (p.images as string[]) ?? [],
      slug: p.slug ?? p.id,
    }));
  }

  /**
   * Создать товар.
   */
  async createSiteProduct(
    siteId: string,
    tenantId: string,
    data: {
      name: string;
      description?: string;
      price?: number;
      compareAtPrice?: number;
      images?: string[];
      slug?: string;
    },
  ) {
    // Проверяем что сайт принадлежит тенанту
    const [site] = await this.db
      .select({ id: schema.site.id })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      )
      .limit(1);

    if (!site) {
      throw new Error("site_not_found");
    }

    const now = new Date();
    const id = randomUUID();
    const slug = data.slug || slugify(data.name) || id;

    // Получить следующий sortOrder
    const [maxSort] = await this.db
      .select({
        max: sql<number>`COALESCE(MAX(${schema.siteProduct.sortOrder}), 0)`,
      })
      .from(schema.siteProduct)
      .where(eq(schema.siteProduct.siteId, siteId));

    const [product] = await this.db
      .insert(schema.siteProduct)
      .values({
        id,
        siteId,
        name: data.name,
        description: data.description,
        price: data.price ?? 0,
        compareAtPrice: data.compareAtPrice,
        images: data.images ?? [],
        slug,
        sortOrder: (maxSort?.max ?? 0) + 1,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    this.logger.log(`Created product ${id} for site ${siteId}`);
    return product;
  }

  /**
   * Обновить товар.
   */
  async updateSiteProduct(
    productId: string,
    siteId: string,
    tenantId: string,
    updates: Partial<{
      name: string;
      description: string;
      price: number;
      compareAtPrice: number;
      images: string[];
      slug: string;
      sortOrder: number;
      isActive: boolean;
    }>,
  ) {
    // Проверяем что сайт принадлежит тенанту
    const [site] = await this.db
      .select({ id: schema.site.id })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      )
      .limit(1);

    if (!site) {
      throw new Error("site_not_found");
    }

    const [product] = await this.db
      .update(schema.siteProduct)
      .set({
        ...updates,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.siteProduct.id, productId),
          eq(schema.siteProduct.siteId, siteId),
        ),
      )
      .returning();

    if (!product) {
      throw new Error("product_not_found");
    }

    this.logger.log(`Updated product ${productId}`);
    return product;
  }

  /**
   * Удалить товар.
   */
  async deleteSiteProduct(productId: string, siteId: string, tenantId: string) {
    // Проверяем что сайт принадлежит тенанту
    const [site] = await this.db
      .select({ id: schema.site.id })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      )
      .limit(1);

    if (!site) {
      throw new Error("site_not_found");
    }

    const [deleted] = await this.db
      .delete(schema.siteProduct)
      .where(
        and(
          eq(schema.siteProduct.id, productId),
          eq(schema.siteProduct.siteId, siteId),
        ),
      )
      .returning({ id: schema.siteProduct.id });

    if (!deleted) {
      throw new Error("product_not_found");
    }

    this.logger.log(`Deleted product ${productId}`);
    return true;
  }

  /**
   * Получить один товар.
   */
  async getSiteProduct(productId: string, siteId: string, tenantId: string) {
    // Проверяем что сайт принадлежит тенанту
    const [site] = await this.db
      .select({ id: schema.site.id })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      )
      .limit(1);

    if (!site) {
      throw new Error("site_not_found");
    }

    const [product] = await this.db
      .select()
      .from(schema.siteProduct)
      .where(
        and(
          eq(schema.siteProduct.id, productId),
          eq(schema.siteProduct.siteId, siteId),
        ),
      )
      .limit(1);

    return product ?? null;
  }

  /**
   * Регенерировать один сайт по ID с указанным шаблоном.
   */
  async regenerateSingleSite(siteId: string, templateId: string) {
    const [site] = await this.db
      .select({ id: schema.site.id, tenantId: schema.site.tenantId, name: schema.site.name })
      .from(schema.site)
      .where(eq(schema.site.id, siteId));

    if (!site) throw new Error(`Site ${siteId} not found`);

    this.logger.log(`Regenerating site ${site.id} (${site.name}) with template: ${templateId}`);

    await this.generator.build({
      tenantId: site.tenantId,
      siteId: site.id,
      mode: "production",
      templateOverride: templateId,
    });

    await this.db
      .update(schema.site)
      .set({ status: "published", updatedAt: new Date() })
      .where(eq(schema.site.id, site.id));

    return { siteId: site.id, name: site.name };
  }

  async adminPublish(siteId: string) {
    const [site] = await this.db
      .select({ id: schema.site.id, tenantId: schema.site.tenantId })
      .from(schema.site)
      .where(eq(schema.site.id, siteId));

    if (!site) throw new Error(`Site ${siteId} not found`);

    return this.publish({
      tenantId: site.tenantId,
      siteId: site.id,
      mode: "production",
    });
  }

  /** Сбросить контентные страницы текущей ревизии на сиды темы (Фаза 2 слайсинга). */
  async resetContentPages(siteId: string): Promise<{ reset: string[] }> {
    // Этап 2 (И1): новая ревизия через порт с базой = текущая, а не UPDATE
    // строки на месте; спор с чужой правкой — пересчитать от свежей ревизии.
    return rewriteCurrent(() => this.resetContentPagesOnce(siteId));
  }

  private async resetContentPagesOnce(
    siteId: string,
  ): Promise<{ reset: string[] }> {
    const [site] = await this.db
      .select({
        id: schema.site.id,
        tenantId: schema.site.tenantId,
        themeId: schema.site.themeId,
        currentRevisionId: schema.site.currentRevisionId,
        publicUrl: schema.site.publicUrl,
        name: schema.site.name,
        contentModel: schema.site.contentModel,
      })
      .from(schema.site)
      .where(eq(schema.site.id, siteId));
    if (!site) throw new Error(`Site ${siteId} not found`);
    if (!site.currentRevisionId)
      throw new Error(`Site ${siteId} has no current revision`);

    // База сброса — текущая ревизия как она хранится (без шагов чтения).
    const revision = await this.storeContent
      .load(siteId, { site: toStoreContentSite(site), asStored: true })
      .catch((e: unknown) => {
        if (e instanceof Error && e.message === "revision_not_found") {
          throw new Error(`Revision ${site.currentRevisionId} not found`);
        }
        throw e;
      });

    const theme = (site.themeId ?? "rose").replace(/-\d+(?:\.\d+)*$/, "");
    const data = revision.document as Record<string, any>;
    const pagesData = { ...(data.pagesData ?? {}) };
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    // Full canonical page set — re-seed restores the designer's structure on
    // every page (not just home/about/contacts), so a stale site (e.g. a Hero
    // left on the collection page) is fully corrected. See spec 099 +
    // scripts/validate-page-seeds.mjs.
    const seedFiles: Record<string, string> = {
      home: "home.json",
      "page-about": "about.json",
      "page-delivery": "delivery.json",
      "page-contacts": "contacts.json",
      "page-catalog": "catalog.json",
      "page-collection": "collection.json",
      "page-product": "product.json",
      "page-cart": "cart.json",
      "page-checkout": "checkout.json",
      "page-checkout-result": "checkout-result.json",
    };
    const reset: string[] = [];
    for (const [key, file] of Object.entries(seedFiles)) {
      try {
        const raw = await fs.readFile(
          path.join(process.cwd(), "packages", `theme-${theme}`, "pages", file),
          "utf8",
        );
        const seed = JSON.parse(raw) as { content?: unknown };
        if (!Array.isArray(seed.content)) continue;
        pagesData[key] = { ...(pagesData[key] ?? {}), content: seed.content };
        reset.push(key);
      } catch {
        /* нет сида у темы — страницу не трогаем */
      }
    }
    await this.storeContent.save(siteId, {
      mode: "on-base",
      document: { ...data, pagesData },
      base: revision.version,
      tenantId: site.tenantId,
      actor: "system",
      source: "ops",
      mergePolicy: "reject-conflicts",
      meta: { operation: "reset-content-pages" },
      site: toStoreContentSite(site),
    });
    return { reset };
  }

  /**
   * Регенерировать все активные сайты с указанным шаблоном.
   * Используется для массового обновления шаблона всех сайтов.
   */
  async regenerateAllWithTemplate(templateId: string) {
    this.logger.log(`Starting bulk regeneration with template: ${templateId}`);

    // Получаем все активные сайты
    const sites = await this.db
      .select({
        id: schema.site.id,
        tenantId: schema.site.tenantId,
        name: schema.site.name,
        publicUrl: schema.site.publicUrl,
      })
      .from(schema.site)
      .where(sql`${schema.site.deletedAt} IS NULL`);

    this.logger.log(`Found ${sites.length} sites to regenerate`);

    const results: {
      siteId: string;
      name: string;
      success: boolean;
      error?: string;
    }[] = [];

    for (const site of sites) {
      try {
        this.logger.log(`Regenerating site ${site.id} (${site.name})`);

        // Вызываем генератор с принудительным шаблоном
        await this.generator.build({
          tenantId: site.tenantId,
          siteId: site.id,
          mode: "production",
          templateOverride: templateId,
        });

        // Обновляем статус
        await this.db
          .update(schema.site)
          .set({
            status: "published",
            updatedAt: new Date(),
          })
          .where(eq(schema.site.id, site.id));

        results.push({
          siteId: site.id,
          name: site.name,
          success: true,
        });

        this.logger.log(`Successfully regenerated site ${site.id}`);
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        this.logger.error(`Failed to regenerate site ${site.id}: ${errorMsg}`);
        results.push({
          siteId: site.id,
          name: site.name,
          success: false,
          error: errorMsg,
        });
      }
    }

    const successful = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;

    this.logger.log(
      `Bulk regeneration complete: ${successful} success, ${failed} failed`,
    );

    return {
      template: templateId,
      total: sites.length,
      successful,
      failed,
      results,
    };
  }

  /**
   * Get build status/progress for a specific build.
   *
   * Номер — число: сборка нового сборщика витрин (storefront_build /
   * storefront_shop), uuid — старая сборка (site_build). `status`: queued |
   * running | failed | uploaded, для новых сборок ещё `paused` (сборка готова,
   * выкладка магазина на паузе); что значит итог — в `message`.
   */
  async getBuildStatus(
    tenantId: string,
    siteId: string,
    buildId: string,
  ): Promise<StorefrontBuildStatus | null> {
    // Verify site belongs to tenant
    const [siteRow] = await this.db
      .select({ id: schema.site.id })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), eq(schema.site.tenantId, tenantId)),
      );

    if (!siteRow) return null;

    const storefrontBuild = parseStorefrontBuildNumber(buildId);
    if (storefrontBuild !== null) {
      return this.getStorefrontBuildStatus(siteId, storefrontBuild);
    }

    const [build] = await this.db
      .select({
        id: schema.siteBuild.id,
        siteId: schema.siteBuild.siteId,
        status: schema.siteBuild.status,
        stage: schema.siteBuild.stage,
        percent: schema.siteBuild.percent,
        message: schema.siteBuild.message,
        error: schema.siteBuild.error,
        retryCount: schema.siteBuild.retryCount,
        startedAt: schema.siteBuild.startedAt,
        completedAt: schema.siteBuild.completedAt,
        createdAt: schema.siteBuild.createdAt,
      })
      .from(schema.siteBuild)
      .where(
        and(
          eq(schema.siteBuild.id, buildId),
          eq(schema.siteBuild.siteId, siteId),
        ),
      );

    if (!build) return null;

    return {
      buildId: build.id,
      siteId: build.siteId,
      status: build.status,
      stage: build.stage,
      percent: build.percent ?? 0,
      message: build.message,
      error: build.error,
      retryCount: build.retryCount ?? 0,
      startedAt: build.startedAt,
      completedAt: build.completedAt,
      createdAt: build.createdAt,
    };
  }

  /**
   * Статус сборки нового сборщика витрин: кончилась — строка storefront_build,
   * ещё нет — строка магазина storefront_shop (в очереди / идёт).
   */
  private async getStorefrontBuildStatus(
    siteId: string,
    build: number,
  ): Promise<StorefrontBuildStatus | null> {
    const [finished] = await this.db
      .select()
      .from(schema.storefrontBuild)
      .where(
        and(
          eq(schema.storefrontBuild.siteId, siteId),
          eq(schema.storefrontBuild.build, build),
        ),
      );
    if (finished) {
      const status = finishedBuildStatus(finished);
      if (status === null || finished.outcome !== "paused") return status;
      // «paused» записан при конце сборки, а паузу потом снимают: спрашиваем указатель.
      const pointer = (await this.storefrontBuilder?.pointerOf(siteId)) ?? null;
      return settlePausedStatus(status, pointer);
    }

    const [shop] = await this.db
      .select()
      .from(schema.storefrontShop)
      .where(eq(schema.storefrontShop.siteId, siteId));
    return shop ? pendingBuildStatus(shop, build) : null;
  }

  // ==================== Domain Switching ====================

  /**
   * Switch site to a purchased domain.
   * Deactivates current domain in history, adds new entry,
   * updates site record and Coolify domain.
   */
  async switchDomain(params: {
    siteId: string;
    domainId: string;
    domainName: string;
    type?: "purchased" | "external" | "generated";
  }): Promise<void> {
    const { siteId, domainId, domainName, type = "purchased" } = params;
    this.logger.log(
      `[switchDomain] START siteId=${siteId}, domainId=${domainId}, domainName=${domainName}`,
    );

    // 1. Find site
    const [siteRow] = await this.db
      .select()
      .from(schema.site)
      .where(eq(schema.site.id, siteId))
      .limit(1);

    if (!siteRow) {
      this.logger.warn(`[switchDomain] site ${siteId} NOT FOUND in DB — aborting`);
      return;
    }

    this.logger.log(
      `[switchDomain] found site: status=${siteRow.status}, currentPublicUrl=${siteRow.publicUrl}, coolifyAppUuid=${siteRow.coolifyAppUuid ?? "NONE"}, domainId=${siteRow.domainId ?? "NONE"}`,
    );

    const now = new Date();

    // 2. Deactivate current active domain in history
    const deactivated = await this.db
      .update(schema.siteDomainHistory)
      .set({ status: "inactive", detachedAt: now })
      .where(
        and(
          eq(schema.siteDomainHistory.siteId, siteId),
          eq(schema.siteDomainHistory.status, "active"),
        ),
      );
    this.logger.log(
      `[switchDomain] deactivated ${deactivated.rowCount ?? 0} previous domain history entries`,
    );

    // 3. Add new domain history entry
    const historyId = randomUUID();
    await this.db.insert(schema.siteDomainHistory).values({
      id: historyId,
      siteId,
      domainName,
      domainId,
      type,
      status: "active",
      attachedAt: now,
    });
    this.logger.log(
      `[switchDomain] inserted domain history: id=${historyId}, domain=${domainName}`,
    );

    // 4. Update site: domainId, publicUrl
    const newPublicUrl = `https://${domainName}`;
    const updateResult = await this.db
      .update(schema.site)
      .set({
        domainId,
        publicUrl: newPublicUrl,
        updatedAt: now,
      })
      .where(eq(schema.site.id, siteId));
    this.logger.log(
      `[switchDomain] updated site record: rowCount=${updateResult.rowCount ?? 0}, newPublicUrl=${newPublicUrl}`,
    );

    // 5. Update Coolify domain (best-effort)
    if (
      siteRow.coolifyAppUuid &&
      siteRow.coolifyAppUuid !== CENTRAL_PROXY_APP_SENTINEL
    ) {
      this.logger.log(
        `[switchDomain] calling coolify.set_domain: appUuid=${siteRow.coolifyAppUuid}, domain=${domainName}`,
      );
      try {
        const coolifyResult = await this.callCoolify("coolify.set_domain", {
          appUuid: siteRow.coolifyAppUuid,
          domain: domainName,
        });
        this.logger.log(
          `[switchDomain] coolify.set_domain result: ${JSON.stringify(coolifyResult)}`,
        );
      } catch (e) {
        this.logger.error(
          `[switchDomain] coolify.set_domain FAILED for ${siteId}: ${e instanceof Error ? e.message : e}`,
        );
      }
    } else {
      // No Coolify app yet — create one with the new domain
      this.logger.warn(
        `[switchDomain] no coolifyAppUuid for site ${siteId} — creating Coolify app`,
      );
      try {
        const projectUuid =
          siteRow.coolifyProjectUuid ||
          (await this.getOrCreateTenantProject(siteRow.tenantId));

        if (projectUuid) {
          const slug = siteRow.storageSlug ?? this.storage.extractSubdomainSlug(
            siteRow.publicUrl || newPublicUrl,
          );
          const sitePath = `sites/${slug}`;

          this.logger.log(
            `[switchDomain] creating Coolify app: project=${projectUuid}, slug=${slug}, domain=${domainName}`,
          );

          const coolifyResult = await this.callCoolify<{
            success: boolean;
            appUuid?: string;
            url?: string;
            message?: string;
          }>("coolify.create_static_site_app", {
            projectUuid,
            name: `site-${slug}`,
            subdomain: domainName,
            sitePath,
          });

          if (coolifyResult.success && coolifyResult.appUuid) {
            await this.db
              .update(schema.site)
              .set({
                coolifyAppUuid: coolifyResult.appUuid,
                coolifyProjectUuid: projectUuid,
                updatedAt: now,
              })
              .where(eq(schema.site.id, siteId));
            this.logger.log(
              `[switchDomain] created Coolify app ${coolifyResult.appUuid} for site ${siteId}`,
            );
          } else {
            this.logger.warn(
              `[switchDomain] Coolify app creation returned: ${coolifyResult.message}`,
            );
          }
        } else {
          this.logger.warn(
            `[switchDomain] failed to get Coolify project for tenant ${siteRow.tenantId}`,
          );
        }
      } catch (e) {
        this.logger.error(
          `[switchDomain] Coolify app creation FAILED for ${siteId}: ${e instanceof Error ? e.message : e}`,
        );
      }
    }

    this.logger.log(
      `[switchDomain] DONE site ${siteId}: ${siteRow.publicUrl} -> ${newPublicUrl}`,
    );
    // restoreFallbackDomain тоже заканчивается здесь — одно событие на оба пути.
    void this.storefrontHandoff?.notify(
      siteId,
      "domain-change",
      "SitesDomainService.switchDomain",
    );
  }

  /**
   * Restore a fallback subdomain after an external domain is detached.
   *
   * Strategy (in order):
   *   1. Try to recycle the previous `type='generated'` history entry
   *      (most recent `inactive`, ordered by detachedAt DESC). This is
   *      the deterministic `*.merfy.ru` subdomain originally provisioned
   *      for the tenant — reusing it avoids regenerating and keeps the
   *      old URL stable for users.
   *   2. If no generated history exists (edge case — sites attached an
   *      external domain before fallback was tracked), ask the domain
   *      microservice to generate a fresh subdomain via the existing
   *      `generateSubdomain(tenantId, siteId)` RPC.
   *
   * Reuses `switchDomain(...)` so Coolify reconciliation, publicUrl
   * update and history insert all match the live attach path.
   *
   * NOTE: notifications-side `domain.connected` re-emit for the restored
   * subdomain is NOT fired here — the existing emit pattern lives in
   * the domain microservice (DomainNotificationEvent in attach handlers),
   * and adding a parallel emit from site-gen would diverge from that
   * pattern. Tracked as a followup (see plan, step 12).
   */
  async restoreFallbackDomain(siteId: string): Promise<void> {
    this.logger.log(`[restoreFallbackDomain] START siteId=${siteId}`);

    const [siteRow] = await this.db
      .select()
      .from(schema.site)
      .where(eq(schema.site.id, siteId))
      .limit(1);

    if (!siteRow) {
      this.logger.warn(
        `[restoreFallbackDomain] site ${siteId} NOT FOUND — aborting`,
      );
      return;
    }

    // 1. Try to recycle previous generated subdomain from history.
    const previousGenerated = await this.db
      .select()
      .from(schema.siteDomainHistory)
      .where(
        and(
          eq(schema.siteDomainHistory.siteId, siteId),
          eq(schema.siteDomainHistory.type, "generated"),
          eq(schema.siteDomainHistory.status, "inactive"),
        ),
      )
      .orderBy(sql`${schema.siteDomainHistory.detachedAt} DESC NULLS LAST`)
      .limit(1);

    const prev = previousGenerated[0];
    const prevDomainId = prev?.domainId ?? null;
    if (prev && prevDomainId) {
      this.logger.log(
        `[restoreFallbackDomain] recycling previous generated subdomain ${prev.domainName} (id=${prevDomainId}) for site ${siteId}`,
      );
      await this.switchDomain({
        siteId,
        domainId: prevDomainId,
        domainName: prev.domainName,
        type: "generated",
      });
      return;
    }

    // 2. No previous fallback in history — generate a new subdomain.
    this.logger.log(
      `[restoreFallbackDomain] no inactive generated history for site ${siteId}, requesting new subdomain for tenant ${siteRow.tenantId}`,
    );
    const sub = await this.domainClient.generateSubdomain(
      siteRow.tenantId,
      siteId,
    );
    if (!sub?.id || !sub?.name) {
      throw new Error(
        `domain_service did not return a subdomain for tenant ${siteRow.tenantId}`,
      );
    }
    await this.switchDomain({
      siteId,
      domainId: sub.id,
      domainName: sub.name,
      type: "generated",
    });
    this.logger.log(
      `[restoreFallbackDomain] generated new subdomain ${sub.name} for site ${siteId}`,
    );
  }

  /**
   * Mark the siteDomainHistory entry for `(siteId, domainId)` inactive.
   * Called when an external domain is detached BEFORE it ever went active —
   * no publicUrl swap needed, just close out the history row so the
   * audit trail stays consistent. Idempotent: a no-op if the row is
   * already inactive or missing.
   */
  async markDomainHistoryInactive(
    siteId: string,
    domainId: string,
  ): Promise<void> {
    const now = new Date();
    const result = await this.db
      .update(schema.siteDomainHistory)
      .set({ status: "inactive", detachedAt: now })
      .where(
        and(
          eq(schema.siteDomainHistory.siteId, siteId),
          eq(schema.siteDomainHistory.domainId, domainId),
          eq(schema.siteDomainHistory.status, "active"),
        ),
      );
    this.logger.log(
      `[markDomainHistoryInactive] siteId=${siteId} domainId=${domainId} rowCount=${result.rowCount ?? 0}`,
    );
  }
}
