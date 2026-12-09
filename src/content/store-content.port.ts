/**
 * Порт «Контент магазина»: одна дверь `load`/`save` для ревизии.
 *
 * Бриф: merfy-mcp/docs/plans/2026-09-23-wave1-content-port.md §1.1,
 * модель — merfy-mcp/docs/plans/2026-09-21-deltas-and-port.md §5.
 * Запись с базой и слиянием — этап 2, merfy-mcp/docs/plans/2026-09-24-stage2-safe-write.md
 * (раздел «Контракт записи для клиентов»). Карта модуля, инварианты и
 * таблица «писатель → политика» — `README.md` рядом.
 *
 * Сегодня единственный адаптер — `DocumentAdapter` (`document.adapter.ts`):
 * ровно путь конструктора (`SitesDomainService.getRevision`/`createRevision`
 * ДО этого порта). `provenance` зарезервирован под модель слоёв (§5) и пока
 * не заполняется ни одним адаптером.
 */
import type { CheckScope } from "./check-scope";
import type { ContestedValue, MergePolicy, Op } from "./operations";
import type { Writer } from "./writer";

/**
 * Метаданные магазина, нужные адаптеру, чтобы построить документ.
 *
 * Порт НЕ делает собственный `SELECT` по `schema.site`: вызывающий код
 * (`SitesDomainService.get()`, `PreviewController`/`build.service` — свои
 * уже существующие запросы) передаёт то, что уже прочитал. Так сохраняется
 * мокаемость `jest.spyOn(service, "get")` в существующих характеризационных
 * и золотых тестах — независимый запрос адаптера по `schema.site` не попал
 * бы под их моки `db.select` (некоторые из них вообще не дают `select`,
 * например `revision-create-cas.spec.ts`).
 */
export interface StoreContentSite {
  themeId: string | null;
  publicUrl: string | null;
  name?: string | null;
  currentRevisionId?: string | null;
  /** `site.content_model`; `undefined`/`null` у старых строк — считается 'document'. */
  contentModel?: string | null;
}

/** Строка `site` (или её часть) → то, что нужно порту. Одна функция на всех вызывающих. */
export function toStoreContentSite(site: {
  themeId?: string | null;
  publicUrl?: string | null;
  name?: string | null;
  currentRevisionId?: string | null;
  contentModel?: string | null;
}): StoreContentSite {
  return {
    themeId: site.themeId ?? null,
    publicUrl: site.publicUrl ?? null,
    name: site.name ?? null,
    currentRevisionId: site.currentRevisionId ?? null,
    contentModel: site.contentModel ?? null,
  };
}

export interface LoadOptions {
  /** Конкретная ревизия. Без неё — текущая (`site.currentRevisionId`). */
  revisionId?: string;
  site: StoreContentSite;
  /**
   * Документ как лежит в ревизии, без шагов чтения (миграций, досева) — для
   * точной копии при откате (этап 2, И6): чтение не идемпотентно на границе
   * «страница заморожена в ревизии → досеивается», и копия прочитанного
   * документа читалась бы иначе, чем сама ревизия.
   */
  asStored?: boolean;
}

export interface LoadResult {
  document: Record<string, unknown>;
  /** id ревизии, из которой построен документ. */
  version: string;
  /** Зарезервировано под модель слоёв (§5 деталей карты); адаптеры сегодня не заполняют. */
  provenance?: unknown;
}

/** Кто записал ревизию (И5). */
export type WriteActor = "merchant" | "agent" | "system";

/** Откуда пришла запись (И5). */
export type WriteSource =
  | "constructor"
  | "admin-pages"
  | "rollback"
  | "theme-switch"
  | "seed"
  /** Заготовка магазина новой темы (`PlaceSkeleton`, src/store/skeleton). */
  | "skeleton"
  | "draft"
  | "ops"
  /** Агент через MCP (`writer: "agent"`, `content/writer.ts`). */
  | "mcp"
  /** Визи (`writer: "vizi"`). */
  | "vizi";

