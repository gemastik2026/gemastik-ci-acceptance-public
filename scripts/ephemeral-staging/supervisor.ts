import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  CacheError,
  ensureCacheCapacity,
  modelCacheSpecifications,
  publishBuildCache,
  verifyCacheEntry,
  cacheEntryPath,
} from "./cache.ts";
import type {
  BuildCheckResult,
  CacheManifest,
  DiskSpaceProbe,
  EnsureCacheCapacityResult,
} from "./cache.ts";
import {
  RuntimeError,
  createDockerCleanupAdapter,
  createDockerRuntimeBackend,
  defaultCommandRunner,
  finalizeRun,
  finishRun,
  getHostQuarantine,
  loadRunInventory,
  makeSigningKey,
  preparationOnlyBackend,
  runWatchdog,
  startRun,
  validateRunIdentity,
  verifyCleanupEvidenceFile,
  verifyPromotionGate,
} from "./runtime.ts";
import type {
  CleanupAdapter,
  CleanupEvidence,
  CleanupResult,
  CommandRunner,
  FinishRunOptions,
  HostLockHandle,
  RuntimeBackend,
  StartRunOptions,
  StartedRun,
  WatchdogReport,
} from "./runtime.ts";
import {
  atomicWriteFile,
  canonicalJson,
  ensureDir,
  isRecord,
  isUnknownArray,
  readJsonFile,
  safeJoin,
} from "./util.ts";

export interface SupervisorHostConfig {
  stateRoot: string;
  workRoot: string;
  repoRoot?: string | undefined;
  cacheRoot?: string | undefined;
  modelStorageRoot?: string | undefined;
  signingKey: string;
  runner?: CommandRunner | undefined;
  cleanupAdapter?: CleanupAdapter | undefined;
  backend?: RuntimeBackend | undefined;
  now?: (() => Date) | undefined;
}

function requireSigningKey(options: SupervisorHostConfig): string {
  if (!options.signingKey) throw new RuntimeError("Kunci penandatangan supervisor wajib diisi");
  return options.signingKey;
}

export interface SupervisorPreflightOptions {
  cacheRoot: string;
  modelStorageRoot?: string | undefined;
  modelsLockPath?: string | undefined;
  rerankerManifest?: unknown;
  requireRerankerManifest?: boolean | undefined;
  requireModelCache?: boolean | undefined;
  reservedTempBytes?: number | undefined;
  activeRuns?: string[] | undefined;
  protectedTags?: string[] | undefined;
  mode?: "warm" | "cold" | undefined;
  stateRoot?: string | undefined;
  probe?: DiskSpaceProbe | undefined;
}

export interface SupervisorPreflightResult {
  ok: boolean;
  errors: string[];
  capacity?: EnsureCacheCapacityResult | undefined;
  models: {
    ok: boolean;
    checked: number;
    missing: string[];
    errors: string[];
  };
  hostQuarantine: ReturnType<typeof getHostQuarantine>;
}

