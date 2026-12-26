import { ACTIONS, ACTION_EVENTS, ACTION_NAMES, isActionName, requiredParams } from '@merfy/shell/actions';
import { EVENT_NAMES } from '@merfy/shell/events';
import { LIBRARY_NAMES, isLibraryName } from '@merfy/shell/libraries';
import { EXT_USE_PREFIX, LIB_USE_PREFIX, STORE_USE_PREFIX, TEMPLATE_FILE, type SectionManifest } from './format';
import { levenshteinOf } from './name-check';
import { NAMES } from './names';
import { problem, type SectionProblem } from './problems';
import type { ScriptFacts } from './script-facts';
import { dataUnknownProblems } from './section-data';
import type { ActionElement, MarkupAction, MarkupName, TemplateMarkup } from './template-markup';

// Сверка имён при сохранении (11д А; design.md блока 5, раздел 3.9) — по разметке шаблона, фактам скрипта и section.json.
// Строка таблицы NAME_RULES — один код ошибки: event-unknown — имя в ctx.listen('…') по каталогу событий SDK (блок 9,
// часть 9а, @merfy/shell/events) или событие другой секции; action-unknown — data-action по таблице действий SDK
// (@merfy/shell/actions: имя и есть ли у действия разметка) и по actions секции, событие перед двоеточием — по списку
// ACTION_EVENTS ядра. Новый код — новая строка таблицы и код в PROBLEM_CODES (problems.ts); входные данные — NameInput.
// Блок 9 (часть 9б) добавляет так theme-setting-unknown по facts.reads (путь ['theme', '<имя>']).
export interface NameInput {
  manifest: SectionManifest;
  markup: TemplateMarkup;
  // null — у секции нет скрипта.
  facts: ScriptFacts | null;
  // script.ts или script.js; null — скрипта нет.
  scriptEntry: string | null;
  // Свободный режим: произвольные значения Tailwind в toggleClass тоже допустимы.
  freeStyles?: boolean;
}

export type NameRule = (input: NameInput) => SectionProblem[];

