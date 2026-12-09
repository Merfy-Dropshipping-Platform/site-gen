/**
 * Провода Nest для этапа 3: всё, что AppModule подключает из src/store/
 * (`STORE_PROVIDERS`, `STORE_CONTROLLERS`), плюс входы рядом с командой
 * (регистрация — команда под флагом `newLogic`, cron «без магазина» — старый
 * путь) собираются контейнером с
 * заглушками внешних зависимостей. Ловит ошибки DI (токен без провайдера,
 * забытый @Inject) до деплоя — поднимать сервис целиком ради этого не нужно.
 */
import { Test } from "@nestjs/testing";
import { STORE_CONTROLLERS, STORE_PROVIDERS } from "../store.providers";
import { StoreLifecycleReconciler } from "../lifecycle/store-lifecycle.reconciler";
import { StoreLifecycleScheduler } from "../lifecycle/store-lifecycle.scheduler";
import { CreateStoreCommand } from "../commands/create-store.command";
import { StoreCommandsController } from "../store-commands.controller";
import {
  SetThemeCommand,
  type ThemeSwitchSites,
} from "../theme-switch/set-theme.command";
import type { StoreProvisioning } from "../lifecycle/lifecycle.steps";
import {
  BILLING_RMQ_SERVICE,
  PG_CONNECTION,
  USER_RMQ_SERVICE,
} from "../../constants";
import { SitesDomainService } from "../../sites.service";
import { StoreContentService } from "../../content/store-content.service";
import { BillingClient } from "../../billing/billing.client";
import { SitesEventsService } from "../../events/events.service";
import { UserListenerController } from "../../user/user.listener";
import { SiteProvisioningScheduler } from "../../scheduler/site-provisioning.scheduler";
import { ThemesService } from "../../themes.service";
import { ThemesMicroserviceController } from "../../themes.microservice.controller";
import { ConfigService } from "@nestjs/config";
import { PlaceSkeletonCommand } from "../skeleton/place-skeleton.command";
import { S3StorageService } from "../../storage/s3.service";
import { SnapshotThemeCommand } from "../theme-snapshot/snapshot-theme.command";
import {
  ApplyThemeSnapshotCommand,
  type ApplySites,
} from "../theme-snapshot/apply-theme-snapshot.command";

const EXTERNAL = [
  { provide: PG_CONNECTION, useValue: {} },
  { provide: USER_RMQ_SERVICE, useValue: { send: jest.fn() } },
  { provide: BILLING_RMQ_SERVICE, useValue: { send: jest.fn() } },
  { provide: SitesDomainService, useValue: {} },
  { provide: StoreContentService, useValue: {} },
  { provide: BillingClient, useValue: { readEntitlements: jest.fn() } },
  { provide: SitesEventsService, useValue: { emit: jest.fn() } },
  // Адрес сборщика витрин для StorefrontBuilderClient заготовки (в сервисе ConfigModule глобальный).
  { provide: ConfigService, useValue: new ConfigService({}) },
  // Хранилище для заглушки и превью тем из магазина (в сервисе — провайдер AppModule).
  { provide: S3StorageService, useValue: {} },
];

describe("провода Nest: STORE_PROVIDERS + входы на команде", () => {
  it("контейнер собирает доводчик, команды, RPC-вход, регистрацию, cron и каталог тем", async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        ...STORE_CONTROLLERS,
        UserListenerController,
        ThemesMicroserviceController,
      ],
      providers: [
        ...EXTERNAL,
        ...STORE_PROVIDERS,
        SiteProvisioningScheduler,
        ThemesService,
      ],
    }).compile();

    for (const token of [
      StoreLifecycleReconciler,
      StoreLifecycleScheduler,
      CreateStoreCommand,
      SetThemeCommand,
      PlaceSkeletonCommand,
      SnapshotThemeCommand,
      ApplyThemeSnapshotCommand,
      StoreCommandsController,
      UserListenerController,
      SiteProvisioningScheduler,
      ThemesService,
      ThemesMicroserviceController,
    ]) {
      expect(moduleRef.get(token)).toBeInstanceOf(token);
    }
  });
});

/**
 * Команды и шаги получают `SitesDomainService` через узкие интерфейсы.
 * Проверка компилятором: сервис им соответствует (иначе этот файл не
 * соберётся ts-jest и набор упадёт).
 */
export const sitesSatisfiesThemeSwitch = (
  s: SitesDomainService,
): ThemeSwitchSites => s;
export const sitesSatisfiesApply = (s: SitesDomainService): ApplySites => s;
export const sitesSatisfiesProvisioning = (
  s: SitesDomainService,
): StoreProvisioning => s;
