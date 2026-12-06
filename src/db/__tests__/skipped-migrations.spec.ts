import * as path from "path";
import { readFileSync } from "fs";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
  OUT_OF_ORDER_FLOOR,
  pickSkippedMigrations,
  runMigrationsInOrder,
} from "../skipped-migrations";

const migrationsFolder = path.join(__dirname, "../../../drizzle");
const journal: Array<{ tag: string; when: number }> = JSON.parse(
  readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8"),
).entries;
const whenOf = (prefix: string) =>
  journal.find((e) => e.tag.startsWith(prefix))!.when;

describe("pickSkippedMigrations", () => {
  const migrations = readMigrationFiles({ migrationsFolder });

  it("граница — when миграции 0017", () => {
    expect(OUT_OF_ORDER_FLOOR).toBe(whenOf("0017_"));
  });

  it("всё применено (dev): доприменять нечего, 0009 без записи в базе не трогаем", () => {
    const applied = new Set(
      journal.filter((e) => !e.tag.startsWith("0009_")).map((e) => e.when),
    );
    expect(pickSkippedMigrations(migrations, applied)).toEqual([]);
  });

  it("на проде 0027 раньше 0018: доприменяет пропущенные, по порядку журнала", () => {
    const later = journal.filter((e) => e.when > OUT_OF_ORDER_FLOOR);
    const skippedTags = later.filter((e) => e.tag < "0027_").map((e) => e.tag);
    const applied = new Set(
      journal.filter((e) => !skippedTags.includes(e.tag)).map((e) => e.when),
    );
    const picked = pickSkippedMigrations(migrations, applied).map(
      (m) => m.folderMillis,
    );
    expect(picked).toEqual(skippedTags.map((t) => whenOf(t)));
  });

  it("прод 06.12: записаны до 0017 и 0027–0028 — доприменяет 0018–0026 и всё новее 0028 по порядку журнала", () => {
    const appliedTags = journal
      .filter(
        (e) =>
          e.when <= OUT_OF_ORDER_FLOOR ||
          e.tag.startsWith("0027_") ||
          e.tag.startsWith("0028_"),
      )
      .map((e) => e.tag);
    const applied = new Set(
      journal.filter((e) => appliedTags.includes(e.tag)).map((e) => e.when),
    );
    const expected = journal
      .filter(
        (e) => e.when > OUT_OF_ORDER_FLOOR && !appliedTags.includes(e.tag),
      )
      .map((e) => e.when);
    const picked = pickSkippedMigrations(migrations, applied).map(
      (m) => m.folderMillis,
    );
    expect(picked).toEqual(expected);
    expect(picked).toContain(whenOf("0024_"));
    expect(picked.indexOf(whenOf("0024_"))).toBeLessThan(
      picked.indexOf(whenOf("0029_")),
    );
  });
});

describe("runMigrationsInOrder", () => {
  const recorder = (journalExists: boolean) => {
    const calls: string[] = [];
    let skippedPass = 0;
    const steps = {
      journalExists: async () => (calls.push("journalExists"), journalExists),
      applySkipped: async () => (
        calls.push("applySkipped"),
        ++skippedPass === 1 ? 22 : 0
      ),
      migrate: async () => {
        calls.push("migrate");
      },
    };
    return { calls, steps };
  };

  it("журнал есть: пропущенные до migrate, потом второй проход", async () => {
    const { calls, steps } = recorder(true);
    await expect(runMigrationsInOrder(steps)).resolves.toBe(22);
    expect(calls).toEqual([
      "journalExists",
      "applySkipped",
      "migrate",
      "applySkipped",
    ]);
  });

  it("пустая база: сначала migrate создаёт журнал, потом проход", async () => {
    const { calls, steps } = recorder(false);
    await runMigrationsInOrder(steps);
    expect(calls).toEqual(["journalExists", "migrate", "applySkipped"]);
  });

  it("migrate упал — второй проход не запускается, ошибка наружу", async () => {
    const calls: string[] = [];
    const steps = {
      journalExists: async () => true,
      applySkipped: async () => (calls.push("applySkipped"), 0),
      migrate: async () => {
        throw new Error("boom");
      },
    };
    await expect(runMigrationsInOrder(steps)).rejects.toThrow("boom");
    expect(calls).toEqual(["applySkipped"]);
  });
});
