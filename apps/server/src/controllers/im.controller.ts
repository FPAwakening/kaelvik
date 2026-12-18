import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { DingTalkService } from "../dingtalk.service.js";
import { FeishuService } from "../feishu.service.js";
import { WeComService } from "../wecom.service.js";
import type { Reply } from "./shared.js";

@Controller("v1/im")
export class ImController {
  constructor(
    @Inject(FeishuService) private readonly feishu: FeishuService | undefined,
    @Inject(WeComService) private readonly wecom: WeComService | undefined,
    @Inject(DingTalkService) private readonly dingtalk: DingTalkService | undefined,
  ) {}

  /** The WeCom URL-registration handshake: answer the decrypted echo in the clear. */
  @Get("wecom/callback")
  async wecomVerify(
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) reply: Reply,
  ) {
    if (this.wecom === undefined) {
      reply.status(404);
      return "wecom is not configured on this server";
    }
    const echo = this.wecom.verifyUrl(query);
    if (echo === undefined) {
      reply.status(400);
      return "not for us";
    }
    reply.header("content-type", "text/plain");
    return echo;
  }

  /** Encrypted WeCom callbacks arrive as XML; the body parser gives the raw string through. */
  @Post("wecom/callback")
  async wecomCallback(
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: Reply,
  ) {
    if (this.wecom === undefined) {
      reply.status(404);
      return "wecom is not configured on this server";
    }
    const answer = await this.wecom.callback(query, typeof body === "string" ? body : "");
    if (answer === undefined) {
      reply.status(400);
      return "not for us";
    }
    reply.header("content-type", "text/plain");
    return answer;
  }

  /** DingTalk card callbacks prove themselves with the route apiSecret's HMAC headers. */
  @Post("dingtalk/card-callback")
  @HttpCode(200)
  async dingtalkCardCallback(
    @Headers() headers: Record<string, unknown>,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: Reply,
  ) {
    if (this.dingtalk === undefined) {
      reply.status(404);
      return { error: "dingtalk is not configured on this server" };
    }
    const answer = await this.dingtalk.cardCallback(headers, body);
    if (answer === undefined) {
      reply.status(400);
      return { error: "not for us" };
    }
    reply.status(answer.status);
    return answer.body;
  }

  /** DingTalk robot messages prove themselves with the application secret's distinct HMAC scheme. */
  @Post("dingtalk/robot-callback")
  @HttpCode(200)
  async dingtalkRobotCallback(
    @Headers() headers: Record<string, unknown>,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: Reply,
  ) {
    if (this.dingtalk === undefined) {
      reply.status(404);
      return { error: "dingtalk is not configured on this server" };
    }
    const answer = await this.dingtalk.robotCallback(headers, body);
    if (answer === undefined) {
      reply.status(400);
      return { error: "not for us" };
    }
    reply.status(answer.status);
    return answer.body;
  }

  /** Feishu signs over the bytes as they arrived, so the raw body goes through with the parsed one. */
  @Post("feishu/callback")
  @HttpCode(200)
  async feishuCallback(
    @Headers() headers: Record<string, unknown>,
    @Body() body: unknown,
    @Req() request: { rawBody?: Buffer },
    @Res({ passthrough: true }) reply: Reply,
  ) {
    if (this.feishu === undefined) {
      reply.status(404);
      return { error: "feishu is not configured on this server" };
    }
    const answer = await this.feishu.callback(body, headers, request.rawBody);
    if (answer === undefined) {
      reply.status(400);
      return { error: "not for us" };
    }
    reply.status(answer.status);
    return answer.body;
  }
}
