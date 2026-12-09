/**
 * Хранилище снимков тем на НАСТОЯЩЕМ Postgres: источник (магазин, ревизия, опубликованные свои секции), тема каталога
 * и снимок одной транзакцией с перезаписью, чтение снимка и снятие черновиков прежней темы. База —
 * `SITES_TEST_DATABASE_URL`, только одноразовая (`support/test-database.ts`); без адреса набор пропускается.
 */
import type { Pool } from "pg";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { eq, like } from "drizzle-orm";
import * as schema from "../../../db/schema";
import { openDisposableDatabase } from "../../__tests__/support/test-database";
import { DrizzleThemeSnapshotStore } from "../theme-snapshot.repository";

const url = process.env.SITES_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
if (!url) {
  console.warn(
    "theme-snapshot.repository.pg.spec: SITES_TEST_DATABASE_URL не задан — проверки на настоящем Postgres ПРОПУЩЕНЫ",
  );
}

const P = "tsnap-pg-";
const SOURCE = `${P}source`;
const SHOP = `${P}shop`;
const THEME = `${P}theme`;

let pool: InstanceType<typeof Pool>;
let db: NodePgDatabase<typeof schema>;
let store: DrizzleThemeSnapshotStore;

async function section(values: {
  id: string;
  name: string;
  owner: string;
  kind?: string;
  draft?: boolean;
  published?: boolean;
}) {
  await db.insert(schema.storefrontSection).values({
    id: `${P}${values.id}`,
    name: values.name,
    kind: values.kind ?? "section",
    author: "shop",
    owner: values.owner,
    release: null,
    sourceHash: values.id,
    contentHash: values.id,
    manifest: { name: values.name },
    source: { "section.json": `{"name":"${values.name}"}`, "bad.bin": 7 },
    template: "",
    style: "",
    draft: values.draft ?? false,
    published: values.published ?? false,
  });
}

async function cleanup() {
  await db
    .delete(schema.storefrontSection)
    .where(like(schema.storefrontSection.id, `${P}%`));
  await db
    .delete(schema.themeSnapshot)
    .where(like(schema.themeSnapshot.themeId, `${P}%`));
  await db.delete(schema.theme).where(like(schema.theme.id, `${P}%`));
  await db.delete(schema.site).where(like(schema.site.id, `${P}%`));
  await db
    .delete(schema.siteRevision)
    .where(like(schema.siteRevision.id, `${P}%`));
}

suite("хранилище снимков тем на Postgres", () => {
  beforeAll(async () => {
    ({ pool, db } = await openDisposableDatabase(url!));
    store = new DrizzleThemeSnapshotStore(db);
    await cleanup();
  });

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  it("источник: магазин, текущая ревизия и только опубликованные свои секции", async () => {
    await db.insert(schema.siteRevision).values({
      id: `${P}rev`,
      siteId: SOURCE,
      data: { pages: [], sections: {} },
      createdAt: new Date(),
    });
    await db.insert(schema.site).values({
      id: SOURCE,
      tenantId: `${P}t`,
      name: "Taimen",
      themeId: "nova",
      currentRevisionId: `${P}rev`,
    });
    await section({
      id: "a",
      name: "shop:hero",
      owner: SOURCE,
      published: true,
    });
    await section({
      id: "b",
      name: "shop:lp",
      owner: SOURCE,
      kind: "global",
      published: true,
    });
    await section({ id: "c", name: "shop:draft", owner: SOURCE, draft: true });

    const source = await store.readSource(SOURCE);
    expect(source).toMatchObject({
      id: SOURCE,
      name: "Taimen",
      themeId: "nova",
      revisionId: `${P}rev`,
      publicUrl: null,
      contentModel: "document",
    });
    expect(source?.sections).toEqual([
      {
        name: "shop:lp",
        kind: "global",
        files: { "section.json": '{"name":"shop:lp"}' },
      },
      {
        name: "shop:hero",
        kind: "section",
        files: { "section.json": '{"name":"shop:hero"}' },
      },
    ]);
    expect(await store.readSource(`${P}missing`)).toBeNull();
  });

  it("тема и снимок: вставка, повтор перезаписывает, чтение — с основой", async () => {
    expect(await store.themeRow(THEME)).toBeNull();
    expect(await store.read(THEME)).toBeNull();
    const theme = {
      id: THEME,
      name: "Taimen",
      description: null,
      baseThemeId: "nova",
      fitsFor: null,
      tags: null,
      previewDesktop: "https://d",
      previewMobile: null,
    };
    await store.save(theme, {
      sourceSiteId: SOURCE,
      sourceRevisionId: `${P}rev`,
      document: { v: 1 },
      sections: [
        { name: "shop:hero", kind: "section", files: { "section.json": "{}" } },
        { bad: true },
      ],
    });
    await store.save(
      { ...theme, name: "Taimen 2" },
      {
        sourceSiteId: SOURCE,
        sourceRevisionId: `${P}rev`,
        document: { v: 2 },
        sections: [
          {
            name: "shop:hero",
            kind: "section",
            files: { "section.json": "{}" },
          },
        ],
      },
    );
    const [row] = await db
      .select()
      .from(schema.theme)
      .where(eq(schema.theme.id, THEME));
    expect(row).toMatchObject({
      name: "Taimen 2",
      slug: THEME,
      templateId: "nova",
      baseThemeId: "nova",
      ownerTenantId: null,
      isActive: true,
    });
    expect(await store.themeRow(THEME)).toEqual({
      baseThemeId: "nova",
      previewDesktop: "https://d",
      previewMobile: null,
    });
    expect(await store.read(THEME)).toEqual({
      themeId: THEME,
      baseThemeId: "nova",
      document: { v: 2 },
      sections: [
        { name: "shop:hero", kind: "section", files: { "section.json": "{}" } },
      ],
    });
    // Перенос на другой контур: строка темы без превью и снимок.
    expect(await store.readTransfer(THEME)).toEqual({
      theme: {
        id: THEME,
        name: "Taimen 2",
        description: null,
        baseThemeId: "nova",
        fitsFor: null,
        tags: null,
      },
      snapshot: {
        sourceSiteId: SOURCE,
        sourceRevisionId: `${P}rev`,
        document: { v: 2 },
        sections: [
          {
            name: "shop:hero",
            kind: "section",
            files: { "section.json": "{}" },
          },
        ],
      },
    });
    expect(await store.readTransfer(`${P}missing`)).toBeNull();
  });

  it("секции магазина вне темы — не черновик и не на витрине; без списка — все", async () => {
    await section({ id: "s1", name: "shop:hero", owner: SHOP, draft: true });
    await section({
      id: "s2",
      name: "shop:old-cart",
      owner: SHOP,
      draft: true,
    });
    await section({
      id: "s3",
      name: "shop:old-search",
      owner: SHOP,
      draft: true,
      published: true,
    });
    // Глобальная секция прежней темы: на витрине без черновика — публикация её не сняла бы.
    await section({
      id: "s4",
      name: "shop:old-strip",
      owner: SHOP,
      kind: "global",
      published: true,
    });
    expect(await store.retireSectionsExcept(SHOP, ["shop:hero"])).toBe(3);
    const live = await db
      .select({
        name: schema.storefrontSection.name,
        draft: schema.storefrontSection.draft,
        published: schema.storefrontSection.published,
      })
      .from(schema.storefrontSection)
      .where(eq(schema.storefrontSection.owner, SHOP));
    expect(live.filter((row) => row.draft || row.published)).toEqual([
      { name: "shop:hero", draft: true, published: false },
    ]);
    expect(await store.retireSectionsExcept(SHOP, [])).toBe(1);
  });
});
