#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebMYSTRAN } from "../index.js";

const RUNTIME_DECK_FILE_NAME = "WEBMYSTRAN.DAT";
const RUNTIME_DECK_BASE_NAME = "WEBMYSTRAN";
const RESULT_EXTENSIONS = ["F06", "PCH", "F04", "NEU", "OP2", "ANS", "BUG", "ERR"];
const PASS_OUTCOMES = new Set(["success", "solver_error"]);
const BUILD_IMAGE = "ghcr.io/r-wasm/flang-wasm:v20.1.4";
const RUNTIME_ABORT_REGEX =
  /fatal Fortran runtime error|RuntimeError:\s*Aborted|Aborted\(\)|RuntimeError:\s*unreachable|RuntimeError:\s*memory access out of bounds|RuntimeError:\s*table index is out of bounds|out of memory/i;
const SOLVER_FAILURE_REGEX = /\*ERROR\s+[0-9A-Z]+|PROCESSING STOPPED|Processing terminated|CHECK F06 OUTPUT FILE/i;

function fileExists(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function tailLines(text, count) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  return lines.slice(Math.max(0, lines.length - count)).join("\n");
}

function toPosixPath(value) {
  return String(value || "").replace(/\\/g, "/");
}

function quoteBash(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function runDocker(args, options = {}) {
  return spawnSync("docker", args, {
    encoding: options.encoding || "utf8",
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    cwd: options.cwd,
    env: options.env || process.env
  });
}

function createNativeRunnerContext(repoRoot) {
  const binaryPath = path.join(repoRoot, "sources", "MYSTRAN_native_ref", "Binaries", "mystran");
  if (!fileExists(binaryPath)) {
    throw new Error(`Missing native reference binary: ${binaryPath}. Run scripts/build.ps1 first.`);
  }

  const dockerVersion = runDocker(["version"], { timeout: 30000, maxBuffer: 1024 * 1024 });
  if (dockerVersion.error || dockerVersion.status !== 0) {
    const detail = dockerVersion.error ? ` (${dockerVersion.error.message})` : "";
    throw new Error(`Docker engine is required for native compare smoke${detail}.`);
  }

  return { repoRoot };
}

function listDeckFilesRecursive(baseDir) {
  const all = [];

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.dat$/i.test(entry.name)) {
        all.push(full);
      }
    }
  }

  walk(baseDir);
  return all.sort((a, b) => a.localeCompare(b));
}

function toBenchRelativePath(benchDeckDir, deckAbsPath) {
  return path.relative(benchDeckDir, deckAbsPath).split(path.sep).join("/");
}

