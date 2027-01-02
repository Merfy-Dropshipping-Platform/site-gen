/**
 * BillingClient — RPC клиент для взаимодействия с Billing Service.
 *
 * Позволяет получать информацию о подписке и лимитах тенанта:
 * - shopsLimit — максимальное количество сайтов по тарифу
 * - staffLimit — лимит сотрудников
 * - frozen — заморожен ли аккаунт
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { ClientProxy } from "@nestjs/microservices";
import { firstValueFrom, timeout, catchError, of } from "rxjs";
import { BILLING_RMQ_SERVICE, USER_RMQ_SERVICE } from "../constants";

export interface BillingEntitlements {
  shopsLimit: number | null;
  staffLimit: number;
  frozen: boolean;
  /**
   * Authoritative storefront-suspend signal from billing = {frozen, canceled}
   * (NOT past_due). The billing-sync reconcile keys on this instead of `frozen`
   * so a terminal `canceled` storefront stays suspended (no hourly flip-flop).
   * Optional for backward-compat while billing rolls out the field.
   */
  storefrontSuspended?: boolean;
  planName?: string;
  status?: string;
}

/**
 * Whether the public storefront should be suspended for these entitlements:
 * billing's authoritative `storefrontSuspended` = {frozen, canceled}, with a
 * fallback of `frozen || status==='canceled'` for old billing builds /
 * success:false payloads that omit the field. `??` (NOT `||`) so an explicit
 * billing `false` (past_due, active, trialing) is honored and never overridden
 * by the status fallback. Shared by billing-sync reconcile and
 * checkSiteAvailability so the predicate cannot drift between them.
 */
export function isStorefrontSuspended(
  e: Partial<
    Pick<BillingEntitlements, "storefrontSuspended" | "frozen" | "status">
  >,
): boolean {
  return e.storefrontSuspended ?? (e.frozen || e.status === "canceled");
}

/** Права тарифа и признак «биллинг ответил по существу». */
export interface EntitlementsReading {
  entitlements: BillingEntitlements;
  known: boolean;
}

export type SiteCreationRefusal =
  | "billing_unavailable"
  | "account_frozen"
  | "shops_limit_reached";

export type SiteCreationDecision =
  | { allowed: true; limit: number | null }
  | {
      allowed: false;
      limit: number | null;
      reason: SiteCreationRefusal;
      /** Детали отказа для ответа клиенту (для лимита — `limit/current`, как в 402 шлюза). */
      details: Record<string, unknown>;
    };

export interface SiteCreationOptions {
  /** Биллинг ответил по существу (`readEntitlements().known`). */
  billingKnown?: boolean;
  /** Отказать, если биллинг НЕ ответил (cron «пользователи без магазина»). */
  refuseWhenBillingUnknown?: boolean;
}

interface SiteCreationRule {
  reason: SiteCreationRefusal;
  refuses: (
    e: BillingEntitlements,
    currentSiteCount: number,
    opts: SiteCreationOptions,
  ) => boolean;
  details?: (
    e: BillingEntitlements,
    currentSiteCount: number,
  ) => Record<string, unknown>;
}

/**
 * Правила создания магазина — данными, по порядку: первое сработавшее
 * отказывает. Порядок несущий: неизвестный биллинг проверяется ДО заморозки
 * (иначе пустые права читались бы как «не заморожен»), заморозка — до лимита.
 * Заморозка = витрина приостановлена ({frozen, canceled}), как у
 * `checkSiteAvailability` и reconcile.
 */
const SITE_CREATION_RULES: readonly SiteCreationRule[] = [
  {
    reason: "billing_unavailable",
    refuses: (_e, _n, o) =>
      Boolean(o.refuseWhenBillingUnknown && o.billingKnown === false),
  },
  { reason: "account_frozen", refuses: (e) => isStorefrontSuspended(e) },
  {
    reason: "shops_limit_reached",
    refuses: (e, n) => e.shopsLimit !== null && n >= e.shopsLimit,
    details: (e, n) => ({ limit: e.shopsLimit, current: n }),
  },
];

/**
 * Можно ли тенанту создать ещё один магазин. Одна функция для старого пути
 * (`canCreateSite` → `reserve()`) и команды `CreateStore` (этап 3, И2).
 */
export function decideSiteCreation(
  e: BillingEntitlements,
  currentSiteCount: number,
  opts: SiteCreationOptions = {},
): SiteCreationDecision {
  const rule = SITE_CREATION_RULES.find((r) =>
    r.refuses(e, currentSiteCount, opts),
  );
  if (!rule) return { allowed: true, limit: e.shopsLimit };
  return {
    allowed: false,
    limit: e.shopsLimit,
    reason: rule.reason,
    details: rule.details?.(e, currentSiteCount) ?? {},
  };
}

@Injectable()
export class BillingClient {
  private readonly logger = new Logger(BillingClient.name);

