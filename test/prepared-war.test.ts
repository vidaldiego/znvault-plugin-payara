import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import Fastify from 'fastify';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { DeploymentJournal } from '../src/deployment-journal.js';
import { prepareHostWar } from '../src/cli/commands/deploy.js';
import { registerRoutes } from '../src/routes.js';
import type { PayaraManager } from '../src/payara-manager.js';
import { calculateWarContentSha256, calculateWarEntryHashes, readLocalWarArtifactSnapshot, WarDeployer } from '../src/war-deployer.js';

function war(value: string): Buffer {
  const zip = new AdmZip();
  zip.addFile('WEB-INF/version.txt', Buffer.from(value));
  return zip.toBuffer();
}

it('verifies a delta before changing the live WAR and rejects a stale base on activation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prepared-war-test-'));
  const path = join(dir, 'app.war');
  const base = war('old');
  const target = war('new');
  const drifted = war('another release');
  const deploymentId = randomUUID();
  const server = Fastify();
  const token = 'local-test-only-payara-auth-token';
  const enterPayara = vi.fn(async (_label: string, run: () => Promise<unknown>) => run());
  const payara = {
    withMutationLease: enterPayara,
    reconcileDurableMutationQuarantine: vi.fn(async () => undefined),
  } as unknown as PayaraManager;
  const deployer = new WarDeployer({
    deploymentLockPath: join(dir, 'deploy.lock'), preparedStopReceiptPath: false,
    warPath: path, appName: 'TestApp', payara, logger: pino({ level: 'silent' }),
    aggressiveMode: true,
  });
  try {
    await writeFile(path, base);
    const artifact = {
      expectedBaseSha256: createHash('sha256').update(base).digest('hex'),
      targetContentSha256: calculateWarContentSha256(calculateWarEntryHashes(target)),
    };
    const prepared = await deployer.prepareWar(deploymentId, artifact, {
      changes: [{ path: 'WEB-INF/version.txt', content: Buffer.from('new') }],
      deletions: [],
    });
    expect(prepared.contentSha256).toBe(artifact.targetContentSha256);
    expect(await readFile(path)).toEqual(base);
    expect(enterPayara).not.toHaveBeenCalled();

    await writeFile(path, drifted);
    await registerRoutes(server, payara, deployer, pino({ level: 'silent' }), token);
    const response = await server.inject({
      method: 'POST',
      url: '/deploy/activate',
      headers: { authorization: `Bearer ${token}`, 'x-znvault-deployment-id': deploymentId },
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      deploymentId, success: false, deployed: false,
      error: expect.stringContaining('ARTIFACT_BASE_DRIFT'),
    });
    expect(await readFile(path)).toEqual(drifted);
    await expect(deployer.activatePreparedWar(deploymentId)).rejects.toThrow('PREPARED_WAR_MISSING');
  } finally {
    await deployer.cancelPreparedWar(deploymentId);
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});


it.each([
  { mode: 'full upload, hot deployment', aggressiveMode: false, force: true },
  { mode: 'delta, hot deployment', aggressiveMode: false, force: false },
  { mode: 'delta, full restart', aggressiveMode: true, force: false },
])('prepares and activates a WAR over authenticated HTTP ($mode)', async ({ aggressiveMode, force }) => {
  const dir = await mkdtemp(join(tmpdir(), 'prepared-war-http-test-'));
  const path = join(dir, 'app.war');
  const candidatePath = join(dir, 'candidate.war');
  const token = 'local-test-only-payara-auth-token';
  const base = war('old');
  const target = war('new');
  const logger = pino({ level: 'silent' });
  const deploy = vi.fn(async () => ({ deployed: true, applications: ['TestApp'] }));
  const deployFresh = vi.fn(async () => ({
    outcome: 'agent-deployed', deployed: true, applications: ['TestApp'],
  }));
  const payara = {
    withMutationLease: async (_label: string, run: () => Promise<unknown>) => run(),
    reconcileDurableMutationQuarantine: async () => undefined,
    assertArtifactMutationAllowed: async () => 'epoch-1',
    assertArtifactMutationEpochCurrent: async () => undefined,
    isRunning: async () => true,
    getStatus: async () => ({ healthy: true, running: true }),
    readBootDeploymentStatus: async () => undefined,
    getBootDeploymentStatus: () => ({ phase: 'ready', mutationOutcomeUnknown: false }),
    prepareAggressiveRestart: async () => true,
    aggressiveStop: async () => undefined,
    safeStart: async () => undefined,
    reconcilePostStartDeployment: deployFresh,
    deploy,
    listApplications: async () => ['TestApp'],
  } as unknown as PayaraManager;
  const deployer = new WarDeployer({
    deploymentLockPath: join(dir, 'deploy.lock'), preparedStopReceiptPath: false,
    warPath: path, appName: 'TestApp', payara, logger, aggressiveMode,
  });
  Object.assign(deployer, { journal: new DeploymentJournal(logger, join(dir, 'journal.json')) });
  const server = Fastify();
  let candidate: Awaited<ReturnType<typeof prepareHostWar>> | undefined;
  try {
    await writeFile(candidatePath, target);
    if (!force) await writeFile(path, base);
    await server.register(
      async fastify => registerRoutes(fastify, payara, deployer, logger, token),
      { prefix: '/plugins/payara' },
    );
    await server.listen({ host: '127.0.0.1', port: 0 });
    const address = server.server.address();
    if (!address || typeof address === 'string') throw new Error('No test listener');
    const snapshot = await readLocalWarArtifactSnapshot(candidatePath);

    candidate = await prepareHostWar('127.0.0.1', address.port, false, token, snapshot, force);
    expect(deploy).not.toHaveBeenCalled();
    expect(deployFresh).not.toHaveBeenCalled();
    if (force) {
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(await readFile(path)).toEqual(base);
    }

    const staged = (await readdir(dir)).find(entry => entry.startsWith('.app.war.prepare-war-'));
    if (!staged) throw new Error('Expected a staged WAR in the same filesystem');
    const stagedInode = await stat(join(dir, staged, 'candidate'));

    const result = await candidate.activate();
    expect(result).toMatchObject({ success: true, result: { deployed: true } });
    expect(deployer.getDeploymentStatus().lastResult).toMatchObject({
      filesChanged: result.result?.filesChanged,
      filesDeleted: result.result?.filesDeleted,
    });
    expect(result.result?.artifact?.contentSha256).toBe(snapshot.contentSha256);
    expect(calculateWarEntryHashes(await readFile(path))).toEqual(snapshot.hashes);
    expect((await stat(path)).ino).toBe(stagedInode.ino);
    expect(await readdir(dir)).not.toContain(staged);
    if (force) expect(result.result?.artifact?.sha256).toBe(snapshot.sha256);
    expect(deploy).toHaveBeenCalledTimes(aggressiveMode ? 0 : 1);
    expect(deployFresh).toHaveBeenCalledTimes(aggressiveMode ? 1 : 0);
  } finally {
    await candidate?.cancel();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
