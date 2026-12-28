import { createHmac, timingSafeEqual } from "node:crypto";
import { BrokerError } from "./broker-request.ts";
import { canonicalJson, isRecord, isUnknownArray, sha256Text } from "./util.ts";

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const HEX_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface BrokerInventoryResource {
  kind: string;
  id: string;
}

export interface BrokerInventoryManifest {
  schemaVersion: 1;
  kind: "inventory-manifest";
  count: number;
  resources: BrokerInventoryResource[];
  digest: string;
}

export interface StagingEvidenceExpectation {
  repository: string;
  repositoryId: number;
  runId: string;
  runAttempt: string;
  runKey: string;
  candidateSha: string;
  expectedMainSha: string;
  correlationId: string;
  mode: "warm" | "cold";
  assignmentDigest: string;
  receiverVmName: string;
  gpuRuntimeName: string;
  expectedStagingJobId: number;
  runnerId: number;
  runnerLabel: string;
}

export interface BrokerCleanupEvidencePayload {
  schemaVersion: 1;
  runId: string;
  runAttempt: string;
  runKey: string;
  sha: string;
  repository: string;
  repositoryId: number;
  expectedMainSha: string;
  correlationId: string;
  mode: "warm" | "cold";
  promotionEnabled: boolean;
  jobId: number;
  runnerId: number;
  runnerLabel: string;
  cleanupAttempt: number;
  cleanedAt: string;
  ok: boolean;
  residue: string[];
  protectedIntact: boolean;
  inventoryDigest: string;
  removedCount: number;
  inventoryManifest: BrokerInventoryManifest;
}

export interface BrokerCleanupEvidence extends BrokerCleanupEvidencePayload {
  hmac: string;
}