// Событие другой секции: <автор>:<секция>:<событие> — так его отправляет ctx.emit (раздел 3.2).
const SECTION_EVENT = /^[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SDK_EVENT_PREFIX = 'merfy:';
const NEAR_DISTANCE = 2;
const MARKUP_ACTIONS: readonly string[] = ACTION_NAMES.filter(
  (name) => isActionName(name) && ACTIONS[name].markup !== null,
);

const quoted = (names: readonly string[]): string => names.map((name) => `«${name}»`).join(', ');

// Похожее имя при расстоянии правки до 2 (как в блоке 1 и в 11д); нет — пусто.
function nearText(name: string, known: readonly string[]): string {
  const ranked = known
    .map((candidate) => ({ candidate, distance: levenshteinOf(name, candidate) }))
    .filter((item) => item.distance <= NEAR_DISTANCE)
    .sort((left, right) => left.distance - right.distance);
  const best = ranked[0]?.candidate;
  return best === undefined ? '' : `. Похожее: «${best}»`;
}

const isKnownEvent = (name: string): boolean =>
  EVENT_NAMES.includes(name) || (SECTION_EVENT.test(name) && !name.startsWith(SDK_EVENT_PREFIX));

function eventText(name: string): string {
  const near = nearText(name, EVENT_NAMES);
  if (name.startsWith(SDK_EVENT_PREFIX)) return `события «${name}» нет в каталоге событий SDK${near}`;
  return `«${name}»: событие — merfy:<объект>:<действие> из каталога SDK или <автор>:<секция>:<событие>${near}`;
}

const eventUnknown: NameRule = ({ facts }) =>
  (facts?.listens ?? [])
    .filter((item) => !isKnownEvent(item.name))
    .map((item) => problem('event-unknown', item.file, eventText(item.name), item));

// Действие SDK: имя из таблицы и у действия есть разметка (newsletter.subscribe — только из скрипта).
function sdkActionText(name: string): string | null {
  if (!isActionName(name)) return `действия SDK «${name}» нет${nearText(name, MARKUP_ACTIONS)}`;
  const spec = ACTIONS[name];
  if (spec.markup !== null) return null;
  return `действие ${name} — только из скрипта секции: ctx.${spec.module}.${name.split('.').at(-1) ?? ''}(…)`;
}

function ownActionText(name: string, input: NameInput): string | null {
  const actions = input.facts?.actions;
  const entry = input.scriptEntry ?? 'script.ts';
  if (input.facts === null) return `у секции нет скрипта: действие «${name}» пишется в actions ${entry}`;
  if (actions === null || actions === undefined || actions.includes(name)) return null;
  const known = actions.length === 0 ? 'в actions пусто' : `Есть: ${quoted(actions)}`;
  return `действия «${name}» нет в actions ${entry}. ${known}${nearText(name, actions)}`;
}

// Метод расширения в разметке (блок 9 «Секций и SDK», часть 9в; Р9в-22): ext.<id>.<метод>, id — из "ext:<id>" в uses
// секции. Есть ли метод у расширения, при сохранении не известно: методы приходят из манифеста расширения при сборке.
const EXT_ACTION_PREFIX = 'ext.';
const EXT_ACTION = /^ext\.([a-z][a-z0-9-]{2,31})\.[a-z][a-zA-Z0-9]{0,31}$/;

function extActionText(name: string, input: NameInput): string | null {
  const id = EXT_ACTION.exec(name)?.[1];
  if (id === undefined)
    return `data-action «${name}»: метод расширения — ext.<id>.<метод>, id — из "ext:<id>" в uses, метод — из storefront.methods манифеста`;
  const use = `${EXT_USE_PREFIX}${id}`;
  if ((input.manifest.uses ?? []).some((item) => item === use)) return null;
  return `действие ${name}: расширения ${id} нет в uses — добавьте "${use}" в section.json`;
}

// «[событие:]имя»: форма, событие из списка, потом имя — SDK (с точкой) или своё.
function actionText(token: MarkupName, input: NameInput): string | null {
  const parts = token.name.split(':');
  const name = parts.at(-1) ?? '';
  const event = parts.length === 2 ? (parts[0] ?? '') : null;
  if (parts.length > 2 || name === '' || event === '')
    return `data-action «${token.name}»: действие — [событие:]имя, например click:pick`;
  if (event !== null && !ACTION_EVENTS.includes(event))
    return `событие «${event}» в data-action не из списка: ${ACTION_EVENTS.join(', ')}${nearText(event, ACTION_EVENTS)}`;
  if (name.startsWith(EXT_ACTION_PREFIX)) return extActionText(name, input);
  return name.includes('.') ? sdkActionText(name) : ownActionText(name, input);
}

const actionUnknown: NameRule = (input) =>
  input.markup.actions.flatMap((token) => {
    const text = actionText(token, input);
    return text === null ? [] : [problem('action-unknown', TEMPLATE_FILE, text, token)];
  });

// Класс из toggleClass('…') — имя утилиты: буквы, цифры и - _ : / . (bg-primary, hover:underline, w-1/2). Скобки
// произвольного значения, кавычки и пробелы — class-arbitrary, как в шаблоне (блок 4): CSS по такому имени сборка не
// собирает. Тот же вид — у classes в script_meta (script-meta.ts) и во входах сборки.
export const SCRIPT_CLASS = /^[A-Za-z0-9_:/.-]{1,100}$/;

const scriptClasses: NameRule = ({ facts, scriptEntry, freeStyles }) =>
  freeStyles === true
    ? []
    : (facts?.classes ?? [])
        .filter((name) => !SCRIPT_CLASS.test(name))
        .map((name) =>
          problem(
            'class-arbitrary',
            scriptEntry ?? 'script.ts',
            `класс «${name}» в toggleClass: только имя утилиты из словаря — буквы, цифры и - _ : / .`,
          ),
        );

// ctx.theme['<имя>'] (блок 9 «Секций и SDK», часть 9б; design.md блока 9, п. 16): имя — из сквозных настроек темы
// (NAMES.shared: поля панели с "shared": true). ctx.theme целиком и имя из выражения не сверяются.
const SHARED_NAMES: readonly string[] = NAMES.shared.map((item) => item.id);

const themeNameOf = (path: readonly string[]): string | null => (path[0] === 'theme' ? (path[1] ?? null) : null);

const themeSettingUnknown: NameRule = ({ facts }) =>
  (facts?.reads ?? []).flatMap((item) => {
    const name = themeNameOf(item.path);
    if (name === null || SHARED_NAMES.includes(name)) return [];
    const text = `настройки темы «${name}» нет в ctx.theme. Есть: ${quoted(SHARED_NAMES)}${nearText(name, SHARED_NAMES)}`;
    return [problem('theme-setting-unknown', item.file, text, item)];
  });

// themeSettings section.json (блок 10 «Секций и SDK», часть 10б, Р10б-11): имена — из сквозных настроек темы.
const sectionThemeSettingUnknown: NameRule = ({ manifest }) =>
  (manifest.themeSettings ?? []).flatMap((name) => {
    if (SHARED_NAMES.includes(name)) return [];
    const text = `themeSettings: настройки темы «${name}» нет. Есть: ${quoted(SHARED_NAMES)}${nearText(name, SHARED_NAMES)}`;
    return [problem('theme-setting-unknown', 'section.json', text)];
  });

// ctx.data.<имя> без объявления в data section.json (блок 8 «Секций и SDK», часть 8г; Р8г-6).
const dataUnknown: NameRule = ({ manifest, facts }) => dataUnknownProblems(manifest, facts?.reads ?? []);

// ctx.stores['<префикс>:<имя>'] без "store:<префикс>:<имя>" в uses (свои сторы): ядро даёт в ctx.stores только сторы из
// uses. ctx.stores целиком и имя из выражения не сверяются.
const storeUnknown: NameRule = ({ manifest, facts }) =>
  (facts?.reads ?? []).flatMap((item) => {
    const name = item.path[0] === 'stores' ? item.path[1] : undefined;
    if (name === undefined || (manifest.uses ?? []).some((use) => use === `${STORE_USE_PREFIX}${name}`)) return [];
    const text = `стора «${name}» нет в ctx.stores — добавьте "${STORE_USE_PREFIX}${name}" в uses section.json`;
    return [problem('store-unknown', item.file, text, item)];
  });

// Библиотеки SDK (13.11, часть 2в спеки анимаций): "lib:<имя>" в uses — только из каталога (@merfy/shell/libraries);
// ctx.lib.<имя> — только с "lib:<имя>" в uses: ядро даёт в ctx.lib только библиотеки из uses. ctx.lib целиком и имя из
// выражения не сверяются.
const LIB_LIST = LIBRARY_NAMES.map((name) => `${LIB_USE_PREFIX}${name}`).join(', ');
const libUnknown: NameRule = ({ manifest, facts }) => {
  const uses = manifest.uses ?? [];
  const catalog = uses
    .filter((use) => use.startsWith(LIB_USE_PREFIX) && !isLibraryName(use.slice(LIB_USE_PREFIX.length)))
    .map((use) =>
      problem(
        'lib-unknown',
        'section.json',
        `uses: библиотеки «${use.slice(LIB_USE_PREFIX.length)}» нет в каталоге SDK. Есть: ${LIB_LIST}`,
      ),
    );
  // Одно имя — один отказ: ctx.lib.motion.tween даёт чтения и ctx.lib.motion, и ctx.lib.motion.tween.
  const seen = new Set<string>();
  const reads = (facts?.reads ?? []).flatMap((item) => {
    const name = item.path[0] === 'lib' ? item.path[1] : undefined;
    if (name === undefined || uses.includes(`${LIB_USE_PREFIX}${name}`) || seen.has(name)) return [];
    seen.add(name);
    const known = isLibraryName(name);
    const text = known
      ? `ctx.lib.${name} без "${LIB_USE_PREFIX}${name}" в uses section.json — библиотеки на странице не будет`
      : `библиотеки «${name}» нет в каталоге SDK. Есть: ${LIB_LIST}`;
    return [problem('lib-unknown', item.file, text, item)];
  });
  return [...catalog, ...reads];
};

// El.list на ref без дочернего <template> (storefront-shell, core/el.ts): ядро копирует содержимое <template> на каждую
// строку, без него — сбой «у <div> нет дочернего <template>» в браузере (picks 0.2.3, 03.11). Судим, только когда
// элементы с таким data-ref в шаблоне есть строкой и ни у одного нет <template>: имя из выражения и ref, которого в
// шаблоне нет, не сверяются.
const listTemplateMissing: NameRule = ({ markup, facts }) =>
  (facts?.lists ?? []).flatMap((item) => {
    const marks = (markup.refs ?? []).filter((mark) => mark.name === item.name);
    const first = marks[0];
    if (first === undefined || marks.some((mark) => mark.template)) return [];
    const text =
      `list на ref «${item.name}»: у элемента data-ref="${item.name}" (${TEMPLATE_FILE}:${first.line}) нет дочернего <template> — ` +
      `на витрине сбой «у <div> нет дочернего <template>», список пуст; первый ребёнок образцом не служит. ` +
      `Строку списка положи в <template> внутри этого элемента: <div data-ref="${item.name}"><template><p>…</p></template></div>`;
    return [problem('list-template-missing', item.file, text, item)];
  });

// Кнопка действия SDK без обязательного параметра (28.11): ядро витрины такой вызов отклоняет («cart.add: productId —
// непустая строка»), кнопка молчит. Обязательные — ActionSpec.required каталога действий (requiredParams), параметр —
// атрибут data-<имя> того же элемента в любом виде. Не сверяются (ложный отказ хуже пропуска): элемент внутри <template>
// и элемент с data-ref у секции со скриптом — атрибуты ставит скрипт; элемент с {...attrs}; действие из выражения.
const PARAM_HINTS: Readonly<Record<string, string>> = {
  'product-id':
    'витрина не узнает, какой товар. Добавь `data-product-id={<запись>.id}`: у товара — `settings.product.id`, у карточки коллекции или списка — `card.id`',
  'variant-id':
    'витрина не узнает, какой вариант. Добавь `data-variant-id={card.variantId}` или `product.variants[0].id`',
  group: 'витрина не узнает группу вариантов. Добавь `data-group={option.id}`',
  value: 'витрина не узнает значение группы. Добавь `data-value={value.id}`',
  'line-id':
    'витрина не узнает строку корзины. Кнопки строк корзины ставь в <template> списка — `data-line-id` пишет скрипт из ctx.cart',
  quantity: 'витрина не узнает количество. Добавь `data-quantity` числом: `data-quantity="1"`',
};
const JOINTS_LINK = 'обязательные данные кнопок — joints.md#кнопки';

const paramHint = (param: string): string =>
  PARAM_HINTS[param] ?? `без него действие не сработает. Добавь \`data-${param}={…}\``;

const isChecked = (element: ActionElement, facts: ScriptFacts | null): boolean =>
  !element.spread && !element.inTemplate && !(element.ref && facts !== null);

// Недостающие обязательные параметры действия; действие не SDK или элемент не сверяется — пусто.
function missingParams(token: MarkupAction, facts: ScriptFacts | null): string[] {
  const name = token.name.split(':').at(-1) ?? '';
  if (token.element === undefined || !isActionName(name) || !isChecked(token.element, facts)) return [];
  const present = token.element.params;
  return requiredParams(name).filter((param) => !present.includes(param));
}

const actionParamMissing: NameRule = ({ markup, facts }) =>
  markup.actions.flatMap((token) =>
    missingParams(token, facts).map((param) => {
      const action = token.name.split(':').at(-1) ?? '';
      const text = `кнопка \`${action}\` без \`data-${param}\`: ${paramHint(param)}; ${JOINTS_LINK}`;
      return problem('action-param-missing', TEMPLATE_FILE, text, token);
    }),
  );

export const NAME_RULES: readonly NameRule[] = [
  eventUnknown,
  actionUnknown,
  actionParamMissing,
  themeSettingUnknown,
  sectionThemeSettingUnknown,
  scriptClasses,
  dataUnknown,
  storeUnknown,
  libUnknown,
  listTemplateMissing,
];

export const nameProblems = (input: NameInput): SectionProblem[] => NAME_RULES.flatMap((rule) => rule(input));
