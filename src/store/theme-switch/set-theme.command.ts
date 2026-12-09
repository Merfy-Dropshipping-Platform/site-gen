/**
 * Команда «сменить тему» — `SetTheme` (этап 3, кусок 3.3; И4, Н3, Н9).
 * RPC: `sites.cmd.set_theme`.
 *
 *   1. вход — по схеме (zod), отказ `invalid_input`;
 *   2. слаг темы — по каталогу: опечатка — `unknown_theme` со списком
 *      доступных (старый `update()` молча писал любой `themeId`);
 *   3. та же тема — эффект «без изменений», ничего не пересеивается;
 *   4. документ магазина — через порт `StoreContent.load`; новый документ —
 *      канон новой темы + свои страницы и меню мерчанта (`planThemeSwitch`,
 *      там же Н3 и Н9); запись — через `StoreContent.save` с CAS от
 *      прочитанной версии: чужая запись между чтением и записью —
 *      `revision_conflict`, тема магазина при этом не меняется;
 *   5. только после записи ревизии — `themeId` и дата выбора темы в строке
 *      магазина (раньше порядок был обратный: при сбое пересева магазин
 *      оставался с новой темой и старым содержимым);
 *   6. опубликованный магазин переиздаётся; статус — в ответе
 *      (`started` фоном, `done`/`failed` при `wait`).
 *
 * Ответ — эффект с отчётом: что перенесено, переименовано, приведено к
 * полной форме, пересеяно, убрано и потеряно.
 */
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { z } from "zod";
import { StoreContentService } from "../../content/store-content.service";
import { WriterSchema, labelsOf } from "../../content/writer";
import {
  RevisionConflictError,
  toStoreContentSite,
  type StoreContent,
} from "../../content/store-content.port";
import { SitesEventsService } from "../../events/events.service";
import { SitesDomainService } from "../../sites.service";
import { ok, refused, type CommandResult } from "../commands/command-result";
import {
  THEME_CATALOG,
  hasStorefrontPackage,
  type ThemeCatalog,
} from "../theme-catalog";
import { canonAsLoadedByPort } from "./canon-reference";
import { planThemeSwitch, type ThemeSwitchReport } from "./theme-switch.plan";
import {
  ApplyThemeSnapshotCommand,
  type ApplyThemeSnapshotEffect,
} from "../theme-snapshot/apply-theme-snapshot.command";
import { BackgroundWork, within } from "../shared/background-work";
import { errorMessage } from "../shared/error-message";
import { issuesOf } from "../shared/input-issues";

export const SetThemeInputSchema = z.object({
  tenantId: z.string().trim().min(1),
  siteId: z.string().trim().min(1),
  themeId: z.string().trim().min(1),
  actorUserId: z.string().trim().min(1).optional(),
  /** Кто меняет тему (К1): ставит шлюз; агент пишет метки `agent/mcp|vizi`. Нет — мерчант. */
  writer: WriterSchema,
  /** Дождаться итога переиздания опубликованного магазина. */
  wait: z.boolean().default(false),
  waitTimeoutMs: z.number().int().min(1_000).max(300_000).default(120_000),
});
export type SetThemeInput = z.infer<typeof SetThemeInputSchema>;

export type RepublishStatus =
  | { status: "not_needed"; reason: "same_theme" | "not_published" }
  | { status: "started" }
  | { status: "done"; url: string | null; buildId: string | null }
  | { status: "failed"; error: string };

export interface SetThemeEffect {
  changed: boolean;
  siteId: string;
  fromThemeId: string | null;
  toThemeId: string;
  /** Текущая ревизия после команды. */
  revisionId: string | null;
  /** Ревизия, от которой команда строила новый документ. */
  previousRevisionId: string | null;
  report: ThemeSwitchReport | null;
  /** Тема из магазина: секции снимка, записанные в магазин (у остальных тем ключа нет). */
  snapshot?: ApplyThemeSnapshotEffect["sections"];
  republish: RepublishStatus;
}

/** Строка магазина, как её отдаёт `SitesDomainService.get`. */
interface SiteRow {
  id: string;
  name: string | null;
  themeId: string | null;
  /** Тема из магазина, если выбрана она (`themeId` тогда — её основа). */
  catalogThemeId?: string | null;
  status: string | null;
  publicUrl: string | null;
  currentRevisionId: string | null;
  contentModel?: string | null;
}

