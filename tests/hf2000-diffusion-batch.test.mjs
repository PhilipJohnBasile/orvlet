import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const images = join(root, 'packages/desktop/native/orvlet-engine/Sources/OrvletEngine/Images');
const helper = join(images, 'HF2000DiffusionWeightKeys.swift');
const hasSwift = (() => {
  try { execFileSync('swiftc', ['--version'], { stdio: 'pipe', timeout: 15_000 }); return true; }
  catch { return false; }
})();
let directory;
let binary;

before(() => {
  if (!hasSwift) return;
  directory = mkdtempSync(join(tmpdir(), 'orvlet-diffusion-keys-'));
  binary = join(directory, 'weight-keys');
  writeFileSync(join(directory, 'main.swift'), `
import Foundation
let input = FileHandle.standardInput.readDataToEndOfFile()
let request = try JSONSerialization.jsonObject(with: input) as! [String: Any]
let keys = request["keys"] as! [String]
let mapped = keys.map(HF2000DiffusionWeightKeys.vae)
var weights: [String: Int] = [:]
let inserted = mapped.enumerated().map { index, key in
  HF2000DiffusionWeightKeys.insert(index, forKey: key, into: &weights)
}
let result: [String: Any] = ["mapped": mapped, "inserted": inserted, "weights": weights]
let output = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
FileHandle.standardOutput.write(output)
`);
  execFileSync('swiftc', [helper, join(directory, 'main.swift'), '-module-cache-path', join(directory, 'ModuleCache'), '-o', binary], {
    stdio: 'pipe', timeout: 60_000,
  });
});

after(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

function run(keys) {
  return JSON.parse(execFileSync(binary, [], {
    input: JSON.stringify({ keys }), encoding: 'utf8', timeout: 10_000,
  }));
}

test('actual Swift adapter loads every legacy VAE projection name without changing other names', {
  skip: !hasSwift && 'Swift compiler is required for this Foundation-only behavior test',
}, () => {
  const projections = { query: 'to_q', key: 'to_k', value: 'to_v', proj_attn: 'to_out' };
  const keys = [];
  const expected = [];
  for (const side of ['encoder', 'decoder']) {
    for (const index of ['0', '12']) {
      for (const [legacy, modern] of Object.entries(projections)) {
        for (const parameter of ['weight', 'bias']) {
          keys.push(`${side}.mid_block.attentions.${index}.${legacy}.${parameter}`);
          expected.push(`${side}.mid_block.attentions.${index}.${modern}.${parameter}`);
        }
      }
    }
  }
  const result = run(keys);
  assert.deepEqual(result.mapped, expected);
  assert.equal(result.inserted.filter(Boolean).length, 32);
  assert.deepEqual(Object.values(result.weights).sort((a, b) => a - b), keys.map((_, i) => i));
});

test('actual Swift adapter keeps modern projections and flattens only the VAE output sequence', {
  skip: !hasSwift,
}, () => {
  const keys = [];
  for (const side of ['encoder', 'decoder']) {
    for (const projection of ['to_q', 'to_k', 'to_v', 'to_out', 'group_norm']) {
      for (const parameter of ['weight', 'bias']) {
        keys.push(`${side}.mid_block.attentions.0.${projection}.${parameter}`);
      }
    }
  }
  assert.deepEqual(run(keys).mapped, keys);
  const sequenced = ['encoder', 'decoder'].flatMap((side) => ['weight', 'bias'].map(
    (parameter) => `${side}.mid_block.attentions.0.to_out.0.${parameter}`));
  assert.deepEqual(run(sequenced).mapped, sequenced.map((key) => key.replace('.to_out.0.', '.to_out.')));
});

test('actual Swift adapter preserves unrelated and malformed names for strict architecture verification', {
  skip: !hasSwift,
}, () => {
  const keys = [
    'unet.mid_block.attentions.0.query.weight',
    'encoder.down_blocks.0.attentions.0.query.weight',
    'decoder.mid_block.attentions.-1.query.weight',
    'decoder.mid_block.attentions.١.query.weight',
    'decoder.mid_block.attentions..query.weight',
    'decoder.mid_block.attentions.0.query.scale',
    'decoder.mid_block.attentions.0.query.extra.weight',
    'decoder.mid_block.attentions.0.to_out.1.weight',
    'decoder.conv_in.weight', 'quant_conv.bias',
    'decoder.mid_block.attentions.0.to_out.0.weight.extra',
    'decoder.mid_block.attentions.0..weight',
  ];
  assert.deepEqual(run(keys).mapped, keys);
});

test('actual insertion refuses canonical collisions without overwriting values in either order', {
  skip: !hasSwift,
}, () => {
  for (const keys of [
    ['decoder.mid_block.attentions.0.query.weight', 'decoder.mid_block.attentions.0.to_q.weight'],
    ['decoder.mid_block.attentions.0.to_q.weight', 'decoder.mid_block.attentions.0.query.weight'],
    ['encoder.mid_block.attentions.0.proj_attn.bias', 'encoder.mid_block.attentions.0.to_out.0.bias'],
    ['encoder.mid_block.attentions.0.to_out.0.bias', 'encoder.mid_block.attentions.0.proj_attn.bias'],
    ['decoder.conv_in.weight', 'decoder.conv_in.weight'],
  ]) {
    const result = run(keys);
    assert.deepEqual(result.inserted, [true, false]);
    assert.deepEqual(result.weights, { [result.mapped[0]]: 0 });
  }
});

test('both VAE load paths use the adapter and retain strict shape verification', () => {
  const pipeline = readFileSync(join(images, 'ImagePipelines.swift'), 'utf8');
  const vae = readFileSync(join(images, 'AutoencoderKL.swift'), 'utf8');
  assert.equal(pipeline.match(/keep: vae\.keep, rename: AutoencoderKL\.rename/g)?.length, 2);
  assert.match(vae, /static func rename\(_ key: String\) -> String \{ HF2000DiffusionWeightKeys\.vae\(key\) \}/);
  assert.match(pipeline, /guard HF2000DiffusionWeightKeys\.insert\(array, forKey: canonicalKey, into: &weights\) else/);
  assert.match(pipeline, /verify: \[\.all\]/);
  assert.match(pipeline, /rename: StableDiffusionUNet\.rename, loras: loras, family: \.stableDiffusion/);
});