export function verifyModelCache(
  cacheRoot: string,
  options: {
    lockPath: string;
    rerankerManifest?: unknown;
    requireRerankerManifest?: boolean | undefined;
    requireEntries?: boolean | undefined;
  },
): {
  ok: boolean;
  checked: number;
  missing: string[];
  errors: string[];
} {
  const specsResult = modelCacheSpecifications(options.lockPath, {
    rerankerManifest: options.rerankerManifest,
    requireRerankerManifest: options.requireRerankerManifest,
  });
  const errors = [...specsResult.errors];
  const missing: string[] = [];
  let checked = 0;
  for (const spec of specsResult.specs) {
    checked += 1;
    const entryDir = cacheEntryPath(cacheRoot, "models", spec.key);
    if (!existsSync(entryDir)) {
      missing.push(spec.key);
      if (options.requireEntries) errors.push(`Artefak model belum ada di cache: ${spec.key}`);
      continue;
    }
    const verified = verifyCacheEntry(entryDir, spec.key);
    if (!verified.ok || !verified.manifest) {
      errors.push(`Cache model rusak untuk ${spec.key}: ${verified.errors.join("; ")}`);
      continue;
    }
    const expected = spec.expectedFiles;
    if (expected) {
      const manifestFiles = new Map(verified.manifest.files.map((file) => [file.path, file]));
      if (manifestFiles.size !== expected.length) {
        errors.push(`Jumlah berkas cache model tidak cocok untuk ${spec.key}`);
      }
      for (const file of expected) {
        const actual = manifestFiles.get(file.path);
        if (!actual || actual.sizeBytes !== file.sizeBytes || actual.sha256 !== file.sha256) {
          errors.push(`Berkas cache model tidak cocok untuk ${spec.key}: ${file.path}`);
        }
      }
    }
    const expectedDigest = spec.source?.digest;
    const expectedRevision = spec.source?.revision;
    if (expectedDigest && verified.manifest.source.digest !== expectedDigest) {
      errors.push(`Digest sumber cache model tidak cocok untuk ${spec.key}`);
    }
    if (expectedRevision && verified.manifest.source.revision !== expectedRevision) {
      errors.push(`Revisi sumber cache model tidak cocok untuk ${spec.key}`);
    }
    const expectedMetadata = spec.expectedMetadata;
    if (expectedMetadata) {
      const metadata = verified.manifest.source.metadata;
      if (!isRecord(metadata)) {
        errors.push(`Metadata sumber cache model hilang untuk ${spec.key}`);
      } else {
        for (const [key, value] of Object.entries(expectedMetadata)) {
          if (canonicalJson(metadata[key]) !== canonicalJson(value)) {
            errors.push(`Metadata sumber cache model tidak cocok (${key}) untuk ${spec.key}`);
          }
        }
      }
    }
  }
  return { ok: errors.length === 0, checked, missing, errors };
}

export function supervisorPreflight(
  options: SupervisorPreflightOptions,
): SupervisorPreflightResult {
  const errors: string[] = [];
  const hostQuarantine = options.stateRoot ? getHostQuarantine(options.stateRoot) : null;
  if (hostQuarantine) {
    errors.push(`Host dikarantina: ${hostQuarantine.reason}`);
  }
  let capacity: EnsureCacheCapacityResult | undefined;
  if (options.mode !== "cold") {
    capacity = ensureCacheCapacity({
      cacheRoot: options.cacheRoot,
      modelStorageRoot: options.modelStorageRoot,
      reservedTempBytes: options.reservedTempBytes,
      activeRuns: options.activeRuns,
      protectedTags: options.protectedTags,
      mode: options.mode,
      probe: options.probe,
    });
    if (!capacity.ok) errors.push(capacity.reason ?? "Kapasitas cache tidak mencukupi");
  }
  let models: {
    ok: boolean;
    checked: number;
    missing: string[];
    errors: string[];
  } = { ok: true, checked: 0, missing: [], errors: [] };
  if (options.modelsLockPath) {
    models = verifyModelCache(options.cacheRoot, {
      lockPath: options.modelsLockPath,
      rerankerManifest: options.rerankerManifest,
      requireRerankerManifest: options.requireRerankerManifest,
      requireEntries: options.requireModelCache,
    });
    if (!models.ok) errors.push(...models.errors);
  }
  return {
    ok: errors.length === 0,
    errors,
    capacity,
    models,
    hostQuarantine,
  };
}

export function startSupervisedRun(options: SupervisorHostConfig & StartRunOptions): StartedRun {
  requireSigningKey(options);
  return startRun({
    ...options,
    backend:
      options.backend ??
      (process.env["EPHEMERAL_STAGING_PREPARE_ONLY"] === "1"
        ? preparationOnlyBackend
        : createDockerRuntimeBackend()),
    runner: options.runner ?? defaultCommandRunner,
  });
}

export interface SupervisedJobOutcome {
  checks: BuildCheckResult[];
  error?: string | undefined;
}

export interface RunSupervisedJobOptions extends SupervisorHostConfig, StartRunOptions {
  execute: (started: StartedRun) => SupervisedJobOutcome;
  publishBuildCache?: boolean | undefined;
  buildMetadataPath?: string | undefined;
  expectedBuild?:
    | {
        targetId: string;
        platform: string;
        imageDigest: string;
      }
    | undefined;
  protectedPaths?: string[] | undefined;
  skipStart?: boolean | undefined;
}

