// Снимок черновика: общие типы (перенесено 28.10 из merfy-mcp `src/nova/look-types.ts`). Отрисовщик (Chromium) стоит за
// интерфейсом `PageRenderer`: логика задания (`look-job.ts`, `look-fit.ts`) от браузера не зависит и проверяется подменой.
import type { CheckFix } from '../checks/finding';

export type LookDevice = 'mobile' | 'desktop';

export interface Viewport {
  width: number;
  height: number;
}

// Размеры экранов из задачи Т1 (IMPECCABLE.md, 28.10): телефон 390×844, компьютер 1440×900.
export const VIEWPORTS: Record<LookDevice, Viewport> = {
  mobile: { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
};

// Факты о странице, измеренные в браузере после загрузки и прокрутки до конца.
export interface PageFacts {
  // Высота страницы в пикселях.
  pageHeight: number;
  // Картинки, которые не загрузились.
  brokenImages: number;
  // Сообщения об ошибках в консоли страницы (все; сколько показать, решает потребитель).
  consoleErrors: string[];
  // Ширина содержимого больше ширины экрана: страница прокручивается вбок.
  sideScroll: boolean;
}

// Одна находка детектора Impeccable, как её отдаёт страница.
export interface DetectorFinding {
  // Правило детектора (`gradient-text`).
  rule: string;
  name: string;
  detail: string;
}

// Место на снимке: прямоугольник в пикселях страницы (от левого верхнего угла документа).
export interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Коды проверок вёрстки (28.10), в порядке важности: по нему отбираются находки и вырезки. Правила и пороги — в
// `browser/layout-checks.js`. `overflow-x`, `columns-many`, `stack-tall`, `tap-small`, `text-small` запускаются только на
// телефоне.
export const LAYOUT_CODES = [
  'row-unequal',
  'row-not-filling',
  'overflow-x',
  'text-clipped',
  'overlap',
  'image-distorted',
  'button-plain',
  'card-void',
  'image-cropped',
  'image-fit-mixed',
  'columns-many',
  'row-orphan',
  'stack-tall',
  'tap-small',
  'text-small',
] as const;
export type LayoutCode = (typeof LAYOUT_CODES)[number];

// Находка проверки вёрстки, как её отдаёт страница. `clip` — место на странице, уже с полями и обрезанное по экрану;
// `mark` — номер, по которому страница обводит элементы находки на время снимка вырезки; `fixed` — место прибито к
// экрану (баннер, плавающая кнопка): координаты `clip` тогда от экрана, и вырезка снимается без прокрутки.
export interface LayoutFinding {
  code: LayoutCode;
  section: string | null;
  text: string;
  clip: Clip;
  mark: number;
  fixed: boolean;
}

// Находка в ответе снимка. Источники: детектор Impeccable (`section`, `clip` и `image` у него null) и проверки вёрстки
// (`layout`). `section` — id экземпляра секции на странице (`data-section-id`, как в `merfy_pages · outline`), `clip` —
// прямоугольник места в пикселях страницы, `image` — вырезка этого места, JPEG в base64 (есть не у каждой находки: не
// больше `MAX_CLIPS` на ответ). `fix` — кто чинит (этап 5, 21.11): по коду проверки и источнику, `lookFixOf` в
// `checks/finding.ts`; вид меняет любая правка, поэтому сейчас у всех `ask`.
export interface LookFinding {
  source: 'impeccable' | 'layout';
  code: string;
  name: string;
  text: string;
  fix: CheckFix;
  device: LookDevice;
  section: string | null;
  clip: Clip | null;
  image: string | null;
}

// Проверка метки витрины (`look-marks.ts`): `broken` — метка стоит, а ядро не сделало своё дело; `hidden` — проверить
// нечем: на этом экране метки не видно, у магазина нет товара или кнопка выключена. Это не поломка.
export type MarkStatus = 'ok' | 'broken' | 'hidden';

export interface MarkResult {
  // Метка: действие `cart.add`, ссылка `profile`, `section` — скрипт секции упал.
  mark: string;
  // id экземпляра секции, где стоит метка; null — вне секции.
  section: string | null;
  status: MarkStatus;
  text: string;
}

// Метка в ответе снимка: на каком устройстве проверена.
export interface LookMark extends MarkResult {
  device: LookDevice;
}

// Где на странице стоит секция (28.10, снимок одной секции). `x`, `y` — левый верх в пикселях страницы, `height` уже
// не больше `SECTION_MAX_HEIGHT` (`look-section.ts`), `fullHeight` — настоящая высота. `pinned`: секция прибита к
// экрану (липкая шапка, баннер cookie, плавающая кнопка) — координаты тогда от экрана, и снимается она без прокрутки.
export interface SectionPlace extends Clip {
  fullHeight: number;
  pinned: boolean;
}

// Анимации страницы одной строкой (`look-motion.ts`): секция, пресет `data-animate` (нет — анимацию ставит скрипт секции),
// длительность, задержка первого элемента и разброс задержек (stagger), сколько элементов, бесконечная ли.
export interface MotionAnimation {
  section: string | null;
  // Имя секции (`data-section`), чтобы по списку было понятно, что за секция.
  type: string | null;
  preset: string | null;
  durationMs: number;
  delayMs: number;
  spanMs: number;
  elements: number;
  loop: boolean;
}

// Кадры одной секции: JPEG по времени 0 / 200 / 400 / 800 мс (`MOTION_FRAME_TIMES`).
export interface MotionSectionShots {
  section: string;
  type: string | null;
  frames: Uint8Array[];
}

// Раскадровка страницы на одном устройстве. `ok: false` — кадры не получились по понятной причине (страница кабинета,
// нет конфига): снимок страницы от этого не страдает.
export type MotionCapture =
  | {
      ok: true;
      // У магазина появления выключены (`data-motion-reveal` не `on`), на снимке включены.
      revealForced: boolean;
      animations: MotionAnimation[];
      shots: MotionSectionShots[];
      // Секций с анимациями больше, чем снято кадров.
      skipped: number;
    }
  | { ok: false; reason: string };

// Одна страница в браузере на одном размере экрана. Живёт до `RenderedPage.close()`.
export interface PageSession {
  device: LookDevice;
  viewport: Viewport;
  facts: PageFacts;
  // JPEG экрана с номером `index` (с нуля): страница прокручивается на `index` высот экрана.
  shoot(index: number, quality: number): Promise<Uint8Array>;
  // Детектор Impeccable на отрисованной странице. Вызывается после снимков. С `section` (id экземпляра секции) — только
  // находки по элементам внутри этой секции; находки уровня страницы в них не входят.
  detect(section?: string): Promise<DetectorFinding[]>;
  // Проверки вёрстки на отрисованной странице (`look-layout.ts`). Ничего на странице не меняют. С `section` —
  // только то, что лежит в секции с этим id экземпляра (`data-section-id`): отбор до пределов «до N на код».
  layout(section?: string): Promise<LayoutFinding[]>;
  // JPEG места находки: страница прокручивается к `finding.clip`, элементы находки обводятся.
  shootClip(finding: LayoutFinding, quality: number): Promise<Uint8Array>;
  // Место секции с этим id экземпляра; `null` — такой секции на странице нет или её не видно (скрыта стилями).
  locateSection(section: string): Promise<SectionPlace | null>;
  // JPEG секции: страница прокручивается к её верху, прибитые к экрану чужие элементы на время снимка скрыты.
  shootSection(place: SectionPlace, section: string, quality: number): Promise<Uint8Array>;
  // Нарушения axe-core по правилам `AXE_RULES` (`checks/browser/semantic.ts`), как их отдала страница: разбирает
  // `semanticBrowser`. Ничего на странице не меняет. Всегда по всему документу — секции отбирает вызывающий.
  semantic(): Promise<unknown>;
  // Web Vitals загрузки этой страницы (`checks/browser/vitals.ts`): что собрали наблюдатели, поставленные до скриптов
  // страницы, и во сколько раз был замедлен ЦП. Разбирает `vitalsFindings`. Ничего на странице не меняет.
  vitals(): Promise<unknown>;
  // Lighthouse по этой вкладке в режиме snapshot (`checks/browser/lighthouse.ts`, `look-audit.ts`): элементы
  // непройденных проверок с секциями. Разбирает `lighthouseFindings`. Страницу не перезагружает. Прогоны Lighthouse в
  // процессе идут по одному; `waitMs` — сколько можно ждать своей очереди, дольше — отказ с причиной.
  lighthouse(waitMs: number): Promise<unknown>;
  // Проверка меток витрины кликами (`look-marks.ts`). Меняет страницу, поэтому идёт последней. За `limitMs` новые метки
  // не начинаются, что успела — отдаёт. С `section` — метки этой секции, без него — всей страницы.
  marks(limitMs: number, section?: string): Promise<MarkResult[]>;
  // Раскадровка анимаций (`look-motion.ts`): эта же страница открывается второй раз в режиме витрины, чтобы анимации
  // играли, а не стояли на последнем кадре. Кадры не больше чем у `sections` секций, JPEG с качеством `quality`.
  motion(options: { sections: number; quality: number }): Promise<MotionCapture>;
}

export interface RenderedPage {
  sessions: PageSession[];
  // Закрывает страницы и освобождает место в очереди отрисовок.
  close(): Promise<void>;
}

export interface RenderInput {
  // HTML превью страницы целиком, как его отдаёт sites.
  html: string;
  devices: LookDevice[];
  // Срок на эту отрисовку, мс: не больше срока отрисовщика; меньше — когда задание долго шло до процесса.
  timeoutMs?: number;
  // Просили раскадровку: к сроку отрисовщика прибавляется время на вторую загрузку страницы и кадры.
  motion?: boolean;
}

export interface PageRenderer {
  open(input: RenderInput): Promise<RenderedPage>;
}

// Отрисовка не удалась по понятной мерчанту причине: текст идёт в ответ как есть.
export class LookError extends Error {
  readonly code: 'timeout' | 'no-browser' | 'section-not-found';

  constructor(code: 'timeout' | 'no-browser' | 'section-not-found', message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LookError';
    this.code = code;
  }
}