/** `meta.kind` снимка документа клиента («линия клиента», И4). Такая ревизия никогда не текущая. */
export const CLIENT_SNAPSHOT_KIND = "client-snapshot";

/**
 * Что делать, если база устарела:
 *  - политика слияния движка — слить (`last-writer-wins` / `reject-conflicts`);
 *  - `refuse` — не сливать вовсе: `revision_conflict` (откат — осознанное
 *    действие, поверх чужой правки его молча не пишем).
 */
export type StaleBasePolicy = MergePolicy | "refuse";

/** Общее для обеих форм записи. */
interface WriteCommon {
  /**
   * Тенант, которому принадлежит запись — как параметр (не поле `site`):
   * CAS-предикат фильтруется ИМЕННО по нему, граница безопасности задаётся
   * вызывающим кодом, а не производной от уже прочитанной строки `site`.
   */
  tenantId: string;
  site: StoreContentSite;
  /** Кто пишет (И5). Не задан — в `meta` не пишется. */
  actor?: WriteActor;
  /** Откуда запись (И5). Не задан — в `meta` не пишется. */
  source?: WriteSource;
  actorUserId?: string;
  meta?: Record<string, unknown>;
  /** B17: серверный фильтр досеянных страниц перед записью (revision-write-filter). */
  filterSeeded?: boolean;
  /**
   * Правка строки `site` В ТОЙ ЖЕ транзакции, что вставка ревизии и сдвиг
   * указателя (этап 3, В4: смена темы). Закрытый набор полей — умышленно, чтобы
   * его нельзя было спутать с самим указателем (`currentRevisionId` сюда не
   * попадёт даже случайно). Требует `setCurrent` — иначе строку `site` эта
   * запись вообще не трогает, и патчу не на что сесть.
   */
  sitePatch?: SitePatch;
}

/** Поля строки `site`, которые запись может поменять заодно с ревизией (В4). */
export interface SitePatch {
  themeId?: string;
  themeAppliedAt?: Date;
  updatedBy?: string;
  /** Тема из магазина, выбранная мерчантом (`site.catalog_theme_id`); `null` — снять. */
  catalogThemeId?: string | null;
}

/**
 * Запись от базы (этап 2, И2): «я видел ревизию `base` и правил её». Всегда
 * делает записанную ревизию текущей.
 *  - база = текущая → запись с CAS;
 *  - база устарела → по `mergePolicy`: `merge3(база, текущая, входящая)` или
 *    отказ; после слияния документ клиента сохраняется снимком
 *    (`effect.clientVersion`).
 * Пишется документ целиком (конструктор, кабинет) или операции от базы
 * (черновики, агент) — одно из двух.
 */
export type SaveOnBaseParams = WriteCommon & {
  mode: "on-base";
  /** Ревизия, от которой сделана правка; `null` — ревизии у магазина ещё нет. */
  base: string | null;
  mergePolicy: StaleBasePolicy;
  /**
   * Ключ от повторов (К3): запись с уже виденным ключом магазина ничего не
   * пишет и отдаёт сохранённый ответ с `replayed: true`. Ключ лежит на
   * ревизии (`site_revision.idempotency_key`), запоминается только
   * успешной записью.
   */
  idempotencyKey?: string;
} & (
    | { document: Record<string, unknown>; ops?: never }
    | { ops: Op[]; document?: never }
  );

/**
 * Запись вслепую — документ целиком поверх текущей, без слияния, меток
 * изменений и снимков: создание магазина, пересев при смене темы (этап 3).
 */
export interface BlindSaveParams extends WriteCommon {
  mode: "blind";
  document: Record<string, unknown>;
  /** Сделать записанную ревизию текущей (`site.currentRevisionId`). */
  setCurrent?: boolean;
  /**
   * Жёсткий CAS (только вместе с `setCurrent`): текущая должна быть этой
   * ревизией, иначе `revision_conflict`. `null` — текущей ещё нет вовсе;
   * не задан — без CAS.
   */
  expectedVersion?: string | null;
}

