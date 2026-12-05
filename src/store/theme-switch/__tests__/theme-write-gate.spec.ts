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
    find: jest.fn(async (id: string) => themes.find((t) => t.id === id) ?? null),
  };
}

// nova есть в каталоге (как на dev): отказ должен быть именно «через команду».
const gate = () => new ThemeWriteGate(catalogOf([...OLD_THEMES, "nova"]));

describe("ThemeWriteGate.refusal", () => {
  it("новая тема (nova) — new_theme_requires_command с понятным message", async () => {
    const r = await gate().refusal({ tenantId: "t1", themeId: "nova", currentThemeId: "bloom" });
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
    const r = await gate().refusal({ tenantId: "t1", themeId: "nonexistent", currentThemeId: "rose" });
    expect(r?.code).toBe("unknown_theme");
    expect(r?.success).toBe(false);
    expect(typeof r?.message).toBe("string");
  });

  it("каталог ищет тему для этого тенанта", async () => {
    const catalog = catalogOf(OLD_THEMES);
    await new ThemeWriteGate(catalog).refusal({ tenantId: "t42", themeId: "rose", currentThemeId: "flux" });
    expect(catalog.find).toHaveBeenCalledWith("rose", "t42");
  });

  it("смена на другую старую тему из каталога проходит", async () => {
    expect(await gate().refusal({ tenantId: "t1", themeId: "rose", currentThemeId: "bloom" })).toBeNull();
  });

  it("тот же themeId (re-save) проходит без обращения к каталогу, даже для nova и вне каталога", async () => {
    const catalog = catalogOf(OLD_THEMES);
    const g = new ThemeWriteGate(catalog);
    expect(await g.refusal({ tenantId: "t1", themeId: "nova", currentThemeId: "nova" })).toBeNull();
    expect(await g.refusal({ tenantId: "t1", themeId: "default", currentThemeId: "default" })).toBeNull();
    expect(catalog.find).not.toHaveBeenCalled();
  });

  it.each(["", undefined, null, 42])("пустой или не строка (%p) — как раньше, без отказа", async (themeId) => {
    expect(await gate().refusal({ tenantId: "t1", themeId, currentThemeId: "rose" })).toBeNull();
  });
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
    const controller = new SitesMicroserviceController(service, undefined, gate());
    (controller as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    return { controller, service };
  }

  const update = (c: SitesMicroserviceController, patch: unknown) =>
    c.updateSite({ tenantId: "t1", siteId: "s1", patch, actorUserId: "u1" });

  it("update_site {themeId:nova} — отказ, в service.update не доходит", async () => {
    const { controller, service } = makeController();
    const r: any = await update(controller, { themeId: "nova" });
    expect(r).toMatchObject({ success: false, code: "new_theme_requires_command" });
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
    expect(await update(controller, { themeId: "bloom", name: "Лавка" })).toEqual({ success: true });
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it("update_site: магазин уже на nova, re-save nova проходит", async () => {
    const { controller, service } = makeController("nova");
    expect(await update(controller, { themeId: "nova" })).toEqual({ success: true });
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it("update_site: смена на другую старую тему проходит", async () => {
    const { controller, service } = makeController("bloom");
    expect(await update(controller, { themeId: "rose" })).toEqual({ success: true });
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it("update_site без темы в патче — сторож магазин не читает", async () => {
    const { controller, service } = makeController();
    expect(await update(controller, { name: "Новое имя" })).toEqual({ success: true });
    expect(service.get).not.toHaveBeenCalled();
  });

  it("create_site со своим themeId=nova — отказ, магазин не создан", async () => {
    const { controller, service } = makeController();
    const r: any = await controller.createSite(
      { tenantId: "t1", actorUserId: "u1", name: "Магазин", themeId: "nova" },
      {} as any,
    );
    expect(r).toMatchObject({ success: false, code: "new_theme_requires_command" });
    expect(service.create).not.toHaveBeenCalled();
  });

  it("create_site с неизвестной темой — unknown_theme; без themeId и со старой темой — создаётся", async () => {
    const { controller, service } = makeController();
    const base = { tenantId: "t1", actorUserId: "u1", name: "Магазин" };
    const bad: any = await controller.createSite({ ...base, themeId: "nonexistent" }, {} as any);
    expect(bad.code).toBe("unknown_theme");
    const ok1: any = await controller.createSite({ ...base }, {} as any);
    const ok2: any = await controller.createSite({ ...base, themeId: "flux" }, {} as any);
    expect(ok1.success && ok2.success).toBe(true);
    expect(service.create).toHaveBeenCalledTimes(2);
  });
});
