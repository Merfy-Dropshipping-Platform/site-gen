/**
 * Команда «поставить магазину тему из магазина» — `ApplyThemeSnapshot`. Её вызывают `SetTheme` (кнопка «Выбрать
 * тему» в кабинете) и `CreateStore` (магазин сразу с такой темой).
 *
 *   1. снимок темы (`unknown_theme`), магазин в пределах тенанта (`site_not_found`);
 *   2. под блокировкой магазина (`theme_apply_in_progress`) — той же, что у заготовки: две записи секций разом не
 *      идут;
 *   3. ревизия снимка И `themeId` = основа темы (nova), `catalogThemeId` = тема, дата выбора — одной записью с CAS от
 *      прочитанной версии (`revision_conflict`). Своё описание бренда мерчанта (`brand`) остаётся. Порядок такой
 *      потому, что сборщик витрин принимает свои секции только у магазина новой темы;
 *   4. свои секции магазина, которых нет в теме, — не черновик и не на витрине: секции прежней темы не держат
 *      роли (корзина, поиск), не путают конструктор и не попадают в следующую сборку (публикация снимает с витрины
 *      только имена с черновиком). Строки остаются в истории;
 *   5. секции темы — своими секциями магазина через сборщик витрин, как у заготовки (`/sections/save`), не больше
 *      `SKELETON_SAVE_CONCURRENCY` разом. Та же секция с тем же кодом сборщик отвечает «без изменений».
 *
 * Товары, заказы, настройки магазина, домен и тариф команда не трогает. Переиздание — у вызывающего.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { StoreContentService } from "../../content/store-content.service";
import { WriterSchema, labelsOf } from "../../content/writer";
import {
  RevisionConflictError,
  toStoreContentSite,
  type StoreContent,
} from "../../content/store-content.port";
import { SitesDomainService } from "../../sites.service";
import { ok, refused, type CommandResult } from "../commands/command-result";
import { issuesOf } from "../shared/input-issues";
import {
  inPool,
  SKELETON_SAVE_CONCURRENCY,
} from "../skeleton/place-skeleton.command";
import {
  SKELETON_LOCK,
  SKELETON_SECTIONS,
  type SkeletonLock,
  type SkeletonSections,
} from "../skeleton/skeleton-sections";
import {
  THEME_SNAPSHOT_STORE,
  type ThemeSnapshotStore,
  type StoredSnapshot,
} from "./theme-snapshot.repository";

export const ApplyThemeSnapshotInputSchema = z.object({
  tenantId: z.string().trim().min(1),
  siteId: z.string().trim().min(1),
  themeId: z.string().trim().min(1),
  actorUserId: z.string().trim().min(1).optional(),
  writer: WriterSchema,
});
export type ApplyThemeSnapshotInput = z.infer<
  typeof ApplyThemeSnapshotInputSchema
>;

export interface ApplyThemeSnapshotEffect {
  siteId: string;
  themeId: string;
  baseThemeId: string;
  fromThemeId: string | null;
  revisionId: string;
  previousRevisionId: string | null;
  sections: {
    total: number;
    saved: number;
    /** Строки секций прежней темы, снятые из черновиков и с витрины. */
    retired: number;
    skipped: { name: string; reason: string }[];
  };
}

/** Строка магазина, как её отдаёт `SitesDomainService.get`. */
interface SiteRow {
  id: string;
  name: string | null;
  themeId: string | null;
  catalogThemeId?: string | null;
  publicUrl: string | null;
  currentRevisionId: string | null;
  contentModel?: string | null;
}

export interface ApplySites {
  get(tenantId: string, siteId: string): Promise<SiteRow | null>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Ревизия магазина из снимка: своё описание бренда мерчанта остаётся, счётчик правок — следующий. */
export function storeDocumentOf(
  snapshot: Record<string, unknown>,
  previous: Record<string, unknown> | null,
): Record<string, unknown> {
  const lockVersion =
    typeof previous?.lockVersion === "number" ? previous.lockVersion : 0;
  return {
    ...snapshot,
    ...(isRecord(previous?.brand) ? { brand: previous.brand } : {}),
    lockVersion: lockVersion + 1,
  };
}

@Injectable()
export class ApplyThemeSnapshotCommand {
  private readonly logger = new Logger(ApplyThemeSnapshotCommand.name);

