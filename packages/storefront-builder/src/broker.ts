import * as amqp from 'amqp-connection-manager';
import type { AmqpConnectionManager, ChannelWrapper } from 'amqp-connection-manager';
import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { StorefrontBuilderError, errorText } from './errors';
import {
  CONTENT_EXCHANGE,
  MAX_PRIORITY,
  PRODUCT_EXCHANGE,
  contentEventBody,
  jobBody,
  type BuildJob,
  type ContentEvent,
} from './events';
import type { Log } from './log';
import { AUDITS_QUEUE, AUDIT_RESULTS_QUEUE, type AuditJob, type AuditResult } from './audit/contract';
import { AUDIT_EXCHANGE, type AuditRegressed } from './audit/regressed';
import { PREVIEW_EXCHANGE, type PreviewSignal } from './preview';
import { DESIGNS_QUEUE } from './design/design-queue';
import { DETECTS_QUEUE } from './detect/detect-queue';
import { LOOKS_QUEUE } from './look/look-queue';
import { CHECKS_QUEUE, CHECK_RESULTS_QUEUE, type CheckJob, type CheckResult } from './release/checks';

// RabbitMQ сборщика (design.md блока 6, В6-2 В, Св-3 А). Имена — новые: нынешние sites_queue, sites_build_queue и
// sites_product_events сборщик не объявляет и не читает. Классические очереди: у RabbitMQ 3.13 приоритеты есть только
// у них (факты 21, 24).
//   storefront_builder_events — события: привязана к content.events (topic, «#») и к готовой product.events (fanout);
//   storefront_builds         — задания сборки, приоритет 1–3 (x-max-priority);
//   storefront_section_errors — ошибки секций из браузеров; кладёт шлюз (блок 11, часть 4), Nest emit;
//   storefront_extension_versions — новые версии расширений; кладёт сервис extensions (Nest emit), берёт сборщик и
//                    заводит выпуск расширения (блок 10, release/extension-version.ts);
//   storefront_checks         — задания проверки в браузере (блок 10), их берёт проверяющий процесс;
//   storefront_check_results  — ответы проверки, их берёт ведущий волн сборщика;
//   storefront_looks          — снимки черновика (RPC шлюза), их берёт проверяющий процесс;
//   storefront_designs        — «Дизайн по ссылке» (RPC шлюза), их берёт проверяющий процесс;
//   storefront_audits         — аудит опубликованной страницы после публикации (Lighthouse), его берёт проверяющий процесс;
//   storefront_audit_results  — ответы аудита, их берёт сборщик;
//   storefront.audit          — fanout: «после публикации стало хуже» (audit/regressed.ts); очередь заводит и привязывает
//                    слушатель (шлюз), сборщик только публикует.
// Объявление — на каждом канале при каждом подключении (факт 6): брокер перезапустился — очереди на месте.

export const EVENTS_QUEUE = 'storefront_builder_events';
export const JOBS_QUEUE = 'storefront_builds';
export const SECTION_ERRORS_QUEUE = 'storefront_section_errors';
export const EXTENSION_VERSIONS_QUEUE = 'storefront_extension_versions';
// Журнал платформы (activity-log.publisher.ts site-gen): topic, ключ «<категория>.<действие>».
export const ACTIVITY_EXCHANGE = 'activity.events';
// Ждать подтверждения брокера не дольше, чем extensions (факт 7): лежит брокер — ошибка, а не вечное ожидание.
const PUBLISH_TIMEOUT_MS = 4_000;
// Обработчик упал не из-за сообщения (база или хранилище недоступны) — вернуть сообщение в очередь через секунду.
const REQUEUE_DELAY_MS = 1_000;
const RECONNECT_SECONDS = 2;

// replyTo и correlationId — у события, на которое ждут ответа (публикация из site-gen ждёт номер сборки).
export interface Delivery {
  exchange: string;
  body: unknown;
  replyTo?: string;
  correlationId?: string;
}

export type Handler = (delivery: Delivery) => Promise<void>;

