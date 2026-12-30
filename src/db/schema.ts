/**
 * Схемы Drizzle для сервиса «Сайты».
 *
 * Таблицы:
 * - theme — каталог тем для магазинов
 * - site — метаданные сайта в границах тенанта (organization) и его статус
 * - site_domain — подключённые домены и сведения о верификации
 * - site_revision — JSON‑структура (совместима с Puck) и SEO/метаданные
 * - site_build — жизненный цикл сборки и ссылки на артефакты
 * - site_deployment — снимок деплоя (ID приложения/окружения провайдера и публичный URL)
 * - site_policy — тексты политик магазина (доставка, возврат, конфиденциальность, условия)
 * - site_contacts — контактная информация компании
 */
import {
  pgEnum,
  pgTable,
  text,
  timestamp,
  jsonb,
  integer,
  boolean,
  varchar,
  uniqueIndex,
  index,
  bigint,
  check,
  primaryKey,
  real,
  serial,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
// Состояния саги рождения магазина объявлены в одном месте — в модуле саги.
import type { LifecycleState } from "../store/lifecycle/store-lifecycle";

export const publicationStatusEnum = pgEnum("publication_status", [
  "draft",
  "scheduled",
  "published",
  "archived",
]);

export const siteStatusEnum = pgEnum("site_status", [
  "draft",
  "published",
  "frozen",
  "archived",
]);

/**
 * Каталог тем для магазинов.
 * Темы предопределены и управляются через миграции.
 */
export const theme = pgTable("theme", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  description: text("description"),
  previewDesktop: text("preview_desktop"),
  previewMobile: text("preview_mobile"),
  templateId: text("template_id").notNull(),
  price: integer("price").default(0),
  tags: jsonb("tags").$type<string[]>(),
  badge: text("badge"),
  author: text("author").default("merfy"),
  viewCount: integer("view_count").default(0),
  isActive: boolean("is_active").default(true),
  // Phase 2e: theme becomes a full preset — design tokens, default Puck content,
  // and a list of Google Fonts to preload live alongside the display metadata.
  // `tokens` follows W3C Design Tokens shape (same as packages/theme-*/tokens.json).
  tokens: jsonb("tokens"),
  // `content` is a full Puck JSON (shape matches siteRevision.data) used as the
  // starting state when a tenant applies this theme to a site.
  content: jsonb("content"),
  // Google Fonts families to preload in the storefront `<head>` for this theme.
  fontsPreload: jsonb("fonts_preload").$type<string[]>(),
  // Bump when preset schema changes in a breaking way. Seed loader compares.
  presetVersion: integer("preset_version").default(1).notNull(),
  createdAt: timestamp("created_at").$defaultFn(() => new Date()),
  updatedAt: timestamp("updated_at").$defaultFn(() => new Date()),
  // Этап 3, кусок 3.4 (каталог тем, И5). Владелец темы: NULL — тема
  // платформы, иначе tenantId мерчанта (своя тема — позже, вместе с MCP).
  ownerTenantId: text("owner_tenant_id"),
  // Основа своей темы: NULL — тема сама себе основа (пакет packages/theme-<id>).
  baseThemeId: text("base_theme_id"),
  // «Подходит для» (Merfy Docs): список строк для каталога кабинета и агента.
  fitsFor: jsonb("fits_for").$type<string[]>(),
});