/** Форма записи выбирается явно: сочетания вроде «база + жёсткий CAS» тип не пропустит. */
export type SaveParams = SaveOnBaseParams | BlindSaveParams;

/**
 * Удобный вход для писателей с «плоским» историческим контрактом (RPC
 * `sites.revisions.create`, создание магазина, легаси-пересев): сам решает,
 * какая форма `SaveParams` нужна (`base` задан — от базы, иначе — вслепую), и
 * возвращает ответ в старой форме (`revisionId`/`currentRevisionId`/…),
 * которую уже знают клиенты. Реализация — `StoreContentService.createRevision`.
 */
export interface CreateRevisionParams {
  site: StoreContentSite;
  tenantId: string;
  data: Record<string, unknown>;
  meta?: Record<string, unknown>;
  actorUserId?: string;
  setCurrent?: boolean;
  /** Жёсткий CAS вне слияния (форма `blind`) — прежнее поведение до этапа 2. */
  expectedCurrentRevisionId?: string | null;
  /** B17: серверный фильтр досеянных страниц перед записью. */
  filterSeededPages?: boolean;
  /**
   * База записи (этап 2, И2). Задана (в т.ч. `null`) — запись от базы; не
   * задана вовсе — запись вслепую, `expectedCurrentRevisionId` — её CAS.
   */
  base?: string | null;
  actor?: WriteActor;
  source?: WriteSource;
  mergePolicy?: StaleBasePolicy;
  /** Ключ от повторов (только запись от базы), см. `SaveOnBaseParams.idempotencyKey`. */
  idempotencyKey?: string;
}

export interface CreateRevisionResult {
  /** Ревизия, равная документу клиента (см. `SaveEffect.clientVersion`). */
  revisionId: string;
  /** Есть только при записи от базы: текущая ревизия магазина после записи. */
  currentRevisionId?: string;
  merged?: boolean;
  overwritten?: ContestedValue[];
  conflicts?: ContestedValue[];
  /** Что проверить после правки (см. `SaveEffect.checkScope`); есть только при записи от базы. */
  checkScope?: CheckScope | null;
  /** Ответ повторён по ключу от повторов: новая ревизия не писалась. */
  replayed?: boolean;
}

/** Эффект записи с базой — то, что видит клиент (раздел «Контракт записи» плана этапа 2). */
export interface SaveEffect {
  /** База устарела, и запись слита с чужими правками. */
  merged: boolean;
  /**
   * Ревизия, равная документу клиента: база его следующего сохранения, если
   * он не подтянул слитый документ. Без слияния — то же, что `version`.
   */
  clientVersion: string;
  /** Чужие значения, перезаписанные этой записью (`last-writer-wins`). */
  overwritten: ContestedValue[];
  /**
   * Места, где правка не легла, потому что их поменял мерчант (`keep-current`,
   * запись агента). Пусто у мерчанта: при `reject-conflicts` конфликт — ошибка,
   * при `last-writer-wins` — `overwritten`.
   */
  conflicts: ContestedValue[];
  /** Адреса, изменённые относительно прежней текущей ревизии; `null` — не удалось посчитать. */
  changes: string[] | null;
  /**
   * Что проверить после правки: изменённые секции, страницы, тема
   * (`check-scope.ts`). Считается из `changes` и документа после записи, в
   * `meta` не пишется; `null` — когда `changes` не посчитались.
   */
  checkScope: CheckScope | null;
  /** Ответ повторён по ключу от повторов (К3); новая ревизия не писалась. */
  replayed?: boolean;
}

export interface SaveResult {
  /** id новой ревизии (при `setCurrent` — теперь текущей). */
  version: string;
  /** Есть у записи от базы (`mode: "on-base"`). */
  effect?: SaveEffect;
  /**
   * Новой ревизии нет: повтор по ключу от повторов или «ничего не легло»
   * (все правки агента остановили места мерчанта). `version` — ревизия, которую
   * видит клиент; указатель не двигался, сигнала «черновик изменился» нет.
   */
  unwritten?: true;
}

