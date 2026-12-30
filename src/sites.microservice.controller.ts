/**
 * RMQ‑контроллер микросервиса «Сайты».
 *
 * Обрабатывает паттерны сообщений:
 * - sites.create_site, sites.get_site, sites.list
 * - sites.update_site, sites.delete_site
 * - sites.attach_domain, sites.verify_domain
 * - sites.freeze_tenant, sites.unfreeze_tenant
 * - sites.check_availability, sites.health_check
 */
import { Controller, Inject, Logger, Optional } from "@nestjs/common";
import {
  Ctx,
  EventPattern,
  MessagePattern,
  Payload,
  RmqContext,
} from "@nestjs/microservices";
import { SitesDomainService } from "./sites.service";
import { PublishCheckService } from "./publish-check/publish-check.service";
import {
  RevisionConflictError,
  RevisionMergeConflictError,
} from "./content/store-content.port";
import { SectionIdDuplicateError } from "./content/section-ids";
import { RoleDuplicateError } from "./content/section-roles";
import { CONSTRUCTOR_LABELS, labelsOf, parseWriter } from "./content/writer";
import { parseUndoScope, undoSourceOf } from "./content/undo-agent-write";
import {
  requestedThemeId,
  ThemeWriteGate,
} from "./store/theme-switch/theme-write-gate";
import { SetThemeCommand } from "./store/theme-switch/set-theme.command";

/** Отказы `SetTheme` словами для кабинета (он показывает `message`). */
const THEME_COMMAND_MESSAGES: Readonly<Record<string, string>> = {
  unknown_theme: "Такой темы нет в каталоге. Выберите тему из списка",
  site_not_found: "Магазин не найден",
  revision_conflict:
    "Магазин только что изменили. Обновите страницу и выберите тему снова",
  theme_apply_in_progress:
    "Тема уже ставится. Подождите минуту и обновите страницу",
  theme_canon_unavailable: "Эта тема пока недоступна для вашего магазина",
};

/** Патч без смены темы: её уже сделала команда. */
function withoutTheme(patch: unknown): Record<string, unknown> {
  const rest: Record<string, unknown> = {
    ...((patch ?? {}) as Record<string, unknown>),
  };
  delete rest.themeId;
  delete rest.theme;
  return rest;
}

/** Самая длинная длина ключа от повторов, которую пускает слой шлюза. */
const IDEMPOTENCY_KEY_MAX = 255;

/** Ключ от повторов из RPC: нет — `undefined`; не строка или слишком длинный — отказ. */
function parseIdempotencyKey(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const valid =
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= IDEMPOTENCY_KEY_MAX;
  if (!valid) throw new Error("invalid_idempotency_key");
  return value;
}

/** Ошибка записи ревизии → устойчивый конверт RPC (шлюз отображает код в HTTP). */
function revisionWriteFailure(e: any) {
  if (e instanceof RevisionMergeConflictError) {
    return {
      success: false,
      code: "REVISION_MERGE_CONFLICT",
      message: e.message,
      conflicts: e.conflicts,
    };
  }
  if (e instanceof RevisionConflictError) {
    return {
      success: false,
      code: "REVISION_CONFLICT",
      message: "revision_conflict",
    };
  }
  if (e instanceof SectionIdDuplicateError) {
    return {
      success: false,
      code: "section-id-duplicate",
      message: e.message,
      duplicates: e.duplicates,
    };
  }
  // Блок 12, часть 12а: второй экземпляр секции с ролью; шлюз отдаёт ответ как есть.
  if (e instanceof RoleDuplicateError) {
    return {
      success: false,
      code: "role-duplicate",
      message: e.message,
      duplicates: e.duplicates,
    };
  }
  return { success: false, message: e?.message ?? "internal_error" };
}

@Controller()
export class SitesMicroserviceController {
  private readonly logger = new Logger(SitesMicroserviceController.name);
  constructor(
    private readonly service: SitesDomainService,
    @Optional() private readonly publishCheck?: PublishCheckService,
    // Без `@Optional`: Nest не поднимет сервис без сторожа. `?` в типе — только
    // для старых spec, которые строят контроллер вручную без записи темы.
    private readonly themeGate?: ThemeWriteGate,
    // Смена темы на тему из магазина и с неё — командой (`themeChangeByCommand`). Необязательна для старых spec.
    @Optional()
    @Inject(SetThemeCommand)
    private readonly setTheme?: Pick<SetThemeCommand, "execute">,
  ) {}