function fail(message: string): never {
  throw new BrokerError(message);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label} wajib berupa objek`);
  return value;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) fail(`${label} wajib berupa string`);
  return value;
}

function requirePositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    fail(`${label} wajib berupa bilangan bulat positif`);
  }
  return value;
}

function requireSha(value: unknown, label: string): string {
  const text = requireString(value, label);
  if (!SHA_PATTERN.test(text)) fail(`${label} wajib berupa SHA commit penuh`);
  return text;
}

function requireHexDigest(value: unknown, label: string): string {
  const text = requireString(value, label);
  if (!HEX_DIGEST_PATTERN.test(text)) fail(`${label} wajib berupa digest heksadesimal 64 karakter`);
  return text;
}

function requireCorrelationId(value: unknown, label: string): string {
  const text = requireString(value, label);
  if (!CORRELATION_ID_PATTERN.test(text)) fail(`${label} tidak valid`);
  return text;
}

function hmacHex(text: string, secret: string): string {
  if (!secret) fail("Kunci penandatangan bukti broker wajib diisi");
  return createHmac("sha256", secret).update(text).digest("hex");
}

function constantTimeHex(actual: unknown, expected: string, label: string): string {
  if (typeof actual !== "string" || !HEX_DIGEST_PATTERN.test(actual)) {
    fail(`${label} tidak valid`);
  }
  const left = Buffer.from(actual, "hex");
  const right = Buffer.from(expected, "hex");
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    fail(`${label} tidak cocok`);
  }
  return actual;
}

export function createBrokerInventoryManifest(
  resourcesInput: readonly BrokerInventoryResource[],
): BrokerInventoryManifest {
  const seen = new Set<string>();
  const normalized: BrokerInventoryResource[] = [];
  for (const entry of resourcesInput) {
    const kind = requireString(entry.kind, "inventory.kind");
    const id = requireString(entry.id, "inventory.id");
    const key = `${kind}\u0000${id}`;
    if (seen.has(key)) fail(`Resource inventaris duplikat: ${kind}:${id}`);
    seen.add(key);
    normalized.push({ kind, id });
  }
  normalized.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind.localeCompare(right.kind);
    return left.id.localeCompare(right.id);
  });
  return {
    schemaVersion: 1,
    kind: "inventory-manifest",
    count: normalized.length,
    resources: normalized,
    digest: sha256Text(canonicalJson(normalized)),
  };
}

function normalizeStagingRunId(value: unknown, label: string): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return requireString(value, label);
}

function validateBuildEvidence(
  rawBuild: unknown,
  label: string,
): { expectedTargets: string[]; actual: Record<string, unknown>[] } {
  const build = requireRecord(rawBuild, `${label}.build`);
  const expectedTargetsRaw = build["expectedTargets"];
  if (!isUnknownArray(expectedTargetsRaw) || expectedTargetsRaw.length === 0) {
    fail(`${label}.build.expectedTargets wajib berisi target`);
  }
  const expectedTargets: string[] = [];
  for (const entry of expectedTargetsRaw) {
    const target = requireString(entry, `${label}.build.expectedTargets`);
    if (expectedTargets.includes(target)) fail(`${label}.build.expectedTargets duplikat`);
    expectedTargets.push(target);
  }
  const actualRaw = build["actual"];
  if (!isUnknownArray(actualRaw) || actualRaw.length === 0) {
    fail(`${label}.build.actual wajib berisi hasil build`);
  }
  const actual: Record<string, unknown>[] = [];
  const actualTargets = new Set<string>();
  for (const entryRaw of actualRaw) {
    const entry = requireRecord(entryRaw, `${label}.build.actual`);
    const target = requireString(entry["target"], `${label}.build.actual.target`);
    if (actualTargets.has(target)) fail(`${label}.build.actual.target duplikat: ${target}`);
    actualTargets.add(target);
    const digest = requireString(entry["digest"], `${label}.build.actual.digest`);
    if (!DIGEST_PATTERN.test(digest)) fail(`${label}.build.actual.digest tidak valid`);
    requireString(entry["platform"], `${label}.build.actual.platform`);
    actual.push(entry);
  }
  for (const target of expectedTargets) {
    if (!actualTargets.has(target)) fail(`${label}.build.actual tidak memuat target: ${target}`);
  }
  for (const target of actualTargets) {
    if (!expectedTargets.includes(target))
      fail(`${label}.build.actual memuat target asing: ${target}`);
  }
  return { expectedTargets, actual };
}

function validateChecks(rawChecks: unknown, label: string): void {
  if (!isUnknownArray(rawChecks) || rawChecks.length === 0) {
    fail(`${label}.checks wajib berisi pemeriksaan`);
  }
  const names = new Set<string>();
  for (const entryRaw of rawChecks) {
    const entry = requireRecord(entryRaw, `${label}.checks`);
    const name = requireString(entry["name"], `${label}.checks.name`);
    if (names.has(name)) fail(`${label}.checks.name duplikat: ${name}`);
    names.add(name);
    if (entry["status"] !== "success") {
      fail(`${label}.checks tidak sukses: ${name}`);
    }
  }
}

function validateModels(rawModels: unknown, label: string): void {
  if (!isUnknownArray(rawModels) || rawModels.length === 0) {
    fail(`${label}.models wajib berisi digest model`);
  }
  for (const entryRaw of rawModels) {
    const entry = requireRecord(entryRaw, `${label}.models`);
    requireString(entry["name"], `${label}.models.name`);
    const digest = requireString(entry["digest"], `${label}.models.digest`);
    if (!DIGEST_PATTERN.test(digest)) fail(`${label}.models.digest tidak valid`);
  }
}

export function validateStagingEvidence(
  input: unknown,
  expected: StagingEvidenceExpectation,
): Record<string, unknown> {
  const label = "Bukti staging";
  const raw = requireRecord(input, label);
  if (raw["kind"] !== "staging-evidence") fail(`${label}.kind tidak valid`);
  if (raw["version"] !== 1) fail(`${label}.version tidak didukung`);
  if (requireSha(raw["candidateSha"], `${label}.candidateSha`) !== expected.candidateSha) {
    fail(`${label}.candidateSha tidak cocok`);
  }
  if (requireSha(raw["expectedMainSha"], `${label}.expectedMainSha`) !== expected.expectedMainSha) {
    fail(`${label}.expectedMainSha tidak cocok`);
  }
  if (
    requireCorrelationId(raw["correlationId"], `${label}.correlationId`) !== expected.correlationId
  ) {
    fail(`${label}.correlationId tidak cocok`);
  }
  if (requireString(raw["repository"], `${label}.repository`) !== expected.repository) {
    fail(`${label}.repository tidak cocok`);
  }
  if (
    requirePositiveInteger(raw["repositoryId"], `${label}.repositoryId`) !== expected.repositoryId
  ) {
    fail(`${label}.repositoryId tidak cocok`);
  }
  if (normalizeStagingRunId(raw["runId"], `${label}.runId`) !== expected.runId) {
    fail(`${label}.runId tidak cocok`);
  }
  if (normalizeStagingRunId(raw["runAttempt"], `${label}.runAttempt`) !== expected.runAttempt) {
    fail(`${label}.runAttempt tidak cocok`);
  }
  if (raw["mode"] !== expected.mode) fail(`${label}.mode tidak cocok`);
  if (
    requireHexDigest(raw["assignmentDigest"], `${label}.assignmentDigest`) !==
    expected.assignmentDigest
  ) {
    fail(`${label}.assignmentDigest tidak cocok`);
  }
  if (raw["imageIdentityVerified"] !== true) fail(`${label}.imageIdentityVerified wajib true`);
  if (raw["sanitized"] !== true) fail(`${label}.sanitized wajib true`);
  const generatedAt = requireString(raw["generatedAt"], `${label}.generatedAt`);
  if (Number.isNaN(Date.parse(generatedAt))) fail(`${label}.generatedAt tidak valid`);
  validateBuildEvidence(raw["build"], label);
  validateModels(raw["models"], label);
  validateChecks(raw["checks"], label);
  const execution = requireRecord(raw["execution"], `${label}.execution`);
  if (execution["runtime"] !== "supervisor-gpu-runtime") {
    fail(`${label}.execution.runtime tidak valid`);
  }
  if (execution["receiverVm"] !== expected.receiverVmName) {
    fail(`${label}.execution.receiverVm tidak cocok`);
  }
  if (execution["gpuRuntime"] !== expected.gpuRuntimeName) {
    fail(`${label}.execution.gpuRuntime tidak cocok`);
  }
  if (execution["runnerVmSeparated"] !== true) {
    fail(`${label}.execution.runnerVmSeparated wajib true`);
  }
  return raw;
}

export function signStagingEvidence(
  evidence: Record<string, unknown>,
  secret: string,
): Record<string, unknown> & { hmac: string } {
  const payload = { ...evidence };
  if (Object.hasOwn(payload, "hmac")) fail("Bukti staging sudah bertanda tangan");
  const hmac = hmacHex(canonicalJson(payload), secret);
  return { ...payload, hmac };
}

export function verifyStagingEvidence(
  input: unknown,
  secret: string,
  expected: StagingEvidenceExpectation,
): Record<string, unknown> {
  const raw = requireRecord(input, "Bukti staging bertanda tangan");
  const hmac = raw["hmac"];
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "hmac") payload[key] = value;
  }
  validateStagingEvidence(payload, expected);
  const computed = hmacHex(canonicalJson(payload), secret);
  constantTimeHex(hmac, computed, "HMAC bukti staging");
  return payload;
}

export function signBrokerCleanupEvidence(
  payload: BrokerCleanupEvidencePayload,
  secret: string,
): BrokerCleanupEvidence {
  const hmac = hmacHex(JSON.stringify(payload), secret);
  return { ...payload, hmac };
}

export function validateBrokerCleanupPayload(input: unknown): BrokerCleanupEvidencePayload {
  const label = "Bukti cleanup broker";
  const raw = requireRecord(input, label);
  if (raw["schemaVersion"] !== 1) fail(`${label}.schemaVersion tidak didukung`);
  const runId = requireString(raw["runId"], `${label}.runId`);
  const runAttempt = requireString(raw["runAttempt"], `${label}.runAttempt`);
  const runKey = requireString(raw["runKey"], `${label}.runKey`);
  if (runKey !== `${runId}-${runAttempt}`) fail(`${label}.runKey tidak konsisten`);
  const sha = requireSha(raw["sha"], `${label}.sha`);
  const repository = requireString(raw["repository"], `${label}.repository`);
  const repositoryId = requirePositiveInteger(raw["repositoryId"], `${label}.repositoryId`);
  const expectedMainSha = requireSha(raw["expectedMainSha"], `${label}.expectedMainSha`);
  const correlationId = requireCorrelationId(raw["correlationId"], `${label}.correlationId`);
  if (raw["mode"] !== "warm" && raw["mode"] !== "cold") fail(`${label}.mode tidak valid`);
  const mode = raw["mode"];
  if (typeof raw["promotionEnabled"] !== "boolean") fail(`${label}.promotionEnabled tidak valid`);
  const promotionEnabled = raw["promotionEnabled"];
  if (mode === "cold" && promotionEnabled) fail(`${label} cold tidak boleh promosi`);
  const jobId = requirePositiveInteger(raw["jobId"], `${label}.jobId`);
  const runnerId = requirePositiveInteger(raw["runnerId"], `${label}.runnerId`);
  const runnerLabel = requireString(raw["runnerLabel"], `${label}.runnerLabel`);
  const cleanupAttempt = requirePositiveInteger(raw["cleanupAttempt"], `${label}.cleanupAttempt`);
  const cleanedAt = requireString(raw["cleanedAt"], `${label}.cleanedAt`);
  if (Number.isNaN(Date.parse(cleanedAt))) fail(`${label}.cleanedAt tidak valid`);
  if (typeof raw["ok"] !== "boolean") fail(`${label}.ok tidak valid`);
  const ok = raw["ok"];
  const residueRaw = raw["residue"];
  if (
    !isUnknownArray(residueRaw) ||
    residueRaw.some((entry: unknown) => typeof entry !== "string")
  ) {
    fail(`${label}.residue tidak valid`);
  }
  const residue = residueRaw.filter((entry): entry is string => typeof entry === "string");
  if (typeof raw["protectedIntact"] !== "boolean") fail(`${label}.protectedIntact tidak valid`);
  const protectedIntact = raw["protectedIntact"];
  const inventoryDigest = requireHexDigest(raw["inventoryDigest"], `${label}.inventoryDigest`);
  if (
    typeof raw["removedCount"] !== "number" ||
    !Number.isSafeInteger(raw["removedCount"]) ||
    raw["removedCount"] < 0
  ) {
    fail(`${label}.removedCount tidak valid`);
  }
  const removedCount = raw["removedCount"];
  const manifestRaw = requireRecord(raw["inventoryManifest"], `${label}.inventoryManifest`);
  if (manifestRaw["schemaVersion"] !== 1 || manifestRaw["kind"] !== "inventory-manifest") {
    fail(`${label}.inventoryManifest tidak valid`);
  }
  const manifestResourcesRaw = manifestRaw["resources"];
  if (!isUnknownArray(manifestResourcesRaw)) {
    fail(`${label}.inventoryManifest.resources tidak valid`);
  }
  const resources: BrokerInventoryResource[] = [];
  for (const entryRaw of manifestResourcesRaw) {
    const entry = requireRecord(entryRaw, `${label}.inventoryManifest.resources`);
    resources.push({
      kind: requireString(entry["kind"], `${label}.inventoryManifest.resources.kind`),
      id: requireString(entry["id"], `${label}.inventoryManifest.resources.id`),
    });
  }
  const manifest = createBrokerInventoryManifest(resources);
  if (manifestRaw["count"] !== manifest.count || manifestRaw["digest"] !== manifest.digest) {
    fail(`${label}.inventoryManifest tidak konsisten`);
  }
  return {
    schemaVersion: 1,
    runId,
    runAttempt,
    runKey,
    sha,
    repository,
    repositoryId,
    expectedMainSha,
    correlationId,
    mode,
    promotionEnabled,
    jobId,
    runnerId,
    runnerLabel,
    cleanupAttempt,
    cleanedAt,
    ok,
    residue,
    protectedIntact,
    inventoryDigest,
    removedCount,
    inventoryManifest: manifest,
  };
}

export function verifyBrokerCleanupEvidence(
  input: unknown,
  secret: string,
  expected?: {
    jobId?: number;
    runnerId?: number;
    stagingJobId?: number;
  },
): BrokerCleanupEvidencePayload {
  const raw = requireRecord(input, "Bukti cleanup broker");
  const hmac = raw["hmac"];
  const payloadRecord: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "hmac") payloadRecord[key] = value;
  }
  const computed = hmacHex(JSON.stringify(payloadRecord), secret);
  constantTimeHex(hmac, computed, "HMAC bukti cleanup broker");
  const payload = validateBrokerCleanupPayload(payloadRecord);
  if (!payload.ok) fail("Bukti cleanup broker menandai kegagalan");
  if (payload.residue.length > 0) fail("Bukti cleanup broker masih memuat residu");
  if (!payload.protectedIntact) fail("Resource terproteksi tidak utuh");
  if (expected?.jobId !== undefined && payload.jobId !== expected.jobId) {
    fail("jobId bukti cleanup broker tidak cocok");
  }
  if (expected?.runnerId !== undefined && payload.runnerId !== expected.runnerId) {
    fail("runnerId bukti cleanup broker tidak cocok");
  }
  return payload;
}
