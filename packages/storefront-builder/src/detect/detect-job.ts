// Детектор анти-паттернов Impeccable как отдельное задание проверяющего процесса (не часть снимка `look`).
// Зовёт шлюз (`POST /api/sites/:id/impeccable-detect`): сообщение `{ pattern: 'storefront.impeccable-detect', data, id }`
// в очередь `storefront_impeccable_detects`, ответ — `{ err, response, isDisposed, id }` на адрес ответа.
// HTML берётся тем же путём, что у превью конструктора: `GET sites /api/sites/:id/preview?page=`.
import { z } from 'zod';
import type { Broker } from '../broker';
import { errorText } from '../errors';
import type { Log } from '../log';
import { MAX_CONCURRENT_RENDERS } from '../look/look-browser';
import { LookError, type DetectorFinding, type LookDevice, type PageRenderer } from '../look/look-types';

import { DETECTS_QUEUE, DETECT_PATTERN } from './detect-queue';
export { DETECTS_QUEUE, DETECT_PATTERN };

export const DETECT_PREVIEW_TIMEOUT_MS = 10_000;
export const DETECT_MIN_BUDGET_MS = 5_000;
const DETECT_DEADLINE_MARGIN_MS = 1_500;

const detectJobSchema = z.strictObject({
  v: z.literal(1),
  siteId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  page: z.string().min(1).max(200),
  devices: z.enum(['mobile', 'desktop', 'both']),
  section: z
    .string()
    .regex(/^[A-Za-z0-9_.:-]{1,100}$/)
    .optional(),
  deadline: z.int().positive(),
});
const envelopeSchema = z.object({ pattern: z.literal(DETECT_PATTERN), data: z.unknown() });

export type DetectJob = z.infer<typeof detectJobSchema>;

export type DetectErrorCode =
  | 'invalid'
  | 'expired'
  | 'preview-failed'
  | 'render-failed'
  | 'timeout'
  | 'no-browser';

export interface DetectDeviceFindings {
  device: LookDevice;
  findings: DetectorFinding[];
}

export interface DetectFinding extends DetectorFinding {
  device: LookDevice;
  count: number;
}

export interface DetectSnapshot {
  v: 1;
  siteId: string;
  page: string;
  section: string | null;
  devices: DetectDeviceFindings[];
  // Уникальные находки с числом повторов (по устройствам), самые частые первыми.
  findings: DetectFinding[];
  total: number;
}

export type DetectReply =
  | { ok: true; snapshot: DetectSnapshot }
  | { ok: false; error: { code: DetectErrorCode; message: string; status?: number } };

export interface DetectDeps {
  renderer: PageRenderer;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sitesUrl: string;
  log: Log;
  now: () => number;
}

type DetectFailure = Extract<DetectReply, { ok: false }>;

const failure = (code: DetectErrorCode, message: string, status?: number): DetectFailure => ({
  ok: false,
  error: status === undefined ? { code, message } : { code, message, status },
});

const firstLine = (text: string): string => (text.split('\n')[0] ?? '').slice(0, 200);

const DEVICE_SETS: Record<'mobile' | 'desktop' | 'both', LookDevice[]> = {
  mobile: ['mobile'],
  desktop: ['desktop'],
  both: ['mobile', 'desktop'],
};

function parseDetectJob(body: unknown): DetectJob | null {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) return null;
  const parsed = detectJobSchema.safeParse(envelope.data.data);
  return parsed.success ? parsed.data : null;
}

class DetectLate extends Error {}

const within = async <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DetectLate()), Math.max(1, ms));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
};

const previewUrl = (sitesUrl: string, job: DetectJob): string =>
  `${sitesUrl.replace(/\/+$/, '')}/api/sites/${encodeURIComponent(job.siteId)}/preview?page=${encodeURIComponent(job.page)}`;

async function readPreview(
  deps: DetectDeps,
  job: DetectJob,
  budgetMs: number,
): Promise<{ ok: true; html: string } | DetectFailure> {
  let response: Response;
  try {
    const address = previewUrl(deps.sitesUrl, job);
    response = await deps.fetch(address, {
      signal: AbortSignal.timeout(Math.min(DETECT_PREVIEW_TIMEOUT_MS, budgetMs)),
    });
  } catch (error) {
    return failure('preview-failed', `Не получил превью страницы: ${firstLine(errorText(error))}`);
  }
  if (!response.ok) {
    return failure('preview-failed', `Не получил превью страницы: sites ответил ${response.status}`, response.status);
  }
  if (!(response.headers.get('content-type') ?? '').includes('text/html')) {
    return failure('preview-failed', 'Не получил превью страницы: пришёл не HTML');
  }
  return { ok: true, html: await response.text() };
}