/** Тема магазина для мерчанта: выбранная тема из магазина или `themeId`. */
const chosenThemeOf = (site: SiteRow): string | null =>
  site.catalogThemeId ?? site.themeId;

/** Что команде нужно от sites-сервиса (реализует `SitesDomainService`). */
export interface ThemeSwitchSites {
  get(tenantId: string, siteId: string): Promise<SiteRow | null>;
  buildInitialRevision(
    themeId: string,
  ): Promise<Record<string, unknown> | null>;
  publish(params: {
    tenantId: string;
    siteId: string;
    mode: "production";
  }): Promise<{ url?: string | null; buildId?: string | null }>;
}

@Injectable()
export class SetThemeCommand {
  private readonly logger = new Logger(SetThemeCommand.name);
  private readonly background = new BackgroundWork(
    this.logger,
    "theme-switch republish",
  );

  constructor(
    @Inject(SitesDomainService) private readonly sites: ThemeSwitchSites,
    // Команде нужны только чтение и запись документа — зависимость ровно на них.
    @Inject(StoreContentService)
    private readonly content: Pick<StoreContent, "load" | "save">,
    @Inject(THEME_CATALOG) private readonly catalog: ThemeCatalog,
    @Inject(SitesEventsService)
    private readonly events: Pick<SitesEventsService, "emit">,
    // Тема из магазина ставится снимком. Необязательна: тесты, собирающие команду руками, работают без неё.
    @Optional()
    @Inject(ApplyThemeSnapshotCommand)
    private readonly snapshot?: Pick<ApplyThemeSnapshotCommand, "execute">,
  ) {}

  async execute(raw: unknown): Promise<CommandResult<SetThemeEffect>> {
    const parsed = SetThemeInputSchema.safeParse(raw);
    if (!parsed.success) {
      return refused("invalid_input", {
        issues: issuesOf(parsed.error),
      });
    }
    const input = parsed.data;

    const theme = await this.catalog.find(input.themeId, input.tenantId);
    if (!theme) {
      const available = (await this.catalog.list(input.tenantId)).map(
        (t) => t.id,
      );
      return refused("unknown_theme", { themeId: input.themeId, available });
    }
    const site = await this.sites.get(input.tenantId, input.siteId);
    if (!site) return refused("site_not_found");
    if (chosenThemeOf(site) === theme.id) return ok(unchanged(site, theme.id));
    if (theme.baseThemeId) return this.applySnapshot(site, input, theme.id);

    const canon = await this.sites.buildInitialRevision(theme.id);
    if (!canon)
      return refused("theme_canon_unavailable", { themeId: theme.id });
    const previous = site.currentRevisionId
      ? await this.content.load(site.id, { site: toStoreContentSite(site) })
      : null;
    const plan = planThemeSwitch({
      previous: previous?.document ?? null,
      canon,
      previousCanon: await this.previousCanon(site),
    });

    const revisionId = await this.write(
      site,
      input,
      theme.id,
      plan.document,
      previous?.version ?? null,
    );
    if (!revisionId) return refused("revision_conflict");

    this.events.emit("sites.site.updated", {
      tenantId: input.tenantId,
      siteId: site.id,
      patch: { themeId: theme.id },
    });

    return ok({
      changed: true,
      siteId: site.id,
      fromThemeId: site.themeId,
      toThemeId: theme.id,
      revisionId,
      previousRevisionId: previous?.version ?? null,
      report: plan.report,
      republish: await this.republish(site, input),
    });
  }

  /** Дождаться фоновых переизданий, запущенных командой (тесты). */
  settle(): Promise<void> {
    return this.background.settle();
  }

