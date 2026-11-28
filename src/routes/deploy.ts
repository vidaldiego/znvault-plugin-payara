// Path: src/routes/deploy.ts
// Deployment routes - handles WAR file deployment via asadmin

import type { FastifyInstance } from 'fastify';
import type {
  DeployRequest,
  ChunkedDeployRequest,
  ChunkedDeployResponse,
} from '../types.js';
import type { RouteContext } from './types.js';
import { getErrorMessage } from '../utils/error.js';
import {
  checkDeploymentInProgress,
  DEPLOYMENT_ID_HEADER,
  EXPECTED_BASE_SHA256_HEADER,
  OUTAGE_OWNER_ID_HEADER,
  OUTAGE_CAPABILITY_HEADER,
  TARGET_CONTENT_SHA256_HEADER,
  deploymentMutationErrorStatus,
  resolveDeploymentId,
  resolveOutageOwnerId,
  resolveOutageCapability,
  resolveArtifactExpectation,
  resolveBinaryArtifactExpectation,
  validateDeployRequest,
  decodeFileContents,
} from './helpers.js';
import { outageCapabilitySha256, PREPARED_WAR_TTL_MS } from '../war-deployer.js';

/**
 * Register deployment routes
 *
 * Routes:
 * - POST /deploy - Apply file changes and deploy
 * - POST /deploy/full - Full WAR deployment (no diff)
 * - POST /deploy/upload - Upload complete WAR file
 * - POST /deploy/chunk - Chunked file upload
 * - GET /deploy/status - Check deployment status
 * - DELETE /deploy/chunk/:sessionId - Cancel chunked session
 */
