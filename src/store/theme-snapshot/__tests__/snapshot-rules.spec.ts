import {
  CATALOG_PATH,
  isDemoList,
  isThemeLink,
  pagePathsOf,
  sectionFieldsOf,
  snapshotFiles,
  snapshotMenus,
  snapshotSettings,
  snapshotValue,
  takeSnapshot,
  type SnapshotContext,
} from "../snapshot-rules";

const PH =
  "https://minio.test/branding/platform/theme-placeholders/landscape-image.png";
const ctx: SnapshotContext = {
  placeholderImage: PH,
  pagePaths: new Set(["/", "/catalog", "/o-nas", "/account/orders"]),
};

const field = (
  id: string,
  kind: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  label: id,
  setting: { kind, default: "", ...extra },
});

const MANIFEST = {
  sdk: 1,
  kind: "section",
  name: "hero",
  title: "Герой",
  settings: [
    field("heading", "string", { default: "Снасти по сезонам" }),
    field("photo", "image", {
      default: "https://minio.test/source.jpg",
      maxBytes: 1,
    }),
    field("pair", "image-pair", {
      default: { url1: "https://a/1.jpg", url2: "" },
      maxBytes: 1,
    }),
    field("clip", "video", { default: "https://a/v.mp4", maxBytes: 1 }),
    field("link", "url", { default: "/o-nas" }),
    field("collection", "collection", { default: null }),
    field("layout", "select", { default: "wide", options: [] }),
    { wrapper: "padding" },
  ],
  blocks: {
    card: {
      title: "Карточка",
      limit: 4,
      settings: [
        field("image", "image", { maxBytes: 1 }),
        field("product", "product", { default: null }),
      ],
    },
  },
  defaultBlocks: [
    { type: "card", settings: { image: "https://a/c.jpg", product: "p-1" } },
  ],
};

