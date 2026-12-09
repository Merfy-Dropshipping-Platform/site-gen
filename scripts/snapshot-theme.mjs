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
 *
 * Перенос темы на другой контур (магазины-источники есть только на dev):
 *
 *   # dev: тема и снимок в файл (sites.cmd.export_theme)
 *   docker exec -i -w /app <контейнер dev> node --input-type=module - --export taimen --out /tmp/taimen.json \
 *     < scripts/snapshot-theme.mjs
 *   # прод: файл и превью в контейнер, затем загрузка (sites.cmd.import_theme) — заглушка и превью ложатся в
 *   # хранилище прода, адрес заглушки dev в снимке меняется на прод
 *   docker exec -i -w /app <контейнер прода> node --input-type=module - --import /tmp/taimen.json \
 *     [--desktop /tmp/desktop.png] [--mobile /tmp/mobile.png] < scripts/snapshot-theme.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import amqp from "amqplib";

const QUEUE = "sites_queue";
const REPLY = "amq.rabbitmq.reply-to";
const TIMEOUT_MS = 120_000;

const FLAGS = {
  "--source": "sourceSiteId",
  "--id": "themeId",
  "--name": "name",
  "--description": "description",
  "--desktop": "desktop",
  "--mobile": "mobile",
  "--export": "exportThemeId",
  "--out": "out",
  "--import": "importFile",
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = FLAGS[argv[i]];
    if (!key || argv[i + 1] === undefined)
      throw new Error(`непонятный аргумент: ${argv[i]}`);
    out[key] = argv[i + 1];
  }
  return out;
}

const png = (file) =>
  file ? readFileSync(file).toString("base64") : undefined;

async function call(pattern, data) {
  const url = process.env.RABBITMQ_URL;
  if (!url) throw new Error("нет RABBITMQ_URL");
  const connection = await amqp.connect(url);
  try {
    const channel = await connection.createChannel();
    const id = randomUUID();
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("sites не ответил за 120 с")),
        TIMEOUT_MS,
      );
      channel.consume(
        REPLY,
        (msg) => {
          if (!msg || msg.properties.correlationId !== id) return;
          clearTimeout(timer);
          resolve(JSON.parse(msg.content.toString("utf8")));
        },
        { noAck: true },
      );
    });
    channel.sendToQueue(
      QUEUE,
      Buffer.from(JSON.stringify({ pattern, data, id })),
      {
        replyTo: REPLY,
        correlationId: id,
      },
    );
    const reply = await answer;
    return reply.response ?? reply;
  } finally {
    await connection.close();
  }
}

const args = parseArgs(process.argv.slice(2));
const previews = { desktop: png(args.desktop), mobile: png(args.mobile) };
const withPreviews = previews.desktop || previews.mobile ? { previews } : {};

// Режим — по флагу: --export (выгрузка в файл), --import (загрузка файла), иначе снимок с магазина.
const MODES = [
  {
    when: () => args.exportThemeId,
    run: async () => {
      if (!args.out) throw new Error("--export требует --out <файл>");
      const result = await call("sites.cmd.export_theme", {
        themeId: args.exportThemeId,
      });
      if (result?.success === true)
        writeFileSync(args.out, JSON.stringify(result.data));
      const { data, ...rest } = result ?? {};
      return result?.success === true
        ? {
            ...rest,
            out: args.out,
            themeId: data.theme.id,
            sections: data.snapshot.sections.length,
          }
        : result;
    },
  },
  {
    when: () => args.importFile,
    run: () =>
      call("sites.cmd.import_theme", {
        ...JSON.parse(readFileSync(args.importFile, "utf8")),
        ...withPreviews,
      }),
  },
  {
    when: () => true,
    run: () =>
      call("sites.cmd.snapshot_theme", {
        sourceSiteId: args.sourceSiteId,
        themeId: args.themeId,
        name: args.name,
        ...(args.description ? { description: args.description } : {}),
        ...withPreviews,
      }),
  },
];

const result = await MODES.find((mode) => mode.when()).run();
console.log(JSON.stringify(result, null, 2));
process.exit(result?.success === true ? 0 : 1);