export async function registerDeployRoutes(
  fastify: FastifyInstance,
  ctx: RouteContext
): Promise<void> {
  const { deployer, sessionStore, logger } = ctx;

  // These are separate routes so an older agent cannot interpret preparation
  // as an instruction to deploy.
  fastify.post<{ Body: Buffer | { sessionId: string } }>('/deploy/prepare', async (request, reply) => {
    const deploymentId = resolveDeploymentId(request.headers[DEPLOYMENT_ID_HEADER], reply);
    if (!deploymentId) return;

    try {
      let artifact;
      if (Buffer.isBuffer(request.body)) {
        artifact = resolveBinaryArtifactExpectation(
          request.headers[EXPECTED_BASE_SHA256_HEADER],
          request.headers[TARGET_CONTENT_SHA256_HEADER],
          reply,
        );
        if (!artifact) return;
        const candidate = await deployer.prepareWar(deploymentId, artifact, request.body);
        return { deploymentId, prepared: true, artifact: candidate, expiresInMs: PREPARED_WAR_TTL_MS };
      }

      const sessionId = request.body?.sessionId;
      const session = typeof sessionId === 'string' ? sessionStore.get(sessionId) : undefined;
      if (
        !session || session.deploymentId !== deploymentId || session.outageOwnerId
        || session.files.length !== session.expectedFiles
      ) {
        return reply.code(409).send({ error: 'Missing, incomplete, or unrelated WAR upload session' });
      }
      sessionStore.delete(session.id);
      const candidate = await deployer.prepareWar(deploymentId, session.artifact, {
        changes: decodeFileContents(session.files),
        deletions: session.deletions,
      });
      return { deploymentId, prepared: true, artifact: candidate, expiresInMs: PREPARED_WAR_TTL_MS };
    } catch (err) {
      logger.error({ err, deploymentId }, 'WAR preparation failed');
      return reply.code(deploymentMutationErrorStatus(err)).send({
        deploymentId,
        error: getErrorMessage(err),
      });
    }
  });

  fastify.post('/deploy/activate', async (request, reply) => {
    const deploymentId = resolveDeploymentId(request.headers[DEPLOYMENT_ID_HEADER], reply);
    if (!deploymentId || checkDeploymentInProgress(deployer, deploymentId, reply)) return;
    try {
      const result = await deployer.activatePreparedWar(deploymentId);
      const receipt = { deploymentId, ...result, completedAt: Date.now() };
      if (result.success && result.deployed === true) return receipt;
      return reply.code(500).send({ ...receipt, error: result.message });
    } catch (err) {
      logger.error({ err, deploymentId }, 'Prepared WAR deployment failed');
      return reply.code(deploymentMutationErrorStatus(err)).send({
        deploymentId,
        error: getErrorMessage(err),
      });
    }
  });

  fastify.delete<{ Params: { deploymentId: string } }>('/deploy/prepare/:deploymentId', async (request, reply) => {
    const deploymentId = resolveDeploymentId(request.params.deploymentId, reply);
    if (!deploymentId) return;
    await deployer.cancelPreparedWar(deploymentId);
    return reply.code(204).send();
  });

  /**
   * POST /deploy
   * Applies file changes and deploys WAR using asadmin deploy
   * Receives base64-encoded file contents for changed files
   */
  fastify.post<{ Body: DeployRequest }>('/deploy', async (request, reply) => {
    const {
      deploymentId: requestedDeploymentId,
      artifact: requestedArtifact,
      outageOwnerId: requestedOutageOwnerId,
      outageCapability: requestedOutageCapability,
      files,
      deletions,
    } = request.body;
    const deploymentId = resolveDeploymentId(
      requestedDeploymentId,
      reply,
      request.headers[DEPLOYMENT_ID_HEADER]
    );
    if (!deploymentId) return;
    const outageOwnerId = resolveOutageOwnerId(requestedOutageOwnerId, reply);
    if (requestedOutageOwnerId !== undefined && !outageOwnerId) return;
    const outageCapability = resolveOutageCapability(
      requestedOutageCapability,
      outageOwnerId,
      reply,
    );
    if (outageOwnerId && !outageCapability) return;

    // Validate request
    if (validateDeployRequest(request.body, reply)) {
      return;
    }
    const artifact = resolveArtifactExpectation(requestedArtifact, reply);
    if (!artifact) return;

    // Check if deployment is already in progress
    if (checkDeploymentInProgress(deployer, deploymentId, reply)) {
      return;
    }

    try {
      // Decode base64 file contents
      const changedFiles = decodeFileContents(files);

      logger.info({
        filesChanged: changedFiles.length,
        filesDeleted: deletions.length,
      }, 'Starting deployment via asadmin');

      // Deploy using asadmin deploy command (uses aggressive mode if configured)
      const result = outageOwnerId
        ? await deployer.applyChangesAuto(
            changedFiles,
            deletions,
            deploymentId,
            artifact,
            outageOwnerId,
            outageCapability,
          )
        : await deployer.applyChangesAuto(
            changedFiles,
            deletions,
            deploymentId,
            artifact,
          );

      const completedAt = Date.now();

      if (result.success && result.deployed === true) {
        return {
          status: 'deployed',
          deploymentId,
          completedAt,
          ...result,
        };
      } else {
        return reply.code(500).send({
          status: 'failed',
          deploymentId,
          error: 'Deployment failed',
          completedAt,
          ...result,
        });
      }
    } catch (err) {
      logger.error({ err }, 'Deployment failed');
      return reply.code(deploymentMutationErrorStatus(err)).send({
        error: 'Deployment failed',
        message: getErrorMessage(err),
        deploymentId,
      });
    }
  });

  /**
   * POST /deploy/full
   * Triggers a full WAR deployment using asadmin deploy (no diff)
   * In aggressive mode: undeploy → stop → kill → start → deploy
   */
  fastify.post<{
    Body?: { deploymentId?: string; artifact?: unknown; outageOwnerId?: unknown; outageCapability?: unknown };
  }>('/deploy/full', async (request, reply) => {
    const deploymentId = resolveDeploymentId(
      request.body?.deploymentId,
      reply,
      request.headers[DEPLOYMENT_ID_HEADER]
    );
    if (!deploymentId) return;
    const artifact = resolveArtifactExpectation(request.body?.artifact, reply);
    if (!artifact) return;
    const outageOwnerId = resolveOutageOwnerId(
      request.body?.outageOwnerId,
      reply,
    );
    if (request.body?.outageOwnerId !== undefined && !outageOwnerId) return;
    const outageCapability = resolveOutageCapability(
      request.body?.outageCapability,
      outageOwnerId,
      reply,
    );
    if (outageOwnerId && !outageCapability) return;

    if (checkDeploymentInProgress(deployer, deploymentId, reply)) {
      return;
    }

    try {
      logger.info('Starting full deployment via asadmin');

      // Use deployAuto which respects aggressive mode
      const result = outageOwnerId
        ? await deployer.deployAuto(deploymentId, artifact, outageOwnerId, outageCapability)
        : await deployer.deployAuto(deploymentId, artifact);
      const completedAt = Date.now();

      const response = {
        status: result.deployed ? 'deployed' : 'failed',
        deploymentId,
        message: result.deployed ? 'Full deployment successful' : 'Deployment failed',
        completedAt,
        deploymentTime: result.deploymentTime,
        deployed: result.deployed,
        applications: result.applications,
        appName: deployer.getAppName(),
        aggressiveMode: result.aggressiveMode,
        artifact: result.artifact,
        targetContentSha256: result.targetContentSha256,
      };
      return result.deployed
        ? response
        : reply.code(500).send(response);
    } catch (err) {
      logger.error({ err }, 'Full deployment failed');
      return reply.code(deploymentMutationErrorStatus(err)).send({
        error: 'Deployment failed',
        message: getErrorMessage(err),
        deploymentId,
        completedAt: Date.now(),
      });
    }
  });

  /**
   * POST /deploy/upload
   * Upload a complete WAR file for deployment
   * Used when server has no existing WAR to diff against
   *
   * Expects raw binary WAR file in request body
   * Content-Type: application/octet-stream
   */
  fastify.post<{ Body: Buffer }>('/deploy/upload', async (request, reply) => {
    const deploymentId = resolveDeploymentId(
      request.headers[DEPLOYMENT_ID_HEADER],
      reply
    );
    if (!deploymentId) return;
    const artifact = resolveBinaryArtifactExpectation(
      request.headers[EXPECTED_BASE_SHA256_HEADER],
      request.headers[TARGET_CONTENT_SHA256_HEADER],
      reply
    );
    if (!artifact) return;
    const requestedOutageOwnerId = request.headers[OUTAGE_OWNER_ID_HEADER];
    const outageOwnerId = resolveOutageOwnerId(requestedOutageOwnerId, reply);
    if (requestedOutageOwnerId !== undefined && !outageOwnerId) return;
    const outageCapability = resolveOutageCapability(
      request.headers[OUTAGE_CAPABILITY_HEADER],
      outageOwnerId,
      reply,
    );
    if (outageOwnerId && !outageCapability) return;

    if (checkDeploymentInProgress(deployer, deploymentId, reply)) {
      return;
    }

    try {
      // Get the uploaded WAR buffer
      const warBuffer = request.body;

      if (!warBuffer || warBuffer.length === 0) {
        return reply.code(400).send({
          error: 'Invalid request',
          message: 'No WAR file data received',
          deploymentId,
        });
      }

      // Write and deploy under one lease so concurrent uploads cannot replace
      // the artifact while asadmin is reading it.
      const result = outageOwnerId
        ? await deployer.deployUploadedWar(
            warBuffer,
            deploymentId,
            artifact,
            outageOwnerId,
            outageCapability,
          )
        : await deployer.deployUploadedWar(warBuffer, deploymentId, artifact);
      const completedAt = Date.now();

      if (result.deployed) {
        return {
          status: 'deployed',
          deploymentId,
          message: 'WAR uploaded and deployed successfully via asadmin',
          completedAt,
          size: warBuffer.length,
          deploymentTime: result.deploymentTime,
          deployed: true,
          applications: result.applications,
          appName: deployer.getAppName(),
          aggressiveMode: result.aggressiveMode,
          artifact: result.artifact,
          targetContentSha256: result.targetContentSha256,
        };
      } else {
        return reply.code(500).send({
          status: 'failed',
          deploymentId,
          error: 'Deployment failed',
          message: 'WAR uploaded but deployment via asadmin failed',
          completedAt,
          size: warBuffer.length,
          deploymentTime: result.deploymentTime,
          deployed: false,
          applications: result.applications,
        });
      }
    } catch (err) {
      logger.error({ err }, 'WAR upload failed');
      return reply.code(deploymentMutationErrorStatus(err)).send({
        error: 'WAR upload failed',
        message: getErrorMessage(err),
        deploymentId,
        completedAt: Date.now(),
      });
    }
  });

  /**
   * POST /deploy/chunk
   * Upload files in chunks for large deployments
   *
   * For first chunk: omit sessionId, include deletions and caller deploymentId
   * For subsequent chunks: include sessionId and repeat deploymentId exactly
   * For final chunk: set commit: true to apply all changes
   */
  fastify.post<{ Body: ChunkedDeployRequest }>('/deploy/chunk', async (request, reply) => {
    const {
      deploymentId: requestedDeploymentId,
      sessionId,
      files,
      deletions,
      expectedFiles,
      commit,
      artifact: requestedArtifact,
      outageOwnerId: requestedOutageOwnerId,
      outageCapability: requestedOutageCapability,
    } = request.body;

    // Validate caller ownership before decoding files, creating a session, or
    // attempting a deployment lock. Major 3 has no server-generated fallback.
    const deploymentId = resolveDeploymentId(
      requestedDeploymentId,
      reply,
      request.headers[DEPLOYMENT_ID_HEADER]
    );
    if (!deploymentId) return;
    const outageOwnerId = resolveOutageOwnerId(requestedOutageOwnerId, reply);
    if (requestedOutageOwnerId !== undefined && !outageOwnerId) return;
    const outageCapability = resolveOutageCapability(
      requestedOutageCapability,
      outageOwnerId,
      reply,
    );
    if (outageOwnerId && !outageCapability) return;
    const outageCapabilityHash = outageCapability
      ? outageCapabilitySha256(outageCapability)
      : undefined;

    // Validate request
    if (!Array.isArray(files)) {
      return reply.code(400).send({
        error: 'Invalid request',
        message: 'files must be an array',
      });
    }

    // Get or create session
    let session;
    if (sessionId) {
      // Continue existing session
      session = sessionStore.get(sessionId);
      if (!session) {
        return reply.code(404).send({
          error: 'Session not found',
          message: `Session ${sessionId} not found or expired`,
        });
      }
      if (deploymentId !== session.deploymentId) {
        return reply.code(409).send({
          error: 'Chunk deployment identity mismatch',
          message: 'The chunk session belongs to a different deployment operation.',
          deploymentId: session.deploymentId,
          requestedDeploymentId: deploymentId,
          sameOperation: false,
        });
      }
      if (outageOwnerId !== session.outageOwnerId) {
        return reply.code(409).send({
          error: 'Chunk outage owner mismatch',
          message: 'The chunk session belongs to a different fleet-outage owner.',
          deploymentId: session.deploymentId,
          sameOperation: false,
        });
      }
      if (outageCapabilityHash !== session.outageCapabilitySha256) {
        return reply.code(409).send({
          error: 'Chunk outage capability mismatch',
          message: 'The chunk session belongs to a different fleet-outage capability.',
          deploymentId: session.deploymentId,
          sameOperation: false,
        });
      }
      if (requestedArtifact !== undefined) {
        const artifact = resolveArtifactExpectation(requestedArtifact, reply);
        if (!artifact) return;
        if (
          artifact.expectedBaseSha256 !== session.artifact.expectedBaseSha256
          || artifact.targetContentSha256 !== session.artifact.targetContentSha256
        ) {
          return reply.code(409).send({
            error: 'Chunk artifact identity mismatch',
            message: 'The chunk session is bound to a different artifact operation.',
            deploymentId: session.deploymentId,
            sameOperation: false,
          });
        }
      }
      // Add files to existing session
      sessionStore.addFiles(sessionId, files);
    } else {
      const artifact = resolveArtifactExpectation(requestedArtifact, reply);
      if (!artifact) return;
      // Create new session (automatically cleans up old sessions)
      session = outageOwnerId
        ? sessionStore.create(
            deletions ?? [],
            expectedFiles,
            deploymentId,
            artifact,
            outageOwnerId,
            outageCapabilityHash,
          )
        : sessionStore.create(
            deletions ?? [],
            expectedFiles,
            deploymentId,
            artifact,
          );
      // Add initial files
      sessionStore.addFiles(session.id, files);
    }

    // Re-fetch session to get updated file count
    session = sessionStore.get(session.id)!;

    const response: ChunkedDeployResponse = {
      deploymentId,
      sessionId: session.id,
      filesReceived: session.files.length,
      committed: false,
    };

    // If commit requested, apply all changes using asadmin deploy
    if (commit) {
      // Check if deployment is already in progress
      if (checkDeploymentInProgress(deployer, deploymentId, reply)) {
        return;
      }

      try {
        // Decode all base64 file contents
        const changedFiles = decodeFileContents(session.files);

        logger.info({
          sessionId: session.id,
          filesChanged: changedFiles.length,
          filesDeleted: session.deletions.length,
        }, 'Committing chunked deployment via asadmin');

        // Deploy using asadmin deploy command (uses aggressive mode if configured)
        const result = session.outageOwnerId
          ? await deployer.applyChangesAuto(
              changedFiles,
              session.deletions,
              deploymentId,
              session.artifact,
              session.outageOwnerId,
              outageCapability,
            )
          : await deployer.applyChangesAuto(
              changedFiles,
              session.deletions,
              deploymentId,
              session.artifact,
            );
        const completedAt = Date.now();

        // Clean up session
        sessionStore.delete(session.id);

        response.committed = true;
        response.completedAt = completedAt;
        response.result = result;
      } catch (err) {
        // Clean up session on error
        sessionStore.delete(session.id);

        logger.error({ err, sessionId: session.id }, 'Chunked deployment failed');
        return reply.code(deploymentMutationErrorStatus(err)).send({
          error: 'Deployment failed',
          message: getErrorMessage(err),
          deploymentId,
          completedAt: Date.now(),
        });
      }
    }

    return response;
  });

  /**
   * GET /deploy/status
   * Check current deployment status - used for polling long-running deployments
   */
  fastify.get('/deploy/status', async (request, reply) => {
    const appName = deployer.getAppName();
    const busyResponse = (
      lock: Awaited<ReturnType<typeof deployer.getDeploymentLockStatus>>
    ) => {
      const deployStatus = deployer.getDeploymentStatus();
      return {
        deploying: true,
        deploymentId: deployStatus.deploymentId ?? lock.data?.deploymentId,
        startedAt: deployStatus.startedAt,
        currentStep: deployStatus.currentStep ?? lock.data?.step,
        elapsedMs: deployStatus.startedAt ? Date.now() - deployStatus.startedAt : undefined,
        lastResult: deployStatus.lastResult,
        lastDeploymentId: deployStatus.lastDeploymentId,
        lastCompletedAt: deployStatus.lastCompletedAt,
        appDeployed: false,
        appName,
        healthy: false,
        running: false,
        bootDeployment: ctx.payara.getBootDeploymentStatus(appName),
        deploymentLock: {
          locked: lock.locked,
          stale: lock.stale ?? false,
          deploymentId: lock.data?.deploymentId,
          step: lock.data?.step,
        },
      };
    };

    try {
      const initialLock = await deployer.getDeploymentLockStatus();
      if (initialLock.locked || initialLock.stale) {
        return busyResponse(initialLock);
      }
      const stableDeployStatus = deployer.getDeploymentStatus();

      try {
        return await deployer.withReadOnlyDeploymentFileLock(
          `deploy-status:${appName}`,
          'verify',
          async () => {
            const deployStatus = stableDeployStatus;
            const appDeployed = await deployer.isAppDeployed();
            const payaraStatus = await ctx.payara.getStatus(true);
            await ctx.payara.readBootDeploymentStatus(appName);
            const bootDeployment = ctx.payara.getBootDeploymentStatus(appName);
            const fenceHealthy =
              bootDeployment.phase === 'ready'
              && !bootDeployment.mutationOutcomeUnknown;

            return {
              deploying: deployStatus.deploying,
              deploymentId: deployStatus.deploymentId,
              startedAt: deployStatus.startedAt,
              currentStep: deployStatus.currentStep,
              elapsedMs: deployStatus.startedAt
                ? Date.now() - deployStatus.startedAt
                : undefined,
              lastResult: deployStatus.lastResult,
              lastDeploymentId: deployStatus.lastDeploymentId,
              lastCompletedAt: deployStatus.lastCompletedAt,
              appDeployed,
              appName,
              healthy:
                !deployStatus.deploying
                && !ctx.payara.isMutationInProgress()
                && payaraStatus.healthy
                && payaraStatus.running
                && appDeployed
                && fenceHealthy,
              running: payaraStatus.running,
              bootDeployment,
              deploymentLock: { locked: false, stale: false },
            };
          }
        );
      } catch (err) {
        const racedLock = await deployer.getDeploymentLockStatus();
        const message = getErrorMessage(err);
        if (
          racedLock.locked
          || racedLock.stale
          || message.includes('Deployment already in progress')
          || message.includes('Unable to acquire deployment lock')
        ) {
          return busyResponse(racedLock.locked || racedLock.stale
            ? racedLock
            : { locked: true });
        }
        throw err;
      }
    } catch (err) {
      logger.error({ err }, 'Failed to get deployment status');
      return reply.code(500).send({
        error: 'Failed to get deployment status',
        message: getErrorMessage(err),
      });
    }
  });

  /**
   * DELETE /deploy/chunk/:sessionId
   * Cancel a chunked deployment session
   */
  fastify.delete<{ Params: { sessionId: string } }>('/deploy/chunk/:sessionId', async (request, reply) => {
    const { sessionId } = request.params;

    if (sessionStore.delete(sessionId)) {
      logger.info({ sessionId }, 'Chunked deployment session cancelled');
      return { status: 'cancelled', sessionId };
    }

    return reply.code(404).send({
      error: 'Session not found',
      message: `Session ${sessionId} not found`,
    });
  });
}