export interface Broker {
  publishJob: (job: BuildJob, priority: number) => Promise<void>;
  publishEvent: (event: ContentEvent) => Promise<void>;
  reply: (replyTo: string, correlationId: string | undefined, body: unknown) => Promise<void>;
  publishActivity: (routingKey: string, envelope: Record<string, unknown>) => Promise<void>;
  publishPreview: (signal: PreviewSignal) => Promise<void>;
  // Задание проверки в браузере (блок 10): ведущий волн → проверяющий процесс.
  publishCheck: (job: CheckJob) => Promise<void>;
  // Ответ проверки (блок 10): проверяющий процесс → ведущий волн.
  publishCheckResult: (result: CheckResult) => Promise<void>;
  // Аудит после публикации: сборщик → проверяющий процесс (задание), обратно — ответ.
  publishAudit: (job: AuditJob) => Promise<void>;
  publishAuditResult: (result: AuditResult) => Promise<void>;
  // Событие «после публикации стало хуже»: сборщик → слушатель (шлюз) через fanout storefront.audit.
  publishAuditRegressed: (event: AuditRegressed) => Promise<void>;
  consume: (queue: string, prefetch: number, handler: Handler) => Promise<void>;
  // Штатная остановка: новых сообщений не брать. Взятые обработчики доделывают, отправка работает до close.
  pause: () => Promise<void>;
  close: () => Promise<void>;
}