  /**
   * Тема из магазина: ревизия и секции снимка (`ApplyThemeSnapshot`), магазин переходит на основу темы. Дальше — как
   * у любой смены темы: событие и переиздание опубликованного магазина (публикация переводит маршрут временного
   * домена в раздачу новых тем).
   */
  private async applySnapshot(
    site: SiteRow,
    input: SetThemeInput,
    themeId: string,
  ): Promise<CommandResult<SetThemeEffect>> {
    if (!this.snapshot) return refused("theme_canon_unavailable", { themeId });
    const applied = await this.snapshot.execute({
      tenantId: input.tenantId,
      siteId: site.id,
      themeId,
      actorUserId: input.actorUserId,
      writer: input.writer,
    });
    if (!applied.ok) return applied;
    const effect = applied.effect;
    this.events.emit("sites.site.updated", {
      tenantId: input.tenantId,
      siteId: site.id,
      patch: { themeId: effect.baseThemeId, catalogThemeId: themeId },
    });
    return ok({
      changed: true,
      siteId: site.id,
      fromThemeId: chosenThemeOf(site),
      toThemeId: themeId,
      revisionId: effect.revisionId,
      previousRevisionId: effect.previousRevisionId,
      report: null,
      snapshot: effect.sections,
      republish: await this.republish(site, input),
    });
  }

  /** Канон прежней темы в виде порта; нет пакета темы — не с чем сравнивать. */
  private async previousCanon(
    site: SiteRow,
  ): Promise<Record<string, unknown> | null> {
    if (!site.themeId || !hasStorefrontPackage(site.themeId)) return null;
    const canon = await this.sites.buildInitialRevision(site.themeId);
    if (!canon) return null;
    return canonAsLoadedByPort(canon, site.themeId, site);
  }

  /**
   * Новая ревизия И `site.themeId`/`themeAppliedAt` — ОДНОЙ транзакцией через
   * порт (этап 3, В4; было — отдельный `recordThemeChoice()` после этой
   * записи: при сбое между ними ревизия новой темы уже текущая, а `themeId`
   * ещё старый). CAS не прошёл — `null`, чужая запись успела раньше, в базе
   * ничего нового (ни ревизии, ни смены темы).
   */
  private async write(
    site: SiteRow,
    input: SetThemeInput,
    toThemeId: string,
    document: Record<string, unknown>,
    expectedVersion: string | null,
  ): Promise<string | null> {
    try {
      const saved = await this.content.save(site.id, {
        mode: "blind",
        document,
        tenantId: input.tenantId,
        ...labelsOf(input.writer, {
          actor: "merchant",
          source: "theme-switch",
        }),
        actorUserId: input.actorUserId,
        setCurrent: true,
        expectedVersion,
        meta: {
          title: "Theme switch",
          fromThemeId: site.themeId,
          toThemeId,
        },
        site: toStoreContentSite(site),
        sitePatch: {
          themeId: toThemeId,
          // Тема со своим пакетом: прежний выбор темы из магазина снимается.
          catalogThemeId: null,
          themeAppliedAt: new Date(),
          ...(input.actorUserId ? { updatedBy: input.actorUserId } : {}),
        },
      });
      return saved.version;
    } catch (e) {
      if (e instanceof RevisionConflictError) return null;
      throw e;
    }
  }

  private async republish(
    site: SiteRow,
    input: SetThemeInput,
  ): Promise<RepublishStatus> {
    if (site.status !== "published")
      return { status: "not_needed", reason: "not_published" };
    const run = this.sites
      .publish({
        tenantId: input.tenantId,
        siteId: site.id,
        mode: "production",
      })
      .then(
        (res): RepublishStatus => ({
          status: "done",
          url: res?.url ?? null,
          buildId: res?.buildId ?? null,
        }),
        (e: unknown): RepublishStatus => ({
          status: "failed",
          error: errorMessage(e),
        }),
      )
      .then((status) => {
        this.logger.log(
          `theme-switch republish: site=${site.id} ${status.status}`,
        );
        return status;
      });
    const tracked = this.background.start(run);
    if (!input.wait) return STARTED;
    return (await within(tracked, input.waitTimeoutMs, STARTED)) ?? STARTED;
  }
}

const STARTED: RepublishStatus = { status: "started" };

function unchanged(site: SiteRow, themeId: string): SetThemeEffect {
  return {
    changed: false,
    siteId: site.id,
    fromThemeId: chosenThemeOf(site),
    toThemeId: themeId,
    revisionId: site.currentRevisionId,
    previousRevisionId: site.currentRevisionId,
    report: null,
    republish: { status: "not_needed", reason: "same_theme" },
  };
}
