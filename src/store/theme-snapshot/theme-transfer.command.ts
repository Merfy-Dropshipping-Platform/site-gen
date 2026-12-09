/**
 * Перенос темы из магазина между контурами: магазины-источники есть только на dev, а тема нужна и на проде.
 *
 *   sites.cmd.export_theme — `ExportTheme`: тема и снимок как лежат (`{ themeId }`), плюс адрес заглушки этого контура;
 *   sites.cmd.import_theme — `ImportTheme`: то же на другом контуре. Заглушка старых тем и превью кладутся в хранилище
 *     этого контура, адрес заглушки источника в снимке меняется на свой. Остался адрес хоста источника — отказ
 *     `foreign_urls`: картинка с чужого контура на витрине не нужна. Тема со своим пакетом (rose, nova) не
 *     перезаписывается (`theme_id_taken`), основа — только новая тема (`base_not_new_theme`).
 *
 * Запуск — scripts/snapshot-theme.mjs --export / --import.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { isNewThemeId } from "../../content/new-theme-pages";
import { ok, refused, type CommandResult } from "../commands/command-result";
import { issuesOf } from "../shared/input-issues";
import type { SnapshotSection } from "./snapshot-rules";
import { ThemeIdSchema, ThemePreviewsSchema } from "./snapshot-theme.command";
import {
  THEME_ASSETS,
  uploadPlaceholder,
  uploadPreview,
  type ThemeAssets,
} from "./theme-assets";
import {
  THEME_SNAPSHOT_STORE,
  type ThemeSnapshotStore,
  type ThemeTransfer,
} from "./theme-snapshot.repository";

export const ExportThemeInputSchema = z.object({ themeId: ThemeIdSchema });

export interface ExportThemeEffect extends ThemeTransfer {
  /** Адрес заглушки старых тем на контуре выгрузки — импорт заменит его своим. */
  placeholderImage: string;
}

const SectionSchema = z.object({
  name: z.string().min(1),
  kind: z.string().min(1),
  files: z.record(z.string(), z.string()),
});

export const ImportThemeInputSchema = z.object({
  theme: z.object({
    id: ThemeIdSchema,
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).nullable(),
    baseThemeId: z.string().trim().min(1),
    fitsFor: z.array(z.string().trim().min(1)).max(20).nullable(),
    tags: z.array(z.string().trim().min(1)).max(20).nullable(),
  }),
  snapshot: z.object({
    sourceSiteId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    document: z.record(z.string(), z.unknown()),
    sections: z.array(SectionSchema),
  }),
  placeholderImage: z.string().url(),
  previews: ThemePreviewsSchema,
});

export interface ImportThemeEffect {
  themeId: string;
  baseThemeId: string;
  sections: number;
  placeholders: number;
  previewDesktop: string | null;
  previewMobile: string | null;
}

/** Сколько раз `needle` встречается в `text`. */
const countOf = (text: string, needle: string): number =>
  needle ? text.split(needle).length - 1 : 0;

@Injectable()
export class ExportThemeCommand {
  constructor(
    @Inject(THEME_SNAPSHOT_STORE) private readonly store: ThemeSnapshotStore,
    @Inject(THEME_ASSETS) private readonly assets: ThemeAssets,
  ) {}

  async execute(raw: unknown): Promise<CommandResult<ExportThemeEffect>> {
    const parsed = ExportThemeInputSchema.safeParse(raw);
    if (!parsed.success)
      return refused("invalid_input", { issues: issuesOf(parsed.error) });
    const transfer = await this.store.readTransfer(parsed.data.themeId);
    if (!transfer) return refused("unknown_theme");
    return ok({
      ...transfer,
      placeholderImage: await uploadPlaceholder(this.assets),
    });
  }
}

@Injectable()
export class ImportThemeCommand {
  private readonly logger = new Logger(ImportThemeCommand.name);

  constructor(
    @Inject(THEME_SNAPSHOT_STORE) private readonly store: ThemeSnapshotStore,
    @Inject(THEME_ASSETS) private readonly assets: ThemeAssets,
  ) {}

  async execute(raw: unknown): Promise<CommandResult<ImportThemeEffect>> {
    const parsed = ImportThemeInputSchema.safeParse(raw);
    if (!parsed.success)
      return refused("invalid_input", { issues: issuesOf(parsed.error) });
    const { theme, snapshot, placeholderImage, previews } = parsed.data;
    if (!isNewThemeId(theme.baseThemeId))
      return refused("base_not_new_theme", { baseThemeId: theme.baseThemeId });
    const existing = await this.store.themeRow(theme.id);
    if (existing && existing.baseThemeId === null)
      return refused("theme_id_taken", { themeId: theme.id });

    const placeholder = await uploadPlaceholder(this.assets);
    const text = JSON.stringify({
      document: snapshot.document,
      sections: snapshot.sections,
    });
    const rewritten = text.split(placeholderImage).join(placeholder);
    const sourceOrigin = new URL(placeholderImage).origin;
    const foreign = countOf(rewritten, sourceOrigin);
    if (sourceOrigin !== new URL(placeholder).origin && foreign > 0)
      return refused("foreign_urls", { origin: sourceOrigin, count: foreign });
    const content = JSON.parse(rewritten) as {
      document: Record<string, unknown>;
      sections: SnapshotSection[];
    };

    const previewDesktop =
      (await uploadPreview(
        this.assets,
        theme.id,
        "desktop",
        previews?.desktop,
      )) ??
      existing?.previewDesktop ??
      null;
    const previewMobile =
      (await uploadPreview(
        this.assets,
        theme.id,
        "mobile",
        previews?.mobile,
      )) ??
      existing?.previewMobile ??
      null;
    await this.store.save(
      { ...theme, previewDesktop, previewMobile },
      {
        sourceSiteId: snapshot.sourceSiteId,
        sourceRevisionId: snapshot.sourceRevisionId,
        document: content.document,
        sections: content.sections,
      },
    );
    const placeholders = countOf(rewritten, placeholder);
    this.logger.log(
      `import_theme theme=${theme.id} base=${theme.baseThemeId} sections=${content.sections.length} placeholders=${placeholders}`,
    );
    return ok({
      themeId: theme.id,
      baseThemeId: theme.baseThemeId,
      sections: content.sections.length,
      placeholders,
      previewDesktop,
      previewMobile,
    });
  }
}