describe("правила снимка темы из магазина", () => {
  describe("значение по виду поля", () => {
    it("картинка: непустая — заглушка старых тем, пустая — пусто", () => {
      expect(
        snapshotValue("https://a/x.jpg", { id: "i", kind: "image" }, ctx),
      ).toBe(PH);
      expect(snapshotValue("", { id: "i", kind: "image" }, ctx)).toBe("");
      expect(snapshotValue(null, { id: "i", kind: "image" }, ctx)).toBeNull();
    });

    it("пара картинок: каждая непустая — заглушка", () => {
      expect(
        snapshotValue(
          { url1: "https://a/1.jpg", url2: "" },
          { id: "p", kind: "image-pair" },
          ctx,
        ),
      ).toEqual({
        url1: PH,
        url2: "",
      });
      expect(snapshotValue("bad", { id: "p", kind: "image-pair" }, ctx)).toBe(
        "bad",
      );
    });

    it("видео — пусто", () => {
      expect(
        snapshotValue("https://a/v.mp4", { id: "v", kind: "video" }, ctx),
      ).toBe("");
      expect(snapshotValue("", { id: "v", kind: "video" }, ctx)).toBe("");
    });

    it("выбор товара, коллекции, блога и записи расширения сбрасывается", () => {
      for (const kind of ["product", "collection", "blog", "ext-record"])
        expect(snapshotValue("rec-1", { id: "r", kind }, ctx)).toBeNull();
    });

    it("тексты, выборы и политика — как в источнике", () => {
      expect(
        snapshotValue(
          "Как выбрать спиннинг?",
          { id: "t", kind: "string" },
          ctx,
        ),
      ).toBe("Как выбрать спиннинг?");
      expect(
        snapshotValue("<p>Текст</p>", { id: "t", kind: "richtext" }, ctx),
      ).toBe("<p>Текст</p>");
      expect(snapshotValue("privacy", { id: "t", kind: "policy" }, ctx)).toBe(
        "privacy",
      );
      expect(
        snapshotValue("scheme-2", { id: "t", kind: "color-scheme" }, ctx),
      ).toBe("scheme-2");
    });

    it("ссылка: на страницу темы, якорь и политику — остаётся; на запись или наружу — умолчание или каталог", () => {
      const url = { id: "u", kind: "url", default: "/o-nas" };
      expect(snapshotValue("/o-nas#team", url, ctx)).toBe("/o-nas#team");
      expect(snapshotValue("#top", url, ctx)).toBe("#top");
      expect(snapshotValue("/legal/privacy", url, ctx)).toBe("/legal/privacy");
      expect(snapshotValue("/catalog?sort=new", url, ctx)).toBe(
        "/catalog?sort=new",
      );
      expect(snapshotValue("", url, ctx)).toBe("");
      expect(snapshotValue("/collections/spinningi", url, ctx)).toBe("/o-nas");
      expect(
        snapshotValue(
          "https://vk.com/taimen",
          { id: "u", kind: "url", default: "/product/x" },
          ctx,
        ),
      ).toBe(CATALOG_PATH);
      expect(
        snapshotValue("//evil.example", { id: "u", kind: "url" }, ctx),
      ).toBe(CATALOG_PATH);
      expect(snapshotValue(42, url, ctx)).toBe(42);
    });
  });

  it("адреса страниц — без шаблонов записей", () => {
    const paths = pagePathsOf({
      pages: [
        { slug: "/" },
        { slug: "/product/:slug" },
        { slug: "/o-nas" },
        { id: "x" },
        "bad",
      ],
    });
    expect([...paths]).toEqual(["/", "/o-nas"]);
    expect(pagePathsOf({}).size).toBe(0);
    expect(isThemeLink("mailto:a@b.c", ctx)).toBe(false);
  });

  it("настройки экземпляра: по полям, ключи без поля — как были", () => {
    const fields = sectionFieldsOf(MANIFEST).fields;
    expect(
      snapshotSettings(
        {
          heading: "Тайга",
          photo: "https://a/p.jpg",
          collection: "c-1",
          extra: "https://a/z.jpg",
        },
        fields,
        ctx,
      ),
    ).toEqual({
      heading: "Тайга",
      photo: PH,
      collection: null,
      extra: "https://a/z.jpg",
    });
    expect(snapshotSettings(undefined, fields, ctx)).toEqual({});
  });

  it("поля манифеста: секции и типов блоков, обёртки пропускаются", () => {
    const fields = sectionFieldsOf(MANIFEST);
    expect(fields.fields.map((f) => f.id)).toEqual([
      "heading",
      "photo",
      "pair",
      "clip",
      "link",
      "collection",
      "layout",
    ]);
    expect(fields.blocks.card.map((f) => f.kind)).toEqual(["image", "product"]);
    expect(sectionFieldsOf(null)).toEqual({ fields: [], blocks: {} });
    expect(sectionFieldsOf({ blocks: { a: null } }).blocks.a).toEqual([]);
  });

  describe("файлы секции", () => {
    it("section.json: заглушки в значениях по умолчанию и defaultBlocks, тексты как были", () => {
      const files = {
        "section.json": JSON.stringify(MANIFEST),
        "template.astro": "<div/>",
      };
      const next = snapshotFiles(files, ctx);
      expect(next["template.astro"]).toBe("<div/>");
      const manifest = JSON.parse(next["section.json"]);
      const byId = Object.fromEntries(
        manifest.settings
          .filter((e: { id?: string }) => e.id)
          .map((e: { id: string; setting: { default: unknown } }) => [
            e.id,
            e.setting.default,
          ]),
      );
      expect(byId).toEqual({
        heading: "Снасти по сезонам",
        photo: PH,
        pair: { url1: PH, url2: "" },
        clip: "",
        link: "/o-nas",
        collection: null,
        layout: "wide",
      });
      expect(manifest.blocks.card.settings[0].setting.default).toBe("");
      expect(manifest.defaultBlocks).toEqual([
        { type: "card", settings: { image: PH, product: null } },
      ]);
      expect(manifest.settings).toContainEqual({ wrapper: "padding" });
    });

    it("нечего менять, нет или нечитаем section.json — тот же объект файлов", () => {
      const plain = {
        "section.json": JSON.stringify({
          name: "x",
          settings: [field("t", "string")],
        }),
      };
      expect(snapshotFiles(plain, ctx)).toBe(plain);
      const noManifest = { "script.ts": "x" };
      expect(snapshotFiles(noManifest, ctx)).toBe(noManifest);
      const broken = { "section.json": "{" };
      expect(snapshotFiles(broken, ctx)).toBe(broken);
      const array = { "section.json": "[]" };
      expect(snapshotFiles(array, ctx)).toBe(array);
    });
  });

  it("меню: остаются пункты на страницы темы, вложенные — по тому же правилу", () => {
    const menus = [
      {
        id: "main",
        items: [
          {
            url: "/catalog",
            label: "Снасти",
            items: [
              { url: "/collections/spinningi", label: "Спиннинги" },
              { url: "/o-nas", label: "О нас" },
            ],
          },
          {
            url: "/collections/x",
            label: "Коллекция",
            items: [{ url: "/o-nas", label: "Внутри" }],
          },
          { url: "https://vk.com", label: "ВК" },
          { url: "", label: "Пусто" },
          "bad",
          { url: "/legal/refund", label: "Возврат" },
        ],
      },
      "junk",
    ];
    expect(snapshotMenus(menus, ctx)).toEqual([
      {
        id: "main",
        items: [
          {
            url: "/catalog",
            label: "Снасти",
            items: [{ url: "/o-nas", label: "О нас" }],
          },
          { url: "/legal/refund", label: "Возврат" },
        ],
      },
      "junk",
    ]);
    expect(snapshotMenus(undefined, ctx)).toBeUndefined();
    expect(snapshotMenus([{ id: "m" }], ctx)).toEqual([{ id: "m", items: [] }]);
  });

  it("снимок: ревизия без бренда и счётчика, экземпляры только секций снимка, файлы с заглушками", () => {
    const sections = [
      {
        name: "shop:hero",
        kind: "section",
        files: { "section.json": JSON.stringify(MANIFEST) },
      },
      {
        name: "shop:text",
        kind: "section",
        files: {
          "section.json": JSON.stringify({ name: "text", settings: [] }),
        },
      },
    ];
    const document = {
      brand: { notes: "Taimen: снасти" },
      design: { palette: "чёрный" },
      lockVersion: 7,
      tokens: { root: { "radius-card": 0 } },
      pages: [
        { id: "home", slug: "/" },
        { id: "about", slug: "/o-nas" },
      ],
      menus: [
        {
          id: "main",
          items: [
            { url: "/product/x", label: "Товар" },
            { url: "/o-nas", label: "О нас" },
          ],
        },
      ],
      sections: {
        home: [
          {
            id: "hero-1",
            section: "shop:hero",
            settings: {
              heading: "Тайга",
              photo: "https://a/p.jpg",
              link: "/product/x",
            },
            wrapper: { padding: { top: 8, bottom: 8 } },
            blocks: [
              {
                id: "card-1",
                type: "card",
                settings: { image: "https://a/c.jpg", product: "p-1" },
              },
              {
                id: "card-2",
                type: "ghost",
                settings: { image: "https://a/g.jpg" },
              },
              "bad",
            ],
          },
          { id: "rev-1", section: "reviews:reviews-product", settings: {} },
          { id: "broken" },
        ],
        about: [
          { id: "t-1", section: "shop:text", settings: { text: "О нас" } },
        ],
        "page-custom-1": [
          {
            id: "hero-2",
            section: "shop:hero",
            settings: { collection: "c-9" },
          },
        ],
        product: [
          {
            id: "hero-3",
            section: "shop:hero",
            settings: { collection: "c-9" },
            blocks: [
              { id: "card-3", type: "card", settings: { product: "p-2" } },
            ],
          },
        ],
        odd: "not-a-list",
      },
    };
    const snap = takeSnapshot({ document, sections, placeholderImage: PH });
    expect(snap.document.brand).toBeUndefined();
    expect(snap.document.lockVersion).toBeUndefined();
    expect(snap.document.design).toEqual({ palette: "чёрный" });
    expect(snap.document.tokens).toEqual({ root: { "radius-card": 0 } });
    expect(snap.document.menus).toEqual([
      { id: "main", items: [{ url: "/o-nas", label: "О нас" }] },
    ]);
    const lists = snap.document.sections as Record<string, unknown>;
    expect(lists.home).toEqual([
      {
        id: "hero-1",
        section: "shop:hero",
        // Главная — обычная страница: коллекция и товар — метки демо (свитеры старых тем), номер свитера — подряд.
        settings: {
          heading: "Тайга",
          photo: PH,
          link: "/o-nas",
          collection: "merfy:demo",
        },
        wrapper: { padding: { top: 8, bottom: 8 } },
        blocks: [
          {
            id: "card-1",
            type: "card",
            settings: { image: PH, product: "merfy:demo:1" },
          },
          {
            id: "card-2",
            type: "ghost",
            settings: { image: "https://a/g.jpg" },
          },
          "bad",
        ],
      },
    ]);
    expect(lists.about).toEqual([
      { id: "t-1", section: "shop:text", settings: { text: "О нас" } },
    ]);
    // Своя страница — тоже демо; страница товара — выбор сброшен, поле пустое: там настоящие товары.
    expect(lists["page-custom-1"]).toEqual([
      {
        id: "hero-2",
        section: "shop:hero",
        settings: { collection: "merfy:demo" },
      },
    ]);
    expect(lists.product).toEqual([
      {
        id: "hero-3",
        section: "shop:hero",
        settings: { collection: null },
        blocks: [{ id: "card-3", type: "card", settings: { product: null } }],
      },
    ]);
    expect(isDemoList("home")).toBe(true);
    expect(isDemoList("page-custom-x")).toBe(true);
    expect(isDemoList("catalog")).toBe(false);
    expect(isDemoList("overlay")).toBe(false);
    expect(lists.odd).toBe("not-a-list");
    expect(snap.sections[0].files).not.toBe(sections[0].files);
    expect(snap.sections[1].files).toBe(sections[1].files);
    expect(document.lockVersion).toBe(7);

    const bare = takeSnapshot({
      document: { pages: [] },
      sections: [],
      placeholderImage: PH,
    });
    expect(bare.document).toEqual({ pages: [], sections: {} });
  });
});
