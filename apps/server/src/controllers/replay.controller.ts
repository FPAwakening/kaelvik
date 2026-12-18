import { parseReplayUpload } from "@kaelvik/protocol";
import { Body, Controller, HttpCode, Inject, Post, Req, UseGuards } from "@nestjs/common";
import { ApiError } from "../errors.js";
import { UserGuard, type WithCaller } from "../guards.js";
import { ReplayRefusal, ReplayService } from "../replay.service.js";
import { caller } from "./shared.js";

/** Recording only: desktops and runners upload; reading the streams back is left to server plugins. */
@Controller("v1")
export class ReplayController {
  constructor(@Inject(ReplayService) private readonly replay: ReplayService) {}

  /**
   * Takes a batch of replay frames from a desktop (ADR 0027). The frames are
   * encrypted before they rest; the plaintext never reaches the database.
   * Sending the same batch again stores nothing twice; a batch that forks or
   * gaps the stream is refused outright, because a well-behaved uploader
   * cannot produce either - they are the alarm, not a retry.
   */
  @Post("replay/frames")
  @HttpCode(200)
  @UseGuards(UserGuard)
  async upload(
    @Req() request: WithCaller,
    @Body() body: unknown,
  ): Promise<{ accepted: number; duplicates: number }> {
    const upload = parseReplayUpload(body);
    if (typeof upload === "string") {
      throw new ApiError(400, "invalid_replay", upload);
    }
    const { org, user } = caller(request);
    if (user === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    try {
      return await this.replay.append(org, user, upload);
    } catch (error) {
      if (error instanceof ReplayRefusal) {
        // A refusal means the member's stream breaks there: frames after it can
        // never be accepted either. Silence would read as a healthy recording,
        // so the refusal itself goes on the audit chain an administrator reads.
        await this.replay
          .noteRefusal(org, user.login, upload.conversation, error.message)
          .catch(() => undefined);
        throw new ApiError(400, "replay_refused", error.message);
      }
      throw error;
    }
  }
}
