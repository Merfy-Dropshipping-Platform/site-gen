import {
  ExportThemeCommand,
  ImportThemeCommand,
} from "../theme-transfer.command";
import type {
  ThemeSnapshotStore,
  ThemeTransfer,
} from "../theme-snapshot.repository";

/**
 * Перенос темы из магазина dev → прод: выгрузка как лежит + адрес заглушки dev; загрузка кладёт заглушку и превью в
 * хранилище прода и меняет адрес заглушки в снимке. Чужой хост в снимке, тема со своим пакетом и основа без новой
 * темы — отказ.
 */

const DEV_PH =
  "https://minio.dev.merfy.ru/merfy-sites/branding/platform/theme-placeholders/landscape-image.png";
const PROD_PH =
  "https://minio.merfy.ru/merfy-sites/branding/platform/theme-placeholders/landscape-image.png";

const TRANSFER: ThemeTransfer = {
  theme: {
    id: "taimen",
    name: "Taimen",
    description: null,
    baseThemeId: "nova",
    fitsFor: null,
    tags: null,
  },
  snapshot: {
    sourceSiteId: "src-1",
    sourceRevisionId: "rev-7",
    document: {
      sections: {
        home: [{ id: "h", settings: { photo: DEV_PH, t: "Тайга" } }],
      },
    },
    sections: [
      {
        name: "shop:hero",
        kind: "section",
        files: { "section.json": JSON.stringify({ default: DEV_PH }) },
      },
    ],
  },
};

function setup(
  opts: {
    transfer?: ThemeTransfer | null;
    existing?: {
      baseThemeId: string | null;
      previewDesktop: string | null;
      previewMobile: string | null;
    } | null;
    placeholder?: string;
  } = {},
) {
  const save = jest.fn(async () => undefined);
  const store: ThemeSnapshotStore = {
    readSource: jest.fn(),
    themeRow: jest.fn(async () => opts.existing ?? null),
    save,
    read: jest.fn(),
    readTransfer: jest.fn(async () =>
      opts.transfer === undefined ? TRANSFER : opts.transfer,
    ),
    retireSectionsExcept: jest.fn(),
  };
  const upload = jest.fn(async (key: string) =>
    key.endsWith("landscape-image.png")
      ? (opts.placeholder ?? PROD_PH)
      : `https://minio.merfy.ru/merfy-sites/${key}`,
  );
  return {
    exporter: new ExportThemeCommand(store, { upload }),
    importer: new ImportThemeCommand(store, { upload }),
    save,
    upload,
  };
}

const payload = (over: Record<string, unknown> = {}) => ({
  ...TRANSFER,
  placeholderImage: DEV_PH,
  ...over,
});

describe("ExportTheme — тема из магазина в файл", () => {
  it("тема и снимок как лежат плюс адрес заглушки этого контура", async () => {
    const { exporter } = setup({ placeholder: DEV_PH });
    const result = await exporter.execute({ themeId: "taimen" });
    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        effect: { ...TRANSFER, placeholderImage: DEV_PH },
      }),
    );
  });

  it("нет снимка — unknown_theme; кривой id — invalid_input", async () => {
    const { exporter } = setup({ transfer: null });
    expect(await exporter.execute({ themeId: "rose" })).toMatchObject({
      ok: false,
      error: { code: "unknown_theme" },
    });
    expect(await exporter.execute({ themeId: "Bad Id" })).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
  });
});

describe("ImportTheme — тема из файла на этом контуре", () => {
  it("заглушка dev в снимке и в умолчаниях секций меняется на свою, превью — в хранилище этого контура", async () => {
    const { importer, save } = setup();
    const result = await importer.execute(
      payload({ previews: { desktop: Buffer.from("d").toString("base64") } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.effect).toMatchObject({
      themeId: "taimen",
      baseThemeId: "nova",
      sections: 1,
      placeholders: 2,
      previewMobile: null,
    });
    expect(result.effect.previewDesktop).toMatch(
      /^https:\/\/minio\.merfy\.ru\/merfy-sites\/branding\/platform\/themes\/taimen\/desktop\.png\?v=\d+$/,
    );
    const [theme, snapshot] = save.mock.calls[0] as unknown as [
      Record<string, unknown>,
      {
        document: { sections: { home: { settings: unknown }[] } };
        sections: { files: Record<string, string> }[];
      },
    ];
    expect(theme).toEqual({
      ...TRANSFER.theme,
      previewDesktop: result.effect.previewDesktop,
      previewMobile: null,
    });
    expect(snapshot.document.sections.home[0].settings).toEqual({
      photo: PROD_PH,
      t: "Тайга",
    });
    expect(JSON.parse(snapshot.sections[0].files["section.json"])).toEqual({
      default: PROD_PH,
    });
    expect(JSON.stringify(snapshot)).not.toContain("minio.dev.merfy.ru");
  });

  it("повтор без превью оставляет прежние", async () => {
    const { importer, save } = setup({
      existing: {
        baseThemeId: "nova",
        previewDesktop: "https://minio.merfy.ru/d.png",
        previewMobile: "https://minio.merfy.ru/m.png",
      },
    });
    await importer.execute(payload());
    expect((save.mock.calls[0] as unknown as [object])[0]).toMatchObject({
      previewDesktop: "https://minio.merfy.ru/d.png",
      previewMobile: "https://minio.merfy.ru/m.png",
    });
  });

  it("в снимке остался адрес хоста источника — foreign_urls, ничего не записано", async () => {
    const { importer, save } = setup();
    const document = {
      sections: {
        home: [{ settings: { photo: "https://minio.dev.merfy.ru/other.png" } }],
      },
    };
    const result = await importer.execute(
      payload({ snapshot: { ...TRANSFER.snapshot, document } }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "foreign_urls",
        origin: "https://minio.dev.merfy.ru",
        count: 1,
      },
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("тот же хост у обоих контуров (повторный импорт на месте) — не отказ", async () => {
    const { importer } = setup({ placeholder: DEV_PH });
    expect((await importer.execute(payload())).ok).toBe(true);
  });

  it("тема со своим пакетом — theme_id_taken; основа не новая тема — base_not_new_theme; мусор — invalid_input", async () => {
    const taken = setup({
      existing: {
        baseThemeId: null,
        previewDesktop: null,
        previewMobile: null,
      },
    });
    expect(await taken.importer.execute(payload())).toMatchObject({
      ok: false,
      error: { code: "theme_id_taken" },
    });
    expect(taken.save).not.toHaveBeenCalled();
    const { importer } = setup();
    expect(
      await importer.execute(
        payload({ theme: { ...TRANSFER.theme, baseThemeId: "rose" } }),
      ),
    ).toMatchObject({ ok: false, error: { code: "base_not_new_theme" } });
    expect(await importer.execute({ theme: {} })).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
  });
});
