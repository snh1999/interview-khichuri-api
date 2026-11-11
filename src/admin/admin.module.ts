import { Module } from "@nestjs/common";

import { CompanyModule } from "@/src/company/company.module";
import { CrawlModule } from "@/src/crawl/crawl.module";

import { AdminCompanySourceController } from "./admin-company-source.controller";
import { AdminJobsController } from "./admin-jobs.controller";
import { AdminController } from "./admin.controller";
import { AdminService } from "./admin.service";

@Module({
  imports: [CrawlModule, CompanyModule],
  controllers: [
    AdminController,
    AdminJobsController,
    AdminCompanySourceController,
  ],
  providers: [AdminService],
})
export class AdminModule {}