export interface SupervisedJobResult {
  started?: StartedRun | undefined;
  checks: BuildCheckResult[];
  jobError?: string | undefined;
  evidence: CleanupEvidence;
  evidenceFile: string;
  cleanup: CleanupResult;
  publishedCacheKeys: string[];
  promotionAllowed: boolean;
}

export function runSupervisedJob(options: RunSupervisedJobOptions): SupervisedJobResult {
  requireSigningKey(options);
  const identity = validateRunIdentity(options.runId, options.runAttempt);
  const adapter =
    options.cleanupAdapter ??
    createDockerCleanupAdapter({ runner: options.runner ?? defaultCommandRunner });
  let started: StartedRun | undefined;
  let checks: BuildCheckResult[] = [];
  let jobError: string | undefined;
  try {
    started = startSupervisedRun(options);
    const outcome = options.execute(started);
    checks = outcome.checks;
    jobError = outcome.error;
  } catch (error) {
    jobError = error instanceof Error ? error.message : String(error);
    checks = [{ name: "provision-or-execute", result: "failure" }];
  }
  const runKey = identity.runKey;
  const existingInventory = loadRunInventory(options.stateRoot, runKey);
  if (!started && !existingInventory) {
    throw new RuntimeError(
      `Run tidak dapat dimulai dan tidak ada resource yang perlu dibersihkan: ${jobError ?? "alasan tidak diketahui"}`,
    );
  }
  const checksPassed =
    jobError === undefined &&
    checks.length > 0 &&
    checks.every((item) => item.result === "success");
  let finish: ReturnType<typeof finishRun> | ReturnType<typeof finalizeRun>;
  try {
    const finishOptions: FinishRunOptions = {
      stateRoot: options.stateRoot,
      runKey,
      signingKey: options.signingKey,
      adapter,
      protectedPaths: options.protectedPaths,
      now: options.now,
      ...(started ? { hostLock: started.hostLock } : {}),
      checksPassed,
      checks,
      ...(options.publishBuildCache ? { publishBuildCache: true } : {}),
      ...(options.buildMetadataPath ? { buildMetadataPath: options.buildMetadataPath } : {}),
      ...(options.expectedBuild ? { expectedBuild: options.expectedBuild } : {}),
      ...(options.cacheRoot ? { cacheRoot: options.cacheRoot } : {}),
    };
    finish = finishRun(finishOptions);
  } catch (error) {
    const fallback = finalizeRun({
      stateRoot: options.stateRoot,
      runKey,
      signingKey: options.signingKey,
      adapter,
      protectedPaths: options.protectedPaths,
      now: options.now,
      ...(started ? { hostLock: started.hostLock } : {}),
    });
    finish = {
      ...fallback,
      publishedCacheKeys: [],
    };
    if (jobError === undefined) {
      jobError = error instanceof Error ? error.message : String(error);
    }
  }
  const publishedCacheKeys = "publishedCacheKeys" in finish ? finish.publishedCacheKeys : [];
  const promotionAllowed =
    jobError === undefined &&
    checks.length > 0 &&
    checks.every((check) => check.result === "success") &&
    finish.cleanup.ok;
  return {
    ...(started ? { started } : {}),
    checks,
    ...(jobError ? { jobError } : {}),
    evidence: finish.evidence,
    evidenceFile: finish.evidenceFile,
    cleanup: finish.cleanup,
    publishedCacheKeys,
    promotionAllowed,
  };
}

export function finalizeSupervisedRun(options: {
  stateRoot: string;
  runKey: string;
  signingKey: string;
  docker?: boolean | undefined;
  protectedPaths?: string[] | undefined;
  runner?: CommandRunner | undefined;
  now?: (() => Date) | undefined;
  hostLock?: HostLockHandle | undefined;
}): {
  evidence: CleanupEvidence;
  evidenceFile: string;
  cleanup: CleanupResult;
} {
  const adapter = options.docker
    ? createDockerCleanupAdapter({ runner: options.runner })
    : undefined;
  return finalizeRun({
    stateRoot: options.stateRoot,
    runKey: options.runKey,
    signingKey: options.signingKey,
    adapter,
    protectedPaths: options.protectedPaths,
    now: options.now,
    hostLock: options.hostLock,
  });
}

