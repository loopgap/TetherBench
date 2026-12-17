// Compare repeated Buffer.concat appends with the bounded DAP input buffer.
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HEADER_BYTES = 8;
const MAX_PACKET_BYTES = 1024;
const MAX_BUFFERED_BYTES = 16 * (HEADER_BYTES + MAX_PACKET_BYTES);
const QUEUED_PREFIX_BYTES = 4;
const CONSUMED_BYTES_BEFORE_QUEUE = HEADER_BYTES + 1;
const WARMUPS = 2;
const ROUNDS = 7;
const CHUNK_SIZES = [1, 16, 32, 64, 256, 1460, 4096, MAX_BUFFERED_BYTES];
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILD_DIR = resolve(REPO_ROOT, 'build');
const input = Buffer.allocUnsafe(MAX_BUFFERED_BYTES);

for (let index = 0; index < input.length; index += 1) {
  input[index] = (index * 37 + (index >>> 3) * 11) & 255;
}

function readOutputPath(args) {
  if (args.length === 0) return null;
  if (args.length === 2 && args[0] === '--output' && args[1]) return args[1];
  throw new Error('Usage: node bench/dap-input-buffer.mjs [--output <build-relative-path>]');
}

function resolveBuildOutputPath(outputPath) {
  if (isAbsolute(outputPath) || /^[A-Za-z]:/.test(outputPath)) {
    throw new Error('--output must be a relative path inside build/');
  }
  const resolvedPath = resolve(REPO_ROOT, outputPath);
  const relativePath = relative(BUILD_DIR, resolvedPath);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error('--output must resolve to a file inside build/');
  }
  return resolvedPath;
}

const requestedOutputPath = readOutputPath(process.argv.slice(2));
const resolvedOutputPath = requestedOutputPath ? resolveBuildOutputPath(requestedOutputPath) : null;

function appendWithConcat(chunkSize) {
  let buffered = Buffer.alloc(0);
  let copiedBytes = 0;
  const prefix = input.subarray(0, QUEUED_PREFIX_BYTES);
  copiedBytes += buffered.length + prefix.length;
  buffered = Buffer.concat([buffered, prefix]);

  for (let offset = QUEUED_PREFIX_BYTES; offset < input.length; offset += chunkSize) {
    const chunk = input.subarray(offset, Math.min(offset + chunkSize, input.length));
    copiedBytes += buffered.length + chunk.length;
    buffered = Buffer.concat([buffered, chunk]);
  }

  return { bytes: buffered, copiedBytes, compactions: 0 };
}

function appendWithFixedBuffer(chunkSize) {
  const storage = Buffer.allocUnsafe(MAX_BUFFERED_BYTES);
  let readOffset = CONSUMED_BYTES_BEFORE_QUEUE;
  let writeOffset = CONSUMED_BYTES_BEFORE_QUEUE + QUEUED_PREFIX_BYTES;
  input.copy(storage, readOffset, 0, QUEUED_PREFIX_BYTES);
  let copiedBytes = QUEUED_PREFIX_BYTES;
  let compactions = 0;

  for (let offset = QUEUED_PREFIX_BYTES; offset < input.length; offset += chunkSize) {
    const chunk = input.subarray(offset, Math.min(offset + chunkSize, input.length));
    const bufferedBytes = writeOffset - readOffset;
    if (writeOffset + chunk.length > storage.length) {
      storage.copy(storage, 0, readOffset, writeOffset);
      copiedBytes += bufferedBytes;
      writeOffset = bufferedBytes;
      readOffset = 0;
      compactions += 1;
    }
    chunk.copy(storage, writeOffset);
    copiedBytes += chunk.length;
    writeOffset += chunk.length;
  }

  return { bytes: storage.subarray(readOffset, writeOffset), copiedBytes, compactions };
}

function measure(append, chunkSize) {
  const startedAt = performance.now();
  const result = append(chunkSize);
  const elapsedMs = performance.now() - startedAt;
  const inputMatches = result.bytes.length === input.length && Buffer.compare(result.bytes, input) === 0;
  return { elapsedMs, copiedBytesPerRun: result.copiedBytes, compactions: result.compactions, inputMatches };
}

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

const results = [];
let failureCount = 0;
for (const chunkSize of CHUNK_SIZES) {
  const rounds = [];
  for (let index = 0; index < WARMUPS + ROUNDS; index += 1) {
    const order = index % 2 === 0 ? ['concat', 'fixedBuffer'] : ['fixedBuffer', 'concat'];
    const sample = { round: index - WARMUPS + 1, firstMode: order[0] };
    for (const mode of order) {
      const measured = measure(mode === 'concat' ? appendWithConcat : appendWithFixedBuffer, chunkSize);
      if (index >= WARMUPS) sample[mode] = measured;
      const expectedCompactions = mode === 'fixedBuffer' ? 1 : 0;
      if (!measured.inputMatches || measured.compactions !== expectedCompactions) failureCount += 1;
    }
    if (index >= WARMUPS) rounds.push(sample);
  }

  const concatSamplesMs = rounds.map((round) => round.concat.elapsedMs);
  const fixedSamplesMs = rounds.map((round) => round.fixedBuffer.elapsedMs);
  const concatMedianMs = median(concatSamplesMs);
  const fixedMedianMs = median(fixedSamplesMs);
  results.push({
    chunkSizeBytes: chunkSize,
    inputParts: Math.ceil((MAX_BUFFERED_BYTES - QUEUED_PREFIX_BYTES) / chunkSize) + 1,
    concat: {
      samplesMs: concatSamplesMs,
      medianMs: concatMedianMs,
      copiedBytesPerRun: rounds[0].concat.copiedBytesPerRun,
    },
    fixedBuffer: {
      samplesMs: fixedSamplesMs,
      medianMs: fixedMedianMs,
      copiedBytesPerRun: rounds[0].fixedBuffer.copiedBytesPerRun,
    },
    speedup: concatMedianMs / fixedMedianMs,
    elapsedReductionPercent: (1 - fixedMedianMs / concatMedianMs) * 100,
    rounds,
  });
}

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  runtime: {
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
    executable: process.execPath,
  },
  workload: {
    limitBytes: MAX_BUFFERED_BYTES,
    queuedPrefixBytes: QUEUED_PREFIX_BYTES,
    consumedBytesBeforeQueue: CONSUMED_BYTES_BEFORE_QUEUE,
    warmups: WARMUPS,
    rounds: ROUNDS,
    chunkSizesBytes: CHUNK_SIZES,
    failureCount,
  },
  results,
  notes: 'Synthetic isolated append benchmark. Each fixed-buffer run starts with a non-zero read offset and compacts once when capacity is reached. Copied-byte counts are derived from the append and compaction operations. They exclude allocator internals and network stack copies.',
};

const output = `${JSON.stringify(report, null, 2)}\n`;
if (resolvedOutputPath) {
  await mkdir(dirname(resolvedOutputPath), { recursive: true });
  await writeFile(resolvedOutputPath, output, 'utf8');
  process.stderr.write(`DAP input buffer benchmark written to ${resolvedOutputPath}\n`);
} else {
  process.stdout.write(output);
}

if (failureCount > 0) process.exitCode = 1;