export const site = pgTable("site", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  slug: text("slug"),
  // Возможные статусы: draft|published|frozen|archived (см. siteStatusEnum)
  status: siteStatusEnum("status").default("draft").notNull(),
  // Предыдущий статус (для корректного unfreeze)
  prevStatus: siteStatusEnum("prev_status"),
  // Ссылка на выбранную тему
  themeId: text("theme_id"),
  // @deprecated: Старое JSONB поле theme будет удалено после миграции
  theme: jsonb("theme"),
  /**
   * Когда МЕРЧАНТ выбрал тему для этого магазина.
   *
   * Не путать с `theme.createdAt` — тем моментом, когда тема появилась в
   * системе: он одинаков для всех магазинов, и карточка темы в админке из-за
   * него показывала «Добавлено 15 апреля 2026» каждому, кто выбрал Bloom.
   *
   * Пусто у магазинов, созданных до появления колонки: событий смены темы мы
   * не писали, восстанавливать нечего. Интерфейс в этом случае показывает дату
   * создания магазина.
   */
  themeAppliedAt: timestamp("theme_applied_at"),
  currentRevisionId: text("current_revision_id"),
  /**
   * Ревизия, которую последний раз опубликовали через `sites.publish`
   * (проверка публикации, 16.11): проверка смотрит только изменённое с неё.
   * Пусто — через проверку ещё не публиковали: проверяется весь магазин.
   */
  publishedRevisionId: text("published_revision_id"),
  createdAt: timestamp("created_at")
    .$defaultFn(() => new Date())
    .notNull(),
  updatedAt: timestamp("updated_at")
    .$defaultFn(() => new Date())
    .notNull(),
  createdBy: text("created_by"),
  updatedBy: text("updated_by"),
  deletedAt: timestamp("deleted_at"),
  frozenAt: timestamp("frozen_at"),
  // Coolify интеграция
  coolifyAppUuid: text("coolify_app_uuid"),
  coolifyProjectUuid: text("coolify_project_uuid"),
  // Domain Service интеграция
  domainId: text("domain_id"),
  // Публичный URL сайта (например, abc123.merfy.ru или merfy24.shop)
  publicUrl: text("public_url"),
  // Неизменяемый slug для S3-хранилища (задаётся один раз при создании, например cdf63de393ab)
  storageSlug: text("storage_slug"),
  // Флаг включения server-islands (smart revalidation)
  islandsEnabled: boolean("islands_enabled").default(false).notNull(),
  // Брендинг: логотип и цвета магазина
  branding: jsonb("branding").$type<{
    logoUrl?: string;
    primaryColor?: string;
    secondaryColor?: string;
    favicons?: {
      universal?: string;
      dark?: string;
      light?: string;
      apple?: string;
    };
    // Site-level SEO Главной (title/description/keywords) — пишется FE-партиалом,
    // доставляется injectHomeSeo в dist/index.html. jsonb-ключ, без миграции.
    seo?: {
      title?: string;
      description?: string;
      keywords?: string;
    };
  }>(),
  // Настройки магазина (checkout, регистрация и т.д.)
  settings: jsonb("settings").$type<{
    requireCustomerAuth?: boolean; // блок 1
    addressRequired?: boolean; // блок 2: full→true, none→false
    contactMethod?: "email-phone" | "email"; // блок 3
    customerNameMode?: "name-surname" | "surname" | "name"; // блок 4
    // Своя подпись под подвалом: мерчант правит её в карточке темы (кабинет); пусто или стандартный текст платформы —
    // подвал показывает «Разработано на Merfy» ссылкой (footer-data.ts пяти тем, shop.signature новой темы).
    themeBrandName?: string;
    // SEO-настройки магазина (черновик 29.12, spec 2026-12-29-seo-files-constructor-design.md).
    // Читаются обзором SEO; запись появится вместе с конструктором robots.txt и разметки.
    seo?: {
      // Флаг магазина поверх флага контура STOREFRONT_INDEXABLE. Нет ключа — как раньше, флаг контура.
      indexable?: boolean;
      robots?: {
        rules?: Array<{
          id?: string;
          path: string;
          note?: string;
          createdAt?: string;
          createdBy?: string;
        }>;
      };
      verification?: {
        yandex?: string;
        google?: string;
      };
      structuredData?: Record<string, boolean>;
    };
  }>(),
  // Закреплённая версия темы (e.g. "1.2.0"). Null = использовать latest.
  themeVersion: text("theme_version"),
  // Флаг необходимости перестроить сайт после смены темы/версии
  needsRebuild: boolean("needs_rebuild").default(false).notNull(),
  // Phase 2e: per-tenant overrides of theme-level tokens. When present, these
  // take precedence over packages/theme-<name>/tokens.json during the build.
  // Shape: W3C Design Tokens (partial — only overridden keys).
  customTokens: jsonb("custom_tokens"),
  // Волна 1 порта контента (src/content/): какой адаптер StoreContent читает
  // и пишет ревизию этого магазина. Сегодня единственное значение —
  // 'document' (DocumentAdapter, путь конструктора без изменений). 'delta'
  // зарезервировано под модель слоёв (merfy-mcp/docs/plans/2026-09-21-deltas-and-port.md §5).
  contentModel: text("content_model").notNull().default("document"),
  // Этап 3 (merfy-mcp/docs/plans/2026-09-24-stage3-store-commands-saga.md, И3):
  // состояние рождения магазина — сага reserved → seeded → provisioned → ready
  // (+ failed). Заполняется ТОЛЬКО у магазинов, рождённых командой CreateStore;
  // у старых — NULL, без backfill: их по-прежнему ведут старые cron
  // (site-provisioning.scheduler), а доводчик саги (src/store/lifecycle/)
  // берёт только непустые. Не путать со `status` — это про публикацию.
  lifecycle: text("lifecycle").$type<LifecycleState>(),
  // Причина последнего провала шага саги ("provision: REG.RU timeout").
  lifecycleError: text("lifecycle_error"),
  // Провалов подряд; сбрасывается при успехе шага.
  lifecycleAttempts: integer("lifecycle_attempts"),
  // Не раньше этого времени доводчик берёт строку: пауза повтора или аренда
  // идущего прохода. NULL — строку можно брать сразу.
  lifecycleNextAt: timestamp("lifecycle_next_at", { withTimezone: true }),
  // Тема каталога, которую выбрал мерчант, когда это тема из магазина (drizzle/0042): у магазина `themeId` — её
  // основа (nova), рендер и сборка идут по основе, а кабинет и каталог показывают выбранную тему. NULL — тема
  // магазина и есть `themeId`.
  catalogThemeId: text("catalog_theme_id"),
});

