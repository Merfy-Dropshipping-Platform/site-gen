/**
 * Чтение и запись снимков тем из магазина (drizzle/0042) и того, что нужно для снимка и применения: магазин-источник,
 * его текущая ревизия и опубликованные свои секции; черновики своих секций магазина при смене темы.
 */
import { Inject, Injectable } from "@nestjs/common";
import { and, eq, notInArray, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { PG_CONNECTION } from "../../constants";
import * as schema from "../../db/schema";
import type { SnapshotSection } from "./snapshot-rules";

export interface SourceStore {
  id: string;
  name: string;
  themeId: string | null;
  revisionId: string;
  publicUrl: string | null;
  contentModel: string | null;
  sections: SnapshotSection[];
}

export interface CatalogThemeRow {
  id: string;
  name: string;
  description: string | null;
  baseThemeId: string;
  fitsFor: string[] | null;
  tags: string[] | null;
  previewDesktop: string | null;
  previewMobile: string | null;
}

/** Тема из магазина целиком — для переноса на другой контур (scripts/snapshot-theme.mjs --export / --import). */
export interface ThemeTransfer {
  theme: Omit<CatalogThemeRow, "previewDesktop" | "previewMobile">;
  snapshot: {
    sourceSiteId: string;
    sourceRevisionId: string;
    document: Record<string, unknown>;
    sections: SnapshotSection[];
  };
}

export interface StoredSnapshot {
  themeId: string;
  baseThemeId: string;
  document: Record<string, unknown>;
  sections: SnapshotSection[];
}

export interface ThemeSnapshotStore {
  /** Источник: магазин с текущей ревизией и опубликованными своими секциями; нет магазина или ревизии — `null`. */
  readSource(siteId: string): Promise<SourceStore | null>;
  /** Строка темы, если есть: `baseThemeId` — основа (`null` — тема со своим пакетом). */
  themeRow(themeId: string): Promise<{
    baseThemeId: string | null;
    previewDesktop: string | null;
    previewMobile: string | null;
  } | null>;
  /** Тема каталога и снимок — одной транзакцией; повтор перезаписывает. */
  save(
    theme: CatalogThemeRow,
    snapshot: {
      sourceSiteId: string;
      sourceRevisionId: string;
      document: unknown;
      sections: unknown;
    },
  ): Promise<void>;
  /** Снимок темы с её основой или `null`. */
  read(themeId: string): Promise<StoredSnapshot | null>;
  /** Тема из магазина со снимком для переноса или `null` (нет снимка или тема со своим пакетом). */
  readTransfer(themeId: string): Promise<ThemeTransfer | null>;
  /**
   * Свои секции магазина, которых нет в `keep` (имена с префиксом), — не черновик и не на витрине: секции прежней
   * темы уходят из конструктора и из следующей сборки. Ответ — сколько строк снято.
   */
  retireSectionsExcept(
    siteId: string,
    keep: readonly string[],
  ): Promise<number>;
}

export const THEME_SNAPSHOT_STORE = Symbol("THEME_SNAPSHOT_STORE");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const filesOf = (source: unknown): Record<string, string> =>
  isRecord(source)
    ? Object.fromEntries(
        Object.entries(source).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : {};

const sectionsOf = (value: unknown): SnapshotSection[] =>
  Array.isArray(value)
    ? value.flatMap((item: unknown) =>
        isRecord(item) &&
        typeof item.name === "string" &&
        typeof item.kind === "string"
          ? [{ name: item.name, kind: item.kind, files: filesOf(item.files) }]
          : [],
      )
    : [];

@Injectable()
export class DrizzleThemeSnapshotStore implements ThemeSnapshotStore {
  constructor(
    @Inject(PG_CONNECTION)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  async readSource(siteId: string): Promise<SourceStore | null> {
    const [site] = await this.db
      .select({
        id: schema.site.id,
        name: schema.site.name,
        themeId: schema.site.themeId,
        revisionId: schema.site.currentRevisionId,
        publicUrl: schema.site.publicUrl,
        contentModel: schema.site.contentModel,
      })
      .from(schema.site)
      .where(
        and(eq(schema.site.id, siteId), sql`${schema.site.deletedAt} IS NULL`),
      );
    if (!site?.revisionId) return null;
    const rows = await this.db
      .select({
        name: schema.storefrontSection.name,
        kind: schema.storefrontSection.kind,
        source: schema.storefrontSection.source,
      })
      .from(schema.storefrontSection)
      .where(
        and(
          eq(schema.storefrontSection.author, "shop"),
          eq(schema.storefrontSection.owner, siteId),
          eq(schema.storefrontSection.published, true),
        ),
      )
      .orderBy(schema.storefrontSection.kind, schema.storefrontSection.name);
    return {
      id: site.id,
      name: site.name,
      themeId: site.themeId,
      revisionId: site.revisionId,
      publicUrl: site.publicUrl,
      contentModel: site.contentModel,
      sections: rows.map((row) => ({
        name: row.name,
        kind: row.kind,
        files: filesOf(row.source),
      })),
    };
  }

  async themeRow(themeId: string) {
    const [row] = await this.db
      .select({
        baseThemeId: schema.theme.baseThemeId,
        previewDesktop: schema.theme.previewDesktop,
        previewMobile: schema.theme.previewMobile,
      })
      .from(schema.theme)
      .where(eq(schema.theme.id, themeId));
    return row ?? null;
  }

  async save(
    theme: CatalogThemeRow,
    snapshot: {
      sourceSiteId: string;
      sourceRevisionId: string;
      document: unknown;
      sections: unknown;
    },
  ): Promise<void> {
    const now = new Date();
    const values = {
      id: theme.id,
      name: theme.name,
      slug: theme.id,
      description: theme.description,
      templateId: theme.baseThemeId,
      baseThemeId: theme.baseThemeId,
      ownerTenantId: null,
      author: "merfy",
      isActive: true,
      fitsFor: theme.fitsFor,
      tags: theme.tags,
      previewDesktop: theme.previewDesktop,
      previewMobile: theme.previewMobile,
      updatedAt: now,
    };
    await this.db.transaction(async (tx) => {
      await tx
        .insert(schema.theme)
        .values({ ...values, createdAt: now })
        .onConflictDoUpdate({ target: schema.theme.id, set: values });
      const row = { ...snapshot, updatedAt: now };
      await tx
        .insert(schema.themeSnapshot)
        .values({ themeId: theme.id, ...row })
        .onConflictDoUpdate({ target: schema.themeSnapshot.themeId, set: row });
    });
  }

  async read(themeId: string): Promise<StoredSnapshot | null> {
    const [row] = await this.db
      .select({
        themeId: schema.themeSnapshot.themeId,
        baseThemeId: schema.theme.baseThemeId,
        document: schema.themeSnapshot.document,
        sections: schema.themeSnapshot.sections,
      })
      .from(schema.themeSnapshot)
      .innerJoin(
        schema.theme,
        eq(schema.theme.id, schema.themeSnapshot.themeId),
      )
      .where(eq(schema.themeSnapshot.themeId, themeId));
    if (!row?.baseThemeId || !isRecord(row.document)) return null;
    return {
      themeId: row.themeId,
      baseThemeId: row.baseThemeId,
      document: row.document,
      sections: sectionsOf(row.sections),
    };
  }

  async readTransfer(themeId: string): Promise<ThemeTransfer | null> {
    const [row] = await this.db
      .select({
        id: schema.theme.id,
        name: schema.theme.name,
        description: schema.theme.description,
        baseThemeId: schema.theme.baseThemeId,
        fitsFor: schema.theme.fitsFor,
        tags: schema.theme.tags,
        sourceSiteId: schema.themeSnapshot.sourceSiteId,
        sourceRevisionId: schema.themeSnapshot.sourceRevisionId,
        document: schema.themeSnapshot.document,
        sections: schema.themeSnapshot.sections,
      })
      .from(schema.themeSnapshot)
      .innerJoin(
        schema.theme,
        eq(schema.theme.id, schema.themeSnapshot.themeId),
      )
      .where(eq(schema.themeSnapshot.themeId, themeId));
    if (!row?.baseThemeId || !isRecord(row.document)) return null;
    return {
      theme: {
        id: row.id,
        name: row.name,
        description: row.description ?? null,
        baseThemeId: row.baseThemeId,
        fitsFor: row.fitsFor ?? null,
        tags: row.tags ?? null,
      },
      snapshot: {
        sourceSiteId: row.sourceSiteId,
        sourceRevisionId: row.sourceRevisionId,
        document: row.document,
        sections: sectionsOf(row.sections),
      },
    };
  }

  async retireSectionsExcept(
    siteId: string,
    keep: readonly string[],
  ): Promise<number> {
    const own = and(
      eq(schema.storefrontSection.author, "shop"),
      eq(schema.storefrontSection.owner, siteId),
      or(
        eq(schema.storefrontSection.draft, true),
        eq(schema.storefrontSection.published, true),
      ),
    );
    // Публикация снимает с витрины только имена, у которых есть черновик: секции прежней темы без снятия
    // published остались бы в сборке (глобальные — на каждой странице).
    const rows = await this.db
      .update(schema.storefrontSection)
      .set({ draft: false, published: false })
      .where(
        keep.length > 0
          ? and(own, notInArray(schema.storefrontSection.name, [...keep]))
          : own,
      )
      .returning({ id: schema.storefrontSection.id });
    return rows.length;
  }
}
