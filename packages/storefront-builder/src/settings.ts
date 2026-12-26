import { z } from 'zod';
import { StorefrontBuilderError } from './errors';
import { INDEXNOW_URL } from './indexnow';
import { parseWith } from './parse';
import { releaseSlotsFor } from './release';

// Настройки сборщика — из переменных окружения приложения Coolify (design.md блока 6, раздел 4: «число мест — из
// настроек; на dev — 1»). Ошибка называет переменную, но не значение: значения бывают секретами.
const count = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  RABBITMQ_URL: z.string().min(1),
  S3_ENDPOINT: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  // Адрес API платформы для конфига витрины (блок 3): https://gateway.dev.merfy.ru/api на dev.
  STOREFRONT_API_URL: z.url(),
  // Сборщик аналитики для конфига витрины (блок 11, И4): https://analytics.dev.merfy.ru на dev. Запасного адреса нет:
  // переменной нет — сборщик не стартует и называет её.
  ANALYTICS_COLLECTOR_URL: z.url(),
  // Хранилище файлов покупательницы для CSP витрин (блок 15, часть 15е, Р15е-5): origin MINIO_URL extensions контура —
  // https://minio.dev.merfy.ru на dev. Запасного адреса нет: переменной нет — сборщик не стартует.
  STOREFRONT_UPLOAD_URL: z.url(),
  // Коммит образа: справка в манифесте сборки (блок 4, В4-1 В). Coolify отдаёт его приложению сам.
  SOURCE_COMMIT: z.string().regex(/^[0-9a-f]{40}$/),
  PORT: count(8080),
  BUILD_SLOTS: count(1),
  // Предел выпуска K (В6-2 В): нет — на одно меньше мест, но не меньше одного (release.ts).
  RELEASE_SLOTS: z.coerce.number().int().positive().optional(),
  DRAW_SLOTS: count(1),
  DRAW_TIMEOUT_MS: count(3_000),
  // Процессов рендера превью — не больше стольких магазинов разом (блок 1 «Секций и SDK», п. 8: без таймера простоя).
  PREVIEW_RENDERERS: count(5),
  BUILD_LEASE_MS: count(300_000),
  // Сколько штатная остановка ждёт идущие сборки. Coolify останавливает контейнер `docker stop -t 30`: через 30 с —
  // SIGKILL, поэтому предел — 25 с, по умолчанию 20 с: остаток — на «прервана», снятие замка и выход.
  BUILD_DRAIN_MS: z.coerce.number().int().positive().max(25_000).default(20_000),
  RECONCILE_MS: count(3_600_000),
  PRODUCT_TIMEOUT_MS: count(10_000),
  ANALYTICS_TIMEOUT_MS: count(5_000),
  // Магазины для поиска: robots.txt открыт и есть карта сайта (блок 5). С 02.11.2026 на dev — тоже (владелец: «dev как
  // прод»), чтобы robots и карту проверять до прода.
  STOREFRONT_INDEXABLE: z.enum(['true', 'false']).default('false'),
  // Страница стенда /theme-stand в сборке магазина (шаг 7 блока 9: эталон стенда на dev по адресу магазина). С поиском
  // тоже можно: у стенда noindex, карта сайта его не берёт (storefront-storage, sitemap.ts).
  STOREFRONT_STAND_PAGE: z.enum(['true', 'false']).default('false'),
  // Экспериментальный свободный режим: секции магазина могут использовать произвольные значения Tailwind (цвета,
  // шрифты, тени, радиусы). По умолчанию выключен — обычные проверки классов не меняются.
  STOREFRONT_FREE_STYLES: z.enum(['true', 'false']).default('false'),
  // IndexNow (design.md, раздел 4): ключ — тот же, что у раздачи (блок 5); нет ключа — уведомлений нет.
  INDEXNOW_KEY: z.string().min(8).optional(),
  INDEXNOW_URL: z.url().default(INDEXNOW_URL),
  // Выпуски (блок 10): контур журнала выпусков; выдержка между волнами (dev — 0, прод — час); тестовый магазин
  // владельца — волна 0 выпусков платформы и расширений (тему ведёт команда выпуска с --test-shop).
  STOREFRONT_CONTOUR: z.enum(['dev', 'prod']).default('dev'),
  RELEASE_PAUSE_MS: z.coerce.number().int().nonnegative().default(0),
  RELEASE_TEST_SHOP: z.string().min(1).optional(),
  // Автозапуск выпуска библиотечных секций при старте (20.11): новые версии секций платформы — в копии магазинов, по
  // истории библиотеки. Выключен по умолчанию; на dev включает владелец, на проде после тестового магазина ждёт approve.
  STORE_LIBRARY_RELEASE_ENABLED: z.enum(['true', 'false']).default('false'),
  // Публичный ключ подсказок адреса DaData (оформление заказа, 03.11) — та же переменная, что у sites: ключ видит браузер,
  // как у пяти тем. Нет — у оформления подсказок адреса нет.
  DADATA_API_KEY: z.string().min(1).max(100).optional(),
  // Хосты хранилища картинок через запятую (модуль картинок, шаг 3; как MERFY_STORAGE_HOSTS у merfy-mcp): у адресов с этих
  // хостов ищутся копии. Хост STOREFRONT_UPLOAD_URL входит всегда — маркеры читаются с него. На dev в данных бывают адреса
  // с хостом прода, его добавляют сюда.
  MERFY_STORAGE_HOSTS: z.string().optional(),
});

