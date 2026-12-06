/**
 * @jest-environment jsdom
 */
/**
 * rose: серверная корзина чекаута собирается ПОСЛЕ загрузки позиций.
 *
 * Баг 05.12 (dev и прод): страница чекаута rose ставила позиции через
 * `setLocalItemsReconciled` (ждёт `/data/products.json`), а синк серверной
 * корзины запускала таймером через 250 мс. Если каталог грузился дольше
 * (на dev 0,4–3 с), на сервер уходила пустая корзина: «Добавьте товар в
 * корзину чтобы рассчитать доставку», «Оплатить» неактивна.
 *
 * Путь из настоящего кода: встроенный скрипт `themes/rose/src/pages/checkout.astro`
 * и стор `themes/rose/public/scripts/cart-store.js`; каталог отвечает с
 * задержкой, которую тест отпускает сам.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SITES_ROOT = resolve(__dirname, "..", "..", "..");

const storeSource = readFileSync(resolve(SITES_ROOT, "themes/rose/public/scripts/cart-store.js"), "utf-8")
  .replace(/^import .*$/gm, "")
  .replace(/^export default .*$/gm, "")
  .replace(/^export /gm, "");

/** Встроенный скрипт страницы чекаута, который собирает корзину на загрузке. */
const checkoutScript = (() => {
  const page = readFileSync(resolve(SITES_ROOT, "themes/rose/src/pages/checkout.astro"), "utf-8");
  const bodies = Array.from(page.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi), (m) => m[1]);
  const body = bodies.find((b) => b.includes("setLocalItemsReconciled"));
  if (!body) throw new Error("rose checkout.astro: нет скрипта сборки корзины");
  return body;
})();

const flush = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cartApi = {
  createCart: jest.fn(async () => ({ success: true, data: { id: "cart-1" } })),
  addItem: jest.fn(async () => ({ success: true })),
  getCart: jest.fn(async () => ({ success: false })),
};

let releaseCatalog: () => void;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  jest.clearAllMocks();
  (window as unknown as Record<string, unknown>).__MERFY_CONFIG__ = { shopId: "shop-1", apiUrl: "https://gateway.test/api" };
  localStorage.setItem(
    "rose:cart:v1",
    JSON.stringify([{ id: "mug", productId: "mug", name: "Кружка", price: 990, quantity: 2, variant: {} }]),
  );
  // Каталог отвечает, только когда тест его отпустит; пустой — позиции не трогает.
  const catalogGate = new Promise<void>((r) => {
    releaseCatalog = r;
  });
  const fetchMock = jest.fn(async (url: string) => {
    if (String(url).includes("/data/products.json")) await catalogGate;
    return { ok: true, status: 200, json: async () => [] };
  });
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
  (window as unknown as { fetch: unknown }).fetch = fetchMock;
});

function openCheckout(): void {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- настоящий стор темы
  new Function("CartAPI", storeSource)(cartApi);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- настоящий скрипт страницы
  new Function(checkoutScript)();
  document.dispatchEvent(new Event("DOMContentLoaded"));
}

describe("rose: синк серверной корзины на чекауте", () => {
  it("каталог грузится дольше 250 мс — синк ждёт позиции и уходит с товаром", async () => {
    openCheckout();
    await wait(400); // прежний таймер (250 мс) уже сработал бы — с пустой корзиной
    expect(cartApi.createCart).not.toHaveBeenCalled();

    releaseCatalog();
    await flush();

    expect(cartApi.createCart).toHaveBeenCalledTimes(1);
    expect(cartApi.addItem).toHaveBeenCalledWith("cart-1", "mug", 2, null, expect.anything());
    expect(localStorage.getItem("merfy:cartId")).toBe("cart-1");
  });

  it("«Оплатить» во время загрузки каталога (syncToServer снаружи) тоже ждёт позиции — одна корзина", async () => {
    openCheckout();
    const store = (window as unknown as { cartStore: { syncToServer: () => Promise<string | null> } }).cartStore;
    const submitSync = store.syncToServer();

    releaseCatalog();
    await expect(submitSync).resolves.toBe("cart-1");
    await flush();

    expect(cartApi.createCart).toHaveBeenCalledTimes(1);
    expect(cartApi.addItem).toHaveBeenCalledTimes(1);
  });
});