/**
 * Текущая ревизия не та, от которой пишут: жёсткий CAS не прошёл, база
 * устарела при политике `refuse` или все попытки CAS проиграны. Ничего не
 * записано. `message` — прежний код `revision_conflict` (его видят RPC и
 * шлюз).
 */
export class RevisionConflictError extends Error {
  constructor() {
    super("revision_conflict");
    this.name = "RevisionConflictError";
  }
}

/**
 * Ключ от повторов уже занят ревизией этого магазина: параллельный дубль
 * проиграл уникальному индексу. Ничего не записано; `save-on-base.ts` ловит
 * её и отдаёт ответ победителя.
 */
export class IdempotencyKeyTakenError extends Error {
  constructor() {
    super("idempotency_key_taken");
    this.name = "IdempotencyKeyTakenError";
  }
}

/** Слияние при политике `reject-conflicts` упёрлось в одно и то же место. Ничего не записано. */
export class RevisionMergeConflictError extends Error {
  constructor(readonly conflicts: ContestedValue[]) {
    super("revision_merge_conflict");
    this.name = "RevisionMergeConflictError";
  }
}

/**
 * Ревизии нет — типизированная ошибка,
 * не голая строка. `load`/`get`/`diff`/`rollback` бросают её вместо
 * `new Error("revision_not_found")`, и вызывающий код различает «ревизии
 * нет» от сбоя базы через `instanceof`, а не хрупкое сравнение `e.message`.
 * `message` остаётся `"revision_not_found"` — эту строку уже читают
 * `sites.microservice.controller.ts` (ответ RPC) и `pages.service.ts`
 * (catch-блоки); менять её не нужно, `instanceof` работает поверх нового
 * класса без изменения текста.
 *
 * Конвенция имён порта: метод БЕЗ суффикса (`load`, `get`) — «ревизии нет»
 * бросает эту ошибку. Метод С суффиксом `OrNull` (`loadOrNull`,
 * `envelopeOrNull`) — «ревизии нет» отдаёт `null`; ЛЮБАЯ другая ошибка (сбой
 * базы, таймаут) пробрасывается всегда, независимо от суффикса — `OrNull`
 * гасит только `RevisionNotFoundError`, не ошибки вообще.
 */
export class RevisionNotFoundError extends Error {
  constructor() {
    super("revision_not_found");
    this.name = "RevisionNotFoundError";
  }
}

/**
 * Одна запись истории магазина (без служебных снимков клиента, И5). Поля
 * ниже — R3 (`merfy-mcp/docs/plans/2026-09-30-revisions-clean.md`):
 * совместимое расширение `sites.revisions.list` (только новые поля, старые
 * `id`/`createdAt` не переименованы и не удалены). Кто/откуда/что не
 * записано (например, ревизии до И5, создание магазина) — `null`, а не
 * ошибка.
 */
export interface HistoryItem {
  id: string;
  createdAt: Date;
  /** Кто сделал версию (И5). */
  actor: WriteActor | null;
  /** Откуда пришла запись (И5). */
  source: WriteSource | null;
  /** Адреса правок мерчанта относительно прежней текущей; не посчиталось/первая ревизия — `null`. */
  changes: string[] | null;
  /** Эта версия — восстановление; значение — id ревизии-источника. */
  restoredFrom: string | null;
}

/**
 * Курсор постраничности истории: пара
 * (createdAt, id), не голая дата — у двух версий `createdAt` может совпасть
 * (та же миллисекунда), и курсор только по дате на границе страниц пропускал
 * бы вторую. `id` — детерминированный довесок сортировки (`ORDER BY
 * created_at DESC, id DESC`), не смысловое поле.
 */
export interface HistoryCursor {
  createdAt: Date;
  id: string;
}

export interface HistoryOptions {
  site: StoreContentSite;
  limit?: number;
  /** Курсор постраничности: строго раньше этой пары (createdAt, id). */
  before?: HistoryCursor;
}

export interface HistoryPage {
  items: HistoryItem[];
  /** Курсор следующей страницы (`HistoryOptions.before`); `null` — дальше версий нет. */
  nextBefore: HistoryCursor | null;
}