  @MessagePattern("sites.create_site")
  async createSite(@Payload() data: any, @Ctx() _ctx: RmqContext) {
    try {
      this.logger.log(`create_site request: ${JSON.stringify(data)}`);
      const { tenantId, actorUserId, name, slug, companyName, themeId } =
        data ?? {};
      if (!tenantId || !actorUserId || !name) {
        return {
          success: false,
          message: "tenantId, actorUserId and name are required",
        };
      }
      const refusal = await this.themeGate?.refusal({ tenantId, themeId });
      if (refusal) return refusal;
      const result = await this.service.create({
        tenantId,
        actorUserId,
        name,
        slug,
        companyName,
        themeId,
      });
      return { success: true, siteId: result.id, publicUrl: result.publicUrl };
    } catch (e: any) {
      this.logger.error("create_site failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.get_site")
  async getSite(@Payload() data: any) {
    try {
      this.logger.log(`get_site request: ${JSON.stringify(data)}`);
      const { tenantId, siteId } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId are required" };
      const site = await this.service.get(tenantId, siteId);
      return { success: true, site };
    } catch (e: any) {
      this.logger.error("get_site failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.seo_overview")
  async seoOverview(@Payload() data: any) {
    try {
      const { tenantId, siteId } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId are required" };
      const overview = await this.service.seoOverview(tenantId, siteId);
      if (!overview) return { success: false, message: "site_not_found" };
      return { success: true, data: overview };
    } catch (e: any) {
      this.logger.error("seo_overview failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.get_site_by_slug")
  async getSiteBySlug(@Payload() data: any) {
    try {
      this.logger.log(`get_site_by_slug request: ${JSON.stringify(data)}`);
      const { slug } = data ?? {};
      if (!slug) return { success: false, message: "slug is required" };
      const site = await this.service.getBySlug(slug);
      if (!site) return { success: false, message: "not_found" };
      return { success: true, site };
    } catch (e: any) {
      this.logger.error("get_site_by_slug failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * Публичный endpoint для получения магазина по ID (для orders/storefront)
   * Не требует tenantId - используется для создания корзины покупателем
   */
  @MessagePattern("sites.get_shop")
  async getShop(@Payload() data: any) {
    try {
      this.logger.log(`get_shop request: ${JSON.stringify(data)}`);
      const { siteId } = data ?? {};
      if (!siteId) return { success: false, message: "siteId is required" };
      const site = await this.service.getById(siteId);
      if (!site) return { success: false, message: "not_found" };
      return { success: true, data: site };
    } catch (e: any) {
      this.logger.error("get_shop failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.dev_list_all")
  async devListAll() {
    try {
      const sites = await this.service.listAllForDev();
      return { success: true, sites };
    } catch (e: any) {
      this.logger.error("dev_list_all failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.list")
  async listSites(@Payload() data: any) {
    try {
      this.logger.log(`Received sites.list message: ${JSON.stringify(data)}`);
      const { tenantId, cursor, limit } = data ?? {};
      if (!tenantId) {
        this.logger.warn("sites.list request without tenantId");
        return { success: false, message: "tenantId required" };
      }
      const result = await this.service.list(tenantId, limit, cursor);
      this.logger.log(
        `Returning sites.list result: ${result.items?.length ?? 0} items`,
      );
      return { success: true, ...result };
    } catch (e: any) {
      this.logger.error("sites.list failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.update_site")
  async updateSite(@Payload() data: any) {
    try {
      const { tenantId, siteId, patch, actorUserId } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId required" };
      const viaCommand = await this.themeChangeByCommand(
        tenantId,
        siteId,
        patch,
        actorUserId,
      );
      if (viaCommand) return viaCommand;
      const refusal = await this.themeWriteRefusal(tenantId, siteId, patch);
      if (refusal) return refusal;
      const ok = await this.service.update({
        tenantId,
        siteId,
        patch: patch ?? {},
        actorUserId,
      });
      return { success: ok };
    } catch (e: any) {
      this.logger.error("update_site failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * Кнопка «Выбрать тему» кабинета шлёт `update_site` с `themeId`. Тему из магазина (и уход с неё) старый `update()`
   * поставить не может — такую смену ведёт команда `SetTheme`; остальные поля патча пишутся как раньше. `null` —
   * смена темы не командная, патч идёт старым путём.
   */
  private async themeChangeByCommand(
    tenantId: string,
    siteId: string,
    patch: unknown,
    actorUserId: unknown,
  ): Promise<{ success: boolean; code?: string; message?: string } | null> {
    const themeId = requestedThemeId(patch);
    if (typeof themeId !== "string" || !themeId) return null;
    if (!this.themeGate || !this.setTheme) return null;
    const current = await this.service.get(tenantId, siteId);
    const needsCommand = await this.themeGate.needsCommand({
      tenantId,
      themeId,
      currentThemeId: current?.themeId ?? null,
      currentCatalogThemeId: current?.catalogThemeId ?? null,
    });
    if (!needsCommand) return null;
    const result = await this.setTheme.execute({
      tenantId,
      siteId,
      themeId,
      ...(typeof actorUserId === "string" && actorUserId
        ? { actorUserId }
        : {}),
    });
    if (!result.ok)
      return {
        success: false,
        code: result.error.code,
        message: THEME_COMMAND_MESSAGES[result.error.code] ?? result.error.code,
      };
    const rest = withoutTheme(patch);
    if (Object.keys(rest).length === 0) return { success: true };
    const ok = await this.service.update({
      tenantId,
      siteId,
      patch: rest,
      actorUserId: typeof actorUserId === "string" ? actorUserId : undefined,
    });
    return { success: ok };
  }

  /** Отказ, если патч меняет тему в обход каталога и команд; `null` — можно писать. */
  private async themeWriteRefusal(
    tenantId: string,
    siteId: string,
    patch: unknown,
  ) {
    const themeId = requestedThemeId(patch);
    if (!themeId || !this.themeGate) return null;
    const current = await this.service.get(tenantId, siteId);
    return this.themeGate.refusal({
      tenantId,
      themeId,
      currentThemeId: current?.themeId ?? null,
    });
  }

  @MessagePattern("sites.delete_site")
  async deleteSite(@Payload() data: any) {
    try {
      const { tenantId, siteId, hard } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId required" };
      const ok = hard
        ? await this.service.hardDelete(tenantId, siteId)
        : await this.service.softDelete(tenantId, siteId);
      return { success: ok };
    } catch (e: any) {
      this.logger.error("delete_site failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.attach_domain")
  async attachDomain(@Payload() data: any) {
    try {
      const { tenantId, siteId, domain, actorUserId } = data ?? {};
      if (!tenantId || !siteId || !domain || !actorUserId)
        return {
          success: false,
          message: "tenantId, siteId, domain, actorUserId required",
        };
      const res = await this.service.attachDomain({
        tenantId,
        siteId,
        domain,
        actorUserId,
      });
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error("attach_domain failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.verify_domain")
  async verifyDomain(@Payload() data: any) {
    try {
      const { tenantId, siteId, domain } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId required" };
      const ok = await this.service.verifyDomain({ tenantId, siteId, domain });
      return { success: ok };
    } catch (e: any) {
      this.logger.error("verify_domain failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * Публикация. Магазин новой темы сначала проходит проверку публикации
   * (`publish-check/`, 16.11) по изменённому с прошлой публикации: ошибка —
   * отказ `publish_blocked` с находками (`check`), `message` — список того,
   * что починить, словами. `skipChecks: true` — мерчант сам сказал
   * «опубликовать как есть». `actorUserId` — кто нажал публикацию: уходит в
   * событие сборщику (`publishedBy`) и в журнал.
   */
  @MessagePattern("sites.publish")
  async publish(@Payload() data: any) {
    try {
      const { tenantId, siteId, mode, skipChecks, actorUserId } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId required" };
      const gate = this.publishCheck
        ? await this.publishCheck.gate(tenantId, siteId, skipChecks === true)
        : { blocked: false as const, check: null };
      if (gate.blocked) {
        return {
          success: false,
          error: "publish_blocked",
          message: gate.message,
          check: gate.check,
        };
      }
      // Автор публикации — из сессии шлюза; не строка (старый шлюз, системный вызов) — публикация без автора.
      const author =
        typeof actorUserId === "string" && actorUserId ? { actorUserId } : {};
      const res = await this.service.publish({
        tenantId,
        siteId,
        mode,
        ...author,
      });
      await this.publishCheck?.markPublished(
        tenantId,
        siteId,
        gate.check?.revisionId ?? null,
      );
      return {
        success: true,
        ...res,
        ...(gate.check ? { check: gate.check } : {}),
      };
    } catch (e: any) {
      this.logger.error(`publish failed: ${e?.message}`, e?.stack);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /** Проверка перед публикацией без публикации; `check: null` — магазин нынешней темы, проверять нечего. */
  @MessagePattern("sites.publish.check")
  async publishCheckOnly(@Payload() data: any) {
    try {
      const { tenantId, siteId } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId required" };
      if (!this.publishCheck) return { success: true, check: null };
      return {
        success: true,
        check: await this.publishCheck.check(tenantId, siteId),
      };
    } catch (e: any) {
      this.logger.error(`publish check failed: ${e?.message}`, e?.stack);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.freeze_tenant")
  async freeze(@Payload() data: any) {
    try {
      const { tenantId } = data ?? {};
      if (!tenantId) return { success: false, message: "tenantId required" };
      const res = await this.service.freezeTenant(tenantId);
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error("freeze_tenant failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.unfreeze_tenant")
  async unfreeze(@Payload() data: any) {
    try {
      const { tenantId } = data ?? {};
      if (!tenantId) return { success: false, message: "tenantId required" };
      const res = await this.service.unfreezeTenant(tenantId);
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error("unfreeze_tenant failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  // Revisions
  @MessagePattern("sites.revisions.list")
  async listRevisions(@Payload() data: any) {
    try {
      const { tenantId, siteId, limit, before } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId required" };
      // R3: курсор постраничности — совместимое расширение (поле новое,
      // старые items/лимит не меняются; без before — первая страница, как
      // раньше). На проводе курсор — пара {createdAt, id}: голая дата на
      // границе страниц с одинаковым createdAt пропускала бы версии.
      const res = await this.service.listRevisions(
        tenantId,
        siteId,
        limit ?? 50,
        before
          ? { createdAt: new Date(before.createdAt), id: before.id }
          : undefined,
      );
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error("revisions.list failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  // R3: разница двух версий — список операций движка (content/operations).
  @MessagePattern("sites.revisions.diff")
  async diffRevisions(@Payload() data: any) {
    try {
      const { tenantId, siteId, from, to } = data ?? {};
      if (!tenantId || !siteId || !from || !to)
        return {
          success: false,
          message: "tenantId, siteId, from and to required",
        };
      const res = await this.service.diffRevisions(tenantId, siteId, from, to);
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error("revisions.diff failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.revisions.get")
  async getRevision(@Payload() data: any) {
    try {
      const { tenantId, siteId, revisionId } = data ?? {};
      if (!tenantId || !siteId || !revisionId)
        return {
          success: false,
          message: "tenantId, siteId and revisionId required",
        };
      const res = await this.service.getRevision(tenantId, siteId, revisionId);
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error("revisions.get failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.revisions.create")
  async createRevision(@Payload() data: any) {
    try {
      const {
        tenantId,
        siteId,
        data: revData,
        meta,
        actorUserId,
        setCurrent,
        // Ревизия, которую видел конструктор (контракт конструктора).
        expectedCurrentRevisionId,
        mergeOnStale,
        // Автор записи — только от шлюза (К1): из тела и `meta` не читается.
        writer,
        // Ключ от повторов (К3): повтор отдаёт сохранённый ответ.
        idempotencyKey,
      } = data ?? {};
      if (!tenantId || !siteId)
        return { success: false, message: "tenantId and siteId required" };
      const labels = labelsOf(parseWriter(writer), CONSTRUCTOR_LABELS);
      const res = await this.service.createRevision({
        tenantId,
        siteId,
        data: revData,
        meta,
        actorUserId,
        setCurrent,
        // Как обойтись с устаревшей базой, решает сервис по теме магазина:
        // nova — всегда слияние, прочие — слияние только при флаге шлюза
        // (`content/constructor-stale-base.ts`).
        constructorBase: {
          seen: expectedCurrentRevisionId,
          mergeOnStale: mergeOnStale === true,
        },
        // Мерчант — метки конструктора; агент — `agent/mcp`, Визи — `agent/vizi`.
        // От автора зависит и политика слияния (`constructor-stale-base.ts`).
        actor: labels.actor,
        source: labels.source,
        idempotencyKey: parseIdempotencyKey(idempotencyKey),
        // B17: внешний путь сохранения. Конструктор шлёт всю карту страниц,
        // включая досеянные сервером на чтении, — отсеиваем их здесь, иначе
        // они вмораживаются в ревизию и правки темы до них больше не доходят.
        filterSeededPages: true,
      });
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error(`revisions.create failed: ${e?.message}`, e?.stack);
      return revisionWriteFailure(e);
    }
  }

  @MessagePattern("sites.revisions.set_current")
  async setCurrentRevision(@Payload() data: any) {
    try {
      const {
        tenantId,
        siteId,
        revisionId,
        actorUserId,
        // На проводе база отката называется expectedCurrentRevisionId (контракт шлюза).
        expectedCurrentRevisionId: base,
        writer,
      } = data ?? {};
      if (!tenantId || !siteId || !revisionId)
        return {
          success: false,
          message: "tenantId, siteId and revisionId required",
        };
      // Этап 2 (И6): откат — точная копия со сверкой текущей; сменилась —
      // REVISION_CONFLICT (шлюз отдаст 409), ничего не записано.
      // Домен отдаёт только факты (revisionId/restoredFrom) — success
      // добавляет проводной слой, как у всех остальных RPC этого контроллера.
      const res = await this.service.setCurrentRevision({
        tenantId,
        siteId,
        revisionId,
        actorUserId,
        base,
        writer: parseWriter(writer),
      });
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error("revisions.set_current failed", e);
      return revisionWriteFailure(e);
    }
  }

  /**
   * Этап 6 Визи, Ч2: отменить записи агента с ревизии `since`, не трогая
   * правки мерчанта (`content/undo-agent.ts`). Чьи записи — по автору от шлюза
   * (`writer`: агент — `mcp`, Визи — `vizi`), не из тела. Ответ:
   * `{ revisionId | null, restoredFrom, undone, kept }`.
   */
  @MessagePattern("sites.revisions.undo_agent")
  async undoAgentRevisions(@Payload() data: any) {
    try {
      const {
        tenantId,
        siteId,
        since,
        scope,
        actorUserId,
        writer,
        idempotencyKey,
      } = data ?? {};
      if (!tenantId || !siteId || typeof since !== "string" || !since)
        return {
          success: false,
          message: "tenantId, siteId and since required",
        };
      const res = await this.service.undoAgentRevisions({
        tenantId,
        siteId,
        since,
        source: undoSourceOf(parseWriter(writer)),
        scope: parseUndoScope(scope),
        actorUserId,
        idempotencyKey: parseIdempotencyKey(idempotencyKey),
      });
      return { success: true, ...res };
    } catch (e: any) {
      this.logger.error("revisions.undo_agent failed", e);
      return revisionWriteFailure(e);
    }
  }

  @MessagePattern("sites.check_availability")
  async checkAvailability(@Payload() data: any) {
    try {
      const { tenantId, siteId } = data ?? {};
      if (!tenantId || !siteId) {
        return { success: false, message: "tenantId and siteId required" };
      }
      const result = await this.service.checkSiteAvailability(tenantId, siteId);
      return { success: true, ...result };
    } catch (e: any) {
      this.logger.error("check_availability failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * HTTP health check — делает GET запрос на publicUrl сайта.
   * Возвращает { available, statusCode, latencyMs }.
   */
  @MessagePattern("sites.health_check")
  async healthCheck(@Payload() data: any) {
    try {
      const { tenantId, siteId } = data ?? {};
      if (!tenantId || !siteId) {
        return { success: false, message: "tenantId and siteId required" };
      }
      const result = await this.service.healthCheck(tenantId, siteId);
      return { success: true, ...result };
    } catch (e: any) {
      this.logger.error("health_check failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  @MessagePattern("sites.migrate_orphaned")
  async migrateOrphaned() {
    try {
      this.logger.log("Starting orphaned sites migration");
      const result = await this.service.migrateOrphanedSites();
      return { success: true, ...result };
    } catch (e: any) {
      this.logger.error("migrate_orphaned failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * Bulk health check — проверяет все сайты тенанта.
   * Возвращает массив результатов для каждого сайта.
   */
  @MessagePattern("sites.health_check_all")
  async healthCheckAll(@Payload() data: any) {
    try {
      const { tenantId } = data ?? {};
      if (!tenantId) {
        return { success: false, message: "tenantId required" };
      }
      const result = await this.service.healthCheckAll(tenantId);
      return { success: true, ...result };
    } catch (e: any) {
      this.logger.error("health_check_all failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  // ==================== Build Status ====================

  @MessagePattern("sites.build_status")
  async getBuildStatus(@Payload() data: any) {
    try {
      const { tenantId, siteId, buildId } = data ?? {};
      if (!tenantId || !siteId || !buildId) {
        return {
          success: false,
          message: "tenantId, siteId, and buildId required",
        };
      }
      const result = await this.service.getBuildStatus(
        tenantId,
        siteId,
        buildId,
      );
      if (!result) {
        return { success: false, message: "build_not_found" };
      }
      return { success: true, data: result };
    } catch (e: any) {
      this.logger.error("build_status failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  // ==================== Site Products (локальные товары) ====================

  /**
   * Получить список товаров сайта.
   */
  @MessagePattern("sites.products.list")
  async listProducts(@Payload() data: any) {
    try {
      const { tenantId, siteId, limit, offset } = data ?? {};
      if (!tenantId || !siteId) {
        return { success: false, message: "tenantId and siteId required" };
      }
      const page = await this.service.listSiteProducts(siteId, tenantId, {
        ...(limit !== undefined && { limit: Number(limit) }),
        ...(offset !== undefined && { offset: Number(offset) }),
      });
      // `data` остаётся списком: так его читают все, кто звал этот метод до
      // появления страниц. Счётчик и границы уезжают рядом, не ломая форму.
      return {
        success: true,
        data: page.items,
        total: page.total,
        limit: page.limit,
        offset: page.offset,
      };
    } catch (e: any) {
      this.logger.error("products.list failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * Создать товар на сайте.
   */
  @MessagePattern("sites.products.create")
  async createProduct(@Payload() data: any) {
    try {
      const {
        tenantId,
        siteId,
        name,
        description,
        price,
        compareAtPrice,
        images,
        slug,
      } = data ?? {};
      if (!tenantId || !siteId || !name) {
        return {
          success: false,
          message: "tenantId, siteId, and name required",
        };
      }
      const product = await this.service.createSiteProduct(siteId, tenantId, {
        name,
        description,
        price: price ?? 0,
        compareAtPrice,
        images: images ?? [],
        slug,
      });
      return { success: true, data: product };
    } catch (e: any) {
      this.logger.error("products.create failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * Обновить товар.
   */
  @MessagePattern("sites.products.update")
  async updateProduct(@Payload() data: any) {
    try {
      const { tenantId, siteId, productId, ...updates } = data ?? {};
      if (!tenantId || !siteId || !productId) {
        return {
          success: false,
          message: "tenantId, siteId, and productId required",
        };
      }
      const product = await this.service.updateSiteProduct(
        productId,
        siteId,
        tenantId,
        updates,
      );
      return { success: true, data: product };
    } catch (e: any) {
      this.logger.error("products.update failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * Удалить товар.
   */
  @MessagePattern("sites.products.delete")
  async deleteProduct(@Payload() data: any) {
    try {
      const { tenantId, siteId, productId } = data ?? {};
      if (!tenantId || !siteId || !productId) {
        return {
          success: false,
          message: "tenantId, siteId, and productId required",
        };
      }
      await this.service.deleteSiteProduct(productId, siteId, tenantId);
      return { success: true };
    } catch (e: any) {
      this.logger.error("products.delete failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  /**
   * Получить один товар.
   */
  @MessagePattern("sites.products.get")
  async getProduct(@Payload() data: any) {
    try {
      const { tenantId, siteId, productId } = data ?? {};
      if (!tenantId || !siteId || !productId) {
        return {
          success: false,
          message: "tenantId, siteId, and productId required",
        };
      }
      const product = await this.service.getSiteProduct(
        productId,
        siteId,
        tenantId,
      );
      if (!product) {
        return { success: false, message: "product_not_found" };
      }
      return { success: true, data: product };
    } catch (e: any) {
      this.logger.error("products.get failed", e);
      return { success: false, message: e?.message ?? "internal_error" };
    }
  }

  // ==================== Domain Events ====================

  /**
   * Обработка события от Domain Service: домен готов (DNS настроен).
   * Переключает сайт на купленный домен.
   */
  @EventPattern("site-gen.domain_ready")
  async handleDomainReady(@Payload() data: any) {
    this.logger.log(`domain_ready raw payload: ${JSON.stringify(data)}`);
    const { domainId, domainName, siteId, isExternal } = data ?? {};
    this.logger.log(
      `domain_ready parsed: domainId=${domainId}, domainName=${domainName}, siteId=${siteId}, isExternal=${isExternal}`,
    );
    if (!siteId || !domainName) {
      this.logger.warn(
        `domain_ready skipped: missing siteId=${siteId} or domainName=${domainName}`,
      );
      return;
    }
    try {
      await this.service.switchDomain({
        siteId,
        domainId,
        domainName,
        type: isExternal ? "external" : "purchased",
      });
      this.logger.log(
        `domain_ready completed: site ${siteId} -> ${domainName}`,
      );
    } catch (e: any) {
      this.logger.error(
        `handleDomainReady failed for site ${siteId}: ${e?.message}`,
        e?.stack,
      );
    }
  }

  /**
   * Обработка события от Domain Service: внешний домен отвязан.
   * Если домен был активен (publicUrl сайта = этот домен) — восстанавливаем
   * fallback subdomain. Иначе — просто пометим запись истории inactive.
   */
  @EventPattern("site-gen.domain_detached")
  async handleDomainDetached(
    @Payload()
    data: {
      domainId: string;
      name: string;
      siteId: string;
      wasActive: boolean;
    },
  ) {
    this.logger.log(`domain_detached raw payload: ${JSON.stringify(data)}`);
    const { domainId, name, siteId, wasActive } = data ?? {};
    if (!siteId || !domainId) {
      this.logger.warn(
        `domain_detached skipped: missing siteId=${siteId} or domainId=${domainId}`,
      );
      return;
    }
    try {
      if (wasActive) {
        await this.service.restoreFallbackDomain(siteId);
        this.logger.log(
          `domain_detached: restored fallback subdomain for site ${siteId} (was ${name})`,
        );
      } else {
        await this.service.markDomainHistoryInactive(siteId, domainId);
        this.logger.log(
          `domain_detached: marked history inactive for site ${siteId} domain ${name} (never active)`,
        );
      }
    } catch (error: any) {
      this.logger.error(
        `Failed to handle domain_detached for site ${siteId}: ${error?.message}`,
        error?.stack,
      );
      // Re-throw to push back onto DLQ — surface broken state instead of swallowing it.
      throw error;
    }
  }

  /**
   * Async-provisioning entry point for sites reserved during signup.
   * Published by `SitesDomainService.triggerAsyncProvisioning()` on the
   * sites queue; consumed here via the same queue (self-loop). The
   * handler is idempotent — safe to redeliver — and never re-throws, so
   * RMQ will ack on failure to avoid retry storms during REG.RU outages.
   * The orphan reaper in `SiteProvisioningScheduler` picks up any sites
   * left with `domainId IS NULL` and retries on its cron tick.
   */
  @EventPattern("sites.site.provision_requested")
  async handleProvisionRequested(@Payload() data: any) {
    const { siteId, tenantId, companyName } = data ?? {};
    if (!siteId || !tenantId) {
      this.logger.warn(
        `provision_requested skipped: missing siteId/tenantId — ${JSON.stringify(data)}`,
      );
      return;
    }
    try {
      await this.service.finishProvisioning(siteId, tenantId, companyName);
      this.logger.log(
        `provision_requested completed: site ${siteId} tenant ${tenantId}`,
      );
    } catch (e: any) {
      this.logger.error(
        `provision_requested failed for site ${siteId}: ${e?.message}. Orphan reaper will retry.`,
        e?.stack,
      );
      // Swallow the error so Nest acks the message — re-throwing would
      // cause infinite requeue on transient failures (e.g. REG.RU down).
    }
  }
}
