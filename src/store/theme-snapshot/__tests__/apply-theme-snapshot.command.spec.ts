import {
  ApplyThemeSnapshotCommand,
  storeDocumentOf,
} from "../apply-theme-snapshot.command";
import { RevisionConflictError } from "../../../content/store-content.port";
import type {
  StoredSnapshot,
  ThemeSnapshotStore,
} from "../theme-snapshot.repository";

const SNAPSHOT: StoredSnapshot = {
  themeId: "taimen",
  baseThemeId: "nova",
  document: {
    pages: [{ id: "home", slug: "/" }],
    sections: { home: [] },
    tokens: { root: {} },
  },
  sections: [
    {
      name: "shop:hero",
      kind: "section",
      files: { "section.json": '{"name":"hero"}' },
    },
    {
      name: "shop:cart",
      kind: "section",
      files: { "section.json": '{"name":"cart"}' },
    },
    {
      name: "shop:lp-hero",
      kind: "global",
      files: { "section.json": '{"name":"lp-hero"}' },
    },
  ],
};

function setup(
  opts: {
    site?: Record<string, unknown> | null;
    snapshot?: StoredSnapshot | null;
    previous?: Record<string, unknown>;
    locked?: boolean;
    saveError?: Error;
    refuse?: string[];
  } = {},
) {
  const site =
    opts.site === undefined
      ? {
          id: "site-1",
          name: "Мой магазин",
          themeId: "rose",
          catalogThemeId: null,
          publicUrl: null,
          currentRevisionId: "rev-0",
          contentModel: "document",
        }
      : opts.site;
  const sites = { get: jest.fn(async () => site) };
  const content = {
    load: jest.fn(async () => ({
      version: "rev-0",
      document: opts.previous ?? {
        brand: { notes: "мой бренд" },
        lockVersion: 4,
      },
    })),
    save: jest.fn(async () => {
      if (opts.saveError) throw opts.saveError;
      return { version: "rev-1" };
    }),
  };
  const retire = jest.fn(async () => 5);
  const store: ThemeSnapshotStore = {
    readSource: jest.fn(),
    themeRow: jest.fn(),
    save: jest.fn(),
    read: jest.fn(async () =>
      opts.snapshot === undefined ? SNAPSHOT : opts.snapshot,
    ),
    readTransfer: jest.fn(),
    retireSectionsExcept: retire,
  };
  const sections = {
    save: jest.fn(async (_siteId: string, files: Record<string, string>) =>
      (opts.refuse ?? []).some((name) =>
        files["section.json"].includes(`"${name}"`),
      )
        ? { ok: false as const, reason: "сборщик отказал" }
        : { ok: true as const },
    ),
  };
  const lock = {
    withSiteLock: jest.fn(async (_id: string, work: () => Promise<unknown>) =>
      opts.locked
        ? { locked: false as const }
        : { locked: true as const, value: await work() },
    ),
  };
  const command = new ApplyThemeSnapshotCommand(
    sites as never,
    content as never,
    store,
    sections,
    lock as never,
  );
  return { command, sites, content, retire, sections, lock };
}

const INPUT = {
  tenantId: "t1",
  siteId: "site-1",
  themeId: "taimen",
  actorUserId: "u1",
};

describe("ApplyThemeSnapshot — тема из магазина в магазин мерчанта", () => {
  it("ревизия снимка и переход на основу одной записью, потом черновики прежней темы и секции через сборщик", async () => {
    const { command, content, retire, sections } = setup();
    const result = await command.execute(INPUT);
    expect(result).toEqual({
      ok: true,
      effect: {
        siteId: "site-1",
        themeId: "taimen",
        baseThemeId: "nova",
        fromThemeId: "rose",
        revisionId: "rev-1",
        previousRevisionId: "rev-0",
        sections: { total: 3, saved: 3, retired: 5, skipped: [] },
      },
    });
    const save = (content.save.mock.calls[0] as unknown[])[1] as Record<
      string,
      any
    >;
    expect(save.mode).toBe("blind");
    expect(save.setCurrent).toBe(true);
    expect(save.expectedVersion).toBe("rev-0");
    expect(save.site.themeId).toBe("nova");
    expect(save.sitePatch).toMatchObject({
      themeId: "nova",
      catalogThemeId: "taimen",
      updatedBy: "u1",
    });
    expect(save.document).toEqual({
      ...SNAPSHOT.document,
      brand: { notes: "мой бренд" },
      lockVersion: 5,
    });
    expect(save.actor).toBe("merchant");
    expect(retire).toHaveBeenCalledWith("site-1", [
      "shop:hero",
      "shop:cart",
      "shop:lp-hero",
    ]);
    expect(sections.save).toHaveBeenCalledTimes(3);
  });

  it("секцию, которую сборщик не принял, называет с причиной; остальные записаны", async () => {
    const { command } = setup({ refuse: ["cart", "lp-hero"] });
    const result = await command.execute(INPUT);
    expect(result.ok && result.effect.sections).toEqual({
      total: 3,
      saved: 1,
      retired: 5,
      skipped: [
        { name: "shop:cart", reason: "сборщик отказал" },
        { name: "shop:lp-hero", reason: "сборщик отказал" },
      ],
    });
  });

  it("магазин без ревизии: запись с ожиданием «ревизии нет», без чтения", async () => {
    const { command, content } = setup({
      site: {
        id: "site-1",
        name: "Н",
        themeId: "nova",
        publicUrl: null,
        currentRevisionId: null,
      },
    });
    const result = await command.execute(INPUT);
    expect(content.load).not.toHaveBeenCalled();
    const save = (content.save.mock.calls[0] as unknown[])[1] as Record<
      string,
      any
    >;
    expect(save.expectedVersion).toBeNull();
    expect(save.document.lockVersion).toBe(1);
    expect(save.updatedBy).toBeUndefined();
    expect(result.ok && result.effect.previousRevisionId).toBeNull();
  });

  it("отказы: вход, тема без снимка, чужой магазин, блокировка, гонка записи", async () => {
    expect((await setup().command.execute({})).ok).toBe(false);
    expect(await setup({ snapshot: null }).command.execute(INPUT)).toEqual({
      ok: false,
      error: { code: "unknown_theme", themeId: "taimen" },
    });
    expect(await setup({ site: null }).command.execute(INPUT)).toEqual({
      ok: false,
      error: { code: "site_not_found" },
    });
    expect(await setup({ locked: true }).command.execute(INPUT)).toEqual({
      ok: false,
      error: { code: "theme_apply_in_progress" },
    });
    const conflict = setup({ saveError: new RevisionConflictError() });
    expect(await conflict.command.execute(INPUT)).toEqual({
      ok: false,
      error: { code: "revision_conflict" },
    });
    expect(conflict.sections.save).not.toHaveBeenCalled();
    await expect(
      setup({ saveError: new Error("db down") }).command.execute(INPUT),
    ).rejects.toThrow("db down");
  });

  it("ревизия магазина: бренд мерчанта остаётся, чужого нет, счётчик следующий", () => {
    expect(storeDocumentOf({ a: 1, lockVersion: 9 }, null)).toEqual({
      a: 1,
      lockVersion: 1,
    });
    expect(
      storeDocumentOf({ a: 1 }, { brand: "строка", lockVersion: 2 }),
    ).toEqual({ a: 1, lockVersion: 3 });
    expect(storeDocumentOf({ a: 1 }, { brand: { tone: "мой" } })).toEqual({
      a: 1,
      brand: { tone: "мой" },
      lockVersion: 1,
    });
  });
});
