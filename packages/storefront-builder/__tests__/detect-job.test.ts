// Детектор анти-паттернов Impeccable отдельным заданием: превью, отрисовка, находки с устройствами,
// отдельная очередь и ответ в формате Nest.
import { describe, expect, it, vi } from 'vitest';
import {
  DETECT_PATTERN,
  DETECTS_QUEUE,
  detectNestReply,
  runDetectJob,
  startDetects,
  type DetectDeps,
  type DetectReply,
} from '../src/detect/detect-job';
import { fakeRenderer, type FakeRendererOptions } from './look-fixture';

const SITE = 'site-1';
const HTML = '<!doctype html><html><body><h1>Заголовок</h1></body></html>';
const NOW = 1_800_000_000_000;

const job = (overrides: Record<string, unknown> = {}) => ({
  pattern: DETECT_PATTERN,
  data: {
    v: 1,
    siteId: SITE,
    page: 'home',
    devices: 'both',
    deadline: NOW + 30_000,
    ...overrides,
  },
});

const setup = (options: FakeRendererOptions = {}) => {
  const fake = fakeRenderer(options);
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(HTML, { headers: { 'content-type': 'text/html' } }),
  );
  const log = vi.fn();
  const deps: DetectDeps = {
    renderer: fake.renderer,
    fetch,
    sitesUrl: 'http://sites-service-dev:3114',
    log,
    now: () => NOW,
  };
  return { deps, fake, fetch, log };
};

const snapshotOf = (reply: DetectReply) => {
  if (!reply.ok) throw new Error(`ждали находки, пришло ${reply.error.code}`);
  return reply.snapshot;
};

describe('детектор Impeccable · успех', () => {
  it('both — телефон первым: превью из sites, находки с устройствами и повторами', async () => {
    const finding = { rule: 'gradient-text', name: 'Gradient text', detail: 'h1' };
    const { deps, fake, fetch } = setup({
      mobile: { findings: [finding, finding] },
      desktop: { findings: [{ rule: 'side-tab', name: 'Side tab', detail: 'div' }] },
    });

    const snapshot = snapshotOf(await runDetectJob(deps, job()));

    expect(fetch.mock.calls[0]?.[0]).toBe(
      `http://sites-service-dev:3114/api/sites/${SITE}/preview?page=home`,
    );
    expect(fake.opened[0]?.devices).toEqual(['mobile', 'desktop']);
    expect(fake.opened[0]?.html).toBe(HTML);
    expect(fake.opened[0]?.timeoutMs).toBe(30_000);
    expect(snapshot.devices.map((entry) => entry.device)).toEqual(['mobile', 'desktop']);
    expect(snapshot.total).toBe(3);
    expect(snapshot.findings[0]).toMatchObject({
      rule: 'gradient-text',
      device: 'mobile',
      count: 2,
    });
    expect(snapshot.findings[1]).toMatchObject({ rule: 'side-tab', device: 'desktop', count: 1 });
    expect(fake.state.closed).toBe(1);
  });

  it('section передаётся в детектор: находки только этой секции', async () => {
    const { deps, fake } = setup({
      mobile: {
        sectionFindings: { 'hero-1': [{ rule: 'gradient-text', name: 'Gradient text', detail: 'h1' }] },
      },
    });
    const snapshot = snapshotOf(
      await runDetectJob(deps, job({ devices: 'mobile', section: 'hero-1' })),
    );
    expect(snapshot.section).toBe('hero-1');
    expect(fake.sectionCalls.detect).toEqual([{ device: 'mobile', section: 'hero-1' }]);
    expect(snapshot.findings.map((entry) => entry.rule)).toEqual(['gradient-text']);
  });

  it('без находок — пустой список и total 0', async () => {
    const { deps } = setup();
    const snapshot = snapshotOf(await runDetectJob(deps, job({ devices: 'desktop' })));
    expect(snapshot.findings).toEqual([]);
    expect(snapshot.total).toBe(0);
  });
});

describe('детектор Impeccable · отказы', () => {
  it('не по форме и просроченное задание отбиваются до сети', async () => {
    const { deps, fetch } = setup();
    expect(await runDetectJob(deps, { pattern: DETECT_PATTERN, data: { v: 1 } })).toMatchObject({
      ok: false,
      error: { code: 'invalid' },
    });
    expect(await runDetectJob(deps, job({ deadline: NOW + 1_000 }))).toMatchObject({
      ok: false,
      error: { code: 'expired' },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('превью не пришло — preview-failed', async () => {
    const { deps } = setup();
    const fetch = vi.fn(async () => new Response('нет', { status: 404 }));
    expect(await runDetectJob({ ...deps, fetch }, job())).toMatchObject({
      ok: false,
      error: { code: 'preview-failed', status: 404 },
    });
  });

  it('детектор упал — render-failed, страница закрыта', async () => {
    const { deps, fake } = setup({
      mobile: { detectError: new Error('детектор не подключился\nстек') },
    });
    expect(await runDetectJob(deps, job({ devices: 'mobile' }))).toMatchObject({
      ok: false,
      error: { code: 'render-failed', message: 'детектор не подключился' },
    });
    expect(fake.state.closed).toBe(1);
  });

  it('зависший детектор — timeout, страница закрыта', async () => {
    const { deps, fake } = setup({ mobile: { detectHangs: true } });
    expect(await runDetectJob(deps, job({ devices: 'mobile', deadline: NOW + 6_000 }))).toMatchObject({
      ok: false,
      error: { code: 'timeout' },
    });
    expect(fake.state.closed).toBe(1);
  });
});

describe('детектор Impeccable · очередь', () => {
  it('слушает storefront_impeccable_detects по два задания и отвечает в формате Nest', async () => {
    const { deps } = setup({ mobile: { findings: [] }, desktop: { findings: [] } });
    const consume = vi.fn(async (_queue: string, _prefetch: number, handler: (delivery: unknown) => Promise<void>) => {
      await handler({ body: job(), replyTo: 'reply-q', correlationId: 'c-1' });
    });
    const reply = vi.fn(async () => undefined);
    await startDetects({ consume, reply } as never, deps);
    expect(consume.mock.calls[0]?.slice(0, 2)).toEqual([DETECTS_QUEUE, 2]);
    expect(reply).toHaveBeenCalledTimes(1);
    const [queue, correlationId, body] = reply.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    expect([queue, correlationId]).toEqual(['reply-q', 'c-1']);
    expect(body).toMatchObject({ err: null, isDisposed: true, response: { ok: true } });
    expect(detectNestReply({ ok: false, error: { code: 'invalid', message: 'x' } }, 'id')).toMatchObject({
      err: null,
      isDisposed: true,
    });
  });
});