export const siteDomain = pgTable("site_domain", {
  id: text("id").primaryKey(),
  siteId: text("site_id").notNull(),
  domain: text("domain").notNull(),
  // Возможные статусы: pending|verified|failed (string для гибкости, не enum)
  status: text("status").default("pending").notNull(),
  verificationToken: text("verification_token"),
  verificationType: text("verification_type"),
  createdAt: timestamp("created_at")
    .$defaultFn(() => new Date())
    .notNull(),
  verifiedAt: timestamp("verified_at"),
});

export const siteRevision = pgTable(
  "site_revision",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull(),
    data: jsonb("data"),
    meta: jsonb("meta"),
    // R3 (drizzle/0020): вид ревизии — колонка вместо meta->>'kind'
    // (content/revision-kinds.ts). NULL — обычная версия магазина;
    // 'client-snapshot' — служебная база слияния (никогда не текущая).
    // DocumentAdapter.commit() пишет обе копии на время выкатки.
    kind: text("kind"),
    createdAt: timestamp("created_at")
      .$defaultFn(() => new Date())
      .notNull(),
    createdBy: text("created_by"),
    // Ключ от повторов записи агента (этап 3, К3; drizzle/0039): повтор с тем
    // же ключом получает ответ, сохранённый в meta.reply, и ничего не пишет.
    // NULL — запись без ключа (конструктор, служебные снимки).
    idempotencyKey: text("idempotency_key"),
  },
  (table) => ({
    siteIdempotencyKeyUniq: uniqueIndex(
      "idx_site_revision_site_idempotency_key",
    )
      .on(table.siteId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
  }),
);

/**
 * Live media slots — merchant uploads from the constructor keyed by
 * (site_id, block_id). Live storefront fetches the current URL at runtime
 * via `/api/sites/:id/blocks/:blockId/media`, so changing a video or
 * image does NOT require rebuilding the Astro artifact or writing a new
 * site_revision row. The constructor writes to this table directly
 * whenever a file is uploaded — Save/Publish stay pure workflow steps
 * for structural changes (block order, copy, etc.), not for media refresh.
 */
