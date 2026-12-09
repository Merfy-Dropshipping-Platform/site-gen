/**
 * Сторож записи themeId старыми RPC (sites.update_site, sites.create_site).
 *
 * Лазейка: PATCH /sites/:id { themeId: "nova" } переводил обычный магазин
 * (без флага storeCommands) на новую тему в обход команд. Сторож пускает
 * только слаги из каталога и не пускает новые темы вовсе.
 */
import type { CatalogTheme, ThemeCatalog } from "../../theme-catalog";
import { SitesMicroserviceController } from "../../../sites.microservice.controller";
import { requestedThemeId, ThemeWriteGate } from "../theme-write-gate";

const OLD_THEMES = ["rose", "flux", "satin", "bloom", "vanilla"];

function catalogOf(ids: readonly string[]): ThemeCatalog {
  const themes = ids.map((id) => ({ id, name: id, slug: id }) as CatalogTheme);
  return {
    defaultThemeId: "rose",
    list: async () => themes,
    find: jest.fn(
      async (id: string) => themes.find((t) => t.id === id) ?? null,
    ),
  };
}

// nova есть в каталоге (как на dev): отказ должен быть именно «через команду».
const gate = () => new ThemeWriteGate(catalogOf([...OLD_THEMES, "nova"]));

describe("ThemeWriteGate.refusal", () => {
  it("новая тема (nova) — new_theme_requires_command с понятным message", async () => {
    const r = await gate().refusal({
      tenantId: "t1",
      themeId: "nova",
      currentThemeId: "bloom",
    });
    expect(r).toEqual({
      success: false,
      code: "new_theme_requires_command",
      message: "Эта тема пока недоступна для вашего магазина",
    });
    expect(r).not.toHaveProperty("error");
  });

  it("новая тема отказывает и когда строки нет в каталоге (прод)", async () => {
    const g = new ThemeWriteGate(catalogOf(OLD_THEMES));
    const r = await g.refusal({ tenantId: "t1", themeId: "nova" });
    expect(r?.code).toBe("new_theme_requires_command");
  });

  it("слаг не из каталога — unknown_theme", async () => {
    const r = await gate().refusal({
      tenantId: "t1",
      themeId: "nonexistent",
      currentThemeId: "rose",
    });
    expect(r?.code).toBe("unknown_theme");
    expect(r?.success).toBe(false);
    expect(typeof r?.message).toBe("string");
  });

  it("каталог ищет тему для этого тенанта", async () => {
    const catalog = catalogOf(OLD_THEMES);
    await new ThemeWriteGate(catalog).refusal({
      tenantId: "t42",
      themeId: "rose",
      currentThemeId: "flux",
    });
    expect(catalog.find).toHaveBeenCalledWith("rose", "t42");
  });

  it("смена на другую старую тему из каталога проходит", async () => {
    expect(
      await gate().refusal({
        tenantId: "t1",
        themeId: "rose",
        currentThemeId: "bloom",
      }),
    ).toBeNull();
  });

  it("тот же themeId (re-save) проходит без обращения к каталогу, даже для nova и вне каталога", async () => {
    const catalog = catalogOf(OLD_THEMES);
    const g = new ThemeWriteGate(catalog);
    expect(
      await g.refusal({
        tenantId: "t1",
        themeId: "nova",
        currentThemeId: "nova",
      }),
    ).toBeNull();
    expect(
      await g.refusal({
        tenantId: "t1",
        themeId: "default",
        currentThemeId: "default",
      }),
    ).toBeNull();
    expect(catalog.find).not.toHaveBeenCalled();
  });

  it.each(["", undefined, null, 42])(
    "пустой или не строка (%p) — как раньше, без отказа",
    async (themeId) => {
      expect(
        await gate().refusal({
          tenantId: "t1",
          themeId,
          currentThemeId: "rose",
        }),
      ).toBeNull();
    },
  );
});

describe("requestedThemeId", () => {
  it("themeId, legacy theme.id и их отсутствие", () => {
    expect(requestedThemeId({ themeId: "rose" })).toBe("rose");
    expect(requestedThemeId({ theme: { id: "nova" } })).toBe("nova");
    expect(requestedThemeId({ themeId: "", theme: { id: "nova" } })).toBe("");
    expect(requestedThemeId({ name: "x" })).toBeUndefined();
    expect(requestedThemeId(undefined)).toBeUndefined();
  });
});