/** Метаданные ревизии — без содержимого (`data` несёт `load`/`get`). */
export interface RevisionEnvelope {
  id: string;
  siteId: string;
  meta: Record<string, unknown> | null;
  createdAt: Date;
  createdBy: string | null;
}

/** Конкретная ревизия целиком: конверт + содержимое, прошедшее шаги чтения. */
export interface RevisionItem extends RevisionEnvelope {
  data: Record<string, unknown>;
}

export interface GetOptions {
  site: StoreContentSite;
}

export interface RollbackParams {
  tenantId: string;
  site: StoreContentSite;
  revisionId: string;
  actorUserId?: string;
  /** Кто откатывает: агент ставит свои метки вместо `merchant/rollback` (`content/writer.ts`). */
  writer?: Writer;
  /**
   * База отката — текущая ревизия, которую видел клиент. Не передана —
   * текущая на момент чтения. `null` — «ревизии нет»: явное значение, не
   * подменяется текущей.
   */
  base?: string | null;
}

/**
 * Домен несёт только факты; `success` — обёртка транспорта (RPC), а не часть
 * доменного результата — добавляет её вызывающий на
 * проводе (`sites.microservice.controller.ts`), как и у всех остальных RPC.
 */
export interface RollbackResult {
  /** Текущая ревизия после отката (копия `revisionId`, либо он же, если уже текущая). */
  revisionId: string;
  /** Ревизия, из которой восстановили. */
  restoredFrom: string;
}

/** Опции для операций, которым нужен только `site` (диспетчер адаптера). */
export interface DiffOptions {
  site: StoreContentSite;
}

/** Разница двух версий — список операций движка (R3). */
export interface DiffResult {
  ops: Op[];
}

/** Секция, которой ограничена отмена записей агента: страница и id экземпляра (или Puck-блока у пяти тем). */
export interface UndoScopeSection {
  page: string;
  id: string;
}

/** Чем ограничить отмену записей агента; не задано — весь магазин. */
export interface UndoScope {
  sections?: UndoScopeSection[];
}

/** Кто менял место после агента — метки той же формы, что в истории ревизий (И5). */
export interface UndoAuthor {
  actor: WriteActor | null;
  source: WriteSource | null;
}

/** Место, которое отмена оставила как есть: после правки агента его менял кто-то другой. */
export interface UndoKeptPlace {
  path: string;
  reason: "changed_after_agent";
  /** Последний, кто менял место после агента; не нашли — `null`. */
  by: UndoAuthor | null;
}

/**
 * «Отменить записи агента с ревизии `since`» (этап 6 спеки «Визи делает сайты
 * в конструкторе», Ч2): документ — как если бы ревизий этого `source` после
 * `since` не было, кроме мест, которые после агента менял кто-то другой.
 * Алгоритм — `undo-agent.ts`, README рядом.
 */
export interface UndoAgentParams {
  tenantId: string;
  site: StoreContentSite;
  /** Ревизия R: с неё отменяются записи агента. Снимок клиента — его ревизия-слияние (`meta.snapshotOf`). */
  since: string;
  /** Чьи записи отменяются; от него же — метки новой ревизии (`actor: agent`). */
  source: WriteSource;
  scope?: UndoScope;
  actorUserId?: string;
  /** Ключ от повторов записи (К3), как у `SaveOnBaseParams`. */
  idempotencyKey?: string;
}

export interface UndoAgentResult {
  /** Новая текущая ревизия; `null` — ничего не изменилось, ничего не записано. */
  revisionId: string | null;
  /** Ревизия R, от которой считалась отмена (после разворота снимка клиента). */
  restoredFrom: string;
  /** Адреса, которые отмена поменяла относительно прежней текущей. */
  undone: string[];
  /** Места, которые остались как есть, потому что их менял кто-то другой. */
  kept: UndoKeptPlace[];
  /** Ответ повторён по ключу от повторов: новая ревизия не писалась. */
  replayed?: true;
}