  constructor(
    @Inject(BILLING_RMQ_SERVICE)
    private readonly billingClient: ClientProxy,
    @Inject(USER_RMQ_SERVICE)
    private readonly userClient: ClientProxy,
  ) {}

  /**
   * Resolves the billing accountId for a tenant via the User Service.
   *
   * Tenant ID (organization id) and billing account ID (admin user id) are
   * different UUIDs in Merfy — see `user.service#handleGetTenantBillingAccount`.
   * Returns null if the tenant has no admin/member to bill against.
   */
  private async resolveAccountId(tenantId: string): Promise<string | null> {
    try {
      const result = await firstValueFrom(
        this.userClient
          .send<{
            success: boolean;
            accountId: string | null;
          }>("user.get_tenant_billing_account", { tenantId })
          .pipe(
            timeout(3000),
            catchError((err) => {
              this.logger.warn(
                `Failed to resolve accountId for tenant ${tenantId}: ${err.message}`,
              );
              return of({
                success: false,
                accountId: null,
              } as { success: boolean; accountId: string | null });
            }),
          ),
      );
      return result?.accountId ?? null;
    } catch (e) {
      this.logger.error(
        `resolveAccountId error for tenant ${tenantId}: ${e instanceof Error ? e.message : e}`,
      );
      return null;
    }
  }

  /**
   * Получает entitlements (лимиты) для тенанта.
   *
   * @param tenantId - UUID организации/тенанта
   * @returns Entitlements с лимитами и статусом
   */
  async getEntitlements(tenantId: string): Promise<BillingEntitlements> {
    return (await this.readEntitlements(tenantId)).entitlements;
  }

  /**
   * То же, что `getEntitlements`, плюс признак `known`: биллинг ответил по
   * существу. `known: false` — аккаунта нет, RPC упал или ответил
   * `success: false`; права тогда — по умолчанию (как всегда отдавал
   * `getEntitlements`). Этап 3: команда `CreateStore` решает по этому признаку,
   * создавать ли магазин из cron «пользователи без магазина».
   */
  async readEntitlements(tenantId: string): Promise<EntitlementsReading> {
    const accountId = await this.resolveAccountId(tenantId);
    if (!accountId) {
      this.logger.warn(
        `getEntitlements: no billing account for tenant ${tenantId}, falling back to defaults`,
      );
      return { entitlements: this.getDefaultEntitlements(), known: false };
    }

    try {
      const result = await firstValueFrom(
        this.billingClient.send("billing.get_entitlements", { accountId }).pipe(
          timeout(5000),
          catchError((err) => {
            this.logger.warn(
              `Failed to get entitlements for account ${accountId} (tenant ${tenantId}): ${err.message}`,
            );
            // Дефолтные значения при ошибке (graceful degradation) — ниже.
            return of(null);
          }),
        ),
      );
      const answer = result ?? this.getDefaultEntitlements();

      return {
        entitlements: {
          // null — персональный безлимит от billing; отсутствие поля в старом
          // ответе по-прежнему даёт тарифный минимум 1, а не безлимит.
          shopsLimit:
            answer?.shopsLimit === null ? null : (answer?.shopsLimit ?? 1),
          staffLimit: answer?.staffLimit ?? 1,
          frozen: answer?.frozen ?? false,
          storefrontSuspended: answer?.storefrontSuspended,
          planName: answer?.planName,
          status: answer?.status,
        },
        known: result != null && result.success !== false,
      };
    } catch (e) {
      this.logger.error(
        `getEntitlements error for tenant ${tenantId} (account ${accountId}): ${e instanceof Error ? e.message : e}`,
      );
      return { entitlements: this.getDefaultEntitlements(), known: false };
    }
  }

  /**
   * Проверяет, может ли тенант создать ещё один сайт.
   *
   * @param tenantId - UUID тенанта
   * @param currentSiteCount - текущее количество сайтов
   * @returns true если можно создать сайт
   */
  async canCreateSite(
    tenantId: string,
    currentSiteCount: number,
  ): Promise<{ allowed: boolean; limit: number | null; reason?: string }> {
    const decision = decideSiteCreation(
      await this.getEntitlements(tenantId),
      currentSiteCount,
    );
    if (decision.allowed) return { allowed: true, limit: decision.limit };
    return { allowed: false, limit: decision.limit, reason: decision.reason };
  }

  /**
   * Дефолтные entitlements при недоступности Billing/User Service.
   * Разрешаем 1 сайт — минимальный уровень для работы.
   *
   * `frozen: false` намеренно: предпочитаем availability над strict-correctness
   * во время краткой деградации downstream-сервиса. Подробности — см. follow-up
   * по различению "transient outage" vs "genuinely no billing account".
   */
  private getDefaultEntitlements(): BillingEntitlements {
    return {
      shopsLimit: 1,
      staffLimit: 1,
      frozen: false,
      storefrontSuspended: false,
    };
  }
}