export const siteMedia = pgTable("site_media", {
  siteId: text("site_id").notNull(),
  blockId: text("block_id").notNull(),
  url: text("url").notNull(),
  mimeType: text("mime_type"),
  coverImage: text("cover_image"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .$defaultFn(() => new Date())
    .notNull(),
});

export const siteBuildStatusEnum = pgEnum("site_build_status", [
  "queued",
  "running",
  "failed",
  "uploaded",
]);

export const siteBuild = pgTable("site_build", {
  id: text("id").primaryKey(),
  siteId: text("site_id").notNull(),
  revisionId: text("revision_id").notNull(),
  // Статусы сборки: queued|running|failed|uploaded — простая машина состояний
  status: siteBuildStatusEnum("status").default("queued").notNull(),
  artifactUrl: text("artifact_url"),
  s3Bucket: text("s3_bucket"),
  s3KeyPrefix: text("s3_key_prefix"),
  logUrl: text("log_url"),
  // Build progress tracking
  stage: text("stage"),
  percent: integer("percent").default(0),
  message: text("message"),
  // DLX retry tracking
  retryCount: integer("retry_count").default(0),
  createdAt: timestamp("created_at")
    .$defaultFn(() => new Date())
    .notNull(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  error: text("error"),
});

export const siteDeploymentStatusEnum = pgEnum("site_deployment_status", [
  "provisioning",
  "deployed",
  "disabled",
  "failed",
]);

export const siteDeployment = pgTable("site_deployment", {
  id: text("id").primaryKey(),
  siteId: text("site_id").notNull(),
  buildId: text("build_id").notNull(),
  coolifyAppId: text("coolify_app_id"),
  coolifyEnvId: text("coolify_env_id"),
  // Статусы деплоя: provisioning|deployed|disabled|failed
  status: siteDeploymentStatusEnum("status").default("provisioning").notNull(),
  url: text("url"),
  createdAt: timestamp("created_at")
    .$defaultFn(() => new Date())
    .notNull(),
  updatedAt: timestamp("updated_at")
    .$defaultFn(() => new Date())
    .notNull(),
});

/**
 * Локальные товары сайта.
 * Используются для генерации статических страниц без интеграции с Product Service.
 * Альтернатива полноценному каталогу — простые товары для одностраничников.
 */
export const siteProduct = pgTable("site_product", {
  id: text("id").primaryKey(),
  siteId: text("site_id").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  price: integer("price").notNull().default(0), // в копейках
  compareAtPrice: integer("compare_at_price"), // старая цена (зачёркнутая)
  images: jsonb("images").$type<string[]>().default([]),
  slug: text("slug"),
  sortOrder: integer("sort_order").default(0),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at")
    .$defaultFn(() => new Date())
    .notNull(),
  updatedAt: timestamp("updated_at")
    .$defaultFn(() => new Date())
    .notNull(),
});

/**
 * История доменов сайта.
 * Отслеживает смену доменов (generated → purchased → external).
 * При переключении домена предыдущий помечается inactive.
 */
export const siteDomainHistory = pgTable("site_domain_history", {
  id: text("id").primaryKey(),
  siteId: text("site_id").notNull(),
  domainName: text("domain_name").notNull(),
  domainId: text("domain_id"), // ID from domain service (nullable for external)
  type: text("type").notNull(), // 'generated' | 'purchased' | 'external'
  status: text("status").notNull(), // 'active' | 'inactive'
  attachedAt: timestamp("attached_at")
    .$defaultFn(() => new Date())
    .notNull(),
  detachedAt: timestamp("detached_at"),
});

/**
 * Маппинг тенантов на Coolify Projects.
 * Каждый тенант = отдельный проект в Coolify.
 * Используется для изоляции сайтов разных компаний.
 */
export const tenantProject = pgTable("tenant_project", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull().unique(),
  coolifyProjectUuid: text("coolify_project_uuid").notNull(),
  coolifyProjectName: text("coolify_project_name"),
  createdAt: timestamp("created_at")
    .$defaultFn(() => new Date())
    .notNull(),
});

/**
 * Блоги магазина (разделы публикаций). Блог «Новости» (`novosti`) есть у
 * каждого магазина: создаётся вместе с магазином и миграцией 0027 — всем
 * существующим. Адрес блога на витрине — `/blogs/{handle}`.
 * Tenant isolation через organizationId; handle уникален в магазине.
 */
export const blogs = pgTable(
  "blogs",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull(),
    organizationId: varchar("organization_id", { length: 255 }).notNull(),
    title: text("title").notNull(),
    handle: text("handle").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .$defaultFn(() => new Date())
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .$defaultFn(() => new Date())
      .notNull(),
  },
  (table) => ({
    siteHandleUniq: uniqueIndex("idx_blogs_site_handle").on(
      table.siteId,
      table.handle,
    ),
  }),
);

/**
 * Публикации сайта — записи блогов.
 * Tenant isolation через organizationId.
 * Slug уникален в рамках одного siteId.
 * excerpt = null — продавец анонс не задавал (на витрину идёт автоанонс).
 */
export const publications = pgTable(
  "publications",
  {
    id: text("id").primaryKey(),
    organizationId: varchar("organization_id", { length: 255 }).notNull(),
    siteId: text("site_id").notNull(),
    blogId: text("blog_id")
      .notNull()
      .references(() => blogs.id),
    title: varchar("title", { length: 255 }).notNull(),
    slug: varchar("slug", { length: 255 }).notNull(),
    content: text("content").default("").notNull(),
    excerpt: varchar("excerpt", { length: 500 }),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    coverImageUrl: text("cover_image_url"),
    status: publicationStatusEnum("status").default("draft").notNull(),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .$defaultFn(() => new Date())
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .$defaultFn(() => new Date())
      .notNull(),
  },
  (table) => ({
    orgIdx: index("idx_publications_org").on(table.organizationId),
    siteIdx: index("idx_publications_site").on(table.siteId),
    statusIdx: index("idx_publications_status").on(table.status),
    slugSiteUniq: uniqueIndex("idx_publications_slug_site").on(
      table.slug,
      table.siteId,
    ),
    blogIdx: index("idx_publications_blog").on(table.blogId),
  }),
);

/**
 * Прежние адреса записей: при смене slug, блога записи или адреса блога
 * старый путь `/blogs/{handle}/{slug}` остаётся здесь и ведёт на запись
 * (витрина отвечает 301 на её нынешний адрес). Живая запись по тому же пути
 * главнее: путь, занятый снова, отсюда удаляется.
 */
export const publicationRedirects = pgTable(
  "publication_redirects",
  {
    siteId: text("site_id").notNull(),
    oldPath: text("old_path").notNull(),
    publicationId: text("publication_id")
      .notNull()
      .references(() => publications.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .$defaultFn(() => new Date())
      .notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.siteId, table.oldPath] }),
    publicationIdx: index("idx_publication_redirects_publication").on(
      table.publicationId,
    ),
  }),
);