export async function declareTopology(channel: ConfirmChannel): Promise<void> {
  await channel.assertExchange(CONTENT_EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(PRODUCT_EXCHANGE, 'fanout', { durable: true });
  await channel.assertExchange(ACTIVITY_EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(PREVIEW_EXCHANGE, 'fanout', { durable: true });
  await channel.assertExchange(AUDIT_EXCHANGE, 'fanout', { durable: true });
  await channel.assertQueue(EVENTS_QUEUE, { durable: true });
  await channel.bindQueue(EVENTS_QUEUE, CONTENT_EXCHANGE, '#');
  await channel.bindQueue(EVENTS_QUEUE, PRODUCT_EXCHANGE, '');
  await channel.assertQueue(JOBS_QUEUE, { durable: true, arguments: { 'x-max-priority': MAX_PRIORITY } });
  // Те же параметры, что у клиента шлюза (queueOptions: { durable: true }): иначе брокер откажет второму.
  await channel.assertQueue(SECTION_ERRORS_QUEUE, { durable: true });
  // То же у клиента сервиса extensions (rabbitmq.module.ts): { durable: true }.
  await channel.assertQueue(EXTENSION_VERSIONS_QUEUE, { durable: true });
  await channel.assertQueue(CHECKS_QUEUE, { durable: true });
  await channel.assertQueue(CHECK_RESULTS_QUEUE, { durable: true });
  // Снимки черновика (28.10): объявляют только сборщик и проверяющий процесс; шлюз очередь не объявляет, а проверяет
  // (checkQueue), поэтому аргументов, которые пришлось бы держать одинаковыми с ним, нет.
  await channel.assertQueue(LOOKS_QUEUE, { durable: true });
  // Детектор анти-паттернов Impeccable — отдельная очередь, не часть снимка.
  await channel.assertQueue(DETECTS_QUEUE, { durable: true });
  // «Дизайн по ссылке» (21.11): так же — шлюз очередь только проверяет.
  await channel.assertQueue(DESIGNS_QUEUE, { durable: true });
  await channel.assertQueue(AUDITS_QUEUE, { durable: true });
  await channel.assertQueue(AUDIT_RESULTS_QUEUE, { durable: true });
}

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const persistent = (priority?: number) => ({ persistent: true, contentType: 'application/json', priority });

function bodyOf(message: ConsumeMessage): unknown {
  try {
    return JSON.parse(message.content.toString('utf8'));
  } catch (error) {
    throw new StorefrontBuilderError('message-invalid', 'не JSON', { path: message.fields.routingKey, cause: error });
  }
}

const isDropped = (error: unknown): boolean =>
  error instanceof StorefrontBuilderError && error.code === 'message-invalid';

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

function deliveryOf(message: ConsumeMessage): Delivery {
  const properties: { replyTo?: unknown; correlationId?: unknown } = message.properties;
  return {
    exchange: message.fields.exchange,
    body: bodyOf(message),
    replyTo: text(properties.replyTo),
    correlationId: text(properties.correlationId),
  };
}

// Сообщение обработано — подтверждаем. Сообщение негодное — в журнал и подтверждаем: повтор его не починит. Упало
// что-то другое — в журнал и через секунду обратно в очередь.
async function deliver(channel: ChannelWrapper, message: ConsumeMessage, handler: Handler, log: Log) {
  try {
    await handler(deliveryOf(message));
    channel.ack(message);
  } catch (error) {
    log('message-failed', { queue: message.fields.routingKey, error: errorText(error), dropped: isDropped(error) });
    if (isDropped(error)) return channel.ack(message);
    setTimeout(() => channel.nack(message, false, true), REQUEUE_DELAY_MS);
  }
}

// Ошибка подготовки канала (закрыли, пока объявлялись очереди; брокер отверг объявление) приходит событием 'error'. Без
// обработчика это необработанное отклонение промиса — процесс падает. Канал переподнимет обёртка при новом подключении.
function openChannel(connection: AmqpConnectionManager, log: Log): ChannelWrapper {
  const channel = connection.createChannel({ setup: declareTopology, publishTimeout: PUBLISH_TIMEOUT_MS });
  channel.on('error', (error: unknown) => log('broker-channel-error', { error: errorText(error) }));
  return channel;
}

type Publishers = Omit<Broker, 'consume' | 'pause' | 'close'>;

// Аудит после публикации: задание и ответ — в очереди, «стало хуже» — в fanout storefront.audit.
const auditPublishersOf = (publisher: ChannelWrapper) => ({
  publishAudit: async (job: AuditJob) => {
    await publisher.sendToQueue(AUDITS_QUEUE, json(job), persistent());
  },
  publishAuditResult: async (result: AuditResult) => {
    await publisher.sendToQueue(AUDIT_RESULTS_QUEUE, json(result), persistent());
  },
  publishAuditRegressed: async (event: AuditRegressed) => {
    await publisher.publish(AUDIT_EXCHANGE, '', json(event), persistent());
  },
});

// Всё, что сборщик отправляет, — через один канал с подтверждениями брокера.
const publishersOf = (publisher: ChannelWrapper): Publishers => ({
  publishJob: async (job, priority) => {
    await publisher.sendToQueue(JOBS_QUEUE, json(jobBody(job)), persistent(priority));
  },
  publishEvent: async (event) => {
    await publisher.publish(CONTENT_EXCHANGE, event.type, json(contentEventBody(event)), persistent());
  },
  // Ответ — в очередь по умолчанию на адрес ответа: у прямого ответа RabbitMQ (direct reply-to) своей очереди нет.
  reply: async (replyTo, correlationId, body) => {
    await publisher.sendToQueue(replyTo, json(body), { correlationId, contentType: 'application/json' });
  },
  publishActivity: async (routingKey, envelope) => {
    await publisher.publish(ACTIVITY_EXCHANGE, routingKey, json(envelope), persistent());
  },
  publishPreview: async (signal) => {
    await publisher.publish(PREVIEW_EXCHANGE, '', json(signal), { contentType: 'application/json' });
  },
  publishCheck: async (job) => {
    await publisher.sendToQueue(CHECKS_QUEUE, json(job), persistent());
  },
  publishCheckResult: async (result) => {
    await publisher.sendToQueue(CHECK_RESULTS_QUEUE, json(result), persistent());
  },
  ...auditPublishersOf(publisher),
});

export function openBroker(url: string, log: Log): Broker {
  const connection = amqp.connect([url], { reconnectTimeInSeconds: RECONNECT_SECONDS });
  connection.on('disconnect', ({ err }: { err?: Error }) => log('broker-disconnected', { error: errorText(err) }));
  const publisher = openChannel(connection, log);
  const consumers: ChannelWrapper[] = [];
  const consume = async (queue: string, prefetch: number, handler: Handler): Promise<void> => {
    const channel = openChannel(connection, log);
    consumers.push(channel);
    await channel.consume(queue, (message) => void deliver(channel, message, handler, log), { prefetch });
  };
  return {
    ...publishersOf(publisher),
    consume,
    pause: async () => {
      await Promise.all(consumers.map((channel) => channel.cancelAll()));
    },
    close: async () => {
      await Promise.all([publisher, ...consumers].map((channel) => channel.close()));
      await connection.close();
    },
  };
}
