import { describe, expect, it } from 'vitest';
import { StorefrontBuilderError } from '../src/errors';
import { jsonLog } from '../src/log';
import { RETRY_DELAYS_MS, readSettings } from '../src/settings';
import { createSlots } from '../src/slots';

// Настройки из окружения, журнал и места — без сети. Значения в тестах — только для тестов, не секреты.
const ENV = {
  DATABASE_URL: 'postgres://u:p@db:5432/sites_service',
  RABBITMQ_URL: 'amqp://u:p@rabbit:5672',
  S3_ENDPOINT: 'http://minio:9000',
  S3_BUCKET: 'storefront',
  S3_ACCESS_KEY: 'key',
  S3_SECRET_KEY: 'secret-value',
  STOREFRONT_API_URL: 'https://gateway.dev.merfy.ru/api',
  ANALYTICS_COLLECTOR_URL: 'https://analytics.dev.merfy.ru/',
  STOREFRONT_UPLOAD_URL: 'https://minio.dev.merfy.ru/ext-files',
  SOURCE_COMMIT: 'a'.repeat(40),
};

describe('настройки', () => {
  it('обязательные — из окружения, остальные — по умолчанию (dev: одно место сборки, одно дорисовки)', () => {
    expect(readSettings(ENV)).toEqual({
      databaseUrl: ENV.DATABASE_URL,
      rabbitmqUrl: ENV.RABBITMQ_URL,
      s3: { endpoint: ENV.S3_ENDPOINT, bucket: 'storefront', accessKeyId: 'key', secretAccessKey: 'secret-value' },
      apiUrl: ENV.STOREFRONT_API_URL,
      analyticsUrl: 'https://analytics.dev.merfy.ru',
      uploadUrl: 'https://minio.dev.merfy.ru',
      storageHosts: ['minio.dev.merfy.ru'],
      commit: ENV.SOURCE_COMMIT,
      port: 8080,
      buildSlots: 1,
      releaseSlots: 1,
      drawSlots: 1,
      drawTimeoutMs: 3000,
      previewRenderers: 5,
      leaseMs: 300_000,
      drainMs: 20_000,
      reconcileMs: 3_600_000,
      productTimeoutMs: 10_000,
      analyticsTimeoutMs: 5_000,
      indexable: false,
      standPage: false,
      freeStyles: false,
      indexNow: null,
      contour: 'dev',
      releasePauseMs: 0,
      releaseTestShop: null,
      libraryRelease: false,
      dadataToken: null,
    });
    expect(RETRY_DELAYS_MS).toEqual([5000, 30_000]);
  });

  // 02.11.2026: dev как прод — стенд и поиск вместе; стенда нет в карте сайта (storefront-storage, sitemap.ts).
  it('страница стенда в сборке — из STOREFRONT_STAND_PAGE, и вместе с поиском', () => {
    expect(readSettings({ ...ENV, STOREFRONT_STAND_PAGE: 'true' }).standPage).toBe(true);
    expect(readSettings({ ...ENV, STOREFRONT_INDEXABLE: 'true' }).standPage).toBe(false);
    expect(readSettings({ ...ENV, STOREFRONT_STAND_PAGE: 'true', STOREFRONT_INDEXABLE: 'true' })).toMatchObject({
      standPage: true,
      indexable: true,
    });
  });

  it('свободные Tailwind-значения — только по STOREFRONT_FREE_STYLES=true', () => {
    expect(readSettings({ ...ENV, STOREFRONT_FREE_STYLES: 'true' }).freeStyles).toBe(true);
    expect(readSettings({ ...ENV, STOREFRONT_FREE_STYLES: 'false' }).freeStyles).toBe(false);
  });

  it('нет STOREFRONT_UPLOAD_URL — settings-invalid с именем переменной (часть 15е, И4: запасного адреса нет)', () => {
    expect(() => readSettings({ ...ENV, STOREFRONT_UPLOAD_URL: undefined })).toThrow(/STOREFRONT_UPLOAD_URL/);
  });

  // Модуль картинок, шаг 3: копии ищутся у адресов с наших хостов; хост хранилища контура — первым и всегда.
  it('хосты картинок: хост хранилища контура и MERFY_STORAGE_HOSTS — строчными, без пустых и повторов', () => {
    const hosts = (list: string | undefined) => readSettings({ ...ENV, MERFY_STORAGE_HOSTS: list }).storageHosts;
    expect(hosts('minio.merfy.ru, MINIO.dev.merfy.ru ,,cdn.merfy.ru')).toEqual([
      'minio.dev.merfy.ru',
      'minio.merfy.ru',
      'cdn.merfy.ru',
    ]);
    expect(hosts(undefined)).toEqual(['minio.dev.merfy.ru']);
  });

  it('нет ANALYTICS_COLLECTOR_URL — settings-invalid с именем переменной (И4: запасного адреса нет)', () => {
    expect(() => readSettings({ ...ENV, ANALYTICS_COLLECTOR_URL: undefined })).toThrow(/ANALYTICS_COLLECTOR_URL/);
  });

  it('числа и флаг поиска — из строк окружения', () => {
    const settings = readSettings({
      ...ENV,
      BUILD_SLOTS: '2',
      DRAW_SLOTS: '4',
      PREVIEW_RENDERERS: '2',
      STOREFRONT_INDEXABLE: 'true',
    });
    expect(settings).toMatchObject({ buildSlots: 2, drawSlots: 4, previewRenderers: 2, indexable: true });
    const indexNow = readSettings({ ...ENV, INDEXNOW_KEY: 'key-12345678' }).indexNow;
    expect(indexNow).toEqual({ key: 'key-12345678', endpoint: 'https://yandex.com/indexnow' });
  });

  // Coolify останавливает контейнер `docker stop -t 30`: ждать сборки дольше 25 с — не успеть снять замок до SIGKILL.
  it('BUILD_DRAIN_MS — до 25 с, больше — settings-invalid', () => {
    expect(readSettings({ ...ENV, BUILD_DRAIN_MS: '25000' }).drainMs).toBe(25_000);
    expect(() => readSettings({ ...ENV, BUILD_DRAIN_MS: '30000' })).toThrow(StorefrontBuilderError);
  });

  // Выпуски (блок 10): контур — только dev или prod; ошибка называет переменную, а не значение.
  it('STOREFRONT_CONTOUR, RELEASE_PAUSE_MS, RELEASE_TEST_SHOP — из окружения; контур не dev и не prod — ошибка', () => {
    const env = { ...ENV, STOREFRONT_CONTOUR: 'prod', RELEASE_PAUSE_MS: '3600000', RELEASE_TEST_SHOP: 'shop-1' };
    expect(readSettings(env)).toMatchObject({ contour: 'prod', releasePauseMs: 3_600_000, releaseTestShop: 'shop-1' });
    expect(() => readSettings({ ...ENV, STOREFRONT_CONTOUR: 'stage' })).toThrow('env#STOREFRONT_CONTOUR');
  });

  // 20.11: автозапуск выпуска библиотечных секций выключен, пока флаг не 'true'; мусор вместо true/false — ошибка.
  it('STORE_LIBRARY_RELEASE_ENABLED — выключен по умолчанию, включается только значением true', () => {
    expect(readSettings(ENV).libraryRelease).toBe(false);
    expect(readSettings({ ...ENV, STORE_LIBRARY_RELEASE_ENABLED: 'false' }).libraryRelease).toBe(false);
    expect(readSettings({ ...ENV, STORE_LIBRARY_RELEASE_ENABLED: 'true' }).libraryRelease).toBe(true);
    expect(() => readSettings({ ...ENV, STORE_LIBRARY_RELEASE_ENABLED: '1' })).toThrow(
      'env#STORE_LIBRARY_RELEASE_ENABLED',
    );
  });

  // Предел выпуска K (В6-2 В): меньше числа мест, при одном месте — 1.
  it.each([
    ['1', undefined, 1],
    ['3', undefined, 2],
    ['3', '1', 1],
  ])('мест %s, RELEASE_SLOTS %s — выпуску %i', (slots, release, expected) => {
    expect(readSettings({ ...ENV, BUILD_SLOTS: slots, RELEASE_SLOTS: release }).releaseSlots).toBe(expected);
  });

  it('RELEASE_SLOTS не меньше мест сборки — settings-invalid: публикации не останется места', () => {
    expect(() => readSettings({ ...ENV, BUILD_SLOTS: '3', RELEASE_SLOTS: '3' })).toThrow(
      'env#RELEASE_SLOTS: больше 2: при 3 местах сборки публикации нужно свободное место',
    );
    expect(() => readSettings({ ...ENV, RELEASE_SLOTS: '2' })).toThrow(/^env#RELEASE_SLOTS: больше 1/);
  });

  it('нет переменной или коммит не 40 знаков — settings-invalid с именем переменной, без значения', () => {
    expect(() => readSettings({ ...ENV, S3_SECRET_KEY: undefined })).toThrow(/^env#S3_SECRET_KEY: /);
    let caught: unknown;
    try {
      readSettings({ ...ENV, SOURCE_COMMIT: 'dev', BUILD_SLOTS: '0' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StorefrontBuilderError);
    expect(caught).toMatchObject({ code: 'settings-invalid', path: 'env#SOURCE_COMMIT' });
    expect(String(caught)).not.toContain('secret-value');
  });
});

describe('журнал', () => {
  it('одна строка JSON: время, сообщение, плоские поля', () => {
    const lines: string[] = [];
    const log = jsonLog(
      (line) => lines.push(line),
      () => new Date('2026-10-08T09:00:00.000Z'),
    );
    log('step', { buildId: 7, step: 'snapshot', ms: 12 });
    log('builder-stopped');
    expect(lines).toEqual([
      '{"at":"2026-10-08T09:00:00.000Z","msg":"step","buildId":7,"step":"snapshot","ms":12}\n',
      '{"at":"2026-10-08T09:00:00.000Z","msg":"builder-stopped"}\n',
    ]);
  });
});

describe('места', () => {
  it('занять сверх размера нельзя; освобождение — один раз, повторное ничего не меняет', () => {
    const slots = createSlots(2);
    const first = slots.take();
    const second = slots.take();
    expect(slots.take()).toBeNull();
    expect(slots.free()).toBe(0);
    first?.();
    first?.();
    expect(slots.free()).toBe(1);
    second?.();
    expect(slots.free()).toBe(2);
  });
});
