/**
 * Файлы тем из магазина в хранилище: картинка-заглушка старых тем и превью каталога. Публичный префикс бакета сайтов —
 * `branding/` (политика бакета, storage/s3.service.ts), поэтому файлы платформы лежат в `branding/platform/`.
 */
import { Inject, Injectable } from "@nestjs/common";
import { S3StorageService } from "../../storage/s3.service";

export const PLATFORM_PREFIX = "branding/platform";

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
