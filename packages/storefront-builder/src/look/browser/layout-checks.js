// Проверки вёрстки на отрисованной странице (28.10). Это не модуль: файл читает `look-layout.ts` и отдаёт Chromium
// строкой через `page.evaluate(source, { device })`. Поэтому в нём одна функция-выражение, ни импортов, ни типов; в
// линтер пакета он не входит (eslint.config.mjs, ignores), а за поведение отвечают тесты в настоящем Chromium
// (`__tests__/look-layout.test.ts`).
//
// Порог и правило каждой проверки — только в таблице RULES ниже и в комментарии над функцией проверки. Тексты находок
// («что не так · как починить классами Tailwind») тоже здесь: по ним ИИ правит секцию.
//
// Ничего на странице не меняется: все проверки читают геометрию и стили. Возвращается список находок (до
// MAX_PER_CODE на код, не больше одной на секцию, пока есть другие секции) вместе с вырезкой — прямоугольником места
// в пикселях страницы — и номером метки: элементы находки лежат в `window.__lookMarks[номер]`, `window.__lookMark(номер)`
// обводит их на время снимка вырезки, `window.__lookUnmark()` убирает обводку. `options.device` — устройство,
// `options.section` (необязательно) — id экземпляра секции: тогда в итог идут только её находки.
async (options) => {
  'use strict';

  const RULES = {
    // row-unequal. Ряд — дети одного родителя, у которых верх на одной линии (±topTolerance px) и ширина похожа
    // (±widthTolerance от медианной), от 2 штук; ребёнок — не меньше minItem на minItem, не inline, не absolute/fixed.
    // Находка: высоты карточек различаются больше heightDiff px (только если у всех карточек есть видимая рамка:
    // фон, граница или тень — иначе разницы высоты глазом не видно; аккордеоны не считаются) ИЛИ первые картинки
    // карточек (шире minImageWidth) различаются по высоте больше imageHeightDiff px.
    rowUnequal: {
      topTolerance: 2,
      widthTolerance: 0.1,
      heightDiff: 8,
      imageHeightDiff: 8,
      minItem: 48,
      minImageWidth: 60,
    },
    // row-not-filling. От minItems одинаковых соседей (тег и классы) на одной линии, «полосок»: высота ≤ maxThickness px
    // и ширина не меньше minAspect высот (точки-индикаторы 8×8 не полоски), либо role="tab" высотой ≤ maxTabThickness
    // с той же шириной. Находка: вместе (от левого края первой до правого края последней) занимают меньше minFill
    // ширины содержимого родителя.
    rowNotFilling: { minItems: 3, maxThickness: 12, maxTabThickness: 24, minAspect: 2, minFill: 0.9, topTolerance: 2 },
    // overflow-x. Только телефон и только когда страница действительно прокручивается вбок. Виновник — элемент,
    // правый край которого дальше ширины экрана на tolerance px, если его не обрезает и не прокручивает предок,
    // умещающийся в экран (карусели, overflow-hidden). Самый широкий — первым.
    overflowX: { tolerance: 1 },
    // text-clipped. Текст виден частично, а контейнер с overflow hidden/clip обрезает его больше чем на overflowX px по
    // ширине или overflowY px по высоте. Не считаются: многоточие (text-overflow: ellipsis), line-clamp, анимация (бегущая
    // строка), контейнеры меньше minBox px, а также карусели: когда за край выходит и промежуточный предок текста.
    textClipped: { overflowX: 2, overflowY: 3, minBox: 8 },
    // overlap. Кнопки, ссылки с текстом или значком и поля ввода перекрывают друг друга, либо перекрывают строки
    // заголовка h1–h6, на минимум minArea px²; для пары кнопок ещё и не меньше minShare площади меньшей из них. Не
    // считаются: вложенные друг в друга, fixed (плавающие кнопки), pointer-events: none, aria-hidden, ссылки только с
    // картинкой и пустые растянутые ссылки. Текст поверх фото сюда не попадает: картинки и обычный текст не проверяются.
    overlap: { minShare: 0.25, minArea: 24 },
    // image-distorted. У картинки object-fit: fill, а пропорции области на странице отличаются от натуральных больше
    // чем на tolerance; картинки меньше minSize px и SVG не считаются.
    imageDistorted: { tolerance: 0.03, minSize: 40 },
    // tap-small (телефон). Кнопка (button, role=button, input submit/button) или отдельная ссылка ниже minHeight px.
    // Отдельная — без текста вплотную рядом в том же абзаце. Элементы меньше minVisible px (скрытые для глаз) не считаются.
    tapSmall: { minHeight: 44, minVisible: 8 },
    // text-small (телефон). Видимый текст (от minChars знаков) с кеглем меньше minFontPx px; sub/sup и svg не считаются.
    textSmall: { minFontPx: 12, minChars: 3 },
    // columns-many (телефон). Ряд из minColumns и больше карточек (картинка и текст внутри), которые целиком в экране.
    columnsMany: { minColumns: 3 },
    // row-orphan (28.11). Родитель раскладывает детей рядами (сетка или перенос строк): видимых детей-блоков (не inline,
    // не absolute/fixed) от minItems до maxItems, из них не меньше minCards — карточки (`isCardLike`). Ряд — дети с
    // пересекающимся по высоте местом (а не «общая верхняя линия»: знак «+» с items-center стоит ниже карточек, но это тот
    // же ряд) и без отбора по ширине: в ряду могут быть карточки и знаки-разделители вперемешку. Находка: рядов не меньше
    // двух, все ряды до последнего одной длины не меньше minPrevRow, в последнем — ровно один ребёнок, и он карточка.
    // Не считаются: ряд, что листается вбок (родитель или его предок с overflow-x auto/scroll, data-behavior="carousel"),
    // и один ребёнок на всю ширину содержимого родителя (от fullWidthShare: кнопка «Смотреть все», подпись).
    rowOrphan: { minItems: 4, maxItems: 12, minCards: 3, minPrevRow: 3, fullWidthShare: 0.9, topTolerance: 2 },
    // stack-tall (28.11, телефон). Дети одного родителя (карточки, `isCardLike`): от minItems до maxItems, по одному в
    // ряду, ширина и высота у всех в пределах ±sizeTolerance от медианной, каждый не ниже minHeightShare высоты экрана, а
    // вместе (от верха первого до низа последнего) занимают больше minTotalScreens высот экрана. Не считаются: формы,
    // ряд, что листается вбок (см. row-orphan); строки аккордеона и списки текста ниже четверти экрана отсеяны порогом.
    stackTall: { minItems: 4, maxItems: 8, sizeTolerance: 0.15, minHeightShare: 0.25, minTotalScreens: 2.5 },
    // button-plain (29.11). Кнопка (a, button, [role=button], input submit/button) с короткой подписью (1…maxLabel знаков,
    // без картинок и абзацев внутри), высотой от minHeight до maxHeight px, не inline, с полями слева и справа от
    // minPadding px — геометрия кнопки есть. Находка, когда вида кнопки нет: заливка не отличается от подложки больше чем
    // на colorDiff из 255 по каждому каналу; ни у одной стороны нет видимой рамки (ширина > 0, стиль не none, цвет
    // отличим от подложки по тому же порогу); нет box-shadow и background-image (у неё, её потомков и ::before/::after);
    // текст не подчёркнут. Подложка — ближайший предок с непрозрачным фоном (нет — белый). Не считаются: nav, header,
    // footer, role navigation/tablist/menu/tab, summary и элементы с aria-expanded, группа от minGroup одинаковых соседей
    // (тег и классы: чипы, пункты списка, номера страниц), aria-hidden, кнопка поверх картинки, видео или фона-картинки.
    // Фон предка с прозрачностью от opaque (из 255) считается непрозрачным.
    buttonPlain: { minHeight: 36, maxHeight: 80, minPadding: 12, colorDiff: 6, maxLabel: 40, minGroup: 3, opaque: 250 },
    // card-void (29.11). Ребёнок родителя, у которого от minCards детей-карточек (`isCardLike`), либо его потомок с видимой
    // рамкой (`hasBox`) от boxShare площади ребёнка (вглубь до maxWrap уровней); высота от minVoid px (140: на живой пробе
    // 29.11 при 200 пропустили мелкие плитки 292×427 с пустотой 171 px, 40 % высоты; прогон на сохранённых страницах при
    // 160, 140 и 120 даёт одну и ту же новую находку и ни одной лишней), у самой карточки
    // нет фона-картинки; внутри крупная картинка (img, video или элемент с url()-фоном) шириной от minImageShare ширины
    // карточки. Пустая полоса — самая высокая по вертикали часть карточки (с верхом и низом), где нет ни одного «листа»:
    // строки текста (по текстовым узлам), img, svg, video, canvas, iframe, поля форм, элементы с background-image; блок с
    // рамкой листом не считается (растянутый flex-1 пуст). Находка: полоса от minVoid px и от minVoidShare высоты карточки.
    // На родителя — одна находка, с самой большой полосой. Цена не зависит от места секции на странице: предела «первые N
    // карточек страницы» нет; разбирается каждая высокая карточка, кроме разделов страницы (`PAGE_PARTS`), а карточка с
    // поддеревом больше maxSubtree элементов — не карточка, а целый блок страницы — не разбирается.
    cardVoid: {
      minCards: 2,
      boxShare: 0.9,
      maxWrap: 2,
      minVoid: 140,
      minVoidShare: 0.3,
      minImageShare: 0.6,
      maxSubtree: 150,
    },
    // Набор карточек для image-cropped и image-fit-mixed (30.11). Судят не по ряду, а по набору: дети одного родителя
    // (карточки `isCardLike`, не разделы страницы), от двух штук, чья ширина не больше чем в widthRatio раза шире самой
    // узкой в группе. Все ряды сетки, столбик на телефоне и лента с прокруткой — один набор, поэтому вердикт и совет
    // одинаковы на компьютере и телефоне. В набор идут фото с рамками одного размера: ширина и высота рамки в пределах
    // ±frameTolerance от медианных. Фото карточки — не фон и не полоса: не идёт в набор фото, под которым не меньше
    // maxTextOver площади текстовых строк карточки (текст поверх фото, баннер; значок на фото долю почти не меняет, а у
    // карточки без текста доля 0), и фото в рамке, вытянутой сильнее maxElongation к 1 (в любую сторону: на полосе
    // object-cover режет любой снимок по определению, совет «пропорции снимка» дал бы баннер в полэкрана).
    // Ленивые фото (29.11): слайд ленты за краем окна не загружен (`loading="lazy"`), а судят только загруженные, поэтому на
    // телефоне и компьютере в набор попадали разные карточки одной ленты. Первые картинки карточек набора с
    // loading="lazy" и без загрузки переводятся в eager, и проверка ждёт их не дольше loadMs на всех сразу; берутся не
    // больше maxLoads картинок на страницу. Не успевшие — не идут в набор, как и раньше. Прокрутка страницы к ним
    // не нужна, запросы идут теми же путями, что и у видимых картинок.
    imageSet: {
      widthRatio: 1.2,
      frameTolerance: 0.1,
      maxTextOver: 0.6,
      maxElongation: 2,
      loadMs: 1500,
      maxLoads: 48,
    },
    // image-cropped (29.11). Набор карточек (`imageSet`), первая картинка каждой карточки (`firstImage`): object-fit: cover,
    // загружена, не SVG, рамка (содержимое `img`) не меньше minFrame px по обеим сторонам и шириной от minCardShare ширины
    // карточки (аватар — не фото). Видимая доля кадра = min(r, 1/r), r = пропорции рамки / пропорции файла. Находка:
    // таких картинок в наборе от minImages, и медиана доли ниже minShare (обрезана у большинства, а не у одной).
    imageCropped: { minImages: 2, minFrame: 120, minCardShare: 0.5, minShare: 0.65 },
    // image-fit-mixed (29.11). Тот же набор и картинки, но object-fit: contain или scale-down и рамка от minFrame px (ряд
    // логотипов — не находка). Заполненная доля рамки = min(r, 1/r). Находка: разброс (max − min) по набору от minSpread и
    // наименьшая доля ниже maxMin. Поля, которых глаз не видит, долю не уменьшают (студийное фото на белом, 30.11): край
    // снимка со сторон с полями (по edgeStrip его размера, edgeSamples точек на сторону) сравнивается с плашкой под ним
    // (цвет по каждому каналу из 255; при mix-blend-mode: multiply край — снимок × плашка). Поля видны, когда от marginShare
    // точек края отличаются от плашки больше чем на marginDiff; тогда доля — геометрическая, иначе рамка считается
    // заполненной (100 %). Пиксели читаются только у наборов, где у кого-то поля глубже maxMin: не больше maxReads
    // картинок на страницу и readMs на всё чтение; не прочитано (нет CORS, ошибка, не успели) — поля видимы.
    imageFitMixed: {
      minImages: 2,
      minFrame: 160,
      minCardShare: 0.5,
      minSpread: 0.25,
      maxMin: 0.7,
      marginDiff: 12,
      marginShare: 0.5,
      edgeStrip: 0.01,
      edgeSamples: 8,
      maxReads: 24,
      readMs: 1500,
    },
  };

  const MAX_PER_CODE = 6;
  const MAX_ELEMENTS = 6000;
  const SETTLE_MS = 800;
  const MOBILE = options.device === 'mobile';

  // Координаты ниже — от верха страницы, поэтому прокрутка в начало без плавности. Шапка с «прячется при прокрутке» после
  // этого ещё возвращается на место переходом: ждём конца конечных анимаций (не дольше SETTLE_MS), иначе размеры
  // снимаются на полпути.
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  const finite = document
    .getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity);
  await Promise.race([
    Promise.all(finite.map((animation) => animation.finished.catch(() => undefined))),
    new Promise((resolve) => setTimeout(resolve, SETTLE_MS)),
  ]);
  const viewportWidth = document.documentElement.clientWidth;
  const root = document.documentElement;
  const all = [...document.body.querySelectorAll('*')].slice(0, MAX_ELEMENTS);

  // ---- общие помощники ----------------------------------------------------------------------------------------

  const rectCache = new Map();
  const rectOf = (el) => {
    let rect = rectCache.get(el);
    if (rect === undefined) {
      rect = el.getBoundingClientRect();
      rectCache.set(el, rect);
    }
    return rect;
  };
  const styleCache = new Map();
  const styleOf = (el) => {
    let style = styleCache.get(el);
    if (style === undefined) {
      style = getComputedStyle(el);
      styleCache.set(el, style);
    }
    return style;
  };
  const VISIBLE_OPTIONS = {
    checkOpacity: true,
    checkVisibilityCSS: true,
    opacityProperty: true,
    visibilityProperty: true,
  };
  const isVisible = (el) => {
    const rect = rectOf(el);
    if (rect.width <= 0 || rect.height <= 0) return false;
    return el.checkVisibility(VISIBLE_OPTIONS);
  };
  const isClip = (value) => value === 'hidden' || value === 'clip';
  const intersection = (a, b) => {
    const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return width > 0 && height > 0 ? width * height : 0;
  };
  // Срезан предком с overflow hidden/clip: элемент целиком вне его рамки (свёрнутое меню, слайд вне окна карусели).
  const clipMemo = new Map();
  const clippedAway = (el) => {
    if (el === document.body || el === root || el.parentElement === null) return false;
    let away = clipMemo.get(el);
    if (away === undefined) {
      const parent = el.parentElement;
      const style = styleOf(parent);
      const boxed = style.display !== 'inline' && style.display !== 'contents';
      const clips = boxed && (isClip(style.overflowX) || isClip(style.overflowY));
      away = clippedAway(parent) || (clips && intersection(rectOf(el), rectOf(parent)) === 0);
      clipMemo.set(el, away);
    }
    return away;
  };
  const inScroller = (el) => {
    for (let node = el.parentElement; node !== null; node = node.parentElement) {
      if (['auto', 'scroll'].includes(styleOf(node).overflowX)) return true;
    }
    return false;
  };
  // Виден глазу: не скрыт стилями, лежит в документе (не над верхним и не за левым краем, не за правым без прокрутки) и
  // не срезан предком. Так отсекаются закрытые меню и шторки за краем экрана.
  const isShown = (el) => {
    if (!isVisible(el)) return false;
    const rect = rectOf(el);
    if (rect.bottom <= 0 || rect.right <= 0) return false;
    if (rect.left >= viewportWidth && !inScroller(el)) return false;
    return !clippedAway(el);
  };
  const hiddenForReaders = (el) => el.closest('[aria-hidden="true"], [inert]') !== null;
  const cut = (text, limit) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
  const textOf = (el, limit) => cut((el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(), limit);
  const nameOf = (el) => {
    const classes = [...el.classList].slice(0, 3).join('.');
    return cut(el.tagName.toLowerCase() + (classes ? `.${classes}` : ''), 60);
  };
  const sectionOf = (el) => {
    const section = el.closest('[data-section]');
    if (section !== null) return section.getAttribute('data-section-id') || section.getAttribute('data-section');
    const part = el.closest('header, footer, main > *');
    return part === null ? null : part.tagName.toLowerCase();
  };
  const px = (value) => Math.round(value);

  const alphaOf = (color) => {
    if (color === 'transparent') return 0;
    const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
    if (slash) return parseFloat(slash[1]) / (slash[2] ? 100 : 1);
    const rgba = /^rgba\(([^)]+)\)$/.exec(color);
    if (rgba) {
      const parts = rgba[1].split(',');
      return parts.length === 4 ? parseFloat(parts[3]) : 1;
    }
    return 1;
  };
  const styleHasBox = (style) => {
    const border = ['Top', 'Right', 'Bottom', 'Left'].some(
      (side) => parseFloat(style[`border${side}Width`]) > 0 && style[`border${side}Style`] !== 'none',
    );
    return (
      alphaOf(style.backgroundColor) > 0.02 || style.backgroundImage !== 'none' || border || style.boxShadow !== 'none'
    );
  };
  const hasBox = (el) => styleHasBox(styleOf(el));
  const insideFixed = (el) => {
    for (let node = el; node !== null && node !== document.body; node = node.parentElement) {
      if (styleOf(node).position === 'fixed') return true;
    }
    return false;
  };

  const docRect = (rect) => ({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
  const unionOf = (rects) => {
    const left = Math.min(...rects.map((rect) => rect.left));
    const top = Math.min(...rects.map((rect) => rect.top));
    const right = Math.max(...rects.map((rect) => rect.right));
    const bottom = Math.max(...rects.map((rect) => rect.bottom));
    return { x: left, y: top, width: right - left, height: bottom - top };
  };

  // Находки: на код — до MAX_PER_CODE, по одной на секцию в первую очередь; важнее — больший `score`.
  const collected = [];
  const report = (code, el, text, rects, elements, score) => {
    // fixed: место прибито к экрану (плавающая кнопка, баннер) — вырезка снимается без прокрутки, в координатах экрана.
    const fixed = elements.some(insideFixed);
    collected.push({ code, section: sectionOf(el), text, clip: unionOf(rects), elements, score, fixed });
  };

  // ---- ряды: общий разбор для row-unequal и columns-many -------------------------------------------------------

  // Видимый ребёнок-блок любого размера (28.11: row-orphan считает и маленькие знаки-разделители между карточками).
  const isBlockChild = (el) => {
    if (['SCRIPT', 'STYLE', 'TEMPLATE', 'BR', 'NOSCRIPT'].includes(el.tagName)) return false;
    const style = styleOf(el);
    if (['inline', 'contents', 'none'].includes(style.display)) return false;
    if (style.position === 'absolute' || style.position === 'fixed') return false;
    return isVisible(el);
  };
  const isCardLike = (el) => {
    const rect = rectOf(el);
    return rect.width >= RULES.rowUnequal.minItem && rect.height >= RULES.rowUnequal.minItem && isBlockChild(el);
  };
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  const similarWidth = (items) => {
    const middle = median(items.map((item) => rectOf(item).width));
    return items.filter((item) => Math.abs(rectOf(item).width - middle) <= middle * RULES.rowUnequal.widthTolerance);
  };
  const lineGroups = (items, tolerance) => {
    const sorted = [...items].sort((a, b) => rectOf(a).top - rectOf(b).top);
    const groups = [];
    for (const item of sorted) {
      const last = groups[groups.length - 1];
      if (last !== undefined && Math.abs(rectOf(item).top - rectOf(last[0]).top) <= tolerance) last.push(item);
      else groups.push([item]);
    }
    return groups;
  };
  const rowsOf = (parent) => {
    const kids = [...parent.children].filter(isCardLike);
    if (kids.length < 2) return [];
    return lineGroups(kids, RULES.rowUnequal.topTolerance)
      .map(similarWidth)
      .filter((row) => row.length >= 2);
  };
  const rows = [];
  for (const parent of all) {
    if (parent.children.length < 2 || !isVisible(parent)) continue;
    for (const members of rowsOf(parent)) rows.push({ parent, members });
  }

  // ---- row-unequal --------------------------------------------------------------------------------------------

  const imageMemo = new Map();
  const firstImage = (card) => {
    if (imageMemo.has(card)) return imageMemo.get(card);
    const images = card.tagName === 'IMG' ? [card] : [...card.querySelectorAll('img')];
    const found =
      images.find((image) => rectOf(image).width >= RULES.rowUnequal.minImageWidth && isVisible(image)) || null;
    imageMemo.set(card, found);
    return found;
  };
  const isAccordion = (card) => card.tagName === 'DETAILS' || card.querySelector('summary, [aria-expanded]') !== null;
  const spread = (values) => Math.max(...values) - Math.min(...values);

  const checkRowUnequal = ({ members }) => {
    const rects = members.map(rectOf);
    const heights = rects.map((rect) => rect.height);
    const images = members.map(firstImage).filter((image) => image !== null);
    const imageHeights = images.map((image) => rectOf(image).height);
    const boxed = members.every(hasBox) && !members.some(isAccordion);
    const imagesBad = images.length >= 2 && spread(imageHeights) > RULES.rowUnequal.imageHeightDiff;
    const heightBad = boxed && spread(heights) > RULES.rowUnequal.heightDiff;
    if (!imagesBad && !heightBad) return;
    const text = imagesBad
      ? `Фото в карточках одного ряда разной высоты: от ${px(Math.min(...imageHeights))} до ${px(Math.max(...imageHeights))} px (${members.length} шт.) · ` +
        'задайте всем фото одинаковые пропорции: aspect-[4/5] w-full object-cover (или aspect-square), без фиксированной высоты и h-auto'
      : `Карточки в одном ряду разной высоты: от ${px(Math.min(...heights))} до ${px(Math.max(...heights))} px (${members.length} шт.), низ не выровнен · ` +
        'карточке — flex flex-col h-full, фото — aspect-[4/5] w-full object-cover, нижний блок (цена, кнопка) — mt-auto; у ряда не items-start';
    const score = imagesBad ? spread(imageHeights) : spread(heights);
    report('row-unequal', members[0], text, rects, imagesBad ? images : members, score);
  };
  for (const row of rows) checkRowUnequal(row);

  // ---- row-not-filling ----------------------------------------------------------------------------------------

  const isStrip = (el) => {
    const rect = rectOf(el);
    const rule = RULES.rowNotFilling;
    const limit = el.getAttribute('role') === 'tab' ? rule.maxTabThickness : rule.maxThickness;
    return rect.height >= 1 && rect.height <= limit && rect.width >= rule.minAspect * rect.height;
  };
  const contentWidth = (el) => {
    const style = styleOf(el);
    return el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  };
  const sameKind = (items) => {
    const kinds = new Map();
    for (const item of items) {
      const key = `${item.tagName}|${item.className}`;
      kinds.set(key, [...(kinds.get(key) || []), item]);
    }
    return [...kinds.values()];
  };
  const checkStrips = (parent) => {
    const rule = RULES.rowNotFilling;
    const strips = [...parent.children].filter((child) => isVisible(child) && isStrip(child));
    if (strips.length < rule.minItems || contentWidth(parent) <= 0) return;
    for (const kind of sameKind(strips)) {
      for (const line of lineGroups(kind, rule.topTolerance)) {
        if (line.length < rule.minItems) continue;
        const rects = line.map(rectOf);
        const extent = Math.max(...rects.map((rect) => rect.right)) - Math.min(...rects.map((rect) => rect.left));
        const share = extent / contentWidth(parent);
        if (share >= rule.minFill) continue;
        report(
          'row-not-filling',
          line[0],
          `${line.length} полосок-индикаторов занимают ${px(share * 100)} % ширины своего ряда · ` +
            'дайте каждой flex-1 (у ряда flex gap-1 w-full) или сделайте ряд grid grid-flow-col auto-cols-fr gap-1',
          rects,
          line,
          1 - share,
        );
      }
    }
  };
  for (const parent of all) {
    if (parent.children.length >= RULES.rowNotFilling.minItems && isVisible(parent)) checkStrips(parent);
  }

  // ---- overflow-x ---------------------------------------------------------------------------------------------

  const clipsX = (value) => ['hidden', 'clip', 'auto', 'scroll'].includes(value);
  const clippedByAncestor = (el, limit) => {
    for (let node = el.parentElement; node !== null && node !== root; node = node.parentElement) {
      if (clipsX(styleOf(node).overflowX) && rectOf(node).right <= limit) return true;
    }
    return false;
  };
  const rightEdge = (el) => {
    const rect = rectOf(el);
    const textOnly = el.children.length === 0 && styleOf(el).overflowX === 'visible';
    return textOnly ? Math.max(rect.right, rect.left + el.scrollWidth) : rect.right;
  };
  const depthOf = (el) => {
    let depth = 0;
    for (let node = el; node !== null; node = node.parentElement) depth += 1;
    return depth;
  };
  const checkOverflowX = () => {
    if (root.scrollWidth <= root.clientWidth) return;
    const limit = viewportWidth + RULES.overflowX.tolerance;
    const culprits = [];
    for (const el of all) {
      if (!isVisible(el) || insideFixed(el)) continue;
      const right = rightEdge(el);
      if (right <= limit || clippedByAncestor(el, limit)) continue;
      culprits.push({ el, right, depth: depthOf(el) });
    }
    culprits.sort((a, b) => b.right - a.right || a.depth - b.depth);
    for (const { el, right } of culprits.slice(0, MAX_PER_CODE)) {
      const rect = rectOf(el);
      report(
        'overflow-x',
        el,
        `Выходит за ширину экрана на ${px(right - viewportWidth)} px (экран ${viewportWidth} px, элемент ${nameOf(el)} шириной ${px(rect.width)} px)` +
          (textOf(el, 30) ? `, внутри «${textOf(el, 30)}»` : '') +
          ' · уберите фиксированную ширину (w-[…px]), поставьте w-full max-w-full, у детей flex — min-w-0, длинным словам — break-words, ряду — flex-wrap',
        [rect],
        [el],
        right,
      );
    }
  };
  if (MOBILE) checkOverflowX();

  // ---- тексты: общий обход для text-clipped и text-small ---------------------------------------------------------

  const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'OPTION', 'TEXTAREA', 'SELECT', 'TITLE']);
  const textBlocks = [];
  const collectTexts = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const byParent = new Map();
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent === null || SKIP_TEXT_TAGS.has(parent.tagName) || !/\S/.test(node.textContent)) continue;
      byParent.set(parent, [...(byParent.get(parent) || []), node]);
    }
    for (const [el, nodes] of byParent) {
      if (textBlocks.length >= MAX_ELEMENTS) break;
      const rects = nodes.map((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect();
      });
      const real = rects.filter((rect) => rect.width > 0 && rect.height > 0);
      if (real.length === 0 || !isShown(el) || el.closest('svg') !== null) continue;
      const box = unionOf(real);
      const text = nodes
        .map((node) => node.textContent)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      textBlocks.push({
        el,
        text,
        rect: {
          left: box.x,
          top: box.y,
          right: box.x + box.width,
          bottom: box.y + box.height,
          width: box.width,
          height: box.height,
        },
      });
    }
  };
  collectTexts();

  // ---- text-clipped -------------------------------------------------------------------------------------------

  const clampsLines = (style) => {
    const clamp = style.webkitLineClamp || style.lineClamp;
    return Boolean(clamp) && clamp !== 'none';
  };
  const ellipsizes = (style) => style.textOverflow === 'ellipsis';
  const peeks = (middle, box, overX, overY) =>
    middle.some((node) => {
      const rect = rectOf(node);
      const x = overX && (rect.right > box.right + 1 || rect.left < box.left - 1);
      const y = overY && (rect.bottom > box.bottom + 1 || rect.top < box.top - 1);
      return x || y;
    });
  const animated = (nodes) => nodes.some((node) => styleOf(node).animationName !== 'none');

  // Первый предок, который режет текст: { box, overX, overY, chain } или null, если текст не режется или режется «по
  // замыслу» (многоточие, line-clamp, анимация, карусель).
  const clipperOf = (block) => {
    const rule = RULES.textClipped;
    const chain = [];
    for (let node = block.el; node !== null && node !== root; node = node.parentElement) {
      const style = styleOf(node);
      const box = rectOf(node);
      const cx = isClip(style.overflowX);
      const cy = isClip(style.overflowY);
      chain.push(node);
      if (!cx && !cy) continue;
      const overX =
        cx && (block.rect.right > box.right + rule.overflowX || block.rect.left < box.left - rule.overflowX);
      const overY =
        cy && (block.rect.bottom > box.bottom + rule.overflowY || block.rect.top < box.top - rule.overflowY);
      if (!overX && !overY) continue;
      const partlyShown =
        block.rect.right > box.left &&
        block.rect.left < box.right &&
        block.rect.bottom > box.top &&
        block.rect.top < box.bottom;
      if (!partlyShown || box.width < rule.minBox || box.height < rule.minBox) return null;
      if (peeks(chain.slice(1, -1), box, overX, overY) || animated(chain)) return null;
      if (chain.some((item) => clampsLines(styleOf(item)) || ellipsizes(styleOf(item)))) return null;
      return { box, overX, overY, node };
    }
    return null;
  };
  const checkTextClipped = () => {
    for (const block of textBlocks) {
      const clipper = clipperOf(block);
      if (clipper === null) continue;
      const lost = clipper.overX
        ? Math.max(block.rect.right - clipper.box.right, clipper.box.left - block.rect.left)
        : Math.max(block.rect.bottom - clipper.box.bottom, clipper.box.top - block.rect.top);
      report(
        'text-clipped',
        block.el,
        `Текст «${cut(block.text, 40)}» обрезан контейнером ${nameOf(clipper.node)} на ${px(lost)} px, многоточия нет · ` +
          'уберите фиксированную высоту и overflow-hidden (h-auto, min-h-*), а если обрезка нужна — для строки truncate, для абзаца line-clamp-2',
        [block.rect, clipper.box],
        [block.el, clipper.node],
        lost,
      );
    }
  };
  checkTextClipped();

  // ---- text-small ---------------------------------------------------------------------------------------------

  const checkTextSmall = () => {
    const rule = RULES.textSmall;
    for (const block of textBlocks) {
      const size = parseFloat(styleOf(block.el).fontSize);
      const letters = block.text.replace(/[^\p{L}\p{N}]/gu, '').length;
      if (!(size > 0) || size >= rule.minFontPx || letters < rule.minChars) continue;
      if (block.el.closest('sub, sup') !== null || hiddenForReaders(block.el)) continue;
      report(
        'text-small',
        block.el,
        `Текст «${cut(block.text, 40)}» мельче ${rule.minFontPx} px: ${Math.round(size * 10) / 10} px · ` +
          'на телефоне минимум text-xs (12 px), основной текст — text-sm или text-base',
        [block.rect],
        [block.el],
        rule.minFontPx - size,
      );
    }
  };
  if (MOBILE) checkTextSmall();

  // ---- overlap ------------------------------------------------------------------------------------------------

  const CONTROLS = 'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"]';
  const hasLabelOrIcon = (el) =>
    (el.innerText || '').trim() !== '' || el.querySelector('svg') !== null || el.getAttribute('aria-label') !== null;
  const imageOnly = (el) =>
    el.querySelector('img, picture, video') !== null &&
    (el.innerText || '').trim() === '' &&
    el.querySelector('svg') === null;
  const isControl = (el) => {
    if (!isShown(el) || hiddenForReaders(el) || insideFixed(el) || styleOf(el).pointerEvents === 'none') return false;
    const rect = rectOf(el);
    if (rect.width < 8 || rect.height < 8) return false;
    if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(el.tagName)) return !imageOnly(el);
    return hasLabelOrIcon(el) && !imageOnly(el);
  };
  const labelOf = (el) => `«${cut(textOf(el, 30) || el.getAttribute('aria-label') || nameOf(el), 30)}»`;

  const checkControlPairs = (controls) => {
    const sorted = [...controls].sort((a, b) => rectOf(a).left - rectOf(b).left);
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const a = sorted[i];
        const b = sorted[j];
        const ra = rectOf(a);
        const rb = rectOf(b);
        if (rb.left >= ra.right) break;
        if (a.contains(b) || b.contains(a)) continue;
        const area = intersection(ra, rb);
        const smaller = Math.min(ra.width * ra.height, rb.width * rb.height);
        if (area < RULES.overlap.minArea || area / smaller < RULES.overlap.minShare) continue;
        report(
          'overlap',
          a,
          `${labelOf(a)} и ${labelOf(b)} перекрывают друг друга (${px(area)} px²) · ` +
            'уберите absolute у одного из них или положите оба в flex gap-2 (flex-wrap на телефоне), не давайте им одно место',
          [ra, rb],
          [a, b],
          area,
        );
      }
    }
  };
  const lineRects = (heading) => {
    const range = document.createRange();
    range.selectNodeContents(heading);
    return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
  };
  const checkControlsOnHeadings = (controls) => {
    const headings = [...document.body.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter(
      (el) => isShown(el) && !hiddenForReaders(el),
    );
    for (const heading of headings) {
      const lines = lineRects(heading);
      for (const control of controls) {
        if (control.contains(heading) || heading.contains(control)) continue;
        const rect = rectOf(control);
        const area = Math.max(0, ...lines.map((line) => intersection(line, rect)));
        if (area < RULES.overlap.minArea) continue;
        report(
          'overlap',
          control,
          `${labelOf(control)} лежит на заголовке «${cut(textOf(heading, 40), 40)}» (${px(area)} px²) · ` +
            'уберите absolute у кнопки или добавьте заголовку отступ (pr-12) и поставьте кнопку в угол, где нет текста',
          [rect, ...lines],
          [control, heading],
          area * 2,
        );
      }
    }
  };
  const checkOverlap = () => {
    const controls = [...document.body.querySelectorAll(CONTROLS)].slice(0, 600).filter(isControl);
    checkControlPairs(controls);
    checkControlsOnHeadings(controls);
  };
  checkOverlap();

  // ---- image-distorted ----------------------------------------------------------------------------------------

  const checkImages = () => {
    const rule = RULES.imageDistorted;
    for (const image of document.images) {
      if (!image.complete || image.naturalWidth === 0 || image.naturalHeight === 0 || !isShown(image)) continue;
      if (/\.svg(\?|#|$)/i.test(image.currentSrc) || image.currentSrc.startsWith('data:image/svg')) continue;
      const style = styleOf(image);
      if (style.objectFit !== 'fill') continue;
      const width = image.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const height = image.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      if (width < rule.minSize || height < rule.minSize) continue;
      const shown = width / height;
      const natural = image.naturalWidth / image.naturalHeight;
      const drift = Math.abs(shown / natural - 1);
      if (drift <= rule.tolerance) continue;
      report(
        'image-distorted',
        image,
        `Картинка растянута: на странице ${px(width)}×${px(height)} px, а у файла пропорции ${image.naturalWidth}×${image.naturalHeight} (отличие ${px(drift * 100)} %) · ` +
          'добавьте object-cover (обрезать по рамке) или object-contain (вписать целиком) и пропорции рамке: aspect-[4/5] w-full',
        [rectOf(image)],
        [image],
        drift,
      );
    }
  };
  checkImages();

  // ---- tap-small ----------------------------------------------------------------------------------------------

  const hasTextBeside = (node) => {
    const near = [node.previousSibling, node.nextSibling];
    return near.some(
      (sibling) => sibling !== null && sibling.nodeType === Node.TEXT_NODE && /\S/.test(sibling.textContent),
    );
  };
  // Ссылка внутри абзаца: рядом с ней (или с её inline-обёрткой) в том же родителе есть текст.
  const insideParagraph = (link) => {
    let node = link;
    for (let level = 0; level < 3 && node !== null; level += 1) {
      if (hasTextBeside(node)) return true;
      const parent = node.parentElement;
      if (parent === null || styleOf(parent).display !== 'inline') return false;
      node = parent;
    }
    return false;
  };
  const TAP_TARGETS = 'button, [role="button"], input[type="submit"], input[type="button"], a[href]';
  const isTapTarget = (el) => {
    if (!isShown(el) || hiddenForReaders(el)) return false;
    const rect = rectOf(el);
    if (rect.height < RULES.tapSmall.minVisible || rect.width < RULES.tapSmall.minVisible) return false;
    return el.tagName !== 'A' || !insideParagraph(el);
  };
  const checkTapSmall = () => {
    for (const el of [...document.body.querySelectorAll(TAP_TARGETS)].slice(0, 800)) {
      const rect = rectOf(el);
      if (rect.height >= RULES.tapSmall.minHeight || !isTapTarget(el)) continue;
      const what = el.tagName === 'A' ? 'Ссылка' : 'Кнопка';
      report(
        'tap-small',
        el,
        `${what} ${labelOf(el)} высотой ${px(rect.height)} px, на телефоне нужно не меньше ${RULES.tapSmall.minHeight} px · ` +
          'min-h-11 (44 px) и px-4, у иконки — size-11 или p-3; в списке ссылок — py-3',
        [rect],
        [el],
        RULES.tapSmall.minHeight - rect.height,
      );
    }
  };
  if (MOBILE) checkTapSmall();

  // ---- columns-many -------------------------------------------------------------------------------------------

  const isProductCard = (card) => firstImage(card) !== null && (card.innerText || '').replace(/\s/g, '').length >= 3;
  const checkColumns = () => {
    for (const { members } of rows) {
      const inside = members.filter((card) => rectOf(card).left >= -1 && rectOf(card).right <= viewportWidth + 1);
      if (inside.length < RULES.columnsMany.minColumns || !inside.every(isProductCard)) continue;
      const rects = inside.map(rectOf);
      report(
        'columns-many',
        inside[0],
        `${inside.length} колонки карточек с фото в ряд на экране ${viewportWidth} px, каждая шириной около ${px(median(rects.map((rect) => rect.width)))} px · ` +
          'на телефоне grid-cols-2 (или grid-cols-1), три и больше — с md: (grid grid-cols-2 gap-3 md:grid-cols-3)',
        rects,
        inside,
        inside.length,
      );
    }
  };
  if (MOBILE) checkColumns();

  // ---- row-orphan и stack-tall: общие помощники --------------------------------------------------------------------

  // Ряд листается вбок: сам родитель или предок — прокрутка по x, либо карусель платформы (её скрипт ставит прокрутку
  // уже после снимка, поэтому смотрим и на атрибут).
  const scrollsSideways = (el) =>
    el.closest('[data-behavior="carousel"]') !== null ||
    ['auto', 'scroll'].includes(styleOf(el).overflowX) ||
    inScroller(el);
  const within = (value, middle, share) => Math.abs(value - middle) <= middle * share;
  const oneDecimal = (value) => String(Math.round(value * 10) / 10).replace('.', ',');

  // ---- row-orphan ---------------------------------------------------------------------------------------------

  // Ряды по пересечению мест по высоте, а не по общей линии верха: знак «+» с items-center стоит ниже карточек, но он в
  // том же ряду. Следующий ряд начинается ниже низа предыдущего (минус topTolerance на округление).
  const overlapRows = (items) => {
    const sorted = [...items].sort((a, b) => rectOf(a).top - rectOf(b).top || rectOf(a).left - rectOf(b).left);
    const lines = [];
    let bottom = -Infinity;
    for (const item of sorted) {
      const rect = rectOf(item);
      const sameLine = lines.length > 0 && rect.top < bottom - RULES.rowOrphan.topTolerance;
      if (sameLine) lines[lines.length - 1].push(item);
      else lines.push([item]);
      bottom = sameLine ? Math.max(bottom, rect.bottom) : rect.bottom;
    }
    return lines;
  };
  const orphanOf = (parent) => {
    const rule = RULES.rowOrphan;
    const kids = [...parent.children].filter(isBlockChild);
    if (kids.length < rule.minItems || kids.length > rule.maxItems) return null;
    if (kids.filter(isCardLike).length < rule.minCards || scrollsSideways(parent)) return null;
    const lines = overlapRows(kids);
    const last = lines[lines.length - 1];
    const perRow = lines[0].length;
    const regular =
      lines.length >= 2 && perRow >= rule.minPrevRow && lines.slice(0, -1).every((l) => l.length === perRow);
    if (!regular || last.length !== 1 || !isCardLike(last[0])) return null;
    const wide = rectOf(last[0]).width >= contentWidth(parent) * rule.fullWidthShare;
    return wide ? null : { kids, lines, perRow, orphan: last[0] };
  };
  const checkRowOrphan = (parent) => {
    const found = orphanOf(parent);
    if (found === null) return;
    const { kids, lines, perRow, orphan } = found;
    report(
      'row-orphan',
      orphan,
      `В сетке ${kids.length} элементов по ${perRow} в ряд: последний остался один в ${lines.length}-м ряду · ` +
        'сделай число колонок по числу элементов или кратным ему (md:grid-cols-3 для трёх, lg:grid-cols-5 для пяти); ' +
        'знаки-разделители («+», стрелки) не ставь отдельными ячейками сетки — помести их внутрь карточки или между карточками поверх зазора',
      lines.slice(-2).flat().map(rectOf),
      [orphan],
      perRow,
    );
  };
  for (const parent of all) {
    if (parent.children.length >= RULES.rowOrphan.minItems && isVisible(parent)) checkRowOrphan(parent);
  }

  // ---- stack-tall ---------------------------------------------------------------------------------------------

  const stackOf = (parent) => {
    const rule = RULES.stackTall;
    const kids = [...parent.children].filter(isCardLike);
    if (kids.length < rule.minItems || kids.length > rule.maxItems) return null;
    if (parent.children.length !== kids.length || parent.closest('form') !== null || scrollsSideways(parent))
      return null;
    if (lineGroups(kids, RULES.rowUnequal.topTolerance).length !== kids.length) return null;
    const middleWidth = median(kids.map((kid) => rectOf(kid).width));
    const middleHeight = median(kids.map((kid) => rectOf(kid).height));
    const similar = kids.every(
      (kid) =>
        within(rectOf(kid).width, middleWidth, rule.sizeTolerance) &&
        within(rectOf(kid).height, middleHeight, rule.sizeTolerance),
    );
    const screen = window.innerHeight;
    const extent = unionOf(kids.map(rectOf)).height;
    const tall =
      middleHeight >= screen * rule.minHeightShare &&
      kids.every((kid) => rectOf(kid).height >= screen * rule.minHeightShare);
    return similar && tall && extent > screen * rule.minTotalScreens ? { kids, screens: extent / screen } : null;
  };
  const checkStackTall = (parent) => {
    const found = stackOf(parent);
    if (found === null) return;
    report(
      'stack-tall',
      found.kids[0],
      `${found.kids.length} одинаковых блоков стоят столбиком и занимают ${oneDecimal(found.screens)} экрана телефона · ` +
        'на телефоне поставь по два в ряд (grid-cols-2) или сделай ленту с прокруткой вбок (data-behavior="carousel" или flex overflow-x-auto snap-x)',
      found.kids.map(rectOf),
      found.kids,
      found.screens,
    );
  };
  if (MOBILE) {
    for (const parent of all) {
      if (parent.children.length >= RULES.stackTall.minItems && isVisible(parent)) checkStackTall(parent);
    }
  }

  // ---- button-plain -------------------------------------------------------------------------------------------

  const WHITE = [255, 255, 255, 255];
  const pen = (() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    return canvas.getContext('2d', { willReadFrequently: true });
  })();
  const colorMemo = new Map();
  // Любая запись цвета CSS (rgb, oklch, color(srgb …), с «/ alpha») → [r, g, b, a] в 0…255: через холст 1×1, с кэшем по
  // строке. Непонятный цвет холст не принимает и оставляет прозрачный, поэтому прошлый цвет в ответ не попадает.
  const rgbaOf = (css) => {
    let rgba = colorMemo.get(css);
    if (rgba === undefined) {
      pen.clearRect(0, 0, 1, 1);
      pen.fillStyle = 'rgba(0, 0, 0, 0)';
      pen.fillStyle = css;
      pen.fillRect(0, 0, 1, 1);
      rgba = [...pen.getImageData(0, 0, 1, 1).data];
      colorMemo.set(css, rgba);
    }
    return rgba;
  };
  const over = ([red, green, blue, alpha], base) => {
    const k = alpha / 255;
    return [red * k + base[0] * (1 - k), green * k + base[1] * (1 - k), blue * k + base[2] * (1 - k)];
  };
  const colorGap = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
  // Подложка: цвет, что виден под элементом, — слои фона предков от ближайшего непрозрачного (нет — белый) до элемента.
  const backdropOf = (el) => {
    const layers = [];
    for (let node = el.parentElement; node !== null; node = node.parentElement) {
      const color = rgbaOf(styleOf(node).backgroundColor);
      if (color[3] > 0) layers.push(color);
      if (color[3] >= RULES.buttonPlain.opaque) break;
    }
    return layers.reduceRight((base, layer) => over(layer, base), WHITE);
  };
  const differs = (css, base) => colorGap(over(rgbaOf(css), base), base) > RULES.buttonPlain.colorDiff;
  const SIDES = ['Top', 'Right', 'Bottom', 'Left'];
  const hasFrame = (el, base) => {
    const style = styleOf(el);
    return SIDES.some(
      (side) =>
        parseFloat(style[`border${side}Width`]) > 0 &&
        !['none', 'hidden'].includes(style[`border${side}Style`]) &&
        differs(style[`border${side}Color`], base),
    );
  };
  // Тень видна, если у неё есть цвет не прозрачнее порога: Tailwind пишет пустые тени `0 0 #0000` в каждую кнопку.
  const hasShadow = (style) => {
    const colors = style.boxShadow.match(/(?:rgba?|color|oklch|oklab|hsla?|lab|lch)\([^)]*\)/g) || [];
    return style.boxShadow !== 'none' && (colors.length === 0 || colors.some((color) => rgbaOf(color)[3] > 5));
  };
  const withKids = (el) => [el, ...[...el.querySelectorAll('*')].slice(0, 12)];
  const pseudoHasBox = (el) =>
    ['::before', '::after'].some((name) => {
      const style = getComputedStyle(el, name);
      return !['none', 'normal'].includes(style.content) && styleHasBox(style);
    });
  // Слои-картинки страницы (img, video, canvas и элементы с фоном-картинкой или градиентом, включая html и body): считаются
  // один раз и только когда нашлась кнопка без вида, — тогда страница читается целиком.
  let imageLayers = null;
  const overImage = (el) => {
    imageLayers ??= [root, document.body, ...all]
      .filter((item) => ['IMG', 'VIDEO', 'CANVAS'].includes(item.tagName) || styleOf(item).backgroundImage !== 'none')
      .filter(isVisible)
      .map(rectOf);
    return imageLayers.some((layer) => intersection(layer, rectOf(el)) > 0);
  };

  const BUTTONS = 'a, button, [role="button"], input[type="submit"], input[type="button"]';
  const NOT_BUTTONS =
    'nav, header, footer, summary, [role="navigation"], [role="tablist"], [role="menu"], [role="menubar"], [role="tab"], [role="menuitem"], [aria-expanded]';
  const BUTTON_CONTENT = 'img, picture, video, canvas, h1, h2, h3, h4, h5, h6, p, ul, ol, form, table';
  const buttonText = (el) => (el.tagName === 'INPUT' ? el.value : el.innerText || '').replace(/\s+/g, ' ').trim();
  const kindKey = (el) => `${el.tagName}|${el.className}`;
  const hasTwins = (el) =>
    el.parentElement !== null &&
    [...el.parentElement.children].filter((item) => kindKey(item) === kindKey(el)).length >= RULES.buttonPlain.minGroup;

  // Шаги по возрастанию цены: геометрия кнопки, место, подпись, группа, и только потом цвета и слои.
  const PLAIN_STEPS = [
    (el) => {
      const rule = RULES.buttonPlain;
      const height = rectOf(el).height;
      const style = styleOf(el);
      return (
        height >= rule.minHeight &&
        height <= rule.maxHeight &&
        !['inline', 'contents'].includes(style.display) &&
        parseFloat(style.paddingLeft) >= rule.minPadding &&
        parseFloat(style.paddingRight) >= rule.minPadding
      );
    },
    (el) => el.closest(NOT_BUTTONS) === null,
    (el) => {
      const length = buttonText(el).length;
      return length >= 1 && length <= RULES.buttonPlain.maxLabel && el.querySelector(BUTTON_CONTENT) === null;
    },
    (el) => isShown(el) && !hiddenForReaders(el),
    // Чипы, пункты списка, номера страниц: три и больше одинаковых соседей (или такие же обёртки вокруг одной кнопки).
    (el) => !hasTwins(el) && !(el.parentElement.children.length === 1 && hasTwins(el.parentElement)),
    (el) => {
      const base = backdropOf(el);
      const style = styleOf(el);
      return (
        !differs(style.backgroundColor, base) &&
        !hasFrame(el, base) &&
        !hasShadow(style) &&
        style.backgroundImage === 'none' &&
        !withKids(el).some((item) => styleOf(item).textDecorationLine.includes('underline')) &&
        !withKids(el).some((item) => item !== el && hasBox(item)) &&
        !pseudoHasBox(el) &&
        !overImage(el)
      );
    },
  ];
  const checkButtonPlain = () => {
    for (const el of [...document.body.querySelectorAll(BUTTONS)].slice(0, 800)) {
      if (!PLAIN_STEPS.every((step) => step(el))) continue;
      const rect = rectOf(el);
      const style = styleOf(el);
      const padding = Math.min(parseFloat(style.paddingLeft), parseFloat(style.paddingRight));
      const swap = el.classList.contains('border-width-button') ? ', заменив border-width-button' : '';
      report(
        'button-plain',
        el,
        `Кнопка «${cut(buttonText(el), 30)}» ${px(rect.width)}×${px(rect.height)} px с полями ${px(padding)} px выглядит как текст: нет ни заливки, ни рамки, ни тени · ` +
          `дайте ей вид кнопки: заливкой (bg-secondary text-secondary-foreground — второстепенная, bg-primary text-primary-foreground — главная) или рамкой (border border-foreground${swap}); ` +
          'если это просто ссылка — уберите поля (px-0) и подчеркните (underline)',
        [rect],
        [el],
        rect.width * rect.height,
      );
    }
  };
  checkButtonPlain();

  // ---- card-void ----------------------------------------------------------------------------------------------

  const areaOf = (el) => rectOf(el).width * rectOf(el).height;
  const hasUrlImage = (style) => style.backgroundImage.includes('url(');
  // Карточка с рамкой: сам ребёнок или его потомок (вглубь не больше maxWrap уровней), занимающий почти всю его площадь.
  const boxedCard = (el, depth = 0) => {
    const rule = RULES.cardVoid;
    if (hasBox(el)) return el;
    const wrap =
      depth < rule.maxWrap
        ? [...el.children].find((child) => isBlockChild(child) && areaOf(child) >= areaOf(el) * rule.boxShare)
        : undefined;
    return wrap === undefined ? null : boxedCard(wrap, depth + 1);
  };
  const hasBigImage = (card) => {
    const minWidth = rectOf(card).width * RULES.cardVoid.minImageShare;
    const wide = (el) => rectOf(el).width >= minWidth && isVisible(el);
    return (
      [...card.querySelectorAll('img, video')].some(wide) ||
      [...card.querySelectorAll('*')].some((el) => hasUrlImage(styleOf(el)) && wide(el))
    );
  };
  const LEAF_TAGS = new Set(['IMG', 'SVG', 'VIDEO', 'CANVAS', 'IFRAME', 'INPUT', 'SELECT', 'TEXTAREA']);
  // Видимые текстовые узлы карточки (с непустым текстом, не служебные теги), каждый — отрезком Range.
  const textRanges = (card) => {
    const ranges = [];
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const parent = node.parentElement;
      const shown =
        /\S/.test(node.textContent) && !SKIP_TEXT_TAGS.has(parent.tagName) && parent.checkVisibility(VISIBLE_OPTIONS);
      if (!shown) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      ranges.push(range);
    }
    return ranges;
  };
  // «Листья» карточки: то, что глаз видит как содержимое. Блок с рамкой листом не считается.
  const leafRects = (card) => {
    const rects = [];
    for (const el of card.querySelectorAll('*')) {
      const leaf = LEAF_TAGS.has(el.tagName.toUpperCase()) || styleOf(el).backgroundImage !== 'none';
      if (leaf && isVisible(el)) rects.push(rectOf(el));
    }
    for (const range of textRanges(card)) {
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) rects.push(rect);
    }
    return rects;
  };
  // Самая высокая часть [top, bottom], не покрытая ни одним из прямоугольников (по вертикали, на всю ширину).
  const widestGap = (rects, top, bottom) => {
    const spans = rects
      .map((rect) => [Math.max(rect.top, top), Math.min(rect.bottom, bottom)])
      .filter(([from, to]) => to > from)
      .sort((a, b) => a[0] - b[0]);
    let edge = top;
    let best = 0;
    for (const [from, to] of spans) {
      best = Math.max(best, from - edge);
      edge = Math.max(edge, to);
    }
    return Math.max(best, bottom - edge);
  };
  const PAGE_PARTS = '[data-section], section, main, header, footer';
  const cardVoidOf = (kid) => {
    const rule = RULES.cardVoid;
    const card = boxedCard(kid);
    const fits =
      card !== null &&
      rectOf(card).height >= rule.minVoid &&
      card.getElementsByTagName('*').length <= rule.maxSubtree &&
      !hasUrlImage(styleOf(card)) &&
      isShown(card) &&
      hasBigImage(card);
    if (!fits) return null;
    const gap = widestGap(leafRects(card), rectOf(card).top, rectOf(card).bottom);
    return gap >= rule.minVoid && gap >= rectOf(card).height * rule.minVoidShare ? { card, gap } : null;
  };
  const checkCardVoid = () => {
    const rule = RULES.cardVoid;
    for (const parent of all) {
      if (parent.children.length < rule.minCards) continue;
      const kids = [...parent.children].filter(isCardLike);
      if (kids.length < rule.minCards) continue;
      const tall = kids.filter((kid) => rectOf(kid).height >= rule.minVoid && !kid.matches(PAGE_PARTS));
      const worst = tall
        .map(cardVoidOf)
        .filter((item) => item !== null)
        .sort((a, b) => b.gap - a.gap)[0];
      if (worst === undefined) continue;
      const rect = rectOf(worst.card);
      report(
        'card-void',
        worst.card,
        `В карточке ${px(rect.width)}×${px(rect.height)} px пустое поле высотой ${px(worst.gap)} px (${px((worst.gap / rect.height) * 100)} % её высоты): карточку растянули по соседям, а фото осталось прежнего размера · ` +
          'пусть фото заполняет карточку (обёртке фото flex-1 min-h-0 вместо пропорций, блоку текста — без flex-1, shrink-0; img — size-full object-cover) и сделай крупную карточку шире соседей (например md:col-span-6 рядом с md:col-span-3), ' +
          'либо убери растяжение (row-span, h-full) — высота по содержимому',
        [rect],
        [worst.card],
        worst.gap,
      );
    }
  };
  checkCardVoid();

  // ---- image-cropped и image-fit-mixed ------------------------------------------------------------------------

  const isRaster = (image) =>
    image.complete &&
    image.naturalWidth > 0 &&
    image.naturalHeight > 0 &&
    !/\.svg(\?|#|$)/i.test(image.currentSrc) &&
    !image.currentSrc.startsWith('data:image/svg');
  const contentBox = (image) => {
    const style = styleOf(image);
    return {
      width: image.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      height: image.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    };
  };
  const shotMemo = new Map();
  // Первая картинка карточки с рамкой и долей кадра: min(r, 1/r), r — пропорции рамки к пропорциям файла. Слайд ленты,
  // что окно карусели (overflow hidden) срезало целиком, тоже считается — если виден родитель набора, лента на экране.
  const shotOf = (card) => {
    if (shotMemo.has(card)) return shotMemo.get(card);
    const image = firstImage(card);
    const usable = image !== null && isRaster(image) && (isShown(image) || isShown(card.parentElement));
    const frame = usable ? contentBox(image) : null;
    const natural = usable ? image.naturalWidth / image.naturalHeight : 0;
    const ratio = usable && frame.height > 0 ? frame.width / frame.height / natural : 0;
    const shot =
      usable && ratio > 0
        ? { image, card, frame, natural, fit: styleOf(image).objectFit, share: Math.min(ratio, 1 / ratio) }
        : null;
    shotMemo.set(card, shot);
    return shot;
  };
  // Набор однотипных карточек: дети одного родителя (не разделы страницы), ширина которых отличается от самой узкой в
  // группе не больше чем в imageSet.widthRatio раза; от двух штук. Все ряды сетки, столбик на телефоне и лента с
  // прокруткой — один набор, поэтому вердикт не зависит от того, сколько карточек уместилось в ряд на этом экране.
  const setsOf = (parent) => {
    const kids = [...parent.children]
      .filter((kid) => isCardLike(kid) && !kid.matches(PAGE_PARTS))
      .sort((a, b) => rectOf(a).width - rectOf(b).width);
    const groups = [];
    for (const kid of kids) {
      const last = groups[groups.length - 1];
      const fits = last !== undefined && rectOf(kid).width <= rectOf(last[0]).width * RULES.imageSet.widthRatio;
      if (fits) last.push(kid);
      else groups.push([kid]);
    }
    return groups.filter((members) => members.length >= 2);
  };
  const sets = [];
  for (const parent of all) {
    if (parent.children.length < 2 || !isVisible(parent)) continue;
    for (const members of setsOf(parent)) sets.push({ parent, members });
  }
  // Ленивые первые картинки карточек наборов догружаются до вердикта (imageSet.loadMs, imageSet.maxLoads). Размеры после
  // загрузки могут сдвинуться — кэш рамок сбрасывается, если что-то догружалось.
  const isPending = (image) => image !== null && image.loading === 'lazy' && !image.complete;
  const loadPending = async () => {
    const rule = RULES.imageSet;
    const pending = [...new Set(sets.flatMap((set) => set.members.map(firstImage)).filter(isPending))].slice(
      0,
      rule.maxLoads,
    );
    if (pending.length === 0) return;
    const arrived = pending.map(
      (image) =>
        new Promise((resolve) => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
        }),
    );
    for (const image of pending) image.loading = 'eager';
    await Promise.race([Promise.all(arrived), new Promise((resolve) => setTimeout(resolve, rule.loadMs))]);
    rectCache.clear();
  };
  await loadPending();
  // Рамки одного набора одного размера: ширина и высота в пределах imageSet.frameTolerance от медианных (карточка с
  // иным устройством — другая вещь, её фото в вердикт не идёт).
  const alike = (shots) => {
    const width = median(shots.map((shot) => shot.frame.width));
    const height = median(shots.map((shot) => shot.frame.height));
    const near = (value, middle) => Math.abs(value - middle) <= middle * RULES.imageSet.frameTolerance;
    return shots.filter((shot) => near(shot.frame.width, width) && near(shot.frame.height, height));
  };
  // Фото-фон, не фото карточки: почти весь текст карточки (строки по текстовым узлам) лежит поверх картинки. Значок на
  // фото не в счёт — основной текст товарной карточки под фото; у карточки без текста доля 0.
  const overMemo = new Map();
  const textOverPhoto = (shot) => {
    if (overMemo.has(shot)) return overMemo.get(shot);
    const image = rectOf(shot.image);
    const lines = textRanges(shot.card).flatMap((range) => [...range.getClientRects()]);
    const total = lines.reduce((sum, line) => sum + line.width * line.height, 0);
    const over = lines.reduce((sum, line) => sum + intersection(line, image), 0);
    const result = total > 0 && over / total >= RULES.imageSet.maxTextOver;
    overMemo.set(shot, result);
    return result;
  };
  // Рамка-полоса: вытянута сильнее maxElongation (в любую сторону) — object-cover режет любой снимок по определению.
  const isBand = (frame) =>
    Math.max(frame.width / frame.height, frame.height / frame.width) > RULES.imageSet.maxElongation;
  const setShots = (members, fits, rule) =>
    alike(
      members
        .map(shotOf)
        .filter(
          (shot) =>
            shot !== null &&
            fits.includes(shot.fit) &&
            Math.min(shot.frame.width, shot.frame.height) >= rule.minFrame &&
            shot.frame.width >= rectOf(shot.card).width * rule.minCardShare &&
            !isBand(shot.frame) &&
            !textOverPhoto(shot),
        ),
    );
  const ASPECTS = [
    [1, 1],
    [4, 3],
    [3, 2],
    [16, 9],
    [3, 4],
    [4, 5],
    [2, 3],
  ];
  const aspectClass = (value) => {
    const [width, height] = ASPECTS.reduce((best, pair) =>
      Math.abs(Math.log(pair[0] / pair[1] / value)) < Math.abs(Math.log(best[0] / best[1] / value)) ? pair : best,
    );
    return width === height ? 'aspect-square' : `aspect-[${width}/${height}]`;
  };
  const percent = (share) => `${px(share * 100)} %`;
  const frameName = (shots) =>
    `${px(median(shots.map((shot) => shot.frame.width)))}×${px(median(shots.map((shot) => shot.frame.height)))} px`;
  const worstPerParent = (items) => {
    const best = new Map();
    for (const item of items) {
      if (!(best.get(item.parent)?.score >= item.score)) best.set(item.parent, item);
    }
    return [...best.values()];
  };
  // Место находки (вырезка и обводка) — фото набора, что в окне ленты; нет таких — все.
  const placeOf = (shots) => {
    const seen = shots.filter((shot) => isShown(shot.image));
    return (seen.length > 0 ? seen : shots).map((shot) => shot.image);
  };
  // Пропорции рамки по медианным пропорциям файлов набора.
  const frameAspect = (shots) => aspectClass(median(shots.map((shot) => shot.natural)));

  const croppedSet = ({ parent, members }) => {
    const rule = RULES.imageCropped;
    const shots = setShots(members, ['cover'], rule);
    const share = shots.length >= rule.minImages ? median(shots.map((shot) => shot.share)) : 1;
    return share < rule.minShare ? { parent, members, shots, share, score: 1 - share } : null;
  };
  const checkImageCropped = () => {
    for (const { members, shots, share, score } of worstPerParent(
      sets.map(croppedSet).filter((item) => item !== null),
    )) {
      report(
        'image-cropped',
        members[0],
        `Фото в ${shots.length} карточках обрезаны рамкой ${frameName(shots)}: видно около ${percent(share)} кадра (object-cover) · дай рамке пропорции снимков: ${frameAspect(shots)} w-full, img — size-full object-cover`,
        placeOf(shots).map(rectOf),
        placeOf(shots),
        score,
      );
    }
  };
  checkImageCropped();

  // Поля видны глазу? Край самого снимка со сторон, где остаются поля, читается пикселями (копия картинки с
  // crossOrigin → холст 8×8 на сторону) и сравнивается с плашкой под ним: фон картинки поверх фонов предков, а при
  // mix-blend-mode: multiply (у картинки или её обёртки внутри карточки) цвет края — снимок × плашка. Пиксели не
  // прочитаны (нет CORS, ошибка, не успели, сверх лимита) — поля считаются видимыми.
  const edgeMemo = new Map();
  const edgePen = (() => {
    const canvas = document.createElement('canvas');
    canvas.width = RULES.imageFitMixed.edgeSamples;
    canvas.height = RULES.imageFitMixed.edgeSamples;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    return context;
  })();
  const edgesOf = (copy) => {
    const rule = RULES.imageFitMixed;
    const n = rule.edgeSamples;
    const width = copy.naturalWidth;
    const height = copy.naturalHeight;
    const thickX = Math.max(1, Math.round(width * rule.edgeStrip));
    const thickY = Math.max(1, Math.round(height * rule.edgeStrip));
    // сторона → [откуда на снимке (x, y, ширина, высота), во что на холсте (ширина, высота)]
    const cuts = {
      left: [0, 0, thickX, height, 1, n],
      right: [width - thickX, 0, thickX, height, 1, n],
      top: [0, 0, width, thickY, n, 1],
      bottom: [0, height - thickY, width, thickY, n, 1],
    };
    try {
      return Object.fromEntries(
        Object.entries(cuts).map(([side, [x, y, w, h, toW, toH]]) => {
          edgePen.clearRect(0, 0, n, n);
          edgePen.drawImage(copy, x, y, w, h, 0, 0, toW, toH);
          const data = edgePen.getImageData(0, 0, toW, toH).data;
          return [side, Array.from({ length: n }, (_, index) => [...data.slice(index * 4, index * 4 + 4)])];
        }),
      );
    } catch {
      return null; // холст «испорчен» чужой картинкой без CORS
    }
  };
  const readEdges = (url) =>
    new Promise((resolve) => {
      const copy = new Image();
      copy.crossOrigin = 'anonymous';
      copy.onload = () => {
        edgeMemo.set(url, edgesOf(copy));
        resolve();
      };
      copy.onerror = () => resolve();
      copy.src = url;
    });
  const blendsMultiply = (shot) => {
    for (let node = shot.image; node !== null && shot.card.contains(node); node = node.parentElement) {
      if (styleOf(node).mixBlendMode === 'multiply') return true;
    }
    return false;
  };
  const marginsVisible = (shot) => {
    const rule = RULES.imageFitMixed;
    const edges = edgeMemo.get(shot.image.currentSrc);
    if (!edges) return true;
    const plate = over(rgbaOf(styleOf(shot.image).backgroundColor), backdropOf(shot.image));
    const multiply = blendsMultiply(shot);
    const sides = shot.frame.width / shot.frame.height > shot.natural ? ['left', 'right'] : ['top', 'bottom'];
    const samples = sides.flatMap((side) => edges[side]);
    const seen = samples.filter(([red, green, blue, alpha]) => {
      const drawn = multiply
        ? [red, green, blue].map((value, index) => (value * plate[index]) / 255)
        : [red, green, blue];
      return colorGap(over([...drawn, alpha], plate), plate) > rule.marginDiff;
    });
    return seen.length >= samples.length * rule.marginShare;
  };

  const FITS = ['contain', 'scale-down'];
  // `shareOf` — какую долю рамки занимает снимок: по геометрии или с поправкой на то, что поля не видны (тогда рамка
  // для глаза заполнена целиком).
  const mixedSet = ({ parent, members }, shareOf) => {
    const rule = RULES.imageFitMixed;
    const shots = setShots(members, FITS, rule);
    const shares = shots.map(shareOf);
    const wide =
      shots.length >= rule.minImages && spread(shares) >= rule.minSpread && Math.min(...shares) < rule.maxMin;
    return wide ? { parent, members, shots, shares, score: spread(shares) } : null;
  };
  const checkImageFitMixed = async () => {
    const rule = RULES.imageFitMixed;
    // Пиксели нужны только наборам, где у кого-то поля глубже maxMin (иначе находки нет при любом цвете краёв) и только
    // снимкам с полями; худшие наборы — первыми, не больше maxReads адресов на страницу и readMs на всё чтение.
    const urls = sets
      .map((set) => setShots(set.members, FITS, rule))
      .filter((shots) => shots.length >= rule.minImages && Math.min(...shots.map((shot) => shot.share)) < rule.maxMin)
      .sort((a, b) => Math.min(...a.map((shot) => shot.share)) - Math.min(...b.map((shot) => shot.share)))
      .flatMap((shots) => shots.filter((shot) => shot.share < 1).map((shot) => shot.image.currentSrc));
    const wanted = [...new Set(urls)].slice(0, rule.maxReads);
    await Promise.race([
      Promise.all(wanted.map(readEdges)),
      new Promise((resolve) => setTimeout(resolve, rule.readMs)),
    ]);
    const seenShare = (shot) => (marginsVisible(shot) ? shot.share : 1);
    for (const { members, shots, shares, score } of worstPerParent(
      sets.map((set) => mixedSet(set, seenShare)).filter((item) => item !== null),
    )) {
      report(
        'image-fit-mixed',
        members[0],
        `Фото в ${shots.length} карточках вписаны в рамки ${frameName(shots)} по-разному: занимают от ${percent(Math.min(...shares))} до ${percent(Math.max(...shares))} рамки (object-contain) · ` +
          `заполни рамку одинаково: img — size-full object-cover, рамке — ${frameAspect(shots)} w-full (пропорции большинства снимков)`,
        placeOf(shots).map(rectOf),
        placeOf(shots),
        score,
      );
    }
  };
  await checkImageFitMixed();

  // ---- итог ---------------------------------------------------------------------------------------------------

  // Снимок одной секции (`options.section` — её data-section-id): берём только находки внутри неё, до отбора «до
  // MAX_PER_CODE на код» — иначе находки других секций вытеснили бы её собственные.
  const scoped = options.section ? collected.filter((item) => item.section === options.section) : collected;
  const pick = (code) => {
    const found = scoped.filter((item) => item.code === code).sort((a, b) => b.score - a.score);
    const seen = new Set();
    const first = found.filter((item) => !seen.has(item.section) && seen.add(item.section));
    return [...first, ...found.filter((item) => !first.includes(item))].slice(0, MAX_PER_CODE);
  };
  const codes = [...new Set(scoped.map((item) => item.code))];
  const chosen = codes.flatMap(pick);

  window.__lookMarks = chosen.map((item) => item.elements);
  window.__lookMark = (index) => {
    window.__lookUnmark();
    const style = document.createElement('style');
    style.id = '__look-mark-style';
    style.textContent = '[data-look-mark]{outline:3px solid #e11d48 !important;outline-offset:2px !important}';
    document.head.append(style);
    for (const el of window.__lookMarks[index] || []) el.setAttribute('data-look-mark', '');
  };
  window.__lookUnmark = () => {
    document.getElementById('__look-mark-style')?.remove();
    for (const el of document.querySelectorAll('[data-look-mark]')) el.removeAttribute('data-look-mark');
  };

  return chosen.map((item, index) => ({
    code: item.code,
    section: item.section,
    text: item.text,
    clip: item.clip,
    mark: index,
    fixed: item.fixed,
  }));
};
