/**
 * Сторож записи `site.themeId` через старые RPC `sites.update_site` и
 * `sites.create_site`.
 *
 * Эти RPC писали слаг темы как есть: без каталога и без флага `storeCommands`
 * шлюза. Через `PATCH /sites/:id {"themeId":"nova"}` обычный магазин переходил
 * на новую тему, а наполнить её нечем (команды и скелет закрыты флагом).
 * Правильный путь — команды `SetTheme`/`CreateStore`: они сверяются с каталогом
 * и закрыты `StoreCommandsGuard`. Здесь два правила, данными:
 *
 *  1. новая тема (`isNewThemeId`) старыми RPC не ставится — только командой;
 *  2. слаг должен быть в каталоге (`ThemeCatalog.find`: активна, своя или
 *     платформы, есть пакет витрины).
 *
 * Тот же `themeId`, что уже стоит у магазина (повторное сохранение), и пустое
 * значение (сброс) проходят как раньше. Сами команды сюда не ходят: тему они
 * пишут через `StoreContent.save({ sitePatch })` и `CreateStore` внутри саги.
 */
import { Inject, Injectable } from "@nestjs/common";
import { isNewThemeId } from "../../content/new-theme-pages";
import { THEME_CATALOG, type ThemeCatalog } from "../theme-catalog";

export type ThemeWriteRefusalCode =
  | "unknown_theme"
  | "new_theme_requires_command";

/** Отказ в формате RPC sites: без поля `error`, чтобы кабинет показал `message`. */
export interface ThemeWriteRefusal {
  success: false;
  code: ThemeWriteRefusalCode;
  message: string;
}

export interface ThemeWriteRequest {
  tenantId: string;
  /** Слаг темы из патча (`patch.themeId` или `patch.theme.id`) — что угодно. */
  themeId: unknown;
  /** Тема, которая уже стоит у магазина; у нового магазина её нет. */
  currentThemeId?: string | null;
}

interface ThemeWriteRule {
  code: ThemeWriteRefusalCode;
  message: string;
  /** `true` — запись нужно отклонить. */
  rejects(
    themeId: string,
    request: ThemeWriteRequest,
    catalog: ThemeCatalog,
  ): boolean | Promise<boolean>;
}

const RULES: readonly ThemeWriteRule[] = [
  {
    code: "new_theme_requires_command",
    message: "Эта тема пока недоступна для вашего магазина",
    rejects: (themeId) => isNewThemeId(themeId),
  },
  {
    code: "unknown_theme",
    message: "Такой темы нет в каталоге. Выберите тему из списка",
    rejects: async (themeId, request, catalog) =>
      (await catalog.find(themeId, request.tenantId)) === null,
  },
];

/**
 * Смена темы, которую старый `update()` не умеет и которая идёт командой `SetTheme`, — правила данными:
 *   - тема из магазина (в каталоге с основой): её страницы и секции ставит снимок;
 *   - магазин сейчас на теме из магазина и меняет её на другую: выбор надо снять, а ревизию — пересеять командой.
 *     Тот же `themeId`, что у магазина (основа, повторное сохранение), сменой не считается — иначе сохранение
 *     настроек с `themeId: "nova"` сбросило бы магазин Taimen.
 */
const COMMAND_RULES: ReadonlyArray<
  (
    request: ThemeCommandRequest,
    catalog: ThemeCatalog,
  ) => boolean | Promise<boolean>
> = [
  async (request, catalog) =>
    Boolean(
      (await catalog.find(request.themeId, request.tenantId))?.baseThemeId,
    ),
  (request) =>
    request.currentCatalogThemeId != null &&
    request.currentCatalogThemeId !== request.themeId &&
    request.currentThemeId !== request.themeId,
];

export interface ThemeCommandRequest {
  tenantId: string;
  themeId: string;
  currentThemeId?: string | null;
  currentCatalogThemeId?: string | null;
}

/** Слаг темы из патча `update_site` (новое поле, затем legacy `theme.id`). */
export function requestedThemeId(patch: unknown): unknown {
  const p = (patch ?? {}) as { themeId?: unknown; theme?: { id?: unknown } };
  return typeof p.themeId === "string" ? p.themeId : p.theme?.id;
}

@Injectable()
export class ThemeWriteGate {
  constructor(@Inject(THEME_CATALOG) private readonly catalog: ThemeCatalog) {}

  /** Смену темы надо вести командой `SetTheme`, а не старым `update()`. */
  async needsCommand(request: ThemeCommandRequest): Promise<boolean> {
    for (const rule of COMMAND_RULES)
      if (await rule(request, this.catalog)) return true;
    return false;
  }

  /** `null` — запись можно пропускать; иначе готовый конверт отказа RPC. */
  async refusal(request: ThemeWriteRequest): Promise<ThemeWriteRefusal | null> {
    const themeId = typeof request.themeId === "string" ? request.themeId : "";
    // Пусто (сброс) или без изменений (re-save) — как раньше.
    if (!themeId || themeId === request.currentThemeId) return null;
    for (const rule of RULES) {
      if (await rule.rejects(themeId, request, this.catalog)) {
        return { success: false, code: rule.code, message: rule.message };
      }
    }
    return null;
  }
}
