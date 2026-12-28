import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { AuthUser } from "./types.js";
import {
  SocialPublishingError,
  SocialPublishingService,
  type SocialProvider,
} from "./social-publishing.js";

const providerSchema = z.enum(["instagram", "youtube"]);
const contentSchema = z.object({
  text: z.string().min(1).max(5000),
  mediaUrls: z.array(z.string().url()).max(10).optional(),
}).strict();

interface SocialPublishingRouteOptions {
  service: SocialPublishingService;
  requireAuth: RequestHandler;
  currentUser: (response: Response) => AuthUser;
}

export function createSocialPublishingRouter({
  service,
  requireAuth,
  currentUser,
}: SocialPublishingRouteOptions) {
  const router = express.Router();
  router.use(requireAuth);

  router.get("/status", async (_request, response) => {
    response.json(await service.capabilities(currentUser(response)));
  });

  router.get("/accounts", async (_request, response) => {
    response.json(await service.listAccounts(currentUser(response)));
  });

  router.post("/accounts/:provider/oauth", async (request, response) => {
    const provider = parseProvider(request);
    response.json(await service.startOAuth(currentUser(response), provider));
  });

  router.get("/oauth/:provider/callback", async (request, response) => {
    const provider = parseProvider(request);
    if (typeof request.query.error === "string") {
      throw new SocialPublishingError("The social provider declined account authorization.", 400);
    }
    const query = z.object({
      state: z.string().min(1).max(200),
      code: z.string().min(1).max(8192),
    }).safeParse(request.query);
    if (!query.success) throw new SocialPublishingError("OAuth callback is missing valid state or authorization code.");
    response.status(201).json(await service.completeOAuth(
      currentUser(response),
      provider,
      query.data.state,
      query.data.code,
    ));
  });

  router.delete("/accounts/:accountId", async (request, response) => {
    await service.disconnectAccount(currentUser(response), routeParam(request, "accountId"));
    response.json({ ok: true });
  });

  router.get("/posts", async (_request, response) => {
    response.json(await service.listPosts(currentUser(response)));
  });

  router.post("/posts", async (request, response) => {
    const parsed = z.object({
      accountId: z.string().min(1).max(100),
      content: contentSchema,
      scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
      idempotencyKey: z.string().min(8).max(160),
    }).strict().safeParse(request.body);
    if (!parsed.success) throw new SocialPublishingError("Provide a connected account, valid post content, and an idempotency key.");
    response.status(201).json(await service.createPost(currentUser(response), parsed.data));
  });

  router.patch("/posts/:postId", async (request, response) => {
    const parsed = z.object({
      content: contentSchema,
      scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
    }).strict().safeParse(request.body);
    if (!parsed.success) throw new SocialPublishingError("Provide valid post content and an optional future schedule.");
    response.json(await service.updatePost(currentUser(response), routeParam(request, "postId"), parsed.data));
  });

  router.post("/posts/:postId/approve", async (request, response) => {
    response.json(await service.approvePost(currentUser(response), routeParam(request, "postId")));
  });

  router.post("/posts/:postId/publish", async (request, response) => {
    const parsed = z.object({ idempotencyKey: z.string().min(8).max(160) }).strict().safeParse(request.body);
    if (!parsed.success) throw new SocialPublishingError("Provide an idempotency key to queue publication.");
    response.status(202).json(await service.queuePublication(
      currentUser(response),
      routeParam(request, "postId"),
      parsed.data.idempotencyKey,
    ));
  });

  router.get("/jobs", async (_request, response) => {
    response.json(await service.listJobs(currentUser(response)));
  });

  router.get("/analytics", async (_request, response) => {
    response.json(await service.analytics(currentUser(response)));
  });

  router.get("/admin/analytics", async (_request, response) => {
    response.json(await service.adminAnalytics(currentUser(response)));
  });

  router.post("/jobs/:jobId/process", async (request, response) => {
    const user = currentUser(response);
    const jobId = routeParam(request, "jobId");
    const jobs = await service.listJobs(user);
    if (!jobs.some((job) => job.id === jobId)) throw new SocialPublishingError("Publication job not found.", 404);
    response.json(await service.processPublicationJob(jobId));
  });

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (response.headersSent) return;
    if (error instanceof SocialPublishingError) {
      response.status(error.statusCode).json({ error: error.message });
      return;
    }
    next(error);
  });
  return router;
}

function parseProvider(request: Request): SocialProvider {
  const result = providerSchema.safeParse(request.params.provider);
  if (!result.success) throw new SocialPublishingError("Choose Instagram or YouTube.");
  return result.data;
}

function routeParam(request: Request, name: string): string {
  const value = request.params[name];
  return typeof value === "string" ? value : "";
}
