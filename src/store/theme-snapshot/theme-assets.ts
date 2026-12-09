/**
 * Файлы тем из магазина в хранилище: картинка-заглушка старых тем и превью каталога. Публичный префикс бакета сайтов —
 * `branding/` (политика бакета, storage/s3.service.ts), поэтому файлы платформы лежат в `branding/platform/`.
 */
import { readFileSync } from "fs";
import * as path from "path";
import { Inject, Injectable } from "@nestjs/common";
import { S3StorageService } from "../../storage/s3.service";
import { PLACEHOLDER_IMAGE_FILE } from "./snapshot-rules";

export const PLATFORM_PREFIX = "branding/platform";

/** Картинка-заглушка старых тем в хранилище этого контура; ответ — её публичный адрес. */
export const uploadPlaceholder = (assets: ThemeAssets): Promise<string> =>
  assets.upload(
    `${PLATFORM_PREFIX}/theme-placeholders/landscape-image.png`,
    readFileSync(path.join(process.cwd(), PLACEHOLDER_IMAGE_FILE)),
    "image/png",
  );

/** Превью каталога (PNG в base64) в хранилище; адрес с отметкой времени — повтор не застрянет в кэше. Нет файла — `null`. */
export const uploadPreview = async (
  assets: ThemeAssets,
  themeId: string,
  view: "desktop" | "mobile",
  png: string | undefined,
): Promise<string | null> => {
  if (!png) return null;
  const url = await assets.upload(
    `${PLATFORM_PREFIX}/themes/${themeId}/${view}.png`,
    Buffer.from(png, "base64"),
    "image/png",
  );
  return `${url}?v=${Date.now()}`;
};

export interface ThemeAssets {
  /** Положить файл и вернуть публичный адрес. */
  upload(key: string, body: Buffer, contentType: string): Promise<string>;
}

export const THEME_ASSETS = Symbol("THEME_ASSETS");

@Injectable()
export class S3ThemeAssets implements ThemeAssets {
  constructor(
    @Inject(S3StorageService) private readonly s3: S3StorageService,
  ) {}

  async upload(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<string> {
    await this.s3.ensureBucket();
    const bucket = this.s3.getBucketName();
    if (!bucket) throw new Error("s3_not_configured");
    return this.s3.uploadBuffer(bucket, key, body, contentType);
  }
}
