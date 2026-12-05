/**
 * @jest-environment jsdom
 *
 * Выбор способа доставки переживает пересчёт тарифов.
 *
 * Баг 05.12 (dev, flux/vanilla/satin/rose): покупатель кликал «Пункт выдачи
 * СДЭК», следом прилетал пересчёт (address-changed от blur поля адреса или
 * cart:updated) — и render() молча выбирал первую опцию (бесплатный
 * самовывоз). Карточка СДЭК оставалась подсвеченной, пикер ПВЗ прятался, заказ
 * уходил с self_pickup и 0 ₽ доставки.
 *
 * Должно быть: после пересчёта остаётся тот же способ (если он есть в новом
 * списке, с новой ценой), подсветка — по фактическому выбору, без точки ПВЗ
 * «Оплатить» недоступна. Первая опция — только если выбора не было или он
 * исчез. CheckoutDeliveryMethod и CheckoutSubmit работают в одном DOM, как в
 * checkout-delivery-submit-flow.coverage.dom.test.ts.
 */
import { join } from 'path';
import { astroInlineRunners } from './helpers/astro-inline-script';

const DELIVERY_METHOD_ASTRO = join(__dirname, '..', 'blocks', 'CheckoutDeliveryMethod', 'CheckoutDeliveryMethod.astro');
const SUBMIT_ASTRO = join(__dirname, '..', 'blocks', 'CheckoutSubmit', 'CheckoutSubmit.astro');

function mountDom(): void {
  document.body.innerHTML = `
    <section data-checkout-delivery-method data-puck-component-id="cdm-1"
             data-cdek-enabled="true"
             data-cdek-door-label="Курьер СДЭК до двери"
             data-cdek-pvz-label="Пункт выдачи СДЭК"
             data-cdek-postamat-label="Постамат СДЭК"
             data-pickup-enabled="true"
             data-pickup-label="Самовывоз"
             data-free-shipping-threshold="">
      <div data-checkout-delivery-empty></div>
      <div data-checkout-delivery-loading hidden></div>
      <div data-checkout-delivery-error hidden></div>
      <div data-checkout-delivery-list hidden></div>
      <div data-cdek-pvz-picker hidden></div>
    </section>
    <section data-block="checkout-submit" data-puck-component-id="cs-1">
      <div data-checkout-submit-error role="alert" hidden></div>
      <button data-checkout-submit disabled>Оформить — —</button>
    </section>
    <div data-checkout-delivery data-puck-component-id="cdf-1" data-selected-city-fias-id="fias-msk"></div>
    <div data-checkout-field="email"><input value="a@b.ru" /></div>
    <div data-checkout-field="phone"><input value="+79990000000" /></div>
    <div data-checkout-field="firstName"><input value="Иван" /></div>
    <div data-checkout-field="lastName"><input value="Петров" /></div>
    <div data-checkout-field="fullName"><input value="" /></div>
    <div data-checkout-field="city"><input value="Москва" /></div>
    <div data-checkout-field="postalCode"><input value="125009" /></div>
    <div data-checkout-field="street"><input value="Тверская" /></div>
    <div data-checkout-field="building"><input value="1" /></div>
    <div data-checkout-field="apartment"><input value="" /></div>
    <div data-checkout-field="country"><input value="Россия" /></div>`;
}

let docListeners: Array<[string, EventListenerOrEventListenerObject]> = [];

function runBothBlocks(): void {
  (window as any).__merfyRoot = (id: string) => document.querySelector(`[data-puck-component-id="${id}"]`);
  const originalAdd = document.addEventListener.bind(document);
  (document as any).addEventListener = (type: string, listener: any, opts?: any) => {
    docListeners.push([type, listener]);
    return originalAdd(type, listener, opts);
  };
  try {
    astroInlineRunners(DELIVERY_METHOD_ASTRO)[0].run({ blockId: 'cdm-1' });
    astroInlineRunners(SUBMIT_ASTRO)[0].run({
      buttonText: 'Оформить — {total}',
      loadingText: 'Оформляем…',
      successRedirectUrl: '/checkout/result',
      blockId: 'cs-1',
    });
  } finally {
    document.addEventListener = originalAdd;
  }
  jest.clearAllTimers(); // safety-net первичного расчёта (~1500 мс)
  jest.useRealTimers();
}

const cdek = (mode: 'door' | 'pickup', price: number, tariffCode: string) => ({
  id: `o${tariffCode}`,
  name: 'тариф',
  type: 'PARTNER',
  price,
  minDays: 2,
  maxDays: 4,
  description: '',
  carrier: 'cdek',
  mode,
  tariffCode,
  requiresPickupPoint: mode === 'pickup',
  shipmentRequired: true,
  pickupPointKind: mode === 'pickup' ? 'PVZ' : null,
  label: mode === 'pickup' ? 'Пункт выдачи СДЭК' : 'Курьер СДЭК до двери',
});

let calcOptions: any[];
let lastDelivery: any;
const onDelivery = (e: any) => {
  lastDelivery = e.detail;
};

beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  localStorage.setItem('merfy:cartId', 'cart1');
  (window as any).__MERFY_CONFIG__ = { shopId: 'shop1', apiUrl: 'https://gateway.test/api' };
  (window as any).cartStore = {
    getItems: () => [{ id: 'i1', productId: 'p1', quantity: 1, unitPriceCents: 100000 }],
    getTotal: () => 100000,
    syncToServer: jest.fn(async () => 'cart1'),
  };
  calcOptions = [cdek('pickup', 150, '136'), cdek('door', 300, '137')];
  lastDelivery = undefined;
  document.addEventListener('checkout:delivery-changed', onDelivery);
  (window as any).fetch = jest.fn((url: string) => {
    if (/\/delivery\/pickup-points/.test(url))
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: [{ code: 'MSK-1', address: 'Тверская, 3', type: 'PVZ' }] }),
      });
    if (/\/delivery\/calculate/.test(url))
      return Promise.resolve({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            deliveryOptions: calcOptions,
            pickupPoints: [{ id: 'pp1', address: 'ул. Магазинная, 1' }],
          },
        }),
      });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
});

afterEach(() => {
  document.removeEventListener('checkout:delivery-changed', onDelivery);
  docListeners.forEach(([type, listener]) => document.removeEventListener(type, listener));
  docListeners = [];
  jest.useRealTimers();
  delete (window as any).fetch;
  delete (window as any).__merfyRoot;
  delete (window as any).__MERFY_CONFIG__;
  delete (window as any).cartStore;
  document.body.innerHTML = '';
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const card = (type: string) => document.querySelector(`[data-delivery-type="${type}"]`) as HTMLElement;
const selectedTypes = () =>
  Array.from(document.querySelectorAll('[data-delivery-option][data-selected="true"]')).map((c) =>
    c.getAttribute('data-delivery-type'),
  );
const picker = () => document.querySelector('[data-cdek-pvz-picker]') as HTMLElement;
const submitButton = () => document.querySelector('[data-checkout-submit]') as HTMLButtonElement;
const enterAddress = (postalCode: string) =>
  document.dispatchEvent(
    new CustomEvent('checkout:address-changed', { detail: { cityFiasId: 'fias-msk', postalCode } }),
  );
// Пересчёт после правки корзины: cart:updated дебаунсится 400 мс.
async function cartRecalc() {
  document.dispatchEvent(new CustomEvent('cart:updated'));
  await wait(480);
}

describe('CheckoutDeliveryMethod — выбор покупателя после пересчёта', () => {
  it('ПВЗ СДЭК держится после пересчёта: подсветка, пикер, цена; без точки оплатить нельзя', async () => {
    mountDom();
    runBothBlocks();
    enterAddress('125009');
    await wait(30);

    // Первый расчёт — выбора не было → первая (бесплатный самовывоз).
    expect(lastDelivery.type).toBe('self_pickup');
    expect(selectedTypes()).toEqual(['self_pickup']);

    card('cdek_pickup').click();
    expect(lastDelivery.type).toBe('cdek_pickup');

    // Пересчёт с ТЕМ ЖЕ списком (сигнатура та же, список не пересобирается).
    await cartRecalc();
    expect(lastDelivery.type).toBe('cdek_pickup');
    expect(lastDelivery.costCents).toBe(15000);
    expect(selectedTypes()).toEqual(['cdek_pickup']);
    expect(picker().hidden).toBe(false);
    // (в) пункт не выбран — «Оформить» недоступна.
    expect(submitButton().disabled).toBe(true);

    // Пересчёт по новому адресу с другой ценой того же способа.
    calcOptions = [cdek('pickup', 180, '136'), cdek('door', 320, '137')];
    enterAddress('101000');
    await wait(480);
    expect(lastDelivery.type).toBe('cdek_pickup');
    expect(lastDelivery.costCents).toBe(18000);
    expect(selectedTypes()).toEqual(['cdek_pickup']);
    expect(picker().hidden).toBe(false);
  });

  it('выбранная точка ПВЗ не теряется при пересчёте в том же городе', async () => {
    mountDom();
    runBothBlocks();
    enterAddress('125009');
    await wait(30);
    card('cdek_pickup').click();
    await wait(30);
    (picker().querySelector('[data-pvz-row]') as HTMLElement).click();
    expect(lastDelivery.pickupPointCode).toBe('MSK-1');
    expect(submitButton().disabled).toBe(false);

    await cartRecalc();
    expect(lastDelivery.type).toBe('cdek_pickup');
    expect(lastDelivery.pickupPointCode).toBe('MSK-1');
    expect(submitButton().disabled).toBe(false);
  });

  it('курьер держится после пересчёта (300 ₽ доставки в событии)', async () => {
    mountDom();
    runBothBlocks();
    enterAddress('125009');
    await wait(30);
    card('cdek_door').click();
    await cartRecalc();
    expect(lastDelivery.type).toBe('cdek_door');
    expect(lastDelivery.costCents).toBe(30000);
    expect(selectedTypes()).toEqual(['cdek_door']);
    expect(picker().hidden).toBe(true);
  });

  it('выбранного способа нет в новом списке → первая опция, подсветка на ней', async () => {
    mountDom();
    runBothBlocks();
    enterAddress('125009');
    await wait(30);
    card('cdek_pickup').click();

    calcOptions = [cdek('door', 300, '137')];
    await cartRecalc();
    expect(lastDelivery.type).toBe('self_pickup');
    expect(selectedTypes()).toEqual(['self_pickup']);
    expect(picker().hidden).toBe(true);
  });
});
