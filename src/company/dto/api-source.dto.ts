import { z } from "zod";

import { URL_LENGTH, normalizedUrlStr } from "@/src/common/validation";
import { createZodDto } from "@/src/config/utils/zod-dto";
import { apiMappingSchema } from "@/src/crawl/crawl.json";

const apiPreviewSchema = z.object({
  apiUrl: normalizedUrlStr(URL_LENGTH),
  apiMapping: apiMappingSchema.optional(),
});

const apiSourceSchema = z.object({
  apiUrl: normalizedUrlStr(URL_LENGTH),
  apiMapping: apiMappingSchema,
});

export class ApiPreviewDto extends createZodDto(apiPreviewSchema) {}

export class ApiSourceDto extends createZodDto(apiSourceSchema) {}