// ── Политики и контакты магазина ──

export const policyTypeEnum = pgEnum("policy_type", [
  "refund",
  "privacy",
  "tos",
  "shipping",
]);

/**
 * Тексты политик магазина.
 * Каждый сайт может иметь по одному тексту каждого типа.
 * При билде генерируются статические страницы /refund, /privacy, /terms, /shipping.
 */
export const sitePolicy = pgTable("site_policy", {
  id: text("id").primaryKey(),
  siteId: text("site_id").notNull(),
  type: policyTypeEnum("type").notNull(),
  content: text("content").default(""),
  createdAt: timestamp("created_at")
    .$defaultFn(() => new Date())
    .notNull(),
  updatedAt: timestamp("updated_at")
    .$defaultFn(() => new Date())
    .notNull(),
});

/**
 * Контактная информация компании.
 * Пользователь может добавлять произвольные поля (телефон, email, адрес и т.д.)
 * с возможностью перетаскивания для изменения порядка.
 */
export const siteContacts = pgTable("site_contacts", {
  id: text("id").primaryKey(),
  siteId: text("site_id").notNull().unique(),
  fields: jsonb("fields")
    .$type<{ id: string; label: string; value: string; order: number }[]>()
    .default([]),
  updatedAt: timestamp("updated_at")
    .$defaultFn(() => new Date())
    .notNull(),
});

// ── Health Monitor: Auto-Repair Log ──

export const repairActionEnum = pgEnum("repair_action", [
  "rebuild_queued",
  "skipped_limit",
  "skipped_grace_period",
  "skipped_minio_down",
]);

export const repairResultEnum = pgEnum("repair_result", [
  "success",
  "failure",
  "pending",
]);

/**
 * Лог автоматического восстановления сайтов.
 * Записывается при каждом обнаружении деградации и каждом действии.
 * Retry counter вычисляется как COUNT(action='rebuild_queued') за последние 24ч.
 */
export const siteRepairLog = pgTable(
  "site_repair_log",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull(),
    detectedAt: timestamp("detected_at")
      .$defaultFn(() => new Date())
      .notNull(),
    action: repairActionEnum("action").notNull(),
    siteStatusCode: integer("site_status_code"),
    healthStatusCode: integer("health_status_code"),
    buildId: text("build_id"),
    result: repairResultEnum("result"),
    resolvedAt: timestamp("resolved_at"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at")
      .$defaultFn(() => new Date())
      .notNull(),
  },
  (table) => ({
    siteIdx: index("idx_repair_log_site_id").on(table.siteId),
    detectedIdx: index("idx_repair_log_detected_at").on(table.detectedAt),
  }),
);

// ── Theme System: Migration Audit Trail ──

/**
 * Аудит-лог миграций тем (смена темы или версии темы для сайта).
 * Записывается при каждом переключении theme/theme_version на сайте.
 * `report` хранит JSON с деталями diff-а (что изменилось в настройках/данных).
 */
export const siteThemeMigrations = pgTable(
  "site_theme_migrations",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    fromTheme: text("from_theme").notNull(),
    fromVersion: text("from_version").notNull(),
    toTheme: text("to_theme").notNull(),
    toVersion: text("to_version").notNull(),
    report: jsonb("report").notNull(),
    timestamp: timestamp("timestamp")
      .$defaultFn(() => new Date())
      .notNull(),
  },
  (table) => ({
    siteIdx: index("idx_site_theme_migrations_site_id").on(table.siteId),
    timestampIdx: index("idx_site_theme_migrations_timestamp").on(
      table.timestamp,
    ),
  }),
);

export type SiteThemeMigration = typeof siteThemeMigrations.$inferSelect;
export type NewSiteThemeMigration = typeof siteThemeMigrations.$inferInsert;

/**
 * Сборщик магазинов новой темы (drizzle/0021, пакет packages/storefront-builder;
 * merfy-mcp/docs/plans/storefront-shell/06-builder-queue/design.md). Пишет и
 * читает их только сборщик — условными UPDATE … RETURNING; здесь схема, чтобы
 * drizzle-kit видел таблицы.
 *
 * storefront_shop — строка магазина: идёт ли сборка (state), номер сборки,
 * замок со сроком (lease_until), «ещё раз» (pending — событий ждут следующей
 * сборки), повтор упавшей (attempt, retry_at), «остановлено» и held — выпуск
 * темы ждёт места (drizzle/0022, предел K).
 */