  constructor(
    @Inject(SitesDomainService) private readonly sites: ApplySites,
    @Inject(StoreContentService)
    private readonly content: Pick<StoreContent, "load" | "save">,
    @Inject(THEME_SNAPSHOT_STORE) private readonly store: ThemeSnapshotStore,
    @Inject(SKELETON_SECTIONS)
    private readonly sections: Pick<SkeletonSections, "save">,
    @Inject(SKELETON_LOCK) private readonly lock: SkeletonLock,
  ) {}

  async execute(
    raw: unknown,
  ): Promise<CommandResult<ApplyThemeSnapshotEffect>> {
    const parsed = ApplyThemeSnapshotInputSchema.safeParse(raw);
    if (!parsed.success)
      return refused("invalid_input", { issues: issuesOf(parsed.error) });
    const input = parsed.data;

    const snapshot = await this.store.read(input.themeId);
    if (!snapshot) return refused("unknown_theme", { themeId: input.themeId });
    const site = await this.sites.get(input.tenantId, input.siteId);
    if (!site) return refused("site_not_found");

    const run = await this.lock.withSiteLock(site.id, () =>
      this.apply(site, snapshot, input),
    );
    if (!run.locked) return refused("theme_apply_in_progress");
    return run.value;
  }

  private async apply(
    site: SiteRow,
    snapshot: StoredSnapshot,
    input: ApplyThemeSnapshotInput,
  ): Promise<CommandResult<ApplyThemeSnapshotEffect>> {
    const previous = site.currentRevisionId
      ? await this.content.load(site.id, {
          site: toStoreContentSite(site),
          asStored: true,
        })
      : null;
    let revisionId: string;
    try {
      const saved = await this.content.save(site.id, {
        mode: "blind",
        document: storeDocumentOf(
          snapshot.document,
          previous?.document ?? null,
        ),
        tenantId: input.tenantId,
        ...labelsOf(input.writer, {
          actor: "merchant",
          source: "theme-switch",
        }),
        actorUserId: input.actorUserId,
        setCurrent: true,
        expectedVersion: previous?.version ?? null,
        meta: {
          title: "Theme switch",
          fromThemeId: site.catalogThemeId ?? site.themeId,
          toThemeId: snapshot.themeId,
        },
        // Ревизия уже новой темы: шаги записи — как у магазина основы.
        site: toStoreContentSite({ ...site, themeId: snapshot.baseThemeId }),
        sitePatch: {
          themeId: snapshot.baseThemeId,
          catalogThemeId: snapshot.themeId,
          themeAppliedAt: new Date(),
          ...(input.actorUserId ? { updatedBy: input.actorUserId } : {}),
        },
      });
      revisionId = saved.version;
    } catch (e) {
      if (e instanceof RevisionConflictError)
        return refused("revision_conflict");
      throw e;
    }

    const names = snapshot.sections.map((section) => section.name);
    const retired = await this.store.retireSectionsExcept(site.id, names);
    const skipped: { name: string; reason: string }[] = [];
    let saved = 0;
    await inPool(
      snapshot.sections,
      SKELETON_SAVE_CONCURRENCY,
      async (section) => {
        const outcome = await this.sections.save(site.id, section.files);
        if (outcome.ok) saved += 1;
        else skipped.push({ name: section.name, reason: outcome.reason });
      },
    );
    skipped.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));

    this.logger.log(
      `apply_theme_snapshot site=${site.id} theme=${snapshot.themeId} revision=${revisionId} ` +
        `saved=${saved}/${names.length} retired=${retired} skipped=${skipped.length}`,
    );
    return ok({
      siteId: site.id,
      themeId: snapshot.themeId,
      baseThemeId: snapshot.baseThemeId,
      fromThemeId: site.catalogThemeId ?? site.themeId,
      revisionId,
      previousRevisionId: previous?.version ?? null,
      sections: { total: names.length, saved, retired, skipped },
    });
  }
}
