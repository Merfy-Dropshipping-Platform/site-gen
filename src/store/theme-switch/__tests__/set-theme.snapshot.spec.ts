/**
 * `SetTheme` для темы из магазина: страницы и секции ставит снимок (`ApplyThemeSnapshot`), дальше — событие и
 * переиздание, как у любой смены темы. Повторный выбор той же темы ничего не меняет.
 */
import { SetThemeCommand } from "../set-theme.command";
import type { CatalogTheme, ThemeCatalog } from "../../theme-catalog";

function catalog(): ThemeCatalog {
  const themes = [
    { id: "rose", name: "Rose", slug: "rose", baseThemeId: null },
    { id: "taimen", name: "Taimen", slug: "taimen", baseThemeId: "nova" },
  ] as CatalogTheme[];
  return {
    defaultThemeId: "rose",
    list: async () => themes,
    find: async (id: string) => themes.find((t) => t.id === id) ?? null,
  };
}

const APPLIED = {
  ok: true as const,
  effect: {
    siteId: "s1",
    themeId: "taimen",
    baseThemeId: "nova",
    fromThemeId: "rose",
    revisionId: "rev-1",
    previousRevisionId: "rev-0",
    sections: { total: 48, saved: 48, retired: 0, skipped: [] },
  },
};

function setup(
  site: Record<string, unknown>,
  applied: unknown = APPLIED,
  withSnapshot = true,
) {
  const sites = {
    get: jest.fn(async () => ({
      id: "s1",
      name: "Магазин",
      status: "draft",
      publicUrl: null,
      currentRevisionId: "rev-0",
      ...site,
    })),
    buildInitialRevision: jest.fn(),
    publish: jest.fn(async () => ({
      url: "https://s.dev.merfy.ru",
      buildId: "b1",
    })),
  };
  const content = { load: jest.fn(), save: jest.fn() };
  const events = { emit: jest.fn() };
  const snapshot = { execute: jest.fn(async () => applied) };
  const command = new SetThemeCommand(
    sites as never,
    content as never,
    catalog(),
    events as never,
    withSnapshot ? (snapshot as never) : undefined,
  );
  return { command, sites, content, events, snapshot };
}

const INPUT = {
  tenantId: "t1",
  siteId: "s1",
  themeId: "taimen",
  actorUserId: "u1",
};

describe("SetTheme — тема из магазина", () => {
  it("магазин на rose: снимок, событие с основой и выбором, ответ с секциями", async () => {
    const { command, snapshot, events, content, sites } = setup({
      themeId: "rose",
    });
    const result = await command.execute(INPUT);
    expect(snapshot.execute).toHaveBeenCalledWith({
      tenantId: "t1",
      siteId: "s1",
      themeId: "taimen",
      actorUserId: "u1",
      writer: undefined,
    });
    expect(content.save).not.toHaveBeenCalled();
    expect(sites.buildInitialRevision).not.toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalledWith("sites.site.updated", {
      tenantId: "t1",
      siteId: "s1",
      patch: { themeId: "nova", catalogThemeId: "taimen" },
    });
    expect(result).toEqual({
      ok: true,
      effect: {
        changed: true,
        siteId: "s1",
        fromThemeId: "rose",
        toThemeId: "taimen",
        revisionId: "rev-1",
        previousRevisionId: "rev-0",
        report: null,
        snapshot: APPLIED.effect.sections,
        republish: { status: "not_needed", reason: "not_published" },
      },
    });
  });

  it("опубликованный магазин переиздаётся", async () => {
    const { command, sites } = setup({
      themeId: "nova",
      catalogThemeId: "arno",
      status: "published",
    });
    const result = await command.execute({ ...INPUT, wait: true });
    expect(sites.publish).toHaveBeenCalledWith({
      tenantId: "t1",
      siteId: "s1",
      mode: "production",
    });
    expect(result.ok && result.effect.republish).toEqual({
      status: "done",
      url: "https://s.dev.merfy.ru",
      buildId: "b1",
    });
    expect(result.ok && result.effect.fromThemeId).toBe("arno");
  });

  it("та же тема из магазина — без изменений, снимок не ставится", async () => {
    const { command, snapshot } = setup({
      themeId: "nova",
      catalogThemeId: "taimen",
    });
    const result = await command.execute(INPUT);
    expect(snapshot.execute).not.toHaveBeenCalled();
    expect(result.ok && result.effect).toMatchObject({
      changed: false,
      fromThemeId: "taimen",
      toThemeId: "taimen",
    });
  });

  it("отказ снимка доходит как есть; без команды снимка — тема недоступна", async () => {
    const refused = setup(
      { themeId: "rose" },
      { ok: false, error: { code: "theme_apply_in_progress" } },
    );
    expect(await refused.command.execute(INPUT)).toEqual({
      ok: false,
      error: { code: "theme_apply_in_progress" },
    });
    expect(refused.events.emit).not.toHaveBeenCalled();
    const bare = setup({ themeId: "rose" }, APPLIED, false);
    expect(await bare.command.execute(INPUT)).toEqual({
      ok: false,
      error: { code: "theme_canon_unavailable", themeId: "taimen" },
    });
  });
});
