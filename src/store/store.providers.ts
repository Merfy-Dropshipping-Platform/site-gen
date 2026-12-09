/**
 * Провайдеры этапа 3 «Магазин одной командой» (src/store/) — одним списком,
 * который подключает AppModule и проверяет `store-module-wiring.spec.ts`.
 */
import type { Provider, Type } from "@nestjs/common";
import {
  DrizzleLifecycleRepository,
  LIFECYCLE_REPOSITORY,
} from "./lifecycle/lifecycle.repository";
import { StoreLifecycleSteps } from "./lifecycle/lifecycle.steps";
import {
  LIFECYCLE_STEP_RUNNER,
  StoreLifecycleReconciler,
} from "./lifecycle/store-lifecycle.reconciler";
import { StoreLifecycleScheduler } from "./lifecycle/store-lifecycle.scheduler";
import {
  ORGANIZATION_DIRECTORY,
  RmqOrganizationDirectory,
} from "../user/organization-directory.client";
import { CreateStoreCommand } from "./commands/create-store.command";
import { DrizzleStoreRegistry, STORE_REGISTRY } from "./store-registry";
import { DbThemeCatalog, THEME_CATALOG } from "./theme-catalog";
import { StoreCommandsController } from "./store-commands.controller";
import { SetThemeCommand } from "./theme-switch/set-theme.command";
import { ThemeWriteGate } from "./theme-switch/theme-write-gate";
import { PlaceSkeletonCommand } from "./skeleton/place-skeleton.command";
import { CheckoutSetJob } from "./skeleton/checkout-set.job";
import {
  BuilderSkeletonSections,
  DrizzleSkeletonLock,
  SKELETON_LOCK,
  SKELETON_SECTIONS,
} from "./skeleton/skeleton-sections";
import { StorefrontBuilderClient } from "../storefront-preview/storefront-builder.client";
import {
  DrizzleThemeSnapshotStore,
  THEME_SNAPSHOT_STORE,
} from "./theme-snapshot/theme-snapshot.repository";
import { S3ThemeAssets, THEME_ASSETS } from "./theme-snapshot/theme-assets";
import { SnapshotThemeCommand } from "./theme-snapshot/snapshot-theme.command";
import {
  ExportThemeCommand,
  ImportThemeCommand,
} from "./theme-snapshot/theme-transfer.command";
import { ApplyThemeSnapshotCommand } from "./theme-snapshot/apply-theme-snapshot.command";

export const STORE_PROVIDERS: Provider[] = [
  { provide: LIFECYCLE_REPOSITORY, useClass: DrizzleLifecycleRepository },
  { provide: LIFECYCLE_STEP_RUNNER, useClass: StoreLifecycleSteps },
  { provide: ORGANIZATION_DIRECTORY, useClass: RmqOrganizationDirectory },
  { provide: STORE_REGISTRY, useClass: DrizzleStoreRegistry },
  { provide: THEME_CATALOG, useClass: DbThemeCatalog },
  StoreLifecycleReconciler,
  StoreLifecycleScheduler,
  CreateStoreCommand,
  SetThemeCommand,
  // Сторож записи themeId старыми RPC sites.update_site / sites.create_site.
  ThemeWriteGate,
  // Заготовка магазина новой темы: секции — через сборщик витрин (свой экземпляр клиента, как у ExtensionSectionsModule:
  // StorefrontPreviewModule его не экспортирует).
  StorefrontBuilderClient,
  { provide: SKELETON_SECTIONS, useClass: BuilderSkeletonSections },
  { provide: SKELETON_LOCK, useClass: DrizzleSkeletonLock },
  PlaceSkeletonCommand,
  // Набор оформления заказа у существующих магазинов новой темы — фоном после старта (03.11).
  CheckoutSetJob,
  // Темы из магазина (09.12): снимок готового магазина и его применение (кнопка «Выбрать тему», создание магазина).
  { provide: THEME_SNAPSHOT_STORE, useClass: DrizzleThemeSnapshotStore },
  { provide: THEME_ASSETS, useClass: S3ThemeAssets },
  SnapshotThemeCommand,
  ApplyThemeSnapshotCommand,
  // Перенос темы из магазина между контурами (dev → прод): магазины-источники есть только на dev.
  ExportThemeCommand,
  ImportThemeCommand,
];

export const STORE_CONTROLLERS: Type<unknown>[] = [StoreCommandsController];