export interface StoreContent {
  /** «Ревизии нет» — бросает {@link RevisionNotFoundError}. Нужен именно результат без исключения — см. `loadOrNull`. */
  load(siteId: string, opts: LoadOptions): Promise<LoadResult>;
  /**
   * Как `load`, но «ревизии нет» — `null`, не исключение; ЛЮБАЯ другая ошибка (сбой базы, таймаут)
   * пробрасывается как есть — вызывающему запрещено гасить её в `null`
   * блинным `.catch(() => null)` (так сбой базы на быстром пути снэпшота
   * читался бы как «мерчант ничего не менял», и магазину с реальным
   * содержимым выкладывался бы шаблон темы). Используют места, где «ревизии
   * нет» — штатный, ожидаемый исход: `generator.service.ts` (финальные
   * данные для Astro), `build.service.ts` (быстрый путь снэпшота),
   * легаси-чтение в `sites.service.ts`/`page-meta.controller.ts`.
   */
  loadOrNull(siteId: string, opts: LoadOptions): Promise<LoadResult | null>;
  save(siteId: string, params: SaveParams): Promise<SaveResult>;
  /** История версий магазина, без служебных снимков клиента (И4). */
  history(siteId: string, opts: HistoryOptions): Promise<HistoryPage>;
  /** Конкретная ревизия: конверт + содержимое (шаги чтения адаптера). «Ревизии нет» — бросает {@link RevisionNotFoundError}. */
  get(
    siteId: string,
    revisionId: string,
    opts: GetOptions,
  ): Promise<RevisionItem>;
  /**
   * Конверт БЕЗ содержимого — дешёвая проверка «есть ли
   * такая ревизия у этого магазина» и чтение только `meta`/`createdAt`/
   * `createdBy`, без миграций и без второго прогона `load()` там, где
   * содержимое уже прочитано отдельно (сборка). Суффикс `OrNull` — «ревизии
   * нет» отдаёт `null` (не исключение, в отличие от `get`/`load`); сбой базы
   * пробрасывается как есть, тем же правилом, что `loadOrNull`.
   */
  envelopeOrNull(
    siteId: string,
    revisionId: string,
    opts: GetOptions,
  ): Promise<RevisionEnvelope | null>;
  /** Откат (И6): новая ревизия — точная копия выбранной, со сверкой текущей. «Ревизии нет» — бросает {@link RevisionNotFoundError}. */
  rollback(siteId: string, params: RollbackParams): Promise<RollbackResult>;
  /**
   * Разница `from` → `to` (R3): оба документа проходят те же шаги чтения, что
   * и обычное `load` (та же «одна версия формата», что у слияния), затем
   * движок (`operations/diff`) строит список операций. Любая из двух версий
   * не найдена — бросает {@link RevisionNotFoundError} (через `load`).
   */
  diff(
    siteId: string,
    from: string,
    to: string,
    opts: DiffOptions,
  ): Promise<DiffResult>;
  /**
   * Что проверить, если на витрину встанет `to` вместо `from` (проверка
   * публикации, 16.11): правила «не правка мерчанта» — те же, что у записи от
   * базы. `from` — `null` или ревизии нет: весь магазин. `to` не найдена —
   * {@link RevisionNotFoundError}.
   */
  checkScopeBetween(
    siteId: string,
    from: string | null,
    to: string,
    opts: DiffOptions,
  ): Promise<CheckScope>;
  /**
   * Отменить записи агента `source` после ревизии `since`, не трогая правки
   * других (`undo-agent.ts`): одна новая ревизия от текущей или «ничего не
   * изменилось». `since` не найдена — {@link RevisionNotFoundError}.
   */
  undoAgent(siteId: string, params: UndoAgentParams): Promise<UndoAgentResult>;
}

/** Модели контента, которые понимает `StoreContentService`. Сегодня — только 'document'. */
export const SUPPORTED_CONTENT_MODELS = ["document"] as const;
export type SupportedContentModel = (typeof SUPPORTED_CONTENT_MODELS)[number];
