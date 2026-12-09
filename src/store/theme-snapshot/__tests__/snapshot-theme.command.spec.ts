import { SnapshotThemeCommand } from "../snapshot-theme.command";
import type {
  SourceStore,
  ThemeSnapshotStore,
} from "../theme-snapshot.repository";

const PH =
  "https://minio.test/merfy-sites/branding/platform/theme-placeholders/landscape-image.png";

const DOCUMENT = {
  pages: [{ id: "home", slug: "/" }],
  sections: {
    home: [
      {
        id: "h-1",
        section: "shop:hero",
        settings: { photo: "https://minio.test/a.jpg", heading: "Тайга" },
      },
    ],
  },
};

const SOURCE: SourceStore = {
  id: "src-1",
  name: "Taimen",
  themeId: "nova",
  revisionId: "rev-7",
  publicUrl: "https://src1.dev.merfy.ru",
  contentModel: "document",
  sections: [
    {
      name: "shop:hero",
      kind: "section",
      files: {
        "section.json": JSON.stringify({
          name: "hero",
          settings: [
            {
              id: "photo",
              label: "Фото",
              setting: { kind: "image", default: "", maxBytes: 1 },
            },
          ],
        }),
      },
    },
    {
      name: "shop:banner",
      kind: "section",
      files: {
        "section.json": JSON.stringify({
          name: "banner",
          settings: [
            {
              id: "photo",
              label: "Фото",
              setting: {
                kind: "image",
                default: "https://minio.test/b.jpg",
                maxBytes: 1,
              },
            },
          ],
        }),
      },
    },
  ],
};

function setup(
  opts: {
    source?: SourceStore | null;
    existing?: {
      baseThemeId: string | null;
      previewDesktop: string | null;
      previewMobile: string | null;
    } | null;
  } = {},
) {
  const saveMock = jest.fn(async () => undefined);
  const store: ThemeSnapshotStore = {
    readSource: jest.fn(async () =>
      opts.source === undefined ? SOURCE : opts.source,
    ),
    themeRow: jest.fn(async () => opts.existing ?? null),
    save: saveMock,
    read: jest.fn(),
    readTransfer: jest.fn(),
    retireSectionsExcept: jest.fn(),
  };
  const assets = {
    upload: jest.fn(async (key: string) =>
      key.endsWith("landscape-image.png")
        ? PH
        : `https://minio.test/merfy-sites/${key}`,
    ),
  };
  const load = jest.fn(async () => ({ document: DOCUMENT, version: "rev-7" }));
  return {
    command: new SnapshotThemeCommand(store, assets, { load }),
    store,
    saveMock,
    assets,
    load,
  };
}

describe("SnapshotTheme — тема каталога из готового магазина", () => {
  it("снимок с заглушками и строка темы на основе источника, видна всем; превью — в хранилище", async () => {
    const { command, store, assets, load } = setup();
    const result = await command.execute({
      sourceSiteId: "src-1",
      themeId: "taimen",
      name: "Taimen",
      previews: { desktop: Buffer.from("png-d").toString("base64") },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Документ — через порт контента: ревизия источника как лежит.
    expect(load).toHaveBeenCalledWith("src-1", {
      revisionId: "rev-7",
      site: {
        themeId: "nova",
        publicUrl: "https://src1.dev.merfy.ru",
        name: "Taimen",
        currentRevisionId: "rev-7",
        contentModel: "document",
      },
      asStored: true,
    });
    expect(result.effect).toMatchObject({
      themeId: "taimen",
      baseThemeId: "nova",
      sourceSiteId: "src-1",
      sourceRevisionId: "rev-7",
      sections: { total: 2, withPlaceholders: 1 },
      previewMobile: null,
    });
    expect(result.effect.previewDesktop).toMatch(
      /^https:\/\/minio\.test\/merfy-sites\/branding\/platform\/themes\/taimen\/desktop\.png\?v=\d+$/,
    );
    const [uploadKey, body, type] = assets.upload.mock.calls[0] as unknown as [
      string,
      Buffer,
      string,
    ];
    expect(uploadKey).toBe(
      "branding/platform/theme-placeholders/landscape-image.png",
    );
    expect(body.length).toBeGreaterThan(100);
    expect(type).toBe("image/png");
    const [theme, snapshot] = (store.save as jest.Mock).mock.calls[0];
    expect(theme).toEqual({
      id: "taimen",
      name: "Taimen",
      description: null,
      baseThemeId: "nova",
      fitsFor: null,
      tags: null,
      previewDesktop: result.effect.previewDesktop,
      previewMobile: null,
    });
    expect(snapshot.sourceRevisionId).toBe("rev-7");
    expect(snapshot.document.sections.home[0].settings).toEqual({
      photo: PH,
      heading: "Тайга",
    });
    expect(
      JSON.parse(snapshot.sections[1].files["section.json"]).settings[0].setting
        .default,
    ).toBe(PH);
  });

  it("повтор без новых превью оставляет прежние; описание и «подходит для» пишутся", async () => {
    const { command, store } = setup({
      existing: {
        baseThemeId: "nova",
        previewDesktop: "https://old/d.png",
        previewMobile: "https://old/m.png",
      },
    });
    const result = await command.execute({
      sourceSiteId: "src-1",
      themeId: "taimen",
      name: "Taimen",
      description: "Тёмная витрина",
      fitsFor: ["Спорт"],
      tags: ["#Тёмная"],
    });
    expect(
      result.ok && [result.effect.previewDesktop, result.effect.previewMobile],
    ).toEqual(["https://old/d.png", "https://old/m.png"]);
    expect((store.save as jest.Mock).mock.calls[0][0]).toMatchObject({
      description: "Тёмная витрина",
      fitsFor: ["Спорт"],
      tags: ["#Тёмная"],
    });
  });

  it("отказы: вход, нет источника, источник не на новой теме, id занят темой со своим пакетом", async () => {
    expect((await setup().command.execute({ themeId: "Bad Id" })).ok).toBe(
      false,
    );
    const input = { sourceSiteId: "src-1", themeId: "taimen", name: "Taimen" };
    expect(await setup({ source: null }).command.execute(input)).toEqual({
      ok: false,
      error: { code: "source_not_found" },
    });
    expect(
      await setup({ source: { ...SOURCE, themeId: "rose" } }).command.execute(
        input,
      ),
    ).toEqual({
      ok: false,
      error: { code: "source_not_new_theme", themeId: "rose" },
    });
    const taken = setup({
      existing: {
        baseThemeId: null,
        previewDesktop: null,
        previewMobile: null,
      },
    });
    expect(await taken.command.execute({ ...input, themeId: "rose" })).toEqual({
      ok: false,
      error: { code: "theme_id_taken", themeId: "rose" },
    });
    expect(taken.saveMock).not.toHaveBeenCalled();
  });
});
