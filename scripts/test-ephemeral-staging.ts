import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CACHE_CLASS_QUOTAS,
  CACHE_QUOTA_BYTES,
  CacheIntegrityError,
  CachePolicyError,
  acquireCacheEntry,
  cacheEntryPath,
  collectFileEntries,
  contentDigest,
  ensureCacheCapacity,
  evictCache,
  markCacheEntriesProtected,
  modelCacheSpecifications,
  publishBuildCache,
  publishCacheEntry,
  recordDiskUsageSample,
  scanCache,
  validateRerankerChecksumManifest,
  verifyCacheEntry,
  writeBuildCacheMetadata,
} from "./ephemeral-staging/cache.ts";
import {
  cleanupInventoryResources,
  generateStagingOverrides,
  getHostQuarantine,
  heartbeatHostLock,
  heartbeatLease,
  loadRunInventory,
  parseNvidiaSmiOutput,
  runWatchdog,
  startRun,
  validateComposeConfig,
  validateGitSha,
  validateRunIdentity,
  verifyCleanupEvidence,
  verifyGpuIdentity,
  verifyPromotionGate,
  waitForGpuAvailability,
  acquireHostLock,
  releaseHostLock,
  buildStagingEnvironment,
  deriveRunPaths,
  quarantineHost,
  signCleanupEvidence,
  finalizeRun,
} from "./ephemeral-staging/runtime.ts";
import {
  approveBuildCachePublication,
  runSupervisedJob,
  sanitizeDiagnosticText,
  supervisorPreflight,
  verifyModelCache,
  writeSanitizedDiagnostic,
} from "./ephemeral-staging/supervisor.ts";
import {
  dockerBuildArgs,
  normalizeCacheBackend,
  parseArgs,
  parseMatrix,
  validateBuildArgs,
  validateCacheReference,
} from "./ci/build-image.ts";
import { sha256Text } from "./ephemeral-staging/util.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const IMAGE_DIGEST = `sha256:${"c".repeat(64)}`;