export const storefrontShop = pgTable(
  "storefront_shop",
  {
    siteId: text("site_id").primaryKey(),
    state: text("state").default("idle").notNull(),
    build: bigint("build", { mode: "number" }).default(0).notNull(),
    priority: integer("priority").default(0).notNull(),
    events: integer("events").default(0).notNull(),
    eventAt: timestamp("event_at", { withTimezone: true }),
    queuedAt: timestamp("queued_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    attempt: integer("attempt").default(0).notNull(),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    pending: integer("pending").default(0).notNull(),
    pendingPriority: integer("pending_priority").default(0).notNull(),
    pendingEventAt: timestamp("pending_event_at", { withTimezone: true }),
    error: text("error"),
    // Номер следующей сборки в резерве: публикация, вставшая в «ещё раз»,
    // сразу знает номер своей сборки (drizzle/0023).
    nextBuild: bigint("next_build", { mode: "number" }),
    // Кто нажал публикацию: в идущей или ждущей в очереди сборке и в «ещё
    // раз» (drizzle/0040) — доезжает до события аудита `publishedBy`.
    publishedBy: text("published_by"),
    pendingPublishedBy: text("pending_published_by"),
  },
  (table) => ({
    stateCheck: check(
      "storefront_shop_state_check",
      sql`${table.state} IN ('idle', 'busy', 'retrying', 'stopped', 'held')`,
    ),
  }),
);

/** storefront_build — строка на каждую сборку: время правки, постановки, старта и конца, итог, время шагов. */
export const storefrontBuild = pgTable(
  "storefront_build",
  {
    siteId: text("site_id").notNull(),
    build: bigint("build", { mode: "number" }).notNull(),
    attempt: integer("attempt").notNull(),
    priority: integer("priority").notNull(),
    events: integer("events").notNull(),
    eventAt: timestamp("event_at", { withTimezone: true }).notNull(),
    queuedAt: timestamp("queued_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    outcome: text("outcome").notNull(),
    steps: jsonb("steps").notNull(),
    error: text("error"),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.siteId, table.build] }),
    finishedAtIdx: index("idx_storefront_build_finished_at").on(
      table.finishedAt,
    ),
  }),
);

/**
 * Выпуск волнами (drizzle/*_storefront_release.sql, блок 10;
 * merfy-mcp/docs/plans/storefront-shell/10-theme-release/design.md, раздел 4).
 * Пишут команда выпуска (packages/storefront-builder/scripts/theme-release.ts)
 * и ведущий волн сборщика — условными UPDATE … RETURNING; здесь схема, чтобы
 * drizzle-kit видел таблицы.
 *
 * storefront_release — выпуск: вид и предмет, версии «с» и «на», отпечаток
 * версии, контур, кто запустил, состояние, текущая волна и время следующей,
 * причина остановки, отчёт. Один активный выпуск на контуре — частичный
 * уникальный индекс.
 */
export const storefrontRelease = pgTable(
  "storefront_release",
  {
    id: serial("id").primaryKey(),
    kind: text("kind").notNull(),
    subject: text("subject").notNull(),
    fromVersion: text("from_version").notNull(),
    toVersion: text("to_version").notNull(),
    toHash: text("to_hash").notNull(),
    contour: text("contour").notNull(),
    startedBy: text("started_by").notNull(),
    status: text("status").notNull(),
    wave: integer("wave").default(0).notNull(),
    nextWaveAt: timestamp("next_wave_at", { withTimezone: true }),
    stopReason: text("stop_reason"),
    report: jsonb("report")
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    kindCheck: check(
      "storefront_release_kind_check",
      sql`${table.kind} IN ('theme', 'platform', 'extension', 'section')`,
    ),
    statusCheck: check(
      "storefront_release_status_check",
      sql`${table.status} IN ('planning', 'queued', 'testing', 'awaiting', 'waves', 'finished', 'stopped', 'reverted')`,
    ),
    activeIdx: uniqueIndex("idx_storefront_release_active")
      .on(table.contour)
      .where(
        sql`${table.status} IN ('planning', 'testing', 'awaiting', 'waves')`,
      ),
    subjectIdx: index("idx_storefront_release_subject").on(
      table.kind,
      table.subject,
      table.contour,
      table.status,
    ),
  }),
);

/**
 * storefront_release_shop — магазин выпуска: волна и место в ней, состояние,
 * сборки до и после, версия до, паспорта до и после, вердикт проверки и
 * ошибка. Пишут те же: команда выпуска (planning) и ведущий волн.
 */
