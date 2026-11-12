import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import type { Request } from "express";

import { isAppMode } from "@/src/common/app-mode";
import { resolveClientIp } from "@/src/common/client-ip";
import { UtilitiesModule } from "@/src/utilities/utilities.module";

import { AdminModule } from "./admin/admin.module";
import { BetterAuthModule } from "./better-auth/better-auth.module";
import { CalendarModule } from "./calendar/calendar.module";
import { CompanyModule } from "./company/company.module";
import { DatabaseExceptionFilter } from "./config/filters/database-exception.filter";
import { ResponseTransformInterceptor } from "./config/interceptors/response.interceptor";
import { CustomZodValidationPipe } from "./config/pipes/zod.pipe";
import { basicSchema, envSchema } from "./config/utils/env.schema";
import { CrawlModule } from "./crawl/crawl.module";
import { DatabaseModule } from "./database/database.module";
import { EmailModule } from "./email/email.module";
import { FeedbackModule } from "./feedback/feedback.module";
import { GenAiModule } from "./gen-ai/gen-ai.module";
import { HealthModule } from "./health/health.module";
import { JobsModule } from "./jobs/jobs.module";
import { LookupsModule } from "./lookups/lookups.module";
import { NotesModule } from "./notes/notes.module";
import { PortfolioModule } from "./portfolio/portfolio.module";
import { PrepSessionModule } from "./prep-session/prep-session.module";
import { ProfileModule } from "./profile/profile.module";
import { ResumeModule } from "./resume/resume.module";

const isApplicationMode = isAppMode();

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      expandVariables: true,
      validate: (config) =>
        isApplicationMode ? basicSchema.parse(config) : envSchema.parse(config),
    }),
    ThrottlerModule.forRoot({
      throttlers: [
        {
          ttl: 60_000,
          limit: 60,
        },
      ],
      getTracker: (req) => resolveClientIp(req as Request),
    }),
    DatabaseModule,
    ...(isApplicationMode
      ? []
      : [BetterAuthModule, EmailModule, AdminModule, FeedbackModule]),
    HealthModule,
    JobsModule,
    CalendarModule,
    LookupsModule,
    PrepSessionModule,
    GenAiModule,
    NotesModule,
    ProfileModule,
    CompanyModule,
    CrawlModule,
    UtilitiesModule,
    ResumeModule,
    PortfolioModule,
  ],
  providers: [
    {
      provide: APP_FILTER,
      useClass: DatabaseExceptionFilter,
    },
    {
      provide: APP_PIPE,
      useClass: CustomZodValidationPipe,
    },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    {
      provide: APP_INTERCEPTOR,
      useClass: ResponseTransformInterceptor,
    },
  ],
})
export class AppModule {}
