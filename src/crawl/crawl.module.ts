import { Module } from "@nestjs/common";
import { ScheduleModule } from "@nestjs/schedule";

import { isAppMode } from "@/src/common/app-mode";
import { GenAiModule } from "@/src/gen-ai/gen-ai.module";
import { LookupsModule } from "@/src/lookups/lookups.module";

import { CrawlAiService } from "./crawl.ai";
import { CrawlAiOwnerService } from "./crawl.ai-owner";
import { CrawlDrainService } from "./crawl.drain.service";
import { CrawlHostPauseService } from "./crawl.host-pause";
import { CrawlRobotsService } from "./crawl.robots";
import { CrawlService } from "./crawl.service";

// Timers would fire mid-test, and app mode has no crawler. `.env.test.web` does
// not set NODE_ENV, so vitest's own flag is the reliable test signal.
const schedulingDisabled =
  isAppMode() || process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

@Module({
  imports: [
    GenAiModule,
    LookupsModule,
    ...(schedulingDisabled ? [] : [ScheduleModule.forRoot()]),
  ],
  providers: [
    CrawlAiOwnerService,
    CrawlAiService,
    CrawlDrainService,
    CrawlHostPauseService,
    CrawlRobotsService,
    CrawlService,
  ],
  exports: [CrawlAiService, CrawlService],
})
export class CrawlModule {}