function withTemp<T>(prefix: string, callback: (root: string) => T): T {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeFile(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

void test("Cache mengambil, memverifikasi, dan memakai ulang artefak", () => {
  withTemp("ephemeral-cache-", (root) => {
    const cacheRoot = path.join(root, "cache");
    const spec = {
      className: "pip",
      key: "pip:py313:linux-amd64:hash",
      protectedBy: ["ref:staging"],
    };
    let fetchCount = 0;
    const first = acquireCacheEntry({
      cacheRoot,
      spec,
      fetch: (destination) => {
        fetchCount += 1;
        writeFile(path.join(destination, "wheel.whl"), "wheel-content");
      },
    });
    assert.equal(first.hit, false);
    assert.equal(first.fetched, true);
    assert.deepEqual(
      first.manifest?.files.map((file) => file.path),
      ["wheel.whl"],
    );
    const second = acquireCacheEntry({
      cacheRoot,
      spec,
      fetch: () => {
        fetchCount += 1;
        throw new Error("tidak boleh mengambil ulang");
      },
    });
    assert.equal(second.hit, true);
    assert.equal(fetchCount, 1);
    assert.equal(readFileSync(path.join(second.contentPath, "wheel.whl"), "utf8"), "wheel-content");
    const verified = verifyCacheEntry(cacheEntryPath(cacheRoot, "pip", spec.key), spec.key);
    assert.equal(verified.ok, true);
    assert.equal(scanCache(cacheRoot).byClass.pip > 0, true);
  });
});

void test("Cache mengkarantina entri rusak lalu mengambil ulang dan gagal jika verifikasi tetap gagal", () => {
  withTemp("ephemeral-cache-corrupt-", (root) => {
    const cacheRoot = path.join(root, "cache");
    const spec = {
      className: "models" as const,
      key: "mineru:test@rev",
      expectedFiles: [
        {
          path: "weights.bin",
          sizeBytes: 7,
          sha256: sha256Text("weights"),
        },
      ],
    };
    const acquired = acquireCacheEntry({
      cacheRoot,
      spec,
      fetch: (destination) => {
        writeFile(path.join(destination, "weights.bin"), "weights");
      },
    });
    assert.equal(acquired.hit, false);
    const entryDir = cacheEntryPath(cacheRoot, "models", spec.key);
    writeFile(path.join(entryDir, "content", "weights.bin"), "rusak!!");
    const refetched = acquireCacheEntry({
      cacheRoot,
      spec,
      fetch: (destination) => {
        writeFile(path.join(destination, "weights.bin"), "weights");
      },
    });
    assert.equal(refetched.hit, false);
    assert.equal(refetched.quarantinedPaths.length, 1);
    assert.equal(existsSync(refetched.quarantinedPaths[0] ?? ""), true);
    const entryDir2 = cacheEntryPath(cacheRoot, "models", spec.key);
    writeFile(path.join(entryDir2, "content", "weights.bin"), "salah!!");
    assert.throws(
      () =>
        acquireCacheEntry({
          cacheRoot,
          spec,
          fetch: (destination) => {
            writeFile(path.join(destination, "weights.bin"), "salah!!");
          },
        }),
      CacheIntegrityError,
    );
    const quarantineEntries = scanCache(cacheRoot);
    assert.equal(quarantineEntries.entryCount, 0);
  });
});

void test("Mode cold tidak membaca atau menulis cache bersama", () => {
  withTemp("ephemeral-cache-cold-", (root) => {
    const cacheRoot = path.join(root, "shared-cache");
    const coldRoot = path.join(root, "cold-run");
    const spec = { className: "npm", key: "npm:lock-hash" };
    acquireCacheEntry({
      cacheRoot,
      spec,
      fetch: (destination) => {
        writeFile(path.join(destination, "package.tgz"), "warm");
      },
    });
    const before = readFileSync(
      path.join(cacheEntryPath(cacheRoot, "npm", spec.key), "content", "package.tgz"),
      "utf8",
    );
    const cold = acquireCacheEntry({
      cacheRoot,
      coldRoot,
      mode: "cold",
      spec: { ...spec, key: "npm:lock-hash-cold" },
      fetch: (destination) => {
        writeFile(path.join(destination, "package.tgz"), "cold");
      },
    });
    assert.equal(cold.cold, true);
    assert.equal(cold.hit, false);
    assert.equal(
      readFileSync(
        path.join(cacheEntryPath(cacheRoot, "npm", spec.key), "content", "package.tgz"),
        "utf8",
      ),
      before,
    );
    assert.equal(existsSync(cacheEntryPath(cacheRoot, "npm", "npm:lock-hash-cold")), false);
    const second = acquireCacheEntry({
      cacheRoot,
      coldRoot,
      mode: "cold",
      spec: { ...spec, key: "npm:lock-hash-cold" },
      fetch: (destination) => {
        writeFile(path.join(destination, "package.tgz"), "cold-kedua");
      },
    });
    assert.equal(second.hit, false);
    assert.equal(second.fetched, true);
  });
});

void test("Publikasi cache menolak asal tidak tepercaya dan menerima supervisor", () => {
  withTemp("ephemeral-cache-publish-", (root) => {
    const cacheRoot = path.join(root, "cache");
    const source = path.join(root, "source");
    writeFile(path.join(source, "blob"), "payload");
    const spec = { className: "playwright", key: "playwright:chromium:linux" };
    assert.throws(
      () =>
        publishCacheEntry({
          cacheRoot,
          spec,
          sourceDir: source,
          origin: "runner",
        }),
      CachePolicyError,
    );
    assert.throws(
      () =>
        publishCacheEntry({
          cacheRoot,
          spec,
          sourceDir: source,
          origin: "pr",
        }),
      CachePolicyError,
    );
    const manifest = publishCacheEntry({
      cacheRoot,
      origin: "supervisor",
      spec,
      sourceDir: source,
    });
    assert.equal(manifest.key, spec.key);
    const verified = verifyCacheEntry(cacheEntryPath(cacheRoot, "playwright", spec.key), spec.key);
    assert.equal(verified.ok, true);
    const again = publishCacheEntry({
      cacheRoot,
      origin: "supervisor",
      spec,
      sourceDir: source,
    });
    assert.equal(contentDigest(again.files), contentDigest(manifest.files));
    assert.equal(
      markCacheEntriesProtected(cacheRoot, { keys: [spec.key], tagToAdd: "ref:main" }),
      1,
    );
    assert.ok(
      verifyCacheEntry(
        cacheEntryPath(cacheRoot, "playwright", spec.key),
        spec.key,
      ).manifest?.protectedBy.includes("ref:main"),
    );
  });
});

void test("LRU cache mulai pada 80 persen kuota dan melindungi main, staging, run aktif", () => {
  withTemp("ephemeral-cache-lru-", (root) => {
    const cacheRoot = path.join(root, "cache");
    const makeEntry = (key: string, content: string, protectedBy: string[], at: string) => {
      const source = path.join(root, `src-${key}`);
      writeFile(path.join(source, key), content);
      publishCacheEntry({
        cacheRoot,
        origin: "supervisor",
        spec: { className: "npm", key, protectedBy },
        sourceDir: source,
        now: () => new Date(at),
      });
    };
    makeEntry("protected-main", "x".repeat(100), ["ref:main"], "2026-01-01T00:00:00Z");
    makeEntry("protected-staging", "x".repeat(100), ["ref:staging"], "2026-01-02T00:00:00Z");
    makeEntry("protected-run", "x".repeat(100), ["run:run-1"], "2026-01-03T00:00:00Z");
    makeEntry("old-unprotected", "x".repeat(100), [], "2026-01-04T00:00:00Z");
    makeEntry("new-unprotected", "x".repeat(100), [], "2026-01-05T00:00:00Z");
    const stats = scanCache(cacheRoot);
    const total = stats.totalBytes;
    const result = evictCache({
      cacheRoot,
      quotaBytes: Math.floor(total / 0.8) - 100,
      activeRuns: ["run-1"],
    });
    assert.equal(result.started, true);
    const remaining = scanCache(cacheRoot).entries.map((entry) => entry.key);
    assert.ok(remaining.includes("protected-main"));
    assert.ok(remaining.includes("protected-staging"));
    assert.ok(remaining.includes("protected-run"));
    assert.ok(!remaining.includes("old-unprotected"));
    assert.equal(result.byClassBefore.npm, total);
    assert.equal(result.evicted.length, 1);
  });
});

void test("Kapasitas cache memeriksa ruang bebas 120 GiB dan dapat diblokir", () => {
  withTemp("ephemeral-cache-capacity-", (root) => {
    const cacheRoot = path.join(root, "cache");
    mkdirSync(cacheRoot, { recursive: true });
    const blocked = ensureCacheCapacity({
      cacheRoot,
      modelStorageRoot: root,
      minFreeBytes: 120 * 1024 ** 3,
      reservedTempBytes: 10 * 1024 ** 3,
      probe: () => ({ freeBytes: 125 * 1024 ** 3, totalBytes: 200 * 1024 ** 3, path: root }),
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason ?? "", /tidak cukup/);
    const allowed = ensureCacheCapacity({
      cacheRoot,
      modelStorageRoot: root,
      minFreeBytes: 120 * 1024 ** 3,
      reservedTempBytes: 10 * 1024 ** 3,
      probe: () => ({ freeBytes: 140 * 1024 ** 3, totalBytes: 200 * 1024 ** 3, path: root }),
    });
    assert.equal(allowed.ok, true);
    const peak = recordDiskUsageSample({
      stateFile: path.join(root, "peak.json"),
      modelStorageRoot: root,
      probe: () => ({ freeBytes: 140 * 1024 ** 3, totalBytes: 200 * 1024 ** 3, path: root }),
    });
    assert.equal(peak.peakUsedBytes, 60 * 1024 ** 3);
    assert.equal(CACHE_QUOTA_BYTES, 200 * 1024 ** 3);
    assert.equal(CACHE_CLASS_QUOTAS.models + CACHE_CLASS_QUOTAS.oci, 160 * 1024 ** 3);
  });
});

void test("Lock model dan manifest reranker divalidasi termasuk checksum", () => {
  withTemp("ephemeral-models-", (root) => {
    const lockPath = path.join(root, "models.lock.json");
    const files = {
      "config.json": { bytes: 2, sha256: sha256Text("{}") },
      "model.safetensors": { bytes: 4, sha256: sha256Text("data") },
    };
    writeFile(
      lockPath,
      JSON.stringify({
        ollama: { "gemma4:26b": { digest: "d".repeat(64), size: 12345 } },
        mineru: {
          "opendatalab/MinerU-4_models_torch": "e".repeat(40),
          files: { "Layout/model.bin": { bytes: 3, sha256: sha256Text("abc") } },
        },
        reranker: {
          repository: "https://huggingface.co/BAAI/bge-reranker-v2-m3",
          revision: "f".repeat(40),
        },
      }),
    );
    const withoutManifest = modelCacheSpecifications(lockPath, {
      requireRerankerManifest: true,
    });
    assert.equal(withoutManifest.ok, false);
    assert.ok(withoutManifest.errors.some((error) => error.includes("reranker")));
    const manifest = { files };
    assert.equal(validateRerankerChecksumManifest(manifest).ok, true);
    assert.equal(
      validateRerankerChecksumManifest({ files: { "../x": { bytes: 1, sha256: "a".repeat(64) } } })
        .ok,
      false,
    );
    const result = modelCacheSpecifications(lockPath, {
      rerankerManifest: manifest,
      requireRerankerManifest: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.specs.length, 3);
    const missing = verifyModelCache(path.join(root, "cache"), {
      lockPath,
      rerankerManifest: manifest,
      requireRerankerManifest: true,
      requireEntries: true,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.missing.length, 3);
  });
});

void test("Ekspor cache build terikat provenance, digest target, dan pemeriksaan", () => {
  withTemp("ephemeral-build-cache-", (root) => {
    const cacheRoot = path.join(root, "cache");
    const quarantineRoot = path.join(root, "quarantine");
    const exportDir = path.join(quarantineRoot, "oci-export");
    writeFile(path.join(exportDir, "blobs", "sha256", "abc"), "layer");
    const metadataPath = path.join(quarantineRoot, "build.metadata.json");
    const provenance = {
      runId: "run-123",
      runAttempt: "2",
      sha: SHA_A,
      target: {
        id: "systems/platform/api/Dockerfile#final",
        dockerfile: "systems/platform/api/Dockerfile",
        target: "final",
        platform: "linux/amd64",
        slug: "platform-api",
      },
      imageTag: "gemastik-ci-platform-api:sha",
      imageDigest: IMAGE_DIGEST,
      cacheBackend: "server",
      cacheRef: "localhost:5000/gemastik-cache/platform-api",
    };
    writeBuildCacheMetadata({
      metadataPath,
      status: "success",
      provenance,
      exportDir,
    });
    const expected = {
      runId: "run-123",
      runAttempt: "2",
      sha: SHA_A,
      targetId: provenance.target.id,
      platform: "linux/amd64",
      imageDigest: IMAGE_DIGEST,
    };
    assert.throws(
      () =>
        publishBuildCache({
          cacheRoot,
          quarantineRoot,
          metadataPath,
          checksPassed: false,
          expected,
        }),
      CachePolicyError,
    );
    assert.throws(
      () =>
        publishBuildCache({
          cacheRoot,
          quarantineRoot,
          metadataPath,
          checksPassed: true,
          checks: [
            { name: "trivy", result: "failure" },
            { name: "e2e", result: "success" },
          ],
          expected,
        }),
      CachePolicyError,
    );
    assert.throws(
      () =>
        publishBuildCache({
          cacheRoot,
          quarantineRoot,
          metadataPath,
          checksPassed: true,
          expected: { ...expected, sha: SHA_B },
        }),
      CachePolicyError,
    );
    const manifest = publishBuildCache({
      cacheRoot,
      quarantineRoot,
      metadataPath,
      checksPassed: true,
      checks: [{ name: "trivy", result: "success" }],
      expected,
    });
    assert.equal(manifest.className, "oci");
    assert.ok(manifest.protectedBy.includes("ref:staging"));
    assert.ok(manifest.protectedBy.includes(`sha:${SHA_A}`));
    assert.equal(manifest.source.digest, contentDigest(collectFileEntries(exportDir)));
    writeFile(path.join(exportDir, "blobs", "sha256", "abc"), "layer-rusak");
    assert.throws(
      () =>
        publishBuildCache({
          cacheRoot,
          quarantineRoot,
          metadataPath,
          checksPassed: true,
          checks: [{ name: "trivy", result: "success" }],
          expected,
        }),
      CacheIntegrityError,
    );
    const forbidden = path.join(quarantineRoot, "forbidden");
    writeFile(path.join(forbidden, "tests", "secret.test.ts"), "data");
    assert.throws(
      () =>
        writeBuildCacheMetadata({
          metadataPath: path.join(quarantineRoot, "forbidden.json"),
          status: "success",
          provenance,
          exportDir: forbidden,
        }),
      CachePolicyError,
    );
    const secretExport = path.join(quarantineRoot, "secret");
    writeFile(path.join(secretExport, ".env"), "SECRET=1");
    assert.throws(
      () =>
        writeBuildCacheMetadata({
          metadataPath: path.join(quarantineRoot, "secret.json"),
          status: "success",
          provenance,
          exportDir: secretExport,
        }),
      CachePolicyError,
    );
  });
});

void test("Identitas run, inventaris, kunci host, dan provisioning dicatat sebelum dibuat", () => {
  withTemp("ephemeral-runtime-", (root) => {
    assert.equal(validateGitSha(SHA_A), SHA_A);
    assert.throws(() => validateGitSha("abc"));
    assert.throws(() => validateRunIdentity("run/1", 1));
    const identity = validateRunIdentity("run_42", 3);
    assert.equal(identity.runKey, "run_42-3");
    const seenDuringCreate: boolean[] = [];
    const stateRoot = path.join(root, "state");
    const workRoot = path.join(root, "runs");
    const started = startRun({
      stateRoot,
      workRoot,
      repoRoot: process.cwd(),
      runId: "run_42",
      runAttempt: 3,
      sha: SHA_A,
      backend: {
        provision(context) {
          seenDuringCreate.push(existsSync(context.inventoryFile));
          context.registerResource("container", "staging-container-1");
          const inventory = loadRunInventory(stateRoot, identity.runKey);
          assert.ok(inventory?.resources.some((item) => item.id === "staging-container-1"));
        },
      },
    });
    assert.deepEqual(seenDuringCreate, [true]);
    assert.equal(started.paths.runRoot, path.join(workRoot, "run_42-3"));
    assert.equal(
      readFileSync(path.join(started.environment.envFile), "utf8").includes("pf="),
      false,
    );
    assert.equal(existsSync(started.paths.aiPlaneHome), true);
    const inventory = loadRunInventory(stateRoot, identity.runKey);
    assert.ok(inventory);
    assert.equal(inventory.status, "ready");
    assert.equal(
      inventory.resources.some((item) => item.kind === "directory"),
      true,
    );
    heartbeatLease(started.inventoryFile, { ttlMs: 60_000 });
    heartbeatHostLock(started.hostLock, 60_000);
    assert.throws(() => acquireHostLock({ stateRoot, runKey: "run_lain-1" }));
    releaseHostLock(started.hostLock);
    const lock = acquireHostLock({ stateRoot, runKey: "run_lain-1" });
    releaseHostLock(lock);
    assert.equal(existsSync(started.overrides.overrideFiles["main"] ?? ""), true);
    assert.ok(
      readFileSync(started.overrides.overrideFiles["ollama"] ?? "", "utf8").includes(
        "staging-ollama",
      ),
    );
    assert.ok(
      started.overrides.files.every((file) => !file.projectName.includes("gemastik_default")),
    );
  });
});

void test("Host karantina memblokir provisioning baru", () => {
  withTemp("ephemeral-quarantine-", (root) => {
    const stateRoot = path.join(root, "state");
    quarantineHost({
      stateRoot,
      identity: validateRunIdentity("99", 1),
      sha: SHA_A,
      reason: "residu",
      residue: ["container:x"],
    });
    assert.equal(getHostQuarantine(stateRoot)?.reason, "residu");
    assert.throws(
      () =>
        startRun({
          stateRoot,
          workRoot: path.join(root, "runs"),
          runId: "100",
          runAttempt: 1,
          sha: SHA_B,
        }),
      /dikarantina/,
    );
  });
});

void test("Validasi Compose menolak socket host, mount terlarang, dan data produksi", () => {
  withTemp("ephemeral-compose-", (root) => {
    const runRoot = path.join(root, "run-root");
    const cacheRoot = path.join(root, "cache");
    mkdirSync(runRoot, { recursive: true });
    mkdirSync(cacheRoot, { recursive: true });
    const base = {
      name: "gemastik-run-1",
      services: {
        app: {
          image: "example:1",
          volumes: [
            {
              type: "bind",
              source: path.join(runRoot, "checkout"),
              target: "/app",
              read_only: true,
            },
            {
              type: "bind",
              source: path.join(cacheRoot, "models"),
              target: "/models",
              read_only: true,
            },
          ],
        },
      },
    };
    const valid = validateComposeConfig(base, {
      runRoot,
      approvedReadOnlyCacheRoots: [cacheRoot],
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.bindMounts.length, 2);
    const dockerSock = validateComposeConfig(
      {
        services: {
          app: {
            volumes: [
              { type: "bind", source: "/var/run/docker.sock", target: "/var/run/docker.sock" },
            ],
          },
        },
      },
      { runRoot, approvedReadOnlyCacheRoots: [cacheRoot] },
    );
    assert.equal(dockerSock.ok, false);
    const outside = validateComposeConfig(
      {
        services: {
          app: {
            volumes: [{ type: "bind", source: "/etc/passwd", target: "/etc/passwd" }],
          },
        },
      },
      { runRoot, approvedReadOnlyCacheRoots: [cacheRoot] },
    );
    assert.equal(outside.ok, false);
    const writableCache = validateComposeConfig(
      {
        services: {
          app: {
            volumes: [
              {
                type: "bind",
                source: path.join(cacheRoot, "models"),
                target: "/models",
                read_only: false,
              },
            ],
          },
        },
      },
      { runRoot, approvedReadOnlyCacheRoots: [cacheRoot] },
    );
    assert.equal(writableCache.ok, false);
    const privileged = validateComposeConfig(
      { services: { app: { privileged: true } } },
      { runRoot, approvedReadOnlyCacheRoots: [cacheRoot] },
    );
    assert.equal(privileged.ok, false);
    const hostNet = validateComposeConfig(
      { services: { app: { network_mode: "host" } } },
      { runRoot, approvedReadOnlyCacheRoots: [cacheRoot] },
    );
    assert.equal(hostNet.ok, false);
    const prodData = validateComposeConfig(
      {
        services: {
          app: {
            volumes: [
              {
                type: "bind",
                source: "/mnt/model-storage/prod-model",
                target: "/models",
                read_only: true,
              },
            ],
          },
        },
      },
      { runRoot, approvedReadOnlyCacheRoots: [] },
    );
    assert.equal(prodData.ok, false);
    const external = validateComposeConfig(
      { services: { app: {} }, networks: { prod: { external: true } } },
      { runRoot, approvedReadOnlyCacheRoots: [cacheRoot] },
    );
    assert.equal(external.ok, false);
  });
});

void test("Override staging memakai nama unik dan lingkungan sintetis", () => {
  withTemp("ephemeral-overrides-", (root) => {
    const identity = validateRunIdentity("777", 2);
    const paths = deriveRunPaths({
      stateRoot: path.join(root, "state"),
      workRoot: path.join(root, "runs"),
      identity,
    });
    mkdirSync(paths.configDir, { recursive: true });
    const environment = buildStagingEnvironment({
      identity,
      paths,
      sha: SHA_A,
      cacheRoot: path.join(root, "cache"),
    });
    assert.ok(environment.secrets.postgresPassword.length >= 32);
    assert.notEqual(environment.secrets.postgresPassword, "govagent");
    assert.equal(environment.databaseNames.platform.includes("777-2"), true);
    const overrides = generateStagingOverrides({
      repoRoot: process.cwd(),
      paths,
      identity,
      environment,
    });
    assert.equal(overrides.files.length, 5);
    const main = readFileSync(overrides.overrideFiles["main"] ?? "", "utf8");
    assert.ok(main.includes("gemastik-777-2"));
    const platform = readFileSync(overrides.overrideFiles["platform"] ?? "", "utf8");
    assert.ok(platform.includes("platform_postgres_data"));
    assert.ok(platform.includes("platform_seaweedfs_data"));
    assert.ok(platform.includes("gemastik-777-2-platform_platform_postgres_data"));
    assert.ok(!platform.includes("gemastik_default"));
  });
});

void test("Preflight GPU menunggu terbatas dan memverifikasi identitas", () => {
  const output = [
    "0, GPU-aaaa, NVIDIA GeForce RTX 3090, 24576, 1000, 23576",
    "1, GPU-bbbb, NVIDIA GeForce RTX 3090, 24576, 20000, 4576",
  ].join("\n");
  const parsed = parseNvidiaSmiOutput(output);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1]?.memoryFreeMiB, 4576);
  let calls = 0;
  const busy = waitForGpuAvailability({
    requiredDeviceIds: ["1"],
    minFreeMemoryMiB: 8192,
    waitTimeoutMs: 100,
    pollIntervalMs: 50,
    probe: () => {
      calls += 1;
      return output;
    },
    sleep: () => undefined,
    now: (() => {
      let now = 0;
      return () => {
        const current = now;
        now += 60;
        return current;
      };
    })(),
  });
  assert.equal(busy.ok, false);
  assert.match(busy.reason ?? "", /sibuk/);
  assert.ok(calls >= 2);
  const ok = waitForGpuAvailability({
    requiredDeviceIds: ["0"],
    minFreeMemoryMiB: 8192,
    probe: () => output,
    sleep: () => undefined,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.selected[0]?.uuid, "GPU-aaaa");
  const firstGpu = parsed[0];
  assert.ok(firstGpu);
  const mismatch = verifyGpuIdentity([firstGpu], [{ ...firstGpu, uuid: "GPU-zzzz" }]);
  assert.equal(mismatch.ok, false);
  assert.throws(() =>
    waitForGpuAvailability({
      requiredDeviceIds: ["all"],
      minFreeMemoryMiB: 1024,
      probe: () => output,
    }),
  );
});

void test("Cleanup idempoten menghapus hanya resource run, menjaga path terlindungi, dan menandatangani bukti", () => {
  withTemp("ephemeral-cleanup-", (root) => {
    const stateRoot = path.join(root, "state");
    const workRoot = path.join(root, "runs");
    const protectedPath = path.join(root, "protected-cache");
    mkdirSync(protectedPath, { recursive: true });
    writeFile(path.join(protectedPath, "keep"), "trusted");
    const removed: string[] = [];
    const started = startRun({
      stateRoot,
      workRoot,
      runId: "500",
      runAttempt: 1,
      sha: SHA_A,
      backend: {
        provision(context) {
          context.registerResource("container", "container-run-500");
          context.registerResource("network", "network-run-500");
        },
      },
    });
    writeFile(path.join(started.paths.workDir, "artifact.txt"), "data");
    const inventory = loadRunInventory(stateRoot, started.identity.runKey);
    assert.ok(inventory);
    const adapter = {
      removeContainer: (name: string) => {
        removed.push(`container:${name}`);
        return true;
      },
      removeNetwork: (name: string) => {
        removed.push(`network:${name}`);
        return true;
      },
      resourceExists: () => false,
      listRunResources: () => [],
    };
    const first = cleanupInventoryResources({
      inventory,
      adapter,
      protectedPaths: [protectedPath],
    });
    assert.equal(first.ok, true);
    assert.equal(existsSync(started.paths.runRoot), false);
    assert.equal(readFileSync(path.join(protectedPath, "keep"), "utf8"), "trusted");
    assert.ok(removed.includes("container:container-run-500"));
    const second = cleanupInventoryResources({
      inventory,
      adapter,
      protectedPaths: [protectedPath],
    });
    assert.equal(second.ok, true);
    assert.equal(existsSync(started.paths.runRoot), false);
    releaseHostLock(started.hostLock);
    const finalized = finalizeRun({
      stateRoot,
      runKey: started.identity.runKey,
      signingKey: "kunci-rahasia-uji",
      adapter,
      protectedPaths: [protectedPath],
    });
    assert.equal(finalized.cleanup.ok, true);
    assert.equal(finalized.evidence.ok, true);
    assert.equal(
      verifyCleanupEvidence(finalized.evidence, "kunci-rahasia-uji", {
        runId: "500",
        runAttempt: "1",
        sha: SHA_A,
      }).ok,
      true,
    );
    assert.equal(
      verifyCleanupEvidence(finalized.evidence, "kunci-salah", {
        runId: "500",
        runAttempt: "1",
        sha: SHA_A,
      }).ok,
      false,
    );
    assert.equal(
      verifyCleanupEvidence(finalized.evidence, "kunci-rahasia-uji", {
        runId: "500",
        runAttempt: "1",
        sha: SHA_B,
      }).ok,
      false,
    );
    const payload = {
      schemaVersion: 1 as const,
      runId: "500",
      runAttempt: "1",
      runKey: "500-1",
      sha: SHA_A,
      cleanupAttempt: 2,
      cleanedAt: new Date().toISOString(),
      ok: true,
      residue: [],
      protectedIntact: true,
      inventoryDigest: finalized.evidence.inventoryDigest,
      removedCount: 0,
    };
    writeFile(
      path.join(stateRoot, "evidence", "500-1.json"),
      JSON.stringify(signCleanupEvidence(payload, "kunci-rahasia-uji")),
    );
    const gate = verifyPromotionGate({
      stateRoot,
      runId: "500",
      runAttempt: "1",
      sha: SHA_A,
      signingKey: "kunci-rahasia-uji",
      checks: [{ name: "trivy", result: "success" }],
    });
    assert.equal(gate.ok, false);
    assert.ok(gate.errors.some((error) => error.includes("percobaan ulang")));
  });
});

void test("Watchdog membersihkan lease kedaluwarsa dan direktori yatim", () => {
  withTemp("ephemeral-watchdog-", (root) => {
    const stateRoot = path.join(root, "state");
    const workRoot = path.join(root, "runs");
    let current = new Date("2026-01-01T00:00:00Z");
    const started = startRun({
      stateRoot,
      workRoot,
      runId: "600",
      runAttempt: 1,
      sha: SHA_A,
      now: () => current,
      ttlMs: 1000,
    });
    releaseHostLock(started.hostLock);
    const orphan = path.join(workRoot, "orphan-1-1");
    writeFile(
      path.join(orphan, ".ephemeral-run.json"),
      JSON.stringify({ schemaVersion: 1, runKey: "orphan-1-1", marker: "ephemeral-staging-run" }),
    );
    current = new Date("2026-01-01T01:00:00Z");
    const report = runWatchdog({
      stateRoot,
      workRoot,
      signingKey: "watchdog-key",
      now: () => current,
    });
    assert.equal(report.expired.includes("600-1"), true);
    assert.equal(report.cleaned.includes("600-1"), true);
    assert.equal(report.orphanDirectoriesRemoved.length, 1);
    assert.equal(existsSync(started.paths.runRoot), false);
    assert.equal(existsSync(orphan), false);
    const evidence = verifyCleanupEvidence(
      JSON.parse(readFileSync(path.join(stateRoot, "evidence", "600-1.json"), "utf8")),
      "watchdog-key",
      { runId: "600", runAttempt: "1", sha: SHA_A },
    );
    assert.equal(evidence.ok, true);
  });
});

void test("Supervisor selalu finalisasi saat job gagal dan hanya izinkan promosi bila semua sukses", () => {
  withTemp("ephemeral-supervisor-", (root) => {
    const stateRoot = path.join(root, "state");
    const workRoot = path.join(root, "runs");
    const common = {
      stateRoot,
      workRoot,
      repoRoot: process.cwd(),
      signingKey: "supervisor-key",
      runAttempt: 1,
      sha: SHA_A,
      backend: {
        provision: () => undefined,
      },
      cleanupAdapter: {
        removeContainer: () => true,
        removeNetwork: () => true,
        resourceExists: () => false,
        listRunResources: () => [],
      },
    };
    const failed = runSupervisedJob({
      ...common,
      runId: "700",
      execute: () => {
        throw new Error("e2e gagal");
      },
    });
    assert.equal(failed.promotionAllowed, false);
    assert.equal(failed.cleanup.ok, true);
    assert.equal(failed.evidence.ok, true);
    assert.equal(existsSync(path.join(workRoot, "700-1")), false);
    const gate = verifyPromotionGate({
      stateRoot,
      runId: "700",
      runAttempt: "1",
      sha: SHA_A,
      signingKey: "supervisor-key",
      checks: [{ name: "e2e", result: "success" }],
    });
    assert.equal(gate.ok, true);
    assert.equal(
      verifyPromotionGate({
        stateRoot,
        runId: "700",
        runAttempt: "1",
        sha: SHA_A,
        signingKey: "supervisor-key",
        checks: [{ name: "e2e", result: "failure" }],
      }).ok,
      false,
    );
    const ok = runSupervisedJob({
      ...common,
      runId: "701",
      execute: () => ({
        checks: [
          { name: "build", result: "success" },
          { name: "trivy", result: "success" },
        ],
      }),
    });
    assert.equal(ok.promotionAllowed, true);
    assert.equal(ok.cleanup.ok, true);
    assert.throws(() =>
      approveBuildCachePublication({
        cacheRoot: path.join(root, "cache"),
        quarantineRoot: path.join(root, "quarantine"),
        metadataPath: path.join(root, "metadata.json"),
        checksPassed: false,
        expected: {
          runId: "701",
          runAttempt: "1",
          sha: SHA_A,
          targetId: "dockerfile#final",
          platform: "linux/amd64",
          imageDigest: IMAGE_DIGEST,
        },
      }),
    );
  });
});

void test("Diagnostik disanitasi dari rahasia, token, dan cookie", () => {
  const text = [
    "password=rahasia123",
    "Authorization: Bearer tok-abc",
    "Cookie: session=abc; lain=def",
    "postgres://user:pass@db.internal/app",
    ["token ", "ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"].join(""),
    "nilai khusus SUPER-SECRET",
    ["-----BEGIN ", "PRIVATE KEY", "-----", "abcd", "-----END ", "PRIVATE KEY", "-----"].join("\n"),
  ].join("\n");
  const clean = sanitizeDiagnosticText(text, { secrets: ["SUPER-SECRET"] });
  assert.equal(clean.includes("rahasia123"), false);
  assert.equal(clean.includes("tok-abc"), false);
  assert.equal(clean.includes("session=abc"), false);
  assert.equal(clean.includes("user:pass"), false);
  assert.equal(clean.includes("ghp_abcdefghijklmnopqrstuvwxyz"), false);
  assert.equal(clean.includes("SUPER-SECRET"), false);
  assert.equal(clean.includes("BEGIN PRIVATE KEY"), false);
  assert.ok(clean.includes("[REDACTED]"));
  withTemp("ephemeral-diagnostic-", (root) => {
    const logFile = writeSanitizedDiagnostic({
      directory: root,
      name: "job log",
      content: text,
      secrets: ["SUPER-SECRET"],
    });
    const stored = readFileSync(logFile, "utf8");
    assert.equal(stored.includes("SUPER-SECRET"), false);
    assert.equal(stored.includes("rahasia123"), false);
  });
});

void test("Preflight supervisor memeriksa karantina host dan kapasitas", () => {
  withTemp("ephemeral-preflight-", (root) => {
    const cacheRoot = path.join(root, "cache");
    mkdirSync(cacheRoot, { recursive: true });
    const stateRoot = path.join(root, "state");
    const ok = supervisorPreflight({
      cacheRoot,
      modelStorageRoot: root,
      stateRoot,
      probe: () => ({ freeBytes: 200 * 1024 ** 3, totalBytes: 300 * 1024 ** 3, path: root }),
    });
    assert.equal(ok.ok, true);
    quarantineHost({
      stateRoot,
      identity: validateRunIdentity("800", 1),
      sha: SHA_A,
      reason: "residu uji",
    });
    const blocked = supervisorPreflight({
      cacheRoot,
      modelStorageRoot: root,
      stateRoot,
      probe: () => ({ freeBytes: 200 * 1024 ** 3, totalBytes: 300 * 1024 ** 3, path: root }),
    });
    assert.equal(blocked.ok, false);
  });
});

void test("Opsi backend cache build-image mempertahankan gha dan mendukung server", () => {
  const matrix = parseMatrix(
    JSON.stringify({
      dockerfile: "systems/platform/api/Dockerfile",
      target: "final",
      context: ".",
      platform: "linux/amd64",
      slug: "platform-api",
      services: "platform-api",
      args: JSON.stringify({ AI_PLANE_RELEASE_SHA: "${AI_PLANE_RELEASE_SHA}" }),
    }),
  );
  const baseOptions = {
    matrixJson: "{}",
    tag: "gemastik-ci:test",
    cacheBackend: "gha" as const,
    sha: SHA_A,
  };
  const gha = dockerBuildArgs(baseOptions, matrix);
  assert.ok(gha.args.includes("type=gha,scope=gemastik-platform-api-linux-amd64"));
  assert.ok(gha.args.includes("--cache-to"));
  assert.equal(normalizeCacheBackend("local"), "buildkit");
  const registry = dockerBuildArgs(
    {
      ...baseOptions,
      cacheBackend: "registry",
      cacheRef: "localhost:5000/gemastik/cache",
    },
    matrix,
  );
  assert.ok(registry.args.includes("--cache-to"));
  assert.ok(
    registry.args.some((arg) => arg.startsWith("type=registry,ref=localhost:5000/gemastik/cache")),
  );
  assert.throws(
    () => dockerBuildArgs({ ...baseOptions, cacheBackend: "registry" }, matrix),
    /cache-ref/,
  );
  withTemp("ephemeral-build-image-", (root) => {
    const quarantine = path.join(root, "quarantine");
    const server = dockerBuildArgs(
      {
        ...baseOptions,
        cacheBackend: "server",
        cacheRef: "localhost:5000/gemastik/cache",
        cacheDir: quarantine,
      },
      matrix,
    );
    assert.ok(server.args.some((arg) => arg.startsWith("type=registry,ref=localhost:5000")));
    assert.ok(
      server.args.some((arg) =>
        arg.startsWith(`type=local,dest=${path.join(quarantine, "platform-api-linux-amd64")}`),
      ),
    );
    assert.equal(
      server.cache.metadataPath,
      path.resolve(path.join(quarantine, "platform-api-linux-amd64.build-cache.json")),
    );
  });
  const parsed = parseArgs([
    "--matrix-json",
    "{}",
    "--tag",
    "image:test",
    "--cache-backend",
    "server",
    "--cache-ref",
    "localhost:5000/cache",
    "--cache-dir",
    "quarantine",
  ]);
  assert.equal(parsed.cacheBackend, "server");
  assert.equal(validateCacheReference("localhost:5000/a/b"), "localhost:5000/a/b");
  assert.throws(() => validateCacheReference("http://user:pass@host/x"));
  assert.equal(validateBuildArgs({ FOO: "bar" }).length, 0);
  assert.ok(validateBuildArgs({ API_TOKEN: "abc" }).length > 0);
  assert.ok(validateBuildArgs({ E2E: "true" }).length > 0);
  assert.ok(
    validateBuildArgs({
      VALUE: ["ghp", "_", "abcdefghijklmnopqrstuvwxyz0123456789"].join(""),
    }).length > 0,
  );
});
