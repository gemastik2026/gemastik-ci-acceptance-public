import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";

void test("Seleksi keamanan mengikuti perubahan Git", () => {
  const cwd = mkdtempSync(join(tmpdir(), "security-ci-"));
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const output = join(cwd, "plan");
  try {
    git("init");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("commit", "--allow-empty", "-m", "base");
    const cases: Array<[string, string[]]> = [
      ["README.md", ["secrets"]],
      ["app.ts", ["secrets", "javascript-typescript", "semgrep"]],
      ["app.py", ["secrets", "python", "semgrep"]],
      [
        "requirements.lock",
        [
          "secrets",
          "javascript-typescript",
          "python",
          "actions",
          "semgrep",
          "zizmor",
          "config",
          "fs",
          "audit",
        ],
      ],
    ];
    for (const [name, expected] of cases) {
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(cwd, name), "test");
      git("add", name);
      git("commit", "-m", name);
      writeFileSync(output, "");
      execFileSync(process.execPath, [resolve("scripts/ci/security-plan.ts")], {
        cwd,
        env: { ...process.env, BASE_SHA: base, GITHUB_OUTPUT: output },
      });
      assert.deepEqual(JSON.parse(readFileSync(output, "utf8").slice(6)), expected);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

void test("PR hanya lolos jika pemeriksaan keamanan sukses", () => {
  for (const result of ["success", "skipped", "failure", "cancelled", undefined]) {
    const run = spawnSync(
      process.execPath,
      ["scripts/ci/verify-required-jobs.ts", "--require-security"],
      {
        env: {
          ...process.env,
          CI_SELECTION: JSON.stringify({ jobs: { pr: [] } }),
          NEEDS_JSON: JSON.stringify({
            changes: { result: "success" },
            security: result ? { result } : undefined,
          }),
        },
      },
    );
    assert.equal(run.status, result === "success" ? 0 : 1);
  }
});

void test("Review PR memakai hasil audit dari langkah sebelumnya", () => {
  const workflow = readFileSync(".github/workflows/security.yml", "utf8");
  const audit = workflow.indexOf('--review-output "$GITHUB_OUTPUT"');
  assert.ok(audit >= 0 && workflow.indexOf("uses: actions/dependency-review-action@") > audit);
  assert.ok(workflow.includes("allow-ghsas: ${{ steps.audit.outputs.unfixed }}"));
  assert.ok(workflow.includes('--scope fs --report "$RUNNER_TEMP/trivy-fs.json"'));
});

void test("Pemeriksaan image penuh dipindahkan ke job privat server", () => {
  const workflow = readFileSync(".github/workflows/full-validation.yml", "utf8");
  const build = readFileSync("scripts/ci/build-image.ts", "utf8");
  const policy = readFileSync("scripts/ci/trivy-policy.ts", "utf8");
  assert.ok(!workflow.includes("build-image.ts"));
  assert.ok(!workflow.includes("inspect-image.ts"));
  assert.ok(!workflow.includes("--postgres-image"));
  assert.ok(workflow.includes("--check build-definition"));
  assert.ok(build.includes("resolveBaseImageReference"));
  assert.ok(policy.includes("baseImageFromTarget"));
  assert.ok(policy.includes("baseInherited"));
});

void test("Full validation hanya dipicu dispatch main dengan input eksplisit", () => {
  const workflow = readFileSync(".github/workflows/full-validation.yml", "utf8");
  assert.ok(workflow.includes("  workflow_dispatch:\n"));
  for (const input of ["candidate_sha", "expected_main_sha", "correlation_id"]) {
    assert.ok(workflow.includes(`      ${input}:\n`));
  }
  assert.ok(!/^  (?:push|schedule):/m.test(workflow));
  assert.ok(workflow.includes("candidate_sha: ${{ inputs.candidate_sha }}"));
  assert.ok(workflow.includes("expected_main_sha"));
  assert.ok(workflow.includes("correlation_id"));
  assert.ok(workflow.includes('test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"'));
  const checkouts = workflow.match(/uses: actions\/checkout@/g) ?? [];
  const checks = workflow.match(/Validasi checkout kandidat/g) ?? [];
  assert.equal(checkouts.length, checks.length);
  assert.ok(workflow.includes("node scripts/ci/strict.ts node scripts/ci/run-ai-plane.ts"));
  assert.ok(workflow.includes("npm run audit:dependencies"));
  assert.ok(
    workflow.includes("node scripts/ci/verify-required-jobs.ts --mode main --require-security"),
  );
  const security = readFileSync(".github/workflows/security.yml", "utf8");
  assert.ok(security.includes("      candidate_sha:\n"));
  assert.ok(security.includes("      base_sha:\n"));
  assert.ok(workflow.includes("  CANDIDATE_REVISION: ${{ inputs.candidate_sha }}"));
  assert.ok(workflow.includes("          ref: ${{ env.CANDIDATE_REVISION }}"));
  assert.ok(security.includes("  CANDIDATE_REVISION: ${{ inputs.candidate_sha }}"));
  assert.ok(security.includes("          ref: ${{ env.CANDIDATE_REVISION }}"));
  const securityCheckouts = security.match(/uses: actions\/checkout@/g) ?? [];
  const securityChecks = security.match(/Validasi checkout kandidat/g) ?? [];
  assert.equal(securityCheckouts.length, securityChecks.length);
});