describe("SitesMicroserviceController — themeId через старые RPC", () => {
  function makeController(currentThemeId: string | null = "bloom") {
    const service: any = {
      get: jest.fn(async () => ({ id: "s1", themeId: currentThemeId })),
      update: jest.fn(async () => true),
      create: jest.fn(async () => ({ id: "s9", publicUrl: "https://x" })),
    };
    const controller = new SitesMicroserviceController(
      service,
      undefined,
      gate(),
    );
    (controller as any).logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    return { controller, service };
  }

  const update = (c: SitesMicroserviceController, patch: unknown) =>
    c.updateSite({ tenantId: "t1", siteId: "s1", patch, actorUserId: "u1" });

  it("update_site {themeId:nova} — отказ, в service.update не доходит", async () => {
    const { controller, service } = makeController();
    const r: any = await update(controller, { themeId: "nova" });
    expect(r).toMatchObject({
      success: false,
      code: "new_theme_requires_command",
    });
    expect(service.update).not.toHaveBeenCalled();
  });

  it("update_site legacy {theme:{id:nova}} — тот же отказ", async () => {
    const { controller, service } = makeController();
    const r: any = await update(controller, { theme: { id: "nova" } });
    expect(r.code).toBe("new_theme_requires_command");
    expect(service.update).not.toHaveBeenCalled();
  });

  it("update_site {themeId:nonexistent} — unknown_theme", async () => {
    const { controller, service } = makeController();
    const r: any = await update(controller, { themeId: "nonexistent" });
    expect(r).toMatchObject({ success: false, code: "unknown_theme" });
    expect(service.update).not.toHaveBeenCalled();
  });

  it("update_site: re-save того же themeId проходит", async () => {
    const { controller, service } = makeController("bloom");
    expect(
      await update(controller, { themeId: "bloom", name: "Лавка" }),
    ).toEqual({ success: true });
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it("update_site: магазин уже на nova, re-save nova проходит", async () => {
    const { controller, service } = makeController("nova");
    expect(await update(controller, { themeId: "nova" })).toEqual({
      success: true,
    });
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it("update_site: смена на другую старую тему проходит", async () => {
    const { controller, service } = makeController("bloom");
    expect(await update(controller, { themeId: "rose" })).toEqual({
      success: true,
    });
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it("update_site без темы в патче — сторож магазин не читает", async () => {
    const { controller, service } = makeController();
    expect(await update(controller, { name: "Новое имя" })).toEqual({
      success: true,
    });
    expect(service.get).not.toHaveBeenCalled();
  });

  it("create_site со своим themeId=nova — отказ, магазин не создан", async () => {
    const { controller, service } = makeController();
    const r: any = await controller.createSite(
      { tenantId: "t1", actorUserId: "u1", name: "Магазин", themeId: "nova" },
      {} as any,
    );
    expect(r).toMatchObject({
      success: false,
      code: "new_theme_requires_command",
    });
    expect(service.create).not.toHaveBeenCalled();
  });

  it("create_site с неизвестной темой — unknown_theme; без themeId и со старой темой — создаётся", async () => {
    const { controller, service } = makeController();
    const base = { tenantId: "t1", actorUserId: "u1", name: "Магазин" };
    const bad: any = await controller.createSite(
      { ...base, themeId: "nonexistent" },
      {} as any,
    );
    expect(bad.code).toBe("unknown_theme");
    const ok1: any = await controller.createSite({ ...base }, {} as any);
    const ok2: any = await controller.createSite(
      { ...base, themeId: "flux" },
      {} as any,
    );
    expect(ok1.success && ok2.success).toBe(true);
    expect(service.create).toHaveBeenCalledTimes(2);
  });
});

describe("темы из магазина: смена темы через update_site идёт командой SetTheme", () => {
  function storeCatalog(): ThemeCatalog {
    const themes = [
      ...OLD_THEMES.map((id) => ({
        id,
        name: id,
        slug: id,
        baseThemeId: null,
      })),
      { id: "nova", name: "Nova", slug: "nova", baseThemeId: null },
      { id: "taimen", name: "Taimen", slug: "taimen", baseThemeId: "nova" },
    ] as CatalogTheme[];
    return {
      defaultThemeId: "rose",
      list: async () => themes,
      find: jest.fn(
        async (id: string) => themes.find((t) => t.id === id) ?? null,
      ),
    };
  }

  it("needsCommand: тема из магазина и уход с неё — да; старая тема у обычного магазина — нет", async () => {
    const g = new ThemeWriteGate(storeCatalog());
    expect(await g.needsCommand({ tenantId: "t1", themeId: "taimen" })).toBe(
      true,
    );
    expect(
      await g.needsCommand({
        tenantId: "t1",
        themeId: "rose",
        currentCatalogThemeId: "taimen",
      }),
    ).toBe(true);
    expect(
      await g.needsCommand({
        tenantId: "t1",
        themeId: "nova",
        currentThemeId: "nova",
        currentCatalogThemeId: "taimen",
      }),
    ).toBe(false);
    expect(
      await g.needsCommand({
        tenantId: "t1",
        themeId: "rose",
        currentCatalogThemeId: null,
      }),
    ).toBe(false);
    expect(await g.needsCommand({ tenantId: "t1", themeId: "ghost" })).toBe(
      false,
    );
  });

  function makeController(
    current: { themeId: string; catalogThemeId: string | null },
    result: unknown = { ok: true, effect: {} },
  ) {
    const service: any = {
      get: jest.fn(async () => ({ id: "s1", ...current })),
      update: jest.fn(async () => true),
    };
    const setTheme = { execute: jest.fn(async () => result) };
    const controller = new SitesMicroserviceController(
      service,
      undefined,
      new ThemeWriteGate(storeCatalog()),
      setTheme as any,
    );
    (controller as any).logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    return { controller, service, setTheme };
  }

  const update = (
    c: SitesMicroserviceController,
    patch: unknown,
    actorUserId: unknown = "u1",
  ) => c.updateSite({ tenantId: "t1", siteId: "s1", patch, actorUserId });

  it("«Выбрать тему» Taimen у магазина на rose — команда, старый update не зовётся", async () => {
    const { controller, service, setTheme } = makeController({
      themeId: "rose",
      catalogThemeId: null,
    });
    expect(await update(controller, { themeId: "taimen" })).toEqual({
      success: true,
    });
    expect(setTheme.execute).toHaveBeenCalledWith({
      tenantId: "t1",
      siteId: "s1",
      themeId: "taimen",
      actorUserId: "u1",
    });
    expect(service.update).not.toHaveBeenCalled();
  });

  it("остальные поля патча пишутся старым путём уже без темы", async () => {
    const { controller, service, setTheme } = makeController({
      themeId: "nova",
      catalogThemeId: "taimen",
    });
    expect(
      await update(controller, { theme: { id: "rose" }, name: "Лавка" }, 42),
    ).toEqual({ success: true });
    expect(setTheme.execute).toHaveBeenCalledWith({
      tenantId: "t1",
      siteId: "s1",
      themeId: "rose",
    });
    expect(service.update).toHaveBeenCalledWith({
      tenantId: "t1",
      siteId: "s1",
      patch: { name: "Лавка" },
      actorUserId: undefined,
    });
  });

  it("отказ команды — конверт с кодом и словами для кабинета; неизвестный код — сам код", async () => {
    const refused = makeController(
      { themeId: "rose", catalogThemeId: null },
      { ok: false, error: { code: "theme_apply_in_progress" } },
    );
    expect(await update(refused.controller, { themeId: "taimen" })).toEqual({
      success: false,
      code: "theme_apply_in_progress",
      message: "Тема уже ставится. Подождите минуту и обновите страницу",
    });
    const odd = makeController(
      { themeId: "rose", catalogThemeId: null },
      { ok: false, error: { code: "weird" } },
    );
    expect(await update(odd.controller, { themeId: "taimen" })).toMatchObject({
      code: "weird",
      message: "weird",
    });
  });

  it("повторное сохранение с themeId основы — не смена темы; старая тема обычного магазина — старый путь", async () => {
    const same = makeController({ themeId: "nova", catalogThemeId: "taimen" });
    expect(
      await update(same.controller, { themeId: "nova", name: "x" }),
    ).toEqual({ success: true });
    expect(same.setTheme.execute).not.toHaveBeenCalled();
    expect(same.service.update).toHaveBeenCalledTimes(1);
    expect(await update(same.controller, { themeId: "taimen" })).toEqual({
      success: true,
    });
    const plain = makeController({ themeId: "bloom", catalogThemeId: null });
    expect(await update(plain.controller, { themeId: "rose" })).toEqual({
      success: true,
    });
    expect(plain.setTheme.execute).not.toHaveBeenCalled();
    expect(plain.service.update).toHaveBeenCalledTimes(1);
  });
});
