#!/usr/bin/env node
/**
 * Снять тему каталога с готового магазина: RPC `sites.cmd.snapshot_theme` в sites_queue (src/store/theme-snapshot/).
 * Запускается внутри контейнера sites — там есть RABBITMQ_URL и amqplib. Скрипта в образе нет, поэтому так:
 *
 *   docker cp desktop.png <контейнер>:/tmp/desktop.png      # превью главной 1440, необязательно
 *   docker cp mobile.png  <контейнер>:/tmp/mobile.png       # превью главной 390, необязательно
 *   docker exec -i -w /app <контейнер> node --input-type=module - \
 *     --source <siteId> --id taimen --name Taimen \
 *     [--description "…"] [--desktop /tmp/desktop.png] [--mobile /tmp/mobile.png] < scripts/snapshot-theme.mjs
 *
 * Повторный запуск обновляет тему. Ответ команды печатается JSON; отказ — код выхода 1.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import amqp from 'amqplib';

const QUEUE = 'sites_queue';
const REPLY = 'amq.rabbitmq.reply-to';
const TIMEOUT_MS = 120_000;

const FLAGS = {
  '--source': 'sourceSiteId',
  '--id': 'themeId',
  '--name': 'name',
  '--description': 'description',
  '--desktop': 'desktop',
  '--mobile': 'mobile',
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = FLAGS[argv[i]];
    if (!key || argv[i + 1] === undefined) throw new Error(`непонятный аргумент: ${argv[i]}`);
    out[key] = argv[i + 1];
  }
  return out;
}

const png = (file) => (file ? readFileSync(file).toString('base64') : undefined);

async function call(pattern, data) {
  const url = process.env.RABBITMQ_URL;
  if (!url) throw new Error('нет RABBITMQ_URL');
  const connection = await amqp.connect(url);
  try {
    const channel = await connection.createChannel();
    const id = randomUUID();
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('sites не ответил за 120 с')), TIMEOUT_MS);
      channel.consume(
        REPLY,
        (msg) => {
          if (!msg || msg.properties.correlationId !== id) return;
          clearTimeout(timer);
          resolve(JSON.parse(msg.content.toString('utf8')));
        },
        { noAck: true },
      );
    });
    channel.sendToQueue(QUEUE, Buffer.from(JSON.stringify({ pattern, data, id })), {
      replyTo: REPLY,
      correlationId: id,
    });
    const reply = await answer;
    return reply.response ?? reply;
  } finally {
    await connection.close();
  }
}

const args = parseArgs(process.argv.slice(2));
const previews = { desktop: png(args.desktop), mobile: png(args.mobile) };
const result = await call('sites.cmd.snapshot_theme', {
  sourceSiteId: args.sourceSiteId,
  themeId: args.themeId,
  name: args.name,
  ...(args.description ? { description: args.description } : {}),
  ...(previews.desktop || previews.mobile ? { previews } : {}),
});
console.log(JSON.stringify(result, null, 2));
process.exit(result?.success === true ? 0 : 1);