const failureOf = (error: unknown): DetectFailure => {
  if (error instanceof LookError) {
    if (error.code === 'no-browser') return failure('no-browser', error.message);
    return failure('timeout', error.message);
  }
  if (error instanceof DetectLate) return failure('timeout', 'Детектор не успел за отведённое время');
  return failure('render-failed', firstLine(errorText(error)));
};

const groupedFindings = (devices: readonly DetectDeviceFindings[]): DetectFinding[] => {
  const counts = new Map<string, DetectFinding>();
  for (const { device, findings } of devices) {
    for (const finding of findings) {
      const key = `${device}\u0000${finding.rule}\u0000${finding.name}\u0000${finding.detail}`;
      const existing = counts.get(key);
      if (existing === undefined) {
        counts.set(key, { ...finding, device, count: 1 });
      } else {
        existing.count += 1;
      }
    }
  }
  return [...counts.values()].sort((left, right) => right.count - left.count);
};

const runDetectJobInner = async (deps: DetectDeps, job: DetectJob): Promise<DetectReply> => {
  const devices = DEVICE_SETS[job.devices];
  const preview = await readPreview(deps, job, job.deadline - deps.now());
  if (!preview.ok) return preview;
  let rendered;
  try {
    rendered = await deps.renderer.open({
      html: preview.html,
      devices,
      timeoutMs: Math.max(1, job.deadline - deps.now()),
    });
  } catch (error) {
    return failureOf(error);
  }
  try {
    const found: DetectDeviceFindings[] = [];
    for (const session of rendered.sessions) {
      const remaining = job.deadline - deps.now() - DETECT_DEADLINE_MARGIN_MS;
      if (remaining <= 0) return failure('timeout', 'Детектор не успел до конца срока задания');
      const findings = await within(session.detect(job.section), remaining);
      found.push({ device: session.device, findings });
    }
    const findings = groupedFindings(found);
    return {
      ok: true,
      snapshot: {
        v: 1,
        siteId: job.siteId,
        page: job.page,
        section: job.section ?? null,
        devices: found,
        findings: findings.slice(0, 120),
        total: findings.reduce((sum, finding) => sum + finding.count, 0),
      },
    };
  } catch (error) {
    return failureOf(error);
  } finally {
    await rendered.close();
  }
};

export async function runDetectJob(deps: DetectDeps, body: unknown): Promise<DetectReply> {
  const job = parseDetectJob(body);
  if (job === null) return failure('invalid', 'Задание детектора не по форме');
  if (job.deadline - deps.now() < DETECT_MIN_BUDGET_MS) {
    return failure('expired', 'Детектор не успел начаться: очередь проверок занята');
  }
  try {
    return await runDetectJobInner(deps, job);
  } catch (error) {
    if (error instanceof LookError) return failureOf(error);
    return failure('render-failed', firstLine(errorText(error)));
  }
}

export const detectNestReply = (reply: DetectReply, id: string | undefined) => ({
  err: null,
  response: reply,
  isDisposed: true,
  ...(id === undefined ? {} : { id }),
});

export async function startDetects(broker: Pick<Broker, 'consume' | 'reply'>, deps: DetectDeps): Promise<void> {
  await broker.consume(DETECTS_QUEUE, MAX_CONCURRENT_RENDERS, async ({ body, replyTo, correlationId }) => {
    const startedAt = deps.now();
    const reply = await runDetectJob(deps, body);
    const job = parseDetectJob(body);
    if (!reply.ok) {
      deps.log('detect-failed', {
        siteId: job?.siteId ?? null,
        page: job?.page ?? null,
        section: job?.section ?? null,
        ms: deps.now() - startedAt,
        code: reply.error.code,
        error: reply.error.message,
      });
    } else {
      deps.log('detect-done', {
        siteId: reply.snapshot.siteId,
        page: reply.snapshot.page,
        section: reply.snapshot.section,
        ms: deps.now() - startedAt,
        devices: reply.snapshot.devices.map((entry) => entry.device).join(','),
        findings: reply.snapshot.total,
      });
    }
    if (replyTo !== undefined) await broker.reply(replyTo, correlationId, detectNestReply(reply, correlationId));
  });
}