export function watchdogSupervisedRuns(
  options: SupervisorHostConfig & {
    workRoot: string;
    docker?: boolean | undefined;
    protectedPaths?: string[] | undefined;
  },
): WatchdogReport {
  requireSigningKey(options);
  const adapter =
    options.cleanupAdapter ??
    (options.docker ? createDockerCleanupAdapter({ runner: options.runner }) : undefined);
  return runWatchdog({
    stateRoot: options.stateRoot,
    signingKey: options.signingKey,
    adapter,
    workRoot: options.workRoot,
    protectedPaths: options.protectedPaths,
    now: options.now,
  });
}

export function verifySupervisedPromotion(options: {
  stateRoot: string;
  runId: string;
  runAttempt: string | number;
  sha: string;
  signingKey: string;
  checks: BuildCheckResult[];
  now?: (() => Date) | undefined;
}): { ok: boolean; errors: string[] } {
  const identity = validateRunIdentity(options.runId, options.runAttempt);
  const gate = verifyPromotionGate({
    stateRoot: options.stateRoot,
    runId: identity.runId,
    runAttempt: identity.runAttempt,
    sha: options.sha,
    signingKey: options.signingKey,
    checks: options.checks,
    now: options.now,
  });
  return { ok: gate.ok, errors: gate.errors };
}

export function approveBuildCachePublication(options: {
  cacheRoot: string;
  quarantineRoot: string;
  metadataPath: string;
  checksPassed: boolean;
  checks?: BuildCheckResult[] | undefined;
  expected: {
    runId: string;
    runAttempt: string;
    sha: string;
    targetId: string;
    platform: string;
    imageDigest: string;
  };
  stateRoot?: string | undefined;
  signingKey?: string | undefined;
  now?: (() => Date) | undefined;
  publisherId?: string | undefined;
}): CacheManifest {
  if (options.stateRoot && options.signingKey) {
    const verify = verifyCleanupEvidenceFile({
      stateRoot: options.stateRoot,
      runKey: `${options.expected.runId}-${options.expected.runAttempt}`,
      signingKey: options.signingKey,
      expected: {
        runId: options.expected.runId,
        runAttempt: options.expected.runAttempt,
        sha: options.expected.sha,
      },
    });
    if (!verify.ok) {
      throw new CacheError(`Bukti cleanup belum valid: ${verify.errors.join("; ")}`);
    }
  }
  return publishBuildCache(options);
}

