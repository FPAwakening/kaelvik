import type { ReviewJob } from "@kaelvik/protocol";
import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ApiError } from "./errors.js";
import { CapabilityGuard, RequireCapability, type WithCaller } from "./guards.js";
import { ReviewService } from "./review.service.js";

/** Operational visibility into automatic review jobs. The review text itself is not exposed. */
@Controller("v1/admin/review-jobs")
@UseGuards(CapabilityGuard)
@RequireCapability("console.read")
export class ReviewController {
  constructor(@Inject(ReviewService) private readonly reviews: ReviewService) {}

  @Get()
  list(
    @Req() request: WithCaller,
    @Query("limit") limit: string | undefined,
  ): Promise<ReviewJob[]> {
    if (request.caller === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    return this.reviews.list(request.caller.org, Number(limit) || 100);
  }

  /** Puts a failed job back in the queue, for example after the model or code host recovered. */
  @Post(":id/retry")
  @HttpCode(204)
  async retry(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    if (request.caller === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    if (!(await this.reviews.retry(request.caller.org, id, request.caller.label))) {
      throw new ApiError(409, "not_retryable", "Only a failed review job can be retried.");
    }
  }
}
