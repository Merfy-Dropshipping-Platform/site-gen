/**
 * Команда «снять тему с магазина» — `SnapshotTheme`. RPC: `sites.cmd.snapshot_theme`; запуск в контейнере —
 * scripts/snapshot-theme.mjs.
 *
 *   1. вход — по схеме (zod), отказ `invalid_input`;
 *   2. источник — магазин новой темы с текущей ревизией (`source_not_found`, `source_not_new_theme`); id темы не
 *      занят темой со своим пакетом (`theme_id_taken`: снимок не перезапишет rose или nova);
 *   3. картинка-заглушка старых тем и превью (если переданы) — в хранилище;
 *   4. снимок по правилам snapshot-rules.ts и строка темы каталога (`base_theme_id` — тема источника, владельца нет —
 *      видна всем) — одной транзакцией. Повтор обновляет тему; превью без новых файлов остаются прежними.
 */
import { readFileSync } from "fs";
import * as path from "path";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { isNewThemeId } from "../../content/new-theme-pages";
import {
  toStoreContentSite,
  type StoreContent,
} from "../../content/store-content.port";
import { StoreContentService } from "../../content/store-content.service";
import { ok, refused, type CommandResult } from "../commands/command-result";
import { issuesOf } from "../shared/input-issues";
import { PLACEHOLDER_IMAGE_FILE, takeSnapshot } from "./snapshot-rules";
import {
  PLATFORM_PREFIX,
  THEME_ASSETS,
  type ThemeAssets,
} from "./theme-assets";
import {
  THEME_SNAPSHOT_STORE,
  type ThemeSnapshotStore,
} from "./theme-snapshot.repository";

const base64Png = z.string().min(1).max(8_000_000);

export const SnapshotThemeInputSchema = z.object({
  sourceSiteId: z.string().trim().min(1),
  themeId: z
    .string()
    .trim()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).optional(),
  fitsFor: z.array(z.string().trim().min(1)).max(20).optional(),
  tags: z.array(z.string().trim().min(1)).max(20).optional(),
  /** Скриншоты главной источника (PNG в base64): десктоп 1440 и телефон 390. */
  previews: z
    .object({ desktop: base64Png.optional(), mobile: base64Png.optional() })
    .optional(),
});
export type SnapshotThemeInput = z.infer<typeof SnapshotThemeInputSchema>;

export interface SnapshotThemeEffect {
  themeId: string;
  baseThemeId: string;
  sourceSiteId: string;
  sourceRevisionId: string;
  sections: { total: number; withPlaceholders: number };
  previewDesktop: string | null;
  previewMobile: string | null;
}

@Injectable()
export class SnapshotThemeCommand {
  private readonly logger = new Logger(SnapshotThemeCommand.name);

  constructor(
    @Inject(THEME_SNAPSHOT_STORE) private readonly store: ThemeSnapshotStore,
    @Inject(THEME_ASSETS) private readonly assets: ThemeAssets,
    @Inject(StoreContentService)
    private readonly content: Pick<StoreContent, "load">,
  ) {}

  async execute(raw: unknown): Promise<CommandResult<SnapshotThemeEffect>> {
    const parsed = SnapshotThemeInputSchema.safeParse(raw);
    if (!parsed.success)
      return refused("invalid_input", { issues: issuesOf(parsed.error) });
    const input = parsed.data;

    const source = await this.store.readSource(input.sourceSiteId);
    if (!source) return refused("source_not_found");
    if (!isNewThemeId(source.themeId) || !source.themeId)
      return refused("source_not_new_theme", { themeId: source.themeId });
    const existing = await this.store.themeRow(input.themeId);
    if (existing && existing.baseThemeId === null)
      return refused("theme_id_taken", { themeId: input.themeId });

    // Документ — через порт контента как лежит в ревизии: таблица ревизий только за портом.
    const { document } = await this.content.load(source.id, {
      revisionId: source.revisionId,
      site: toStoreContentSite({
        ...source,
        currentRevisionId: source.revisionId,
      }),
      asStored: true,
    });
    const placeholderImage = await this.assets.upload(
      `${PLATFORM_PREFIX}/theme-placeholders/landscape-image.png`,
      readFileSync(path.join(process.cwd(), PLACEHOLDER_IMAGE_FILE)),
      "image/png",
    );
    const previewDesktop =
      (await this.preview(input.themeId, "desktop", input.previews?.desktop)) ??
      existing?.previewDesktop ??
      null;
    const previewMobile =
      (await this.preview(input.themeId, "mobile", input.previews?.mobile)) ??
      existing?.previewMobile ??
      null;

    const snapshot = takeSnapshot({
      document,
      sections: source.sections,
      placeholderImage,
    });
    await this.store.save(
      {
        id: input.themeId,
        name: input.name,
        description: input.description ?? null,
        baseThemeId: source.themeId,
        fitsFor: input.fitsFor ?? null,
        tags: input.tags ?? null,
        previewDesktop,
        previewMobile,
      },
      {
        sourceSiteId: source.id,
        sourceRevisionId: source.revisionId,
        document: snapshot.document,
        sections: snapshot.sections,
      },
    );
    const withPlaceholders = snapshot.sections.filter(
      (section, index) => section.files !== source.sections[index]?.files,
    ).length;
    this.logger.log(
      `snapshot_theme theme=${input.themeId} source=${source.id} revision=${source.revisionId} ` +
        `sections=${snapshot.sections.length} withPlaceholders=${withPlaceholders}`,
    );
    return ok({
      themeId: input.themeId,
      baseThemeId: source.themeId,
      sourceSiteId: source.id,
      sourceRevisionId: source.revisionId,
      sections: { total: snapshot.sections.length, withPlaceholders },
      previewDesktop,
      previewMobile,
    });
  }

  /** Превью в хранилище; адрес с отметкой времени — повторный снимок не застрянет в кэше. */
  private async preview(
    themeId: string,
    view: "desktop" | "mobile",
    png: string | undefined,
  ): Promise<string | null> {
    if (!png) return null;
    const url = await this.assets.upload(
      `${PLATFORM_PREFIX}/themes/${themeId}/${view}.png`,
      Buffer.from(png, "base64"),
      "image/png",
    );
    return `${url}?v=${Date.now()}`;
  }
}
