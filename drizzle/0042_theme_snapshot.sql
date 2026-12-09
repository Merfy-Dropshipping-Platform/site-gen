-- Темы из магазина (09.12): тема каталога, снятая с готового магазина на nova (src/store/theme-snapshot/).
-- theme_snapshot — снимок: ревизия источника с заглушками и файлы его своих секций; строка на тему, повторный снимок
-- её перезаписывает. site.catalog_theme_id — выбранная мерчантом тема из магазина; site.theme_id остаётся основой
-- (nova), по ней идут рендер и сборка. Новая таблица и новая пустая колонка — миграция обратно совместима и
-- повторяется без ошибки.
CREATE TABLE IF NOT EXISTS "theme_snapshot" (
  "theme_id" text PRIMARY KEY NOT NULL,
  "source_site_id" text NOT NULL,
  "source_revision_id" text NOT NULL,
  "document" jsonb NOT NULL,
  "sections" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "site" ADD COLUMN IF NOT EXISTS "catalog_theme_id" text;