export function sanitizeDiagnosticText(
  text: string,
  options: {
    secrets?: string[] | undefined;
    maxLength?: number | undefined;
  } = {},
): string {
  let sanitized = text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(
      /(\b(?:authorization|proxy-authorization)\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi,
      "$1[REDACTED]",
    )
    .replace(/(\b(?:cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/g, "$1[REDACTED]@")
    .replace(
      /((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|session[_-]?secret|authorization|credential)[A-Za-z0-9_-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/g,
      "[REDACTED_TOKEN]",
    );
  for (const secret of options.secrets ?? []) {
    if (!secret) continue;
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  const maxLength = options.maxLength ?? 64 * 1024;
  if (sanitized.length > maxLength) {
    sanitized = `${sanitized.slice(0, maxLength)}\n...[dipotong]`;
  }
  return sanitized;
}

export function writeSanitizedDiagnostic(options: {
  directory: string;
  name: string;
  content: string;
  secrets?: string[] | undefined;
  maxLength?: number | undefined;
}): string {
  const safeName = options.name.replace(/[^A-Za-z0-9_.-]+/g, "-");
  const file = safeJoin(options.directory, `${safeName}.log`);
  ensureDir(options.directory, 0o700);
  atomicWriteFile(
    file,
    sanitizeDiagnosticText(options.content, {
      secrets: options.secrets,
      maxLength: options.maxLength,
    }),
    { mode: 0o600 },
  );
  return file;
}

function parseCli(argv: string[]): {
  command: string;
  options: Record<string, string | boolean>;
} {
  const [command = "help", ...rest] = argv;
  const options: Record<string, string | boolean> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (!arg.startsWith("--")) throw new RuntimeError(`Argumen tidak dikenal: ${arg}`);
    const key = arg.slice(2);
    const next = rest[index + 1];
    if (next === undefined || next.startsWith("--")) {
      options[key] = true;
    } else {
      options[key] = next;
      index += 1;
    }
  }
  return { command, options };
}

function requiredOption(options: Record<string, string | boolean>, key: string): string {
  const value = options[key];
  if (typeof value !== "string" || !value) throw new RuntimeError(`Opsi --${key} wajib diisi`);
  return value;
}

function optionalOption(
  options: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

function signingKeyFromOptions(options: Record<string, string | boolean>): string {
  const envName = optionalOption(options, "signing-key-env");
  const file = optionalOption(options, "signing-key-file");
  if (envName) {
    const value = process.env[envName];
    if (!value) throw new RuntimeError(`Variabel lingkungan ${envName} kosong`);
    return value;
  }
  if (file) return makeSigningKey({ file });
  throw new RuntimeError("Sertakan --signing-key-file atau --signing-key-env");
}

function parseChecksOption(options: Record<string, string | boolean>): BuildCheckResult[] {
  const file = optionalOption(options, "checks-file");
  const rawText = optionalOption(options, "checks-json");
  let raw: unknown;
  if (file) {
    if (!existsSync(file)) throw new RuntimeError(`Berkas pemeriksaan tidak ditemukan: ${file}`);
    raw = readJsonFile(file);
  } else if (rawText) {
    raw = JSON.parse(rawText) as unknown;
  } else {
    return [];
  }
  const list = isRecord(raw) ? raw["checks"] : raw;
  if (!isUnknownArray(list)) throw new RuntimeError("Daftar pemeriksaan harus berupa array");
  return list
    .filter(isRecord)
    .map((item) => {
      const resultValue: BuildCheckResult["result"] =
        item["result"] === "success" ||
        item["result"] === "failure" ||
        item["result"] === "cancelled" ||
        item["result"] === "skipped"
          ? item["result"]
          : "failure";
      return {
        name: typeof item["name"] === "string" ? item["name"] : "",
        result: resultValue,
      };
    })
    .filter((item) => item.name.length > 0);
}

function supervisorUsage(): string {
  return [
    "Pemakaian: node scripts/ephemeral-staging/supervisor.ts <perintah> [opsi]",
    "Perintah:",
    "  preflight --cache-root <dir> --model-storage-root <dir> [--models-lock <path>] [--reranker-manifest <path>] [--require-models] [--state-root <dir>]",
    "  prepare --state-root <dir> --work-root <dir> --repo-root <dir> --run-id <id> --run-attempt <n> --sha <sha> --signing-key-file <path> [--base-sha <sha>] [--cache-root <dir>] [--cold] [--prepare-only]",
    "  start --state-root <dir> --work-root <dir> --repo-root <dir> --run-id <id> --run-attempt <n> --sha <sha> --signing-key-file <path> [--cold]",
    "  finalize --state-root <dir> --run-key <key> --signing-key-file <path> [--docker]",
    "  watchdog --state-root <dir> --work-root <dir> --signing-key-file <path> [--docker]",
    "  verify-cleanup --state-root <dir> --run-id <id> --run-attempt <n> --sha <sha> --signing-key-file <path>",
    "  verify-promotion --state-root <dir> --run-id <id> --run-attempt <n> --sha <sha> --signing-key-file <path> --checks-file <path>",
    "  sanitize --input <path> --output <path> [--secret <value>]",
  ].join("\n");
}

function supervisorCliMain(): void {
  const { command, options } = parseCli(process.argv.slice(2));
  if (command === "help" || options["help"] === true) {
    console.log(supervisorUsage());
    return;
  }
  const provisionDocker =
    command === "start" &&
    options["prepare-only"] !== true &&
    (options["docker"] === true ||
      options["provision"] === true ||
      process.env["EPHEMERAL_STAGING_PROVISION"] === "1");
  const cleanDocker =
    (command === "finalize" || command === "watchdog") && options["docker"] === true;
  if (provisionDocker || cleanDocker) {
    const socket = process.env["DOCKER_HOST"];
    if (!socket?.startsWith("unix:///") || process.env["DOCKER_CONTEXT"]) {
      throw new RuntimeError("Supervisor memerlukan socket Unix Docker staging yang eksplisit");
    }
    const info = defaultCommandRunner.run(
      "docker",
      ["--host", socket, "info", "--format", "{{range .SecurityOptions}}{{println .}}{{end}}"],
      { timeoutMs: 15_000 },
    );
    if (info.status !== 0 || !info.stdout.split(/\r?\n/).includes("name=rootless")) {
      throw new RuntimeError("Docker staging rootless tidak terverifikasi");
    }
  }
  if (command === "preflight") {
    const rerankerPath = optionalOption(options, "reranker-manifest");
    const result = supervisorPreflight({
      cacheRoot: requiredOption(options, "cache-root"),
      modelStorageRoot: requiredOption(options, "model-storage-root"),
      modelsLockPath: optionalOption(options, "models-lock"),
      ...(rerankerPath ? { rerankerManifest: readJsonFile(rerankerPath) } : {}),
      requireRerankerManifest: options["require-reranker-manifest"] === true,
      requireModelCache: options["require-models"] === true,
      stateRoot: optionalOption(options, "state-root"),
      mode: options["cold"] === true ? "cold" : "warm",
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "prepare" || command === "start") {
    signingKeyFromOptions(options);
    const stateRoot = requiredOption(options, "state-root");
    const workRoot = requiredOption(options, "work-root");
    const repoRoot = requiredOption(options, "repo-root");
    const started = startRun({
      stateRoot,
      workRoot,
      repoRoot,
      cacheRoot: optionalOption(options, "cache-root"),
      modelStorageRoot: optionalOption(options, "model-storage-root"),
      runId: requiredOption(options, "run-id"),
      runAttempt: requiredOption(options, "run-attempt"),
      sha: requiredOption(options, "sha"),
      baseSha: optionalOption(options, "base-sha"),
      owner: optionalOption(options, "owner"),
      mode: options["cold"] === true ? "cold" : "warm",
      backend: provisionDocker ? createDockerRuntimeBackend() : preparationOnlyBackend,
    });
    process.stdout.write(
      JSON.stringify(
        {
          runKey: started.identity.runKey,
          paths: started.paths,
          overrides: started.overrides.files,
          status: started.inventory.status,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (command === "finalize") {
    const signingKey = signingKeyFromOptions(options);
    const result = finalizeSupervisedRun({
      stateRoot: requiredOption(options, "state-root"),
      runKey: requiredOption(options, "run-key"),
      signingKey,
      docker: options["docker"] === true,
    });
    process.stdout.write(`${JSON.stringify(result.evidence, null, 2)}\n`);
    if (!result.cleanup.ok) process.exitCode = 1;
    return;
  }
  if (command === "watchdog") {
    const signingKey = signingKeyFromOptions(options);
    const report = watchdogSupervisedRuns({
      stateRoot: requiredOption(options, "state-root"),
      workRoot: requiredOption(options, "work-root"),
      signingKey,
      docker: options["docker"] === true,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.failed.length > 0 || report.errors.length > 0) process.exitCode = 1;
    return;
  }
  if (command === "verify-cleanup") {
    const signingKey = signingKeyFromOptions(options);
    const result = verifyCleanupEvidenceFile({
      stateRoot: requiredOption(options, "state-root"),
      runKey: `${requiredOption(options, "run-id")}-${requiredOption(options, "run-attempt")}`,
      signingKey,
      expected: {
        runId: requiredOption(options, "run-id"),
        runAttempt: requiredOption(options, "run-attempt"),
        sha: requiredOption(options, "sha"),
      },
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "verify-promotion") {
    const result = verifySupervisedPromotion({
      stateRoot: requiredOption(options, "state-root"),
      runId: requiredOption(options, "run-id"),
      runAttempt: requiredOption(options, "run-attempt"),
      sha: requiredOption(options, "sha"),
      signingKey: signingKeyFromOptions(options),
      checks: parseChecksOption(options),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "sanitize") {
    const input = requiredOption(options, "input");
    const output = requiredOption(options, "output");
    const secret = optionalOption(options, "secret");
    const sanitized = sanitizeDiagnosticText(readFileSync(input, "utf8"), {
      secrets: secret ? [secret] : [],
    });
    ensureDir(path.dirname(output));
    atomicWriteFile(output, sanitized, { mode: 0o600 });
    return;
  }
  throw new RuntimeError(`Perintah supervisor tidak dikenal: ${command}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    supervisorCliMain();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
