import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { generateText } from "ai";

import { IDatabaseService } from "@/src/database/database.service";
import {
  TApiKeyInsecure,
  TApiKeyProvider,
  TDatabase,
} from "@/src/database/database.types";
import {
  CreateApiKeyDto,
  UpdateApiKeyDto,
} from "@/src/gen-ai/api-key/api-key.dto";
import {
  PROVIDER_CONFIG,
  googleProviderOptions,
  providerBaseUrl,
} from "@/src/gen-ai/gen-ai.constants";
import {
  describeProviderError,
  toQuotaExceededHttpException,
} from "@/src/gen-ai/gen-ai.errors";
import {
  assertSafeProviderBaseUrl,
  safeProviderFetch,
} from "@/src/gen-ai/provider-url";

import { EncryptionService } from "./encryption.service";

@Injectable()
export class ApiKeyService {
  private readonly logger = new Logger(ApiKeyService.name);

  constructor(
    private readonly encryptionService: EncryptionService,
    private readonly db: IDatabaseService,
    private readonly config: ConfigService,
  ) {}

  async create(
    dto: CreateApiKeyDto,
    userId?: string,
  ): Promise<TApiKeyInsecure> {
    const { key, isActive, provider, name, model, baseUrl } = dto;

    await this._verifyKey(provider, key, model, baseUrl);

    const encrypted = this.encryptionService.encrypt(key);
    return this.db.withTransaction(async (transaction) => {
      if (isActive) {
        await this._disableActiveKeys(provider, userId, transaction);
      }
      return this.db.create(
        "api_key",
        { provider, name, userId, isActive, key: encrypted, model, baseUrl },
        transaction,
      );
    });
  }

  async update(
    id: string,
    dto: UpdateApiKeyDto,
    userId?: string,
  ): Promise<TApiKeyInsecure> {
    const existing = await this.db.findById("api_key", id, {
      filter: { ...(userId ? { userId } : {}) },
    });

    const baseUrlChanged =
      dto.baseUrl !== undefined && dto.baseUrl !== existing.baseUrl;

    if (dto.model || baseUrlChanged) {
      const decryptedKey = this.encryptionService.decrypt(existing.key);
      await this._verifyKey(
        existing.provider,
        decryptedKey,
        dto.model ?? existing.model,
        dto.baseUrl !== undefined ? dto.baseUrl : existing.baseUrl,
      );
    }

    const [updated] = await this.db.update("api_key", dto, { id });
    return updated;
  }

  async findAll(
    provider?: TApiKeyProvider,
    isActive?: boolean,
    userId?: string,
  ): Promise<TApiKeyInsecure[]> {
    return this.db.findAllByColumn("api_key", {
      filter: {
        ...(isActive !== undefined ? { isActive } : {}),
        ...(provider ? { provider } : {}),
        ...(userId ? { userId } : {}),
      },
      sortBy: [{ column: "provider" }, { column: "createdAt", order: "desc" }],
    });
  }

  async delete(id: string, userId?: string): Promise<void> {
    return this.db.delete("api_key", {
      id,
      ...(userId ? { userId } : {}),
    });
  }

  async activateApiKey(id: string, userId?: string): Promise<void> {
    const apiKey = await this.db.findById("api_key", id, {
      filter: { ...(userId ? { userId } : {}) },
    });

    const decryptedKey = this.encryptionService.decrypt(apiKey.key);
    await this._verifyKey(
      apiKey.provider,
      decryptedKey,
      apiKey.model,
      apiKey.baseUrl,
    );

    await this.db.withTransaction(async (transaction) => {
      await this._disableActiveKeys(apiKey.provider, userId, transaction);
      await this.db.update(
        "api_key",
        { isActive: true },
        { id, ...(userId ? { userId } : {}) },
        transaction,
      );
    });
  }

  private async _disableActiveKeys(
    provider: TApiKeyProvider,
    userId?: string,
    db?: TDatabase,
  ) {
    try {
      await this.db.update(
        "api_key",
        { isActive: false },
        {
          provider,
          isActive: true,
          ...(userId ? { userId } : {}),
        },
        db,
      );
    } catch (err) {
      if (!(err instanceof NotFoundException)) {
        throw err;
      }
    }
  }

  async assertActiveKey(
    provider: TApiKeyProvider,
    userId?: string,
  ): Promise<void> {
    await this._findActiveKey(provider, userId);
  }

  async useApiKey<T>(
    provider: TApiKeyProvider,
    operation: (keyInfo: {
      key: string;
      model: string | null;
      baseUrl: string | null;
      id: string;
      updatedAt: Date;
    }) => Promise<T> | T,
    userId?: string,
  ): Promise<T> {
    const apiKey = await this._findActiveKey(provider, userId);
    const decryptedKey = this.encryptionService.decrypt(apiKey.key);
    return operation({
      key: decryptedKey,
      model: apiKey.model ?? null,
      baseUrl: apiKey.baseUrl ?? null,
      id: apiKey.id,
      updatedAt: apiKey.updatedAt,
    });
  }

  private async _findActiveKey(
    provider: TApiKeyProvider,
    userId?: string,
  ): Promise<TApiKeyInsecure> {
    const result = await this.findAll(provider, true, userId);
    if (result.length === 0) {
      throw new NotFoundException(`No API key found for: ${provider}`);
    }
    return result[0];
  }

  private async _verifyKey(
    provider: TApiKeyProvider,
    key: string,
    model?: string | null,
    baseUrl?: string | null,
  ): Promise<void> {
    const config = PROVIDER_CONFIG[provider];
    const resolvedBaseUrl = providerBaseUrl(provider, baseUrl);

    if (config.requiresBaseUrl && !resolvedBaseUrl) {
      throw new BadRequestException(`${provider} requires a base URL`);
    }
    if (resolvedBaseUrl && resolvedBaseUrl !== config.baseURL) {
      await assertSafeProviderBaseUrl(resolvedBaseUrl);
    }

    if (this.config.get("NODE_ENV") === "test") {
      return;
    }

    const modelName = model ?? config.defaultModel;
    const providerModel =
      config.sdk === "google"
        ? createGoogle({ apiKey: key })(modelName)
        : createOpenAI({
            apiKey: key,
            baseURL: resolvedBaseUrl,
            fetch: safeProviderFetch,
          })(modelName);
    const providerOptions = googleProviderOptions(config.sdk, modelName);

    try {
      await generateText({
        model: providerModel,
        prompt: "Reply with just the word: ok",
        ...(providerOptions ? { providerOptions } : {}),
      });
    } catch (error) {
      const quotaException = toQuotaExceededHttpException(
        error,
        provider,
        modelName,
      );
      if (quotaException) {
        this.logger.warn("API key verification hit a quota or rate limit", {
          provider,
          model,
          ...describeProviderError(error),
        });
        throw quotaException;
      }

      this.logger.warn("API key verification failed", {
        provider,
        model,
        ...describeProviderError(error),
      });

      throw new BadRequestException(
        `Invalid API key${model ? " or model" : ""} for ${provider}. Check the ${model ? "model name or " : ""}key and try again.`,
      );
    }
  }
}