export const storefrontReleaseShop = pgTable(
  "storefront_release_shop",
  {
    releaseId: integer("release_id")
      .notNull()
      .references(() => storefrontRelease.id, { onDelete: "cascade" }),
    siteId: text("site_id").notNull(),
    wave: integer("wave").notNull(),
    position: integer("position").notNull(),
    status: text("status").default("waiting").notNull(),
    buildBefore: bigint("build_before", { mode: "number" }),
    buildAfter: bigint("build_after", { mode: "number" }),
    versionBefore: text("version_before"),
    passportBefore: jsonb("passport_before"),
    passportAfter: jsonb("passport_after"),
    verdict: text("verdict"),
    error: text("error"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    pk: primaryKey({
      name: "storefront_release_shop_pk",
      columns: [table.releaseId, table.siteId],
    }),
    statusCheck: check(
      "storefront_release_shop_status_check",
      sql`${table.status} IN ('waiting', 'before', 'building', 'checking', 'done', 'skipped', 'broken', 'reverted')`,
    ),
    waveIdx: index("idx_storefront_release_shop_wave").on(
      table.releaseId,
      table.wave,
      table.status,
    ),
    siteIdx: index("idx_storefront_release_shop_site_id").on(table.siteId),
  }),
);

/**
 * storefront_section — реестр секций витрины (блок 7, С7-10 Б, С7-20 Б): строка на каждую принятую правку секции или
 * глобального скрипта любого автора. Выпуски платформы, темы и расширения подписаны версией (release); у своей секции
 * магазина — draft (текущая правка) и published (на витрине). Запросы — пакет @merfy/storefront-sections (drizzle/0024).
 */
export const storefrontSection = pgTable(
  "storefront_section",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    author: text("author").notNull(),
    owner: text("owner").notNull(),
    release: text("release"),
    sourceHash: text("source_hash").notNull(),
    contentHash: text("content_hash").notNull(),
    manifest: jsonb("manifest").notNull(),
    source: jsonb("source").notNull(),
    template: text("template").notNull(),
    style: text("style").notNull(),
    script: text("script"),
    scriptHash: text("script_hash"),
    warnings: jsonb("warnings")
      .default(sql`'[]'::jsonb`)
      .notNull(),
    draft: boolean("draft").default(false).notNull(),
    published: boolean("published").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    kindCheck: check(
      "storefront_section_kind_check",
      sql`${table.kind} IN ('section', 'global', 'store')`,
    ),
    authorCheck: check(
      "storefront_section_author_check",
      sql`${table.author} IN ('platform', 'theme', 'shop', 'extension')`,
    ),
    releaseCheck: check(
      "storefront_section_release_check",
      sql`(${table.author} = 'shop') = (${table.release} IS NULL)`,
    ),
    scriptCheck: check(
      "storefront_section_script_check",
      sql`(${table.script} IS NULL) = (${table.scriptHash} IS NULL)`,
    ),
    flagsCheck: check(
      "storefront_section_flags_check",
      sql`${table.author} = 'shop' OR NOT (${table.draft} OR ${table.published})`,
    ),
    releaseIdx: uniqueIndex("idx_storefront_section_release")
      .on(table.author, table.owner, table.name, table.release)
      .where(sql`${table.release} IS NOT NULL`),
    draftIdx: uniqueIndex("idx_storefront_section_draft")
      .on(table.owner, table.name)
      .where(sql`${table.draft}`),
    publishedIdx: uniqueIndex("idx_storefront_section_published")
      .on(table.owner, table.name)
      .where(sql`${table.published}`),
    ownerNameIdx: index("idx_storefront_section_owner_name").on(
      table.author,
      table.owner,
      table.name,
      table.createdAt,
    ),
  }),
);

/**
 * storefront_section_error — ошибки секций витрины из браузеров (блок 11 «Каркаса витрины», часть 4): строка на
 * магазин, секцию, отпечаток скрипта, стадию, текст и минуту приёма; повтор — count. Автор, владелец и выпуск — из
 * storefront_section. Пишет и читает сборщик витрин (packages/storefront-builder/src/section-error-store.ts).
 * Стадии render* — ошибки рендера секции на сервере (блок 2 «Секций и SDK», drizzle/0030): в script_hash — render_hash.
 */
export const storefrontSectionError = pgTable(
  "storefront_section_error",
  {
    siteId: text("site_id").notNull(),
    section: text("section").notNull(),
    scriptHash: text("script_hash").notNull(),
    author: text("author").notNull(),
    owner: text("owner").notNull(),
    release: text("release"),
    stage: text("stage").notNull(),
    message: text("message").notNull(),
    minute: timestamp("minute", { withTimezone: true }).notNull(),
    count: integer("count").default(1).notNull(),
  },
  (table) => ({
    stageCheck: check(
      "storefront_section_error_stage_check",
      sql`${table.stage} IN ('load', 'define', 'mount', 'unmount', 'runtime', 'render', 'render-timeout', 'render-output', 'render-memory', 'render-denied')`,
    ),
    countCheck: check(
      "storefront_section_error_count_check",
      sql`${table.count} > 0`,
    ),
    keyIdx: uniqueIndex("idx_storefront_section_error_key").on(
      table.siteId,
      table.section,
      table.scriptHash,
      table.stage,
      table.minute,
      table.message,
    ),
    minuteIdx: index("idx_storefront_section_error_minute").on(table.minute),
  }),
);

