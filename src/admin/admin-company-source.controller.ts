import {
  Body,
  Controller,
  Param,
  ParseIntPipe,
  Post,
  Put,
} from "@nestjs/common";
import { Roles } from "@thallesp/nestjs-better-auth";

import { CompanyService } from "@/src/company/company.service";
import { ApiPreviewDto, ApiSourceDto } from "@/src/company/dto/api-source.dto";
import type { IApiPreview } from "@/src/crawl/crawl.json";
import type { TCompany } from "@/src/database/database.types";

// Admin-only JSON API source routes live here so app mode never registers them.
@Controller("company")
export class AdminCompanySourceController {
  public constructor(private readonly companyService: CompanyService) {}

  @Post(":id/api-preview")
  @Roles(["admin"])
  public preview(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: ApiPreviewDto,
  ): Promise<IApiPreview> {
    return this.companyService.previewApiSource(id, dto);
  }

  @Put(":id/api-source")
  @Roles(["admin"])
  public save(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: ApiSourceDto,
  ): Promise<TCompany> {
    return this.companyService.saveApiSource(id, dto);
  }
}