function parseFullSmokeArgs(args) {
  const options = {
    decks: [],
    timeoutSeconds: 1800
  };

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    const normalized = token.toLowerCase();

    if (normalized === "-decks" || normalized === "--decks") {
      let captured = false;
      while (index + 1 < args.length && !args[index + 1].startsWith("-")) {
        index += 1;
        captured = true;
        const parts = String(args[index])
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        options.decks.push(...parts);
      }
      if (!captured) {
        throw new Error("Missing value for -Decks");
      }
      continue;
    }

    if (normalized === "-timeoutseconds" || normalized === "--timeoutseconds") {
      if (index + 1 >= args.length) {
        throw new Error("Missing value for -TimeoutSeconds");
      }
      const parsed = Number.parseInt(args[index + 1], 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid -TimeoutSeconds value: ${args[index + 1]}`);
      }
      options.timeoutSeconds = parsed;
      index += 1;
      continue;
    }

    if (token.startsWith("-")) {
      throw new Error(`Unknown smoke option: ${token}`);
    }

    options.decks.push(token);
  }

  return options;
}

function parseDeckWorkerArgs(args) {
  const options = {
    deckPath: "",
    moduleJs: "",
    moduleWasm: "",
    workDir: "/work"
  };

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    const normalized = token.toLowerCase();

    if (normalized === "--deck-path") {
      options.deckPath = args[index + 1] || "";
      index += 1;
      continue;
    }
    if (normalized === "--module-js") {
      options.moduleJs = args[index + 1] || "";
      index += 1;
      continue;
    }
    if (normalized === "--module-wasm") {
      options.moduleWasm = args[index + 1] || "";
      index += 1;
      continue;
    }
    if (normalized === "--work-dir") {
      options.workDir = args[index + 1] || "/work";
      index += 1;
      continue;
    }
  }

  if (!options.deckPath || !options.moduleJs || !options.moduleWasm) {
    throw new Error("Deck worker requires --deck-path, --module-js, and --module-wasm");
  }

  return options;
}

async function runDeckWorker(args) {
  const options = parseDeckWorkerArgs(args);
  const deckPath = path.resolve(options.deckPath);

  let solver = null;
  try {
    const startedAt = process.hrtime.bigint();
    const deckText = fs.readFileSync(deckPath, "utf8");
    solver = await WebMYSTRAN.load({
      moduleUrl: pathToFileURL(path.resolve(options.moduleJs)).href,
      wasmUrl: pathToFileURL(path.resolve(options.moduleWasm)).href
    });

    const runResult = solver.run(deckText, {
      workDir: options.workDir || "/work",
      deckFileName: RUNTIME_DECK_FILE_NAME
    });
    const elapsedSec = Number(process.hrtime.bigint() - startedAt) / 1e9;

    const stdout = runResult.raw?.stdout || "";
    const stderr = runResult.raw?.stderr || "";
    const consoleText = runResult.output?.text || `${stdout}${stderr}`;
    const f06Text = runResult.outputs?.F06 ? solver.readOutput(runResult, "F06", "utf8") || "" : "";
    const resultArtifacts = Array.isArray(runResult.files)
      ? runResult.files.map((entry) => ({
          extension: String(entry.extension || "").toUpperCase(),
          length: Number(entry.size || 0)
        }))
      : [];
    const nonEmptyResultFileCount = resultArtifacts.filter((entry) => entry.length > 0).length;
    const hasNormalTermination =
      /MYSTRAN terminated normally/i.test(f06Text) || /MYSTRAN terminated normally/i.test(consoleText);
    const runtimeAbort = RUNTIME_ABORT_REGEX.test(consoleText);
    const solverFailure = SOLVER_FAILURE_REGEX.test(f06Text) || SOLVER_FAILURE_REGEX.test(consoleText);
    const errorCode = getFirstErrorCode(f06Text) || getFirstErrorCode(consoleText);
    const f06Length = resultArtifacts.find((entry) => entry.extension === "F06")?.length || 0;

    process.stdout.write(
      `${JSON.stringify({
        exitCode: Number.isInteger(runResult.raw?.exitCode) ? runResult.raw.exitCode : 1,
        elapsedSec,
        stdout,
        stderr,
        consoleText,
        hasNormalTermination,
        runtimeAbort,
        solverFailure,
        errorCode,
        f06Present: Boolean(runResult.outputs?.F06),
        f06Length,
        nonEmptyResultFileCount,
        resultArtifacts
      })}\n`
    );
    process.exit(0);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    process.stdout.write(
      `${JSON.stringify({
        exitCode: 1,
        elapsedSec: 0,
        stdout: "",
        stderr: `${message}\n`,
        consoleText: `${message}\n`,
        hasNormalTermination: false,
        runtimeAbort: false,
        solverFailure: false,
        errorCode: null,
        f06Present: false,
        f06Length: 0,
        nonEmptyResultFileCount: 0,
        resultArtifacts: [],
        workerError: message
      })}\n`
    );
    process.exit(0);
  } finally {
    if (solver) {
      solver.destroy();
    }
  }
}

function resolveDeckPath(deckSpec, benchDeckDir, allDeckAbs) {
  if (!deckSpec) {
    return null;
  }

  const direct = path.isAbsolute(deckSpec) ? deckSpec : path.join(benchDeckDir, deckSpec);
  if (fileExists(direct)) {
    return path.resolve(direct);
  }

  const deckSpecNormalized = deckSpec.replace(/\\/g, "/").toLowerCase();
  const exactRelative = allDeckAbs.find((candidate) => {
    const relative = toBenchRelativePath(benchDeckDir, candidate).toLowerCase();
    return relative === deckSpecNormalized;
  });
  if (exactRelative) {
    return exactRelative;
  }

  const byBaseName = allDeckAbs.find((candidate) => {
    return path.basename(candidate).toLowerCase() === path.basename(deckSpec).toLowerCase();
  });
  if (byBaseName) {
    return byBaseName;
  }

  return null;
}

function getFirstErrorCode(text) {
  if (!text || !String(text).trim()) {
    return null;
  }
  const match = String(text).match(/\*ERROR\s+([0-9A-Z]+)/);
  return match ? match[1] : null;
}

function parseDeckWorkerPayload(stdoutText) {
  const lines = String(stdoutText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Keep scanning trailing lines for JSON payload.
    }
  }

  return null;
}

function normalizeResultArtifacts(artifacts) {
  if (!Array.isArray(artifacts)) {
    return [];
  }
  return artifacts
    .map((entry) => {
      const extension = String(entry.extension || "").toUpperCase();
      const length = Number(entry.length ?? entry.size ?? 0);
      if (!extension) {
        return null;
      }
      return {
        extension,
        length: Number.isFinite(length) && length > 0 ? length : 0
      };
    })
    .filter(Boolean);
}

function evaluateRunStatus(deck, workerResult, processExitCode, timedOut, observedConsoleText) {
  const exitCode = timedOut
    ? 124
    : Number.isInteger(workerResult?.exitCode)
      ? workerResult.exitCode
      : processExitCode;
  const consoleText = String(workerResult?.consoleText || observedConsoleText || "");
  const resultArtifacts = normalizeResultArtifacts(workerResult?.resultArtifacts);
  const f06Length = Number.isFinite(workerResult?.f06Length) ? Math.max(0, workerResult.f06Length) : 0;
  const nonEmptyResultFileCount = Number.isFinite(workerResult?.nonEmptyResultFileCount)
    ? Math.max(0, workerResult.nonEmptyResultFileCount)
    : resultArtifacts.filter((entry) => entry.length > 0).length;
  const f06Present = typeof workerResult?.f06Present === "boolean" ? workerResult.f06Present : false;
  const hasNormalTermination =
    typeof workerResult?.hasNormalTermination === "boolean"
      ? workerResult.hasNormalTermination
      : /MYSTRAN terminated normally/i.test(consoleText);
  const runtimeAbort =
    typeof workerResult?.runtimeAbort === "boolean"
      ? workerResult.runtimeAbort || RUNTIME_ABORT_REGEX.test(consoleText)
      : RUNTIME_ABORT_REGEX.test(consoleText);
  const solverFailure =
    typeof workerResult?.solverFailure === "boolean"
      ? workerResult.solverFailure || SOLVER_FAILURE_REGEX.test(consoleText)
      : SOLVER_FAILURE_REGEX.test(consoleText);
  const errorCode = workerResult?.errorCode || getFirstErrorCode(consoleText);

  let outcome = "unknown";
  if (timedOut) {
    outcome = "timeout";
  } else if (runtimeAbort) {
    outcome = "runtime_abort";
  } else if (exitCode !== 0) {
    outcome = "process_error";
  } else if (!f06Present) {
    outcome = "missing_f06";
  } else if (f06Length === 0) {
    outcome = "empty_f06";
  } else if (nonEmptyResultFileCount === 0) {
    outcome = "missing_outputs";
  } else if (solverFailure) {
    outcome = "solver_error";
  } else if (hasNormalTermination) {
    outcome = "success";
  } else {
    outcome = "no_success_marker";
  }

  return {
    deck,
    outcome,
    exitCode,
    timedOut,
    runtimeAbort,
    hasNormalTermination,
    solverFailure,
    errorCode,
    workerError: workerResult?.workerError || null,
    f06Length,
    nonEmptyResultFileCount,
    resultArtifacts
  };
}

function runWasmDeckCase(deckPath, runnerScript, timeoutSeconds, distJs, distWasm) {
  const result = spawnSync(
    "node",
    [
      runnerScript,
      "__run_deck",
      "--deck-path",
      deckPath,
      "--module-js",
      distJs,
      "--module-wasm",
      distWasm,
      "--work-dir",
      "/work"
    ],
    {
      cwd: path.dirname(deckPath),
      encoding: "utf8",
      timeout: timeoutSeconds * 1000,
      maxBuffer: 16 * 1024 * 1024
    }
  );

  const timedOut = Boolean(result.error && result.error.code === "ETIMEDOUT");
  const processExitCode = timedOut ? 124 : Number.isInteger(result.status) ? result.status : 1;
  const workerResult = parseDeckWorkerPayload(result.stdout || "");
  const elapsedSec = Number.isFinite(workerResult?.elapsedSec) ? workerResult.elapsedSec : 0;
  const stdout = workerResult ? String(workerResult.stdout || "") : String(result.stdout || "");
  let stderr = String(workerResult?.stderr || result.stderr || "");

  if (result.error && !timedOut) {
    stderr = `${stderr}${stderr.endsWith("\n") || stderr.length === 0 ? "" : "\n"}${result.error.message}`;
  }

  const consoleText = String(workerResult?.consoleText || `${stdout}${stderr}`);
  const exitCode =
    timedOut || !workerResult
      ? processExitCode
      : Number.isInteger(workerResult.exitCode)
        ? workerResult.exitCode
        : processExitCode;

  return {
    exitCode,
    timedOut,
    elapsedSec,
    consoleText,
    workerResult
  };
}

function createNativeDeckCommand(deckContainerPath, timeoutSeconds) {
  const deckPathLiteral = quoteBash(deckContainerPath);
  const timeoutSec = Math.max(1, Number.parseInt(String(timeoutSeconds), 10) || 1);
  const abortPattern =
    "fatal Fortran runtime error|RuntimeError:[[:space:]]*Aborted|Aborted\\(\\)|RuntimeError:[[:space:]]*unreachable|RuntimeError:[[:space:]]*memory access out of bounds|RuntimeError:[[:space:]]*table index is out of bounds|out of memory";
  const solverPattern = "\\*ERROR[[:space:]]+[0-9A-Z]+|PROCESSING STOPPED|Processing terminated|CHECK F06 OUTPUT FILE";

  return `
set -euo pipefail
deck_path=${deckPathLiteral}
native_bin='/work/sources/MYSTRAN_native_ref/Binaries/mystran'

if [ ! -f "$deck_path" ]; then
  echo '{"exitCode":1,"elapsedSec":0,"timedOut":false,"stdout":"","stderr":"","consoleText":"","hasNormalTermination":false,"runtimeAbort":false,"solverFailure":false,"errorCode":null,"f06Present":false,"f06Length":0,"nonEmptyResultFileCount":0,"resultArtifacts":[],"workerError":"Deck not found in container"}'
  exit 0
fi

if [ ! -f "$native_bin" ]; then
  echo '{"exitCode":1,"elapsedSec":0,"timedOut":false,"stdout":"","stderr":"","consoleText":"","hasNormalTermination":false,"runtimeAbort":false,"solverFailure":false,"errorCode":null,"f06Present":false,"f06Length":0,"nonEmptyResultFileCount":0,"resultArtifacts":[],"workerError":"Missing native reference binary"}'
  exit 0
fi

chmod +x "$native_bin" || true
tmpdir=$(mktemp -d /tmp/webmystran-native-smoke-XXXXXX)
cleanup() { rm -rf "$tmpdir"; }
trap cleanup EXIT

cp "$deck_path" "$tmpdir/${RUNTIME_DECK_FILE_NAME}"
: > "$tmpdir/MYSTRAN.INI"
printf '${RUNTIME_DECK_FILE_NAME}\\n' > "$tmpdir/stdin.txt"
: > "$tmpdir/native.stdout.log"
: > "$tmpdir/native.stderr.log"

start_ns=$(date +%s%N)
set +e
if command -v timeout >/dev/null 2>&1; then
  (cd "$tmpdir" && timeout ${timeoutSec}s "$native_bin" < stdin.txt > native.stdout.log 2> native.stderr.log)
  run_exit=$?
else
  (cd "$tmpdir" && "$native_bin" < stdin.txt > native.stdout.log 2> native.stderr.log)
  run_exit=$?
fi
set -e
end_ns=$(date +%s%N)
elapsed_sec=$(awk "BEGIN { printf \\"%.6f\\", ($end_ns-$start_ns)/1000000000 }")

timed_out=false
if [ "$run_exit" -eq 124 ] || [ "$run_exit" -eq 137 ] || [ "$run_exit" -eq 143 ]; then
  timed_out=true
fi

f06_path="$tmpdir/${RUNTIME_DECK_BASE_NAME}.F06"
f06_present=false
f06_length=0
if [ -f "$f06_path" ]; then
  f06_present=true
  f06_length=$(wc -c < "$f06_path" | tr -d '[:space:]')
fi

has_normal=false
if [ -f "$f06_path" ] && grep -Eiq 'MYSTRAN terminated normally' "$f06_path"; then
  has_normal=true
elif grep -Eiq 'MYSTRAN terminated normally' "$tmpdir/native.stdout.log" "$tmpdir/native.stderr.log"; then
  has_normal=true
fi

runtime_abort=false
if grep -Eiq '${abortPattern}' "$tmpdir/native.stdout.log" "$tmpdir/native.stderr.log"; then
  runtime_abort=true
fi

solver_failure=false
if [ -f "$f06_path" ] && grep -Eiq '${solverPattern}' "$f06_path"; then
  solver_failure=true
elif grep -Eiq '${solverPattern}' "$tmpdir/native.stdout.log" "$tmpdir/native.stderr.log"; then
  solver_failure=true
fi

error_code=$( (grep -Eo '\\*ERROR[[:space:]]+[0-9A-Z]+' "$f06_path" "$tmpdir/native.stdout.log" "$tmpdir/native.stderr.log" 2>/dev/null || true) | head -n 1 | awk '{print $2}' )
error_json=null
if [ -n "$error_code" ]; then
  error_json="\\"$error_code\\""
fi

artifacts_json=""
non_empty_count=0
for ext in ${RESULT_EXTENSIONS.join(" ")}; do
  candidate="$tmpdir/${RUNTIME_DECK_BASE_NAME}.$ext"
  if [ -f "$candidate" ]; then
    length=$(wc -c < "$candidate" | tr -d '[:space:]')
    if [ -z "$length" ]; then
      length=0
    fi
    if [ "$length" -gt 0 ] 2>/dev/null; then
      non_empty_count=$((non_empty_count + 1))
    fi
    entry="{\\"extension\\":\\"$ext\\",\\"length\\":$length}"
    if [ -z "$artifacts_json" ]; then
      artifacts_json="$entry"
    else
      artifacts_json="$artifacts_json,$entry"
    fi
  fi
done

echo "{\\"exitCode\\":$run_exit,\\"elapsedSec\\":$elapsed_sec,\\"timedOut\\":$timed_out,\\"stdout\\":\\"\\",\\"stderr\\":\\"\\",\\"consoleText\\":\\"\\",\\"hasNormalTermination\\":$has_normal,\\"runtimeAbort\\":$runtime_abort,\\"solverFailure\\":$solver_failure,\\"errorCode\\":$error_json,\\"f06Present\\":$f06_present,\\"f06Length\\":$f06_length,\\"nonEmptyResultFileCount\\":$non_empty_count,\\"resultArtifacts\\":[$artifacts_json]}"
`;
}

function runNativeDeckCase(nativeContext, deckPath, timeoutSeconds) {
  const deckRelPath = toPosixPath(path.relative(nativeContext.repoRoot, deckPath));
  const deckContainerPath = `/work/${deckRelPath}`;
  const command = createNativeDeckCommand(deckContainerPath, timeoutSeconds);

  const result = runDocker(
    [
      "run",
      "--rm",
      "--volume",
      `${nativeContext.repoRoot}:/work`,
      "--workdir",
      "/work",
      BUILD_IMAGE,
      "/bin/bash",
      "-lc",
      command
    ],
    {
      encoding: "utf8",
      timeout: (Math.max(1, timeoutSeconds) + 120) * 1000,
      maxBuffer: 16 * 1024 * 1024
    }
  );

  const workerResult = parseDeckWorkerPayload(result.stdout || "");
  const timedOut =
    Boolean(workerResult?.timedOut) || Boolean(result.error && result.error.code === "ETIMEDOUT");
  const processExitCode = timedOut ? 124 : Number.isInteger(result.status) ? result.status : 1;
  const exitCode =
    timedOut || !workerResult
      ? processExitCode
      : Number.isInteger(workerResult.exitCode)
        ? workerResult.exitCode
        : processExitCode;
  const elapsedSec = Number.isFinite(workerResult?.elapsedSec) ? workerResult.elapsedSec : 0;
  const consoleText = String(workerResult?.consoleText || `${result.stdout || ""}${result.stderr || ""}`);

  return {
    exitCode,
    timedOut,
    elapsedSec,
    consoleText,
    workerResult
  };
}

function hasNonEmptyArtifact(status, extension) {
  const normalized = String(extension || "").toUpperCase();
  if (!normalized) {
    return false;
  }
  return status.resultArtifacts.some(
    (entry) => String(entry.extension || "").toUpperCase() === normalized && Number(entry.length || 0) > 0
  );
}

function evaluateNativeCompare(wasmStatus, nativeStatus) {
  const wasmPass = PASS_OUTCOMES.has(wasmStatus.outcome);
  const nativePass = PASS_OUTCOMES.has(nativeStatus.outcome);
  const wasmOutcome = String(wasmStatus.outcome || "");
  const nativeOutcome = String(nativeStatus.outcome || "");
  const bothSuccess = wasmOutcome === "success" && nativeOutcome === "success";
  const bothSolverError = wasmOutcome === "solver_error" && nativeOutcome === "solver_error";

  if (wasmPass !== nativePass) {
    return { match: false, reason: "pass_mismatch" };
  }

  if (wasmPass && nativePass) {
    if (bothSolverError) {
      return { match: true, reason: null };
    }

    if (!bothSuccess) {
      return { match: false, reason: "pass_outcome_mismatch" };
    }

    const wasmErrorCode = wasmStatus.errorCode || null;
    const nativeErrorCode = nativeStatus.errorCode || null;
    if (wasmErrorCode !== nativeErrorCode) {
      return { match: false, reason: "error_code_mismatch" };
    }

    if (wasmStatus.hasNormalTermination !== nativeStatus.hasNormalTermination) {
      return { match: false, reason: "termination_marker_mismatch" };
    }
    const wasmHasOp2 = hasNonEmptyArtifact(wasmStatus, "OP2");
    const nativeHasOp2 = hasNonEmptyArtifact(nativeStatus, "OP2");
    if (wasmHasOp2 !== nativeHasOp2) {
      return { match: false, reason: "op2_presence_mismatch" };
    }
  } else if (wasmOutcome !== nativeOutcome) {
    return { match: false, reason: "outcome_mismatch" };
  }

  return { match: true, reason: null };
}

async function checkStaticSubcases(moduleUrl, wasmUrl) {
  const solver = await WebMYSTRAN.load({ moduleUrl, wasmUrl });
  try {
    const deck = `SOL 101
CEND
TITLE = TWO STATIC LOADS
ECHO = NONE
DISPLACEMENT(PUNCH) = ALL
SPCFORCE(PUNCH) = ALL
SPC = 1
SUBCASE 3
LOAD = 1
SUBCASE 8
LOAD = 2
BEGIN BULK
PARAM,POST,-1
PARAM,PRTNEU,NO
GRID,1,,0.,0.,0.
GRID,2,,1.,0.,0.
CROD,1,1,1,2
PROD,1,1,1.
MAT1,1,1000.,,.3
SPC1,1,123456,1
SPC1,1,23456,2
FORCE,1,2,0,1.,1.,0.,0.
FORCE,1,1,0,3.,1.,0.,0.
FORCE,2,2,0,2.,1.,0.,0.
FORCE,2,1,0,5.,1.,0.,0.
ENDDATA
`;
    const result = solver.run(deck, { outputExtensions: ["F06", "PCH"] });
    if (!result.output.hasNormalTermination || !result.outputs.PCH) {
      throw new Error("The two-subcase static run did not complete.");
    }
    const punch = solver.readOutput(result, "PCH", "utf8");
    const tables = punch.split(/(?=^\$TITLE)/m);
    for (const [subcase, displacement, reaction] of [[3, 0.001, -4], [8, 0.002, -7]]) {
      const header = new RegExp(`^\\$SUBCASE ID\\s*=\\s*${subcase}\\b`, "m");
      const motions = tables.find(table => header.test(table) && /^\$DISPLACEMENT/m.test(table));
      const reactions = tables.find(table => header.test(table) && /^\$SPCF\b/m.test(table));
      if (Number(motions?.match(/^\s*2\s+G\s+(\S+)/m)?.[1]) !== displacement ||
          Number(reactions?.match(/^\s*1\s+G\s+(\S+)/m)?.[1]) !== reaction) {
        throw new Error(`Incorrect displacement or support reaction in static subcase ${subcase}.`);
      }
    }
    console.log("[smoke] PASS static load subcases with shared constraints");
  } finally {
    solver.destroy();
  }
}

async function checkCompositeShellRecovery(moduleUrl, wasmUrl) {
  const solver = await WebMYSTRAN.load({ moduleUrl, wasmUrl });
  try {
    const deck = `SOL 101
CEND
DISPLACEMENT(PUNCH) = ALL
STRESS(PUNCH) = ALL
STRAIN(PUNCH) = ALL
SPC = 1
LOAD = 1
BEGIN BULK
PARAM,POST,-1
PARAM,K6ROT,100.
GRID,1,,0.,0.,0.
GRID,2,,1.,0.,0.
GRID,3,,1.,1.,0.
GRID,4,,0.,1.,0.
GRID,5,,3.,0.,0.
GRID,6,,4.,0.,0.
GRID,7,,2.,0.,0.2
GRID,8,,2.,1.,0.2
CQUAD4,1,1,1,2,3,4,27.
CQUAD4,3,1,2,7,8,3,27.
PCOMP,1,,,,,,,,
+,1,0.1,0.,YES,1,0.1,90.,YES
MAT8,1,100000.,10000.,0.3,5000.,5000.,5000.
CROD,2,2,5,6
PROD,2,2,1.
MAT1,2,1000.,,0.3
SPC1,1,123456,1,4,5
SPC1,1,23456,6
FORCE,1,7,0,1.,0.,0.,1.
ENDDATA
`;
    const runPunch = (input) => {
      const result = solver.run(input);
      if (result.raw.exitCode || !result.output.hasNormalTermination || !result.outputs.PCH) {
        throw new Error("Composite shell regression deck did not produce punch results.");
      }
      return solver.readOutput(result, "PCH", "utf8").split(/\r?\n/);
    };
    const lines = runPunch(deck);
    const readPlyShear = (heading, punch = lines, ply = 1) => {
      const header = punch.findIndex((line) => line.startsWith(heading));
      const elementType = punch.findIndex((line, i) => i > header && line.startsWith("$ELEMENT TYPE"));
      const row = punch[elementType + 2 + 4 * (ply - 1)];
      if (header < 0 || elementType < 0 || !row?.startsWith("-CONT-")) {
        throw new Error(`Missing first ply row in ${heading}.`);
      }
      return [Number(row.slice(36, 54)), Number(row.slice(54, 72))];
    };
    const stress = readPlyShear("$ELEMENT STRESSES");
    const strain = readPlyShear("$ELEMENT STRAINS - TOTAL");
    const modulus = 5000;
    const scale = Math.max(...stress.map(Math.abs));
    if (!(scale > 1e-10) ||
        stress.some((value, i) => !(Math.abs(value - modulus * strain[i]) <= scale * 2e-6))) {
      throw new Error("Mixed-material ply shear stress and strain disagree with the MAT8 shear modulus.");
    }
    console.log("[smoke] PASS mixed-material ply shear stress/strain");

    await solver.reset();
    const unequalPlies = runPunch(deck.replace("+,1,0.1,0.,YES,1,0.1,90.,YES", [
      "+,1,0.1,0.,YES,1,0.1,90.,YES",
      "+,1,0.1,0.,YES,1,0.4,90.,YES",
      "+,1,0.1,0.,YES,1,0.1,90.,YES",
      "+,1,0.1,0.,YES"
    ].join("\n")));
    const first = readPlyShear("$ELEMENT STRESSES", unequalPlies, 1);
    const third = readPlyShear("$ELEMENT STRESSES", unequalPlies, 3);
    // The first three ply midpoints are 0.45, 0.35 and 0.25 from the neutral plane.
    const expected = [0.45 / (0.70 + 0.35 * 0.1), 0.45 / (0.70 + 0.35 * 10)];
    const shearScale = Math.max(...third.map(Math.abs));
    if (!(shearScale > 1e-10) ||
        first.some((value, i) => !(Math.abs(value - expected[i] * third[i]) <= shearScale * 2e-6))) {
      throw new Error("Unequal ply thicknesses did not produce the expected interface shear profile.");
    }
    console.log("[smoke] PASS unequal ply thickness shear recovery");

    await solver.reset();
    const anglePlies = runPunch(deck
      .replace("MAT8,1,100000.,10000.,0.3,5000.,5000.,5000.",
        "MAT8,1,1.425E11,8.7E9,.28,5.1E9,5.1E9,5.1E9")
      .replace("+,1,0.1,0.,YES,1,0.1,90.,YES", [
        "+,1,.1,0.,YES,1,.1,45.,YES",
        "+,1,.1,-45.,YES,1,.1,90.,YES",
        "+,1,.1,-45.,YES,1,.1,45.,YES",
        "+,1,.1,0.,YES"
      ].join("\n")));
    const angleFirst = readPlyShear("$ELEMENT STRESSES", anglePlies, 1);
    const angleThird = readPlyShear("$ELEMENT STRESSES", anglePlies, 3);
    // Interface ratios from the MSC flat_plate_composite force and ply stress results.
    const angleRatios = [1123.113 / 1470.636, 333.782 / 2025.463];
    if (angleThird.some((value, i) => !(Math.abs(value) > 1e-10) ||
        !(Math.abs(angleFirst[i] / value - angleRatios[i]) <= 2e-6))) {
      throw new Error("Off-axis plies did not produce the expected interface shear profile.");
    }
    console.log("[smoke] PASS off-axis laminate shear profile");

    await solver.reset();
    const isotropicPlies = runPunch(deck
      .replace("+,1,0.1,0.,YES,1,0.1,90.,YES", "+,1,0.1,0.,YES,1,0.2,0.,YES\n+,1,0.7,0.,YES")
      .replace("MAT8,1,100000.,10000.,0.3,5000.,5000.,5000.", "MAT1,1,100000.,,0.3"));
    const isotropicFirst = readPlyShear("$ELEMENT STRESSES", isotropicPlies, 1);
    const isotropicSecond = readPlyShear("$ELEMENT STRESSES", isotropicPlies, 2);
    const isotropicSurface = readPlyShear("$ELEMENT STRESSES", isotropicPlies, 3);
    const isotropicScale = Math.max(...isotropicSecond.map(Math.abs));
    // The isotropic profile is proportional to z(1-z) at normalized ply heights 0.1, 0.3 and 1.
    if (!(isotropicScale > 1e-10) ||
        isotropicFirst.some((value, i) => Math.abs(value - 3 / 7 * isotropicSecond[i]) > isotropicScale * 2e-6) ||
        isotropicSurface.some((value) => value !== 0)) {
      throw new Error("MAT1 plies did not produce the expected interface shear profile.");
    }
    console.log("[smoke] PASS isotropic ply shear recovery");

    const min4tDeck = deck.replace("PARAM,POST,-1", "PARAM,POST,-1\nPARAM,QUAD4TYP,MIN4T")
      .replace("MAT8,1,100000.,10000.,0.3,5000.,5000.,5000.", "MAT1,1,100000.,,0.3");
    const originalPlies = "+,1,0.1,0.,YES,1,0.1,90.,YES";
    await solver.reset();
    const twoPlies = runPunch(min4tDeck.replace(originalPlies, "+,1,0.5,0.,YES,1,0.5,0.,YES"));
    await solver.reset();
    const fourPlies = runPunch(min4tDeck.replace(originalPlies, [
      "+,1,0.25,0.,YES,1,0.25,0.,YES",
      "+,1,0.25,0.,YES,1,0.25,0.,YES"
    ].join("\n")));
    const midpoint = readPlyShear("$ELEMENT STRESSES", twoPlies, 1);
    const subdividedMidpoint = readPlyShear("$ELEMENT STRESSES", fourPlies, 2);
    const midpointScale = Math.max(...midpoint.map(Math.abs));
    if (!(midpointScale > 1e-10) ||
        midpoint.some((value, i) => !(Math.abs(value - subdividedMidpoint[i]) <= midpointScale * 2e-6))) {
      throw new Error("MIN4T midpoint shear changed after subdividing identical plies.");
    }
    console.log("[smoke] PASS MIN4T shear is invariant to ply subdivision");

    const orthotropic = deck.replace("PARAM,POST,-1", "PARAM,POST,-1\nPARAM,QUAD4TYP,MIN4T")
      .replace("STRESS(PUNCH) = ALL\nSTRAIN(PUNCH) = ALL\n", "")
      .replace("GRID,7,,2.,0.,0.2", "GRID,7,,2.,0.,0.")
      .replace("GRID,8,,2.,1.,0.2", "GRID,8,,2.,1.,0.");
    const laminate = orthotropic.replace(originalPlies, "+,1,1.,0.,YES")
      .replace("MAT8,1,100000.,10000.,0.3,", "MAT8,1,100000.,10000.,0.,");
    // Match the unit-thickness MAT8 section with plane-stress and transverse-shear MAT2 cards.
    const equivalent = laminate.replace("PCOMP,1,,,,,,,,\n+,1,1.,0.,YES\nMAT8,1,100000.,10000.,0.,5000.,5000.,5000.", [
      "PSHELL,1,3,1.,3,1.,4,.833333333333",
      "MAT2,3,100000.,0.,0.,10000.,0.,5000.",
      "MAT2,4,5000.,0.,0.,5000.,0.,0."
    ].join("\n"));
    const sharedGridDeflection = (punch) => {
      const row = punch.find((line) => line.slice(0, 10).trim() === "2" && line[17] === "G");
      return Number(row?.slice(54, 72));
    };
    await solver.reset();
    const laminateDeflection = sharedGridDeflection(runPunch(laminate));
    await solver.reset();
    const shellDeflection = sharedGridDeflection(runPunch(equivalent));
    if (!(Math.abs(laminateDeflection) > 1e-10) ||
        !(Math.abs(shellDeflection - laminateDeflection) <= Math.abs(laminateDeflection) * 2e-6)) {
      throw new Error("MIN4T deflection differs between equivalent orthotropic PCOMP and MAT2 PSHELL sections.");
    }
    console.log("[smoke] PASS equivalent MIN4T orthotropic shell sections");

    const sharedGridRotation = (punch) => {
      const position = punch.findIndex((line) => line.slice(0, 10).trim() === "2" && line[17] === "G");
      const row = punch[position + 1];
      if (position < 0 || !row?.startsWith("-CONT-")) throw new Error("Missing shared-grid rotation.");
      return Number(row.slice(54, 72));
    };
    // Average the unit face normals (0, 0, 1) and (-0.2, 0, 1)/sqrt(1.04).
    const reversed = deck.replace("CQUAD4,3,1,2,7,8,3,27.", "CQUAD4,3,1,2,3,8,7,27.");
    for (const [input, automaticLines] of [[deck, lines], [reversed, null]]) {
      await solver.reset();
      const automaticPunch = automaticLines ?? runPunch(input);
      const automatic = sharedGridRotation(automaticPunch);
      if (!automaticLines) await solver.reset();
      const explicitDeck = input.replace("ENDDATA", "SNORM,2,0,-.099019,0.,1.\nSNORM,3,0,-.099019,0.,1.\nENDDATA");
      const explicitPunch = runPunch(explicitDeck);
      const explicit = sharedGridRotation(explicitPunch);
      if (!(Math.abs(automatic - explicit) < 1e-5)) {
        throw new Error("Automatic and explicit shell normals produced different shared-grid rotations.");
      }
      const automaticShear = readPlyShear("$ELEMENT STRESSES", automaticPunch);
      const explicitShear = readPlyShear("$ELEMENT STRESSES", explicitPunch);
      const scale = Math.max(...explicitShear.map(Math.abs));
      if (!(scale > 1e-10) || automaticShear.some((value, i) =>
        !(Math.abs(value - explicitShear[i]) <= 2e-5 * scale))) {
        throw new Error("Automatic and explicit shell normals produced different interface shear.");
      }
    }
    console.log("[smoke] PASS automatic composite shell normals");

    const constraintReaction = (punch, grid, component) => {
      const header = punch.findIndex(line => line.startsWith("$SPCF OUTPUT"));
      const row = punch.findIndex((line, i) =>
        i > header && line.slice(0, 10).trim() === String(grid) && line[17] === "G");
      if (header < 0 || row < 0) throw new Error(`Missing constraint reaction for grid ${grid}`);
      const column = 18 + 18 * ((component - 1) % 3);
      const values = punch[row + (component > 3 ? 1 : 0)];
      return Number(values?.slice(column, column + 18));
    };
    await solver.reset();
    const drillingDeck = deck
      .replace("DISPLACEMENT(PUNCH) = ALL", "SPCFORCE(PUNCH) = ALL")
      .replace(/^(?:GRID,[78],|CQUAD4,3,)[^\n]*\n/gm, "")
      .replace("CQUAD4,1,1,1,2,3,4,27.", "CQUAD4,1,1,1,2,3,4,0.")
      .replace("SPC1,1,123456,1,4,5", "SPC1,1,123456,1,3,4,5\nSPC1,1,12345,2\nSPC,1,2,6,.001")
      .replace("FORCE,1,7,0,1.,0.,0.,1.", "FORCE,1,6,0,1.,1.,0.,0.");
    const drillingPunch = runPunch(drillingDeck);
    const rotationMoment = constraintReaction(drillingPunch, 2, 6);
    // On a unit square, the corner spring is K6ROT * 10^-6 * (0.2 * G12).
    if (!(Math.abs(rotationMoment - 1e-4) <= 1e-10)) {
      throw new Error(`Unexpected composite QUAD4 corner drilling reaction: ${rotationMoment}`);
    }
    console.log("[smoke] PASS composite QUAD4 corner drilling reaction");

    await solver.reset();
    const membraneDeck = drillingDeck
      .replace("PARAM,K6ROT,100.", "PARAM,K6ROT,0.")
      .replace("GRID,2,,1.,0.,0.", "GRID,2,,2.,0.,0.")
      .replace("GRID,3,,1.,1.,0.", "GRID,3,,3.,1.,0.")
      .replace("GRID,4,,0.,1.,0.", "GRID,4,,1.,1.,0.")
      .replace("SPC1,1,12345,2\nSPC,1,2,6,.001", "SPC1,1,23456,2\nSPC,1,2,1,.001");
    const membranePunch = runPunch(membraneDeck);
    const membraneForce = constraintReaction(membranePunch, 2, 1);
    // The five assumed stress modes give K(2x,2x) = 3115.9524 for this skew laminate.
    if (!(Math.abs(membraneForce - 3.115952) <= 5e-6)) {
      throw new Error(`Unexpected skew composite QUAD4 membrane reaction: ${membraneForce}`);
    }
    console.log("[smoke] PASS skew composite QUAD4 membrane reaction");

    // A rotation of 0.001 rad about Y prescribes UX = 0.001 Z and UZ = -0.001 X.
    // Only the separate rod has an applied load. The warped quad must have zero reaction.
    const rigidRotationDeck = `SOL 101
CEND
ECHO=NONE
SPCFORCE(PUNCH)=ALL
STRESS(PUNCH)=ALL
SPC=1
LOAD=1
BEGIN BULK
PARAM,POST,-1
PARAM,K6ROT,0.
GRID,1,,0.,0.,0.
GRID,2,,2.,0.,.2
GRID,3,,2.7,1.1,0.
GRID,4,,.4,.8,.2
GRID,5,,3.,0.,0.
GRID,6,,4.,0.,0.
CQUAD4,1,1,1,2,3,4,27.
PCOMP,1,,,,,,,,
+,1,.1,0.,YES,1,.1,0.,YES
MAT8,1,100000.,10000.,.3,5000.,5000.,5000.
CROD,2,2,5,6
PROD,2,2,1.
MAT1,2,1000.,,.3
SPC1,1,246,1,2,3,4
SPC1,1,13,1
SPC1,1,1,3
SPC,1,1,5,.001,2,5,.001
SPC,1,3,5,.001,4,5,.001
SPC,1,2,1,.0002,2,3,-.002
SPC,1,3,3,-.0027
SPC,1,4,1,.0002,4,3,-.0004
SPC1,1,123456,5
SPC1,1,23456,6
FORCE,1,6,0,1.,1.,0.,0.
ENDDATA
`;
    const rigidRotationDrilling = rigidRotationDeck.replace("PARAM,K6ROT,0.", "PARAM,K6ROT,100.");
    const tiltedNormals = [1, 2, 3, 4].map(grid => `SNORM,${grid},0,.15,.1,1.`);
    for (const input of [rigidRotationDeck, rigidRotationDrilling,
      rigidRotationDrilling.replace("ENDDATA", [...tiltedNormals, "ENDDATA"].join("\n"))]) {
      await solver.reset();
      const punch = runPunch(input);
      for (const grid of [1, 2, 3, 4]) {
        for (const component of [1, 2, 3, 4, 5, 6]) {
          const reaction = constraintReaction(punch, grid, component);
          if (!(Math.abs(reaction) < 1e-8)) {
            throw new Error(`Warped QUAD4 rigid rotation produced reaction ${reaction} at grid ${grid}, component ${component}.`);
          }
        }
      }
      if (readPlyShear("$ELEMENT STRESSES", punch).some(value => !(Math.abs(value) < 1e-8))) {
        throw new Error("Warped QUAD4 rigid rotation produced transverse ply shear.");
      }
    }
    console.log("[smoke] PASS warped composite QUAD4 rigid rotation");

    await solver.reset();
    const homogeneousDrillDeck = rigidRotationDrilling
      .replace("STRESS(PUNCH)=ALL", "STRESS(PRINT)=ALL\nSTRAIN(PRINT)=ALL\nFORCE(PRINT)=ALL")
      .replace("BEGIN BULK", "BEGIN BULK\nPARAM,QUADAXIS,SIDE12")
      .replace("CQUAD4,1,1,1,2,3,4,27.", "CQUAD4,1,1,1,2,3,4,0.")
      .replace("PCOMP,1,,,,,,,,\n+,1,.1,0.,YES,1,.1,0.,YES\nMAT8,1,100000.,10000.,.3,5000.,5000.,5000.",
        "PSHELL,1,1,.2,1,1.,1,.8333333\nMAT1,1,100000.,,.3")
      .replace(/^SPC1?,1,(?!123456,5|23456,6)[^\n]*\n/gm, "")
      .replace("ENDDATA", [...tiltedNormals, "SPC1,1,123456,1,3,4", "SPC1,1,12345,2",
        "SPC,1,2,6,.001", "ENDDATA"].join("\n"));
    const homogeneousDrill = solver.run(homogeneousDrillDeck, { outputExtensions: ["F06"] });
    if (!homogeneousDrill.output.hasNormalTermination) {
      throw new Error("Homogeneous warped QUAD4 recovery test did not complete.");
    }
    const homogeneousReport = solver.readOutput(homogeneousDrill, "F06", "utf8").split(/\r?\n/);
    const [faceStress, faceStrain] = homogeneousReport.filter(line => /^\s*1\s+CENTER\s/.test(line))
      .map(line => line.trim().split(/\s+/));
    const sy = Number(faceStress?.[4]);
    const ex = Number(faceStrain?.[3]);
    const ey = Number(faceStrain?.[4]);
    const resultantHeader = homogeneousReport.findIndex(line => line.includes("Nxx") && line.includes("Myy"));
    const my = Number(homogeneousReport[resultantHeader + 1]?.trim().split(/\s+/)[5]);
    const elasticStress = 100000 * (ey + 0.3 * ex) / (1 - 0.3 ** 2);
    const bendingMoment = sy * 0.2 ** 2 / 6;
    if (!(sy > 1 && Math.abs(sy - elasticStress) < 1e-5 && Math.abs(my - bendingMoment) < 1e-7)) {
      throw new Error("Homogeneous warped QUAD4 drill rotation gave inconsistent strain, stress or bending moment.");
    }
    console.log("[smoke] PASS homogeneous warped QUAD4 drill rotation recovery");

    await solver.reset();
    const shearDeck = drillingDeck
      .replace("SPC1,1,123456,1,3,4,5", "SPC1,1,123456,1,4,5")
      .replace("SPC1,1,12345,2\nSPC,1,2,6,.001", "SPC1,1,12456,2,3\nSPC,1,2,3,.001\nSPC,1,3,3,.001");
    const shearPunch = runPunch(shearDeck);
    const edgeShear = constraintReaction(shearPunch, 2, 3) + constraintReaction(shearPunch, 3, 3);
    // A constant slope has Fz = .001/(section flexibility + Lx^2/(12*EIx)).
    if (!(Math.abs(edgeShear - 0.17068365) <= 2e-7)) {
      throw new Error(`Unexpected composite QUAD4 transverse shear reaction: ${edgeShear}`);
    }
    console.log("[smoke] PASS composite QUAD4 section shear reaction");

    await solver.reset();
    const inclinedNormal = [0.1, 0.994987];
    const gridNormals = [1, 2, 3, 4].map(grid => `SNORM,${grid},0,0.,${inclinedNormal.join(",")}`);
    const inclinedPunch = runPunch(shearDeck.replace("ENDDATA", [...gridNormals, "ENDDATA"].join("\n")));
    const normalMoment = inclinedNormal.reduce((sum, value, index) =>
      sum + value * constraintReaction(inclinedPunch, 2, 5 + index), 0);
    // The unit corner spring sees the transverse slope projected onto the grid normal.
    if (!(Math.abs(normalMoment - 1e-5) <= 2e-8)) {
      throw new Error(`Unexpected composite QUAD4 grid-normal drilling moment: ${normalMoment}`);
    }
    console.log("[smoke] PASS composite QUAD4 grid-normal drilling reaction");

    await solver.reset();
    const normalRotationDeck = drillingDeck
      .replace("SPC1,1,12345,2", "SPC1,1,1234,2")
      .replace("SPC,1,2,6,.001", "SPC,1,2,5,.0001,2,6,.000994987")
      .replace("ENDDATA", [...gridNormals, "ENDDATA"].join("\n"));
    const normalRotationPunch = runPunch(normalRotationDeck);
    const strainHeader = normalRotationPunch.findIndex(line => line.startsWith("$ELEMENT STRAINS - TOTAL"));
    const strainType = normalRotationPunch.findIndex((line, index) =>
      index > strainHeader && line.startsWith("$ELEMENT TYPE"));
    const normalRotationStrains = [
      normalRotationPunch[strainType + 1]?.slice(36, 54),
      normalRotationPunch[strainType + 1]?.slice(54, 72),
      normalRotationPunch[strainType + 2]?.slice(18, 36)
    ];
    if (strainHeader < 0 || strainType < 0 || normalRotationStrains.some(value =>
      !value?.trim() || !(Math.abs(Number(value)) <= 1e-11))) {
      throw new Error("Pure grid-normal rotation produced composite QUAD4 bending strain.");
    }
    console.log("[smoke] PASS composite QUAD4 grid-normal bending recovery");

    await solver.reset();
    const triangleDeck = `SOL 101
CEND
SPCFORCES(PUNCH) = ALL
SPC = 1
LOAD = 1
BEGIN BULK
PARAM,POST,-1
GRID,1,,0.,0.,0.
GRID,2,,2.,0.,0.
GRID,3,,0.,2.,0.
GRID,4,,3.,0.,0.
GRID,5,,4.,0.,0.
CTRIA3,1,1,1,2,3,0.
PCOMP,1,,,,,,,,
+,1,0.1,0.,YES,1,0.1,90.,YES
MAT8,1,100000.,10000.,0.3,5000.,5000.,5000.
CROD,2,2,4,5
PROD,2,2,1.
MAT1,2,1000.,,0.3
SPC1,1,123456,1,3,4
SPC1,1,23456,2,5
SPC,1,2,1,.002
FORCE,1,5,0,1.,1.,0.,0.
ENDDATA
`;
    const trianglePunch = runPunch(triangleDeck);
    const couplingWork = 2 * (constraintReaction(trianglePunch, 2, 5) -
      constraintReaction(trianglePunch, 2, 3));
    // Unit virtual curvature about y gives ry=x and w=-x²/2.
    // For the imposed unit-strain fraction, the work is B11 times area times strain.
    const b11 = 0.005 * (10000 - 100000) / (1 - 0.3 ** 2 * 10000 / 100000);
    const expectedWork = b11 * 2 * 0.001;
    if (!(Math.abs(couplingWork - expectedWork) <= 2e-7)) {
      throw new Error(`Unexpected composite CTRIA3 membrane-bending work: ${couplingWork}`);
    }
    console.log("[smoke] PASS nonsymmetric composite CTRIA3 coupling work");

    await solver.reset();
    const triangleDrillDeck = triangleDeck
      .replace("PARAM,POST,-1", "PARAM,POST,-1\nPARAM,K6ROT,100.")
      .replace("SPC1,1,23456,2,5", "SPC1,1,12345,2\nSPC1,1,23456,5")
      .replace("SPC,1,2,1,.002", "SPC,1,2,6,.001");
    const triangleDrillPunch = runPunch(triangleDrillDeck);
    const triangleMoment = constraintReaction(triangleDrillPunch, 2, 6);
    // The grid-normal corner stiffness is K6ROT * 10^-6 * A66 * twice the triangle area.
    if (!(Math.abs(triangleMoment - 4e-4) <= 1e-9)) {
      throw new Error(`Unexpected composite CTRIA3 corner drilling moment: ${triangleMoment}`);
    }
    console.log("[smoke] PASS composite CTRIA3 corner drilling reaction");

    await solver.reset();
    const warpedDeck = `SOL 101
CEND
STRAIN(PUNCH) = ALL
SPC = 1
LOAD = 1
BEGIN BULK
PARAM,POST,-1
GRID,1,,0.,0.,.01
GRID,2,,2.,0.,-.01
GRID,3,,2.,2.,.01
GRID,4,,0.,2.,-.01
GRID,5,,3.,0.,0.
GRID,6,,4.,0.,0.
CQUAD4,1,1,1,2,3,4,0.
PCOMP,1,,,,,,,,
+,1,0.2,0.,YES
MAT8,1,100000.,10000.,0.3,5000.,5000.,5000.
CROD,2,2,5,6
PROD,2,2,1.
MAT1,2,1000.,,0.3
SPC1,1,123456,5
SPC1,1,23456,6
SPC1,1,12456,1,2,3,4
SPC,1,1,3,.002,2,3,-.002
SPC,1,3,3,.002,4,3,-.002
FORCE,1,6,0,1.,1.,0.,0.
ENDDATA
`;
    const warpedPunch = runPunch(warpedDeck);
    const strainTable = warpedPunch.findIndex(line => line.startsWith("$ELEMENT TYPE"));
    const strainRow = warpedPunch[strainTable + 1];
    // Both edge directions receive the same first-order stretch from the saddle motion.
    const expectedStrain = (2 * 0.01) * (2 * 0.002) / 2 ** 2;
    if (strainTable < 0 || [36, 54].some(column =>
      !(Math.abs(Number(strainRow?.slice(column, column + 18)) - expectedStrain) <= 1e-10))) {
      throw new Error("Warped composite QUAD4 did not recover the membrane strain from its transverse motion.");
    }
    console.log("[smoke] PASS warped composite QUAD4 membrane recovery");
  } finally {
    solver.destroy();
  }
}

async function runQuickSmoke(repoRoot) {
  const distJs = path.join(repoRoot, "dist", "mystran.js");
  const distWasm = path.join(repoRoot, "dist", "mystran.wasm");
  const deckLabel = "Bush_Bar/bar_01.DAT";
  const deckPath = path.join(
    repoRoot,
    "sources",
    "MYSTRAN_Benchmark",
    "Benchmark_Decks",
    "Bush_Bar",
    "bar_01.DAT"
  );

  if (!fileExists(distJs)) {
    console.error("[smoke] Missing dist/mystran.js. Build first:");
    console.error("        scripts\\build.ps1");
    process.exit(2);
  }
  if (!fileExists(distWasm)) {
    console.error("[smoke] Missing dist/mystran.wasm. Build first:");
    console.error("        scripts\\build.ps1");
    process.exit(2);
  }
  if (!fileExists(deckPath)) {
    console.error("[smoke] Missing benchmark deck:");
    console.error(`        ${deckPath}`);
    console.error("        Run scripts\\fetch_deps.ps1 first.");
    process.exit(2);
  }

  const nativeContext = createNativeRunnerContext(repoRoot);
  let mystran = null;
  let combinedText = "";

  try {
    const deckText = fs.readFileSync(deckPath, "utf8");
    const startedAt = process.hrtime.bigint();
    mystran = await WebMYSTRAN.load({
      moduleUrl: pathToFileURL(distJs).href,
      wasmUrl: pathToFileURL(distWasm).href
    });

    const result = mystran.run(deckText, {
      workDir: "/work",
      deckFileName: RUNTIME_DECK_FILE_NAME
    });
    const wasmElapsedSec = Number(process.hrtime.bigint() - startedAt) / 1e9;

    const problems = [];
    const { raw, output } = result;
    combinedText = output.text || "";

    if (raw.exitCode !== 0) {
      problems.push(`exit code ${raw.exitCode}`);
    }
    if (!output.hasNormalTermination) {
      problems.push("missing normal termination marker");
    }
    if (output.errorCodes.length > 0) {
      problems.push(`solver error code(s): ${output.errorCodes.join(", ")}`);
    }
    if (!result.outputs.F06) {
      problems.push("missing F06 output");
    }
    if (!result.outputs.OP2) {
      problems.push("missing OP2 output");
    }

    let f06Text = "";
    if (result.outputs.F06) {
      f06Text = mystran.readOutput(result, "F06", "utf8");
      if (!/MYSTRAN END/i.test(f06Text)) {
        problems.push("F06 missing MYSTRAN END marker");
      }
      if (!/Total cpu time/i.test(f06Text)) {
        problems.push("F06 missing total CPU time marker");
      }
    }

    const resultArtifacts = Array.isArray(result.files)
      ? result.files.map((entry) => ({
          extension: String(entry.extension || "").toUpperCase(),
          length: Number(entry.size || 0)
        }))
      : [];
    const wasmWorkerResult = {
      exitCode: Number.isInteger(raw.exitCode) ? raw.exitCode : 1,
      elapsedSec: wasmElapsedSec,
      stdout: raw.stdout || "",
      stderr: raw.stderr || "",
      consoleText: output.text || "",
      hasNormalTermination: Boolean(output.hasNormalTermination),
      runtimeAbort: Boolean(output.hasRuntimeAbort),
      solverFailure: Boolean(output.hasSolverError),
      errorCode: output.firstErrorCode || null,
      f06Present: Boolean(result.outputs.F06),
      f06Length: f06Text.length,
      nonEmptyResultFileCount: resultArtifacts.filter((entry) => entry.length > 0).length,
      resultArtifacts
    };
    const wasmStatus = evaluateRunStatus(deckLabel, wasmWorkerResult, raw.exitCode, false, output.text || "");

    const nativeRun = runNativeDeckCase(nativeContext, deckPath, 1800);
    const nativeStatus = evaluateRunStatus(
      deckLabel,
      nativeRun.workerResult,
      nativeRun.exitCode,
      nativeRun.timedOut,
      nativeRun.consoleText
    );

    const comparison = evaluateNativeCompare(wasmStatus, nativeStatus);
    if (!PASS_OUTCOMES.has(nativeStatus.outcome)) {
      problems.push(`native outcome ${nativeStatus.outcome}`);
    }
    if (!comparison.match) {
      problems.push(`native compare mismatch (${comparison.reason})`);
    }

    const isPass = problems.length === 0;
    const lineState = isPass ? "PASS" : "FAIL";
    const cmpToken = comparison.match ? "match" : `mismatch:${comparison.reason}`;
    const codeToken =
      wasmStatus.errorCode || nativeStatus.errorCode
        ? ` error=${wasmStatus.errorCode ?? "none"}/${nativeStatus.errorCode ?? "none"}`
        : "";
    console.log(
      `[smoke][0001/0001] ${lineState} deck=${deckLabel} wasm=${wasmStatus.outcome} native=${nativeStatus.outcome} cmp=${cmpToken} exit=${wasmStatus.exitCode}/${nativeStatus.exitCode} time=${wasmElapsedSec.toFixed(3)}s/${nativeRun.elapsedSec.toFixed(3)}s f06=${wasmStatus.f06Length}/${nativeStatus.f06Length} files=${wasmStatus.nonEmptyResultFileCount}/${nativeStatus.nonEmptyResultFileCount}${codeToken}`
    );
    console.log(
      `Smoke summary: total=1 pass=${isPass ? 1 : 0} fail=${isPass ? 0 : 1} wasmWall=${wasmElapsedSec.toFixed(3)}s nativeWall=${nativeRun.elapsedSec.toFixed(3)}s`
    );

    if (!isPass) {
      for (const problem of problems) {
        console.error(`  - ${problem}`);
      }
      console.error("");
      console.error("--- tail of wasm combined console output ---");
      console.error(tailLines(combinedText, 120));
      console.error("-------------------------------------------");
      process.exit(1);
    }
  } finally {
    if (mystran) {
      mystran.destroy();
    }
  }
  const moduleUrl = pathToFileURL(distJs).href;
  const wasmUrl = pathToFileURL(distWasm).href;
  await checkStaticSubcases(moduleUrl, wasmUrl);
  await checkCompositeShellRecovery(moduleUrl, wasmUrl);
}

function runFullSmoke(repoRoot, forwardedArgs) {
  const options = parseFullSmokeArgs(forwardedArgs);
  const distDir = path.join(repoRoot, "dist");
  const benchDeckDir = path.join(repoRoot, "sources", "MYSTRAN_Benchmark", "Benchmark_Decks");
  const runnerScript = fileURLToPath(import.meta.url);

  const distJs = path.join(distDir, "mystran.js");
  const webmystranWasm = path.join(distDir, "mystran.wasm");
  for (const requiredPath of [distJs, webmystranWasm, benchDeckDir]) {
    if (!fileExists(requiredPath)) {
      throw new Error(`Missing required path: ${requiredPath}`);
    }
  }

  const allDeckAbs = listDeckFilesRecursive(benchDeckDir);
  const deckSpecs =
    options.decks.length > 0
      ? options.decks
      : allDeckAbs.map((deckPath) => toBenchRelativePath(benchDeckDir, deckPath));

  if (deckSpecs.length === 0) {
    throw new Error(`No benchmark decks found under ${benchDeckDir}`);
  }

  const nativeContext = createNativeRunnerContext(repoRoot);
  const runnerFailures = [];
  const outcomeFailures = [];
  let pairPassCount = 0;
  let wasmPassCount = 0;
  let nativePassCount = 0;
  let ignoredBothNonSuccessCount = 0;
  let wasmTotalWallSec = 0;
  let nativeTotalWallSec = 0;

  let deckIndex = 0;
  const totalDecks = deckSpecs.length;
  for (const deckSpec of deckSpecs) {
    deckIndex += 1;
    const deckPrefix = `[smoke][${String(deckIndex).padStart(4, "0")}/${String(totalDecks).padStart(4, "0")}]`;
    const deckPath = resolveDeckPath(deckSpec, benchDeckDir, allDeckAbs);
    if (!deckPath) {
      const message = `Deck not found: ${deckSpec}`;
      runnerFailures.push(message);
      console.log(`${deckPrefix} FAIL deck=${deckSpec} wasm=deck_not_found native=deck_not_found cmp=mismatch:deck_not_found exit=1/1 time=0.000s/0.000s f06=0/0 files=0/0`);
      continue;
    }

    const deckLabel = toBenchRelativePath(benchDeckDir, deckPath);
    const wasmRun = runWasmDeckCase(
      deckPath,
      runnerScript,
      options.timeoutSeconds,
      distJs,
      webmystranWasm
    );
    const nativeRun = runNativeDeckCase(nativeContext, deckPath, options.timeoutSeconds);
    wasmTotalWallSec += wasmRun.elapsedSec;
    nativeTotalWallSec += nativeRun.elapsedSec;

    const wasmStatus = evaluateRunStatus(
      deckLabel,
      wasmRun.workerResult,
      wasmRun.exitCode,
      wasmRun.timedOut,
      wasmRun.consoleText
    );
    const nativeStatus = evaluateRunStatus(
      deckLabel,
      nativeRun.workerResult,
      nativeRun.exitCode,
      nativeRun.timedOut,
      nativeRun.consoleText
    );

    const comparison = evaluateNativeCompare(wasmStatus, nativeStatus);
    const wasmPass = PASS_OUTCOMES.has(wasmStatus.outcome);
    const nativePass = PASS_OUTCOMES.has(nativeStatus.outcome);
    if (wasmPass) {
      wasmPassCount += 1;
    }
    if (nativePass) {
      nativePassCount += 1;
    }

    const bothNonSuccess = wasmStatus.outcome !== "success" && nativeStatus.outcome !== "success";
    const isPass = bothNonSuccess || (wasmPass && nativePass && comparison.match);
    if (isPass) {
      pairPassCount += 1;
      if (bothNonSuccess) {
        ignoredBothNonSuccessCount += 1;
      }
    } else {
      outcomeFailures.push(
        `${deckLabel} failed: wasm=${wasmStatus.outcome} native=${nativeStatus.outcome} cmp=${comparison.match ? "match" : comparison.reason} wasmExit=${wasmStatus.exitCode} nativeExit=${nativeStatus.exitCode} wasmError=${wasmStatus.errorCode ?? "none"} nativeError=${nativeStatus.errorCode ?? "none"}`
      );
    }

    const lineState = isPass ? "PASS" : "FAIL";
    const cmpToken = bothNonSuccess
      ? "ignored:both_non_success"
      : comparison.match
        ? "match"
        : `mismatch:${comparison.reason}`;
    const lineError =
      wasmStatus.errorCode || nativeStatus.errorCode
        ? ` error=${wasmStatus.errorCode ?? "none"}/${nativeStatus.errorCode ?? "none"}`
        : "";
    console.log(
      `${deckPrefix} ${lineState} deck=${deckLabel} wasm=${wasmStatus.outcome} native=${nativeStatus.outcome} cmp=${cmpToken} exit=${wasmStatus.exitCode}/${nativeStatus.exitCode} time=${wasmRun.elapsedSec.toFixed(3)}s/${nativeRun.elapsedSec.toFixed(3)}s f06=${wasmStatus.f06Length}/${nativeStatus.f06Length} files=${wasmStatus.nonEmptyResultFileCount}/${nativeStatus.nonEmptyResultFileCount}${lineError}`
    );
  }

  const hasFailures = runnerFailures.length > 0 || outcomeFailures.length > 0;
  if (runnerFailures.length > 0) {
    console.log("");
    console.log("Run infrastructure failures:");
    for (const failure of runnerFailures) {
      console.log(` - ${failure}`);
    }
  }
  if (outcomeFailures.length > 0) {
    console.log("");
    console.log("Outcome failures:");
    for (const failure of outcomeFailures) {
      console.log(` - ${failure}`);
    }
  }

  const failedCount = deckSpecs.length - pairPassCount;
  console.log("");
  console.log(
    `Smoke summary: total=${deckSpecs.length} pass=${pairPassCount} fail=${failedCount} wasmPass=${wasmPassCount} nativePass=${nativePassCount} ignoredBothNonSuccess=${ignoredBothNonSuccessCount} wasmWall=${Number(wasmTotalWallSec.toFixed(3))}s nativeWall=${Number(nativeTotalWallSec.toFixed(3))}s`
  );

  if (hasFailures) {
    throw new Error(
      `Smoke test failed (pairPass=${pairPassCount}, pairFail=${failedCount}, wasmPass=${wasmPassCount}, nativePass=${nativePassCount}, ignoredBothNonSuccess=${ignoredBothNonSuccessCount}).`
    );
  }
}

async function main() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, "..");
  const args = process.argv.slice(2);
  const mode = (args[0] || "quick").toLowerCase();

  if (mode === "__run_deck") {
    await runDeckWorker(args.slice(1));
    return;
  }

  if (mode === "quick") {
    await runQuickSmoke(repoRoot);
    return;
  }
  if (mode === "full") {
    runFullSmoke(repoRoot, args.slice(1));
    return;
  }

  throw new Error(`Unknown command "${args[0]}". Supported: quick, full`);
}

main().catch((error) => {
  console.error("[smoke] FAIL");
  console.error(error && error.message ? error.message : error);
  process.exit(1);
});