/**
 * storefront_audit — аудит опубликованных страниц после публикации (drizzle/0037, место проверок `audit`): строка на
 * магазин, сборку и страницу. Lighthouse по опубликованной странице: оценка, LCP, FCP, TBT, CLS, Speed Index, главный
 * элемент первого экрана и его секция, главные возможности. previous — метрики прошлого аудита той же страницы,
 * findings — находки «стало хуже». status failed — «не отработал», причина в reason. Пишет и читает сборщик витрин
 * (packages/storefront-builder/src/audit/store.ts).
 */
export const storefrontAudit = pgTable(
  "storefront_audit",
  {
    siteId: text("site_id").notNull(),
    build: bigint("build", { mode: "number" }).notNull(),
    path: text("path").notNull(),
    pageId: text("page_id").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    perf: real("perf"),
    lcpMs: integer("lcp_ms"),
    fcpMs: integer("fcp_ms"),
    tbtMs: integer("tbt_ms"),
    cls: real("cls"),
    siMs: integer("si_ms"),
    lcpElement: text("lcp_element"),
    lcpSection: text("lcp_section"),
    opportunities: jsonb("opportunities")
      .default(sql`'[]'::jsonb`)
      .notNull(),
    previous: jsonb("previous"),
    findings: jsonb("findings")
      .default(sql`'[]'::jsonb`)
      .notNull(),
    measuredAt: timestamp("measured_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.siteId, table.build, table.path] }),
    statusCheck: check(
      "storefront_audit_status_check",
      sql`${table.status} IN ('done', 'failed')`,
    ),
    pathIdx: index("idx_storefront_audit_site_path").on(
      table.siteId,
      table.path,
      table.measuredAt,
    ),
    pageIdx: index("idx_storefront_audit_site_page").on(
      table.siteId,
      table.pageId,
      table.measuredAt,
    ),
  }),
);

/**
 * design_looks — «Дизайн по ссылке» (drizzle/0041, контракт reports/vizi-design-copy/contract.md, раздел 3): снятые
 * проверяющим процессом стиль, контур и (для своего сайта) содержимое чужой страницы. tool, toolVersion и raw — только
 * для разбора и стенда, агенту и мерчанту не отдаются (design.getLook их не возвращает). Чистка старше 30 дней —
 * src/design/design.store.ts.
 */
export const designLooks = pgTable(
  "design_looks",
  {
    id: uuid("id").primaryKey(),
    siteId: text("site_id").notNull(),
    url: text("url").notNull(),
    finalUrl: text("final_url").notNull(),
    tool: text("tool").notNull(),
    toolVersion: text("tool_version").notNull(),
    outlineTool: text("outline_tool").notNull(),
    style: jsonb("style").notNull(),
    outline: jsonb("outline").notNull(),
    content: jsonb("content"),
    raw: jsonb("raw")
      .default(sql`'{}'::jsonb`)
      .notNull(),
    ms: integer("ms").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    siteCreatedIdx: index("idx_design_looks_site_id_created_at").on(
      table.siteId,
      table.createdAt,
    ),
    createdIdx: index("idx_design_looks_created_at").on(table.createdAt),
  }),
);

/**
 * design_owned_sites — мерчант подтвердил, что сайт его («Да, сайт мой»): тогда снятие несёт тексты и фото. Домен —
 * нижний регистр, без www. и точки в конце (так нормализует шлюз).
 */
export const designOwnedSites = pgTable(
  "design_owned_sites",
  {
    siteId: text("site_id").notNull(),
    domain: text("domain").notNull(),
    userId: text("user_id").notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.siteId, table.domain] }),
  }),
);

/**
 * theme_snapshot — снимок темы из магазина (drizzle/0042): готовый магазин-источник, снятый командой
 * `sites.cmd.snapshot_theme` (src/store/theme-snapshot/). document — ревизия источника с заглушками картинок,
 * сброшенными выборами товаров и коллекций и меню только на страницы магазина; sections — файлы его опубликованных
 * своих секций с теми же заглушками в значениях по умолчанию. Применяет `ApplyThemeSnapshot`: ревизия магазина из
 * document, секции — через сборщик витрин. Повторный снимок перезаписывает строку; строку темы каталога
 * (theme, base_theme_id = основа) пишет тот же снимок.
 */
export const themeSnapshot = pgTable("theme_snapshot", {
  themeId: text("theme_id").primaryKey(),
  sourceSiteId: text("source_site_id").notNull(),
  sourceRevisionId: text("source_revision_id").notNull(),
  document: jsonb("document").notNull(),
  sections: jsonb("sections").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