// Паузы перед повторами упавшей сборки: три запуска — первый и два повтора (раздел 4, В6-4).
export const RETRY_DELAYS_MS = [5_000, 30_000] as const;

export interface Settings {
  databaseUrl: string;
  rabbitmqUrl: string;
  s3: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string };
  apiUrl: string;
  analyticsUrl: string;
  uploadUrl: string;
  // Хосты, чьи картинки имеют копии: хост хранилища контура первым (image-markers.ts).
  storageHosts: string[];
  commit: string;
  port: number;
  buildSlots: number;
  releaseSlots: number;
  drawSlots: number;
  drawTimeoutMs: number;
  previewRenderers: number;
  leaseMs: number;
  drainMs: number;
  reconcileMs: number;
  productTimeoutMs: number;
  analyticsTimeoutMs: number;
  indexable: boolean;
  standPage: boolean;
  freeStyles: boolean;
  indexNow: { key: string; endpoint: string } | null;
  contour: 'dev' | 'prod';
  releasePauseMs: number;
  releaseTestShop: string | null;
  libraryRelease: boolean;
  dadataToken: string | null;
}

// K больше «мест − 1» — волна выпуска займёт все места, и публикация будет ждать её целиком.
function releaseSlotsOf(buildSlots: number, configured: number | undefined): number {
  const limit = releaseSlotsFor(buildSlots);
  if (configured === undefined || configured <= limit) return configured ?? limit;
  const text = `больше ${limit}: при ${buildSlots} местах сборки публикации нужно свободное место`;
  throw new StorefrontBuilderError('settings-invalid', text, { path: 'env#RELEASE_SLOTS' });
}

type Env = z.infer<typeof envSchema>;

// Адреса сервисов и сборщик аналитики (блок 11). Косую черту в конце адреса сборщика срезаем: модуль шлёт на
// <адрес>/collect, «//collect» конфиг не пропустит.
function servicesOf(value: Env): Pick<Settings, 'apiUrl' | 'analyticsUrl' | 'uploadUrl' | 'analyticsTimeoutMs'> {
  return {
    apiUrl: value.STOREFRONT_API_URL,
    uploadUrl: new URL(value.STOREFRONT_UPLOAD_URL).origin,
    analyticsUrl: value.ANALYTICS_COLLECTOR_URL.replace(/\/+$/, ''),
    analyticsTimeoutMs: value.ANALYTICS_TIMEOUT_MS,
  };
}

// Хосты картинок с копиями: хост хранилища контура и хосты из MERFY_STORAGE_HOSTS, строчными, без повторов.
function storageHostsOf(value: Env): string[] {
  const listed = (value.MERFY_STORAGE_HOSTS ?? '').split(',').map((host) => host.trim().toLowerCase());
  const own = new URL(value.STOREFRONT_UPLOAD_URL).host.toLowerCase();
  return [...new Set([own, ...listed.filter((host) => host !== '')])];
}

// Хранилище и брокер из переменных окружения.
function connectionsOf(value: Env): Pick<Settings, 'databaseUrl' | 'rabbitmqUrl' | 's3'> {
  return {
    databaseUrl: value.DATABASE_URL,
    rabbitmqUrl: value.RABBITMQ_URL,
    s3: {
      endpoint: value.S3_ENDPOINT,
      bucket: value.S3_BUCKET,
      accessKeyId: value.S3_ACCESS_KEY,
      secretAccessKey: value.S3_SECRET_KEY,
    },
  };
}

export function readSettings(env: NodeJS.ProcessEnv): Settings {
  const value = parseWith(envSchema, env, 'settings-invalid', 'env');
  return {
    ...connectionsOf(value),
    ...servicesOf(value),
    storageHosts: storageHostsOf(value),
    commit: value.SOURCE_COMMIT,
    port: value.PORT,
    buildSlots: value.BUILD_SLOTS,
    releaseSlots: releaseSlotsOf(value.BUILD_SLOTS, value.RELEASE_SLOTS),
    drawSlots: value.DRAW_SLOTS,
    drawTimeoutMs: value.DRAW_TIMEOUT_MS,
    previewRenderers: value.PREVIEW_RENDERERS,
    leaseMs: value.BUILD_LEASE_MS,
    drainMs: value.BUILD_DRAIN_MS,
    reconcileMs: value.RECONCILE_MS,
    productTimeoutMs: value.PRODUCT_TIMEOUT_MS,
    indexable: value.STOREFRONT_INDEXABLE === 'true',
    standPage: value.STOREFRONT_STAND_PAGE === 'true',
    freeStyles: value.STOREFRONT_FREE_STYLES === 'true',
    indexNow: value.INDEXNOW_KEY === undefined ? null : { key: value.INDEXNOW_KEY, endpoint: value.INDEXNOW_URL },
    contour: value.STOREFRONT_CONTOUR,
    releasePauseMs: value.RELEASE_PAUSE_MS,
    releaseTestShop: value.RELEASE_TEST_SHOP ?? null,
    libraryRelease: value.STORE_LIBRARY_RELEASE_ENABLED === 'true',
    dadataToken: value.DADATA_API_KEY ?? null,
  };
}
