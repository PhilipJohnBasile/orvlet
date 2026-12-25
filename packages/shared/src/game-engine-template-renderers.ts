// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * The generated game's two renderers (specs/game-engine-mode.md, rows 2848, 2874): WebGPU first,
 * with a WebGL2 fallback. Both draw the same textured sprite list from the generated atlas, so the
 * fallback is never a different game and the generated art is what the player sees. Written into
 * the project as `src/renderer-webgpu.ts` and `src/renderer-webgl2.ts`.
 */
export const GAME_RENDERER_TYPE_TEMPLATE = String.raw`// Shared sprite shape and atlas contract for both renderers.
export interface RenderSprite { id: string; x: number; y: number; w: number; h: number; color: string; asset: string }
export interface AtlasRect { x: number; y: number; w: number; h: number }
export interface AtlasImage { image: ImageBitmap; width: number; height: number; entries: Record<string, AtlasRect> }
export interface Renderer { name: "webgpu" | "webgl2"; draw(sprites: RenderSprite[], width: number, height: number): void; setAtlas(atlas: AtlasImage): void; dispose(): void }
`;

export const GAME_RENDERER_WEBGL2_TEMPLATE = String.raw`// WebGL2 fallback renderer (generated). No third-party code.
import type { AtlasImage, Renderer, RenderSprite } from "./renderer-types";

const VERTEX_SHADER = [
  "#version 300 es",
  "in vec2 aPos;",
  "in vec2 aUV;",
  "in vec3 aColor;",
  "out vec2 vUV;",
  "out vec3 vColor;",
  "void main() {",
  "  vUV = aUV;",
  "  vColor = aColor;",
  "  gl_Position = vec4(aPos, 0.0, 1.0);",
  "}",
].join("\n");

const FRAGMENT_SHADER = [
  "#version 300 es",
  "precision mediump float;",
  "uniform sampler2D uTexture;",
  "in vec2 vUV;",
  "in vec3 vColor;",
  "out vec4 outColor;",
  "void main() {",
  "  vec4 tex = texture(uTexture, vUV);",
  "  if (tex.a < 0.1) discard;",
  "  outColor = vec4(tex.rgb * vColor, 1.0);",
  "}",
].join("\n");

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("WebGL2 could not create a shader.");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error("WebGL2 shader: " + gl.getShaderInfoLog(shader));
  return shader;
}

function colorFloats(color: string): [number, number, number] {
  const value = parseInt(color.replace("#", ""), 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

const STRIDE = 7;

export function createWebGL2Renderer(canvas: HTMLCanvasElement): Renderer {
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true });
  if (!gl) throw new Error("WebGL2 is not available in this browser.");
  const program = gl.createProgram();
  if (!program) throw new Error("WebGL2 could not create a program.");
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("WebGL2 link: " + gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  const aPos = gl.getAttribLocation(program, "aPos");
  const aUV = gl.getAttribLocation(program, "aUV");
  const aColor = gl.getAttribLocation(program, "aColor");
  gl.enableVertexAttribArray(aPos);
  gl.enableVertexAttribArray(aUV);
  gl.enableVertexAttribArray(aColor);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);

  let texture = gl.createTexture();
  let hasAtlas = false;
  const white = new Uint8Array([255, 255, 255, 255]);
  const bindWhite = () => {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, white);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  };
  bindWhite();

  let atlas: AtlasImage | null = null;
  const setAtlas = (next: AtlasImage) => {
    atlas = next;
    if (!texture) texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, next.image);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    hasAtlas = true;
  };

  const draw = (sprites: RenderSprite[], width: number, height: number) => {
    const vertices = new Float32Array(sprites.length * 6 * STRIDE);
    let offset = 0;
    for (const sprite of sprites) {
      const [r, g, b] = colorFloats(sprite.color);
      const rect = atlas && hasAtlas ? atlas.entries[sprite.asset] : undefined;
      const u0 = rect ? rect.x / atlas!.width : 0;
      const v0 = rect ? rect.y / atlas!.height : 0;
      const u1 = rect ? (rect.x + rect.w) / atlas!.width : 1;
      const v1 = rect ? (rect.y + rect.h) / atlas!.height : 1;
      const x1 = (sprite.x / width) * 2 - 1;
      const x2 = ((sprite.x + sprite.w) / width) * 2 - 1;
      const y1 = 1 - (sprite.y / height) * 2;
      const y2 = 1 - ((sprite.y + sprite.h) / height) * 2;
      const corners = [x1, y1, u0, v0, x2, y1, u1, v0, x1, y2, u0, v1, x2, y1, u1, v0, x2, y2, u1, v1, x1, y2, u0, v1];
      for (let index = 0; index < corners.length; index += 4) {
        vertices[offset++] = corners[index];
        vertices[offset++] = corners[index + 1];
        vertices[offset++] = corners[index + 2];
        vertices[offset++] = corners[index + 3];
        vertices[offset++] = r;
        vertices[offset++] = g;
        vertices[offset++] = b;
      }
    }
    gl.clearColor(0.04, 0.05, 0.08, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!hasAtlas) bindWhite();
    else gl.bindTexture(gl.TEXTURE_2D, texture);
    if (sprites.length === 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, STRIDE * 4, 0);
    gl.vertexAttribPointer(aUV, 2, gl.FLOAT, false, STRIDE * 4, 8);
    gl.vertexAttribPointer(aColor, 3, gl.FLOAT, false, STRIDE * 4, 16);
    gl.drawArrays(gl.TRIANGLES, 0, sprites.length * 6);
  };

  return {
    name: "webgl2",
    draw,
    setAtlas,
    dispose() {
      if (texture) gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}
`;

export const GAME_RENDERER_WEBGPU_TEMPLATE = String.raw`// WebGPU renderer (generated). No third-party code; WebGL2 in renderer-webgl2.ts is the fallback.
import type { AtlasImage, Renderer, RenderSprite } from "./renderer-types";

const SHADER = [
  "struct VertexOut {",
  "  @builtin(position) position: vec4<f32>,",
  "  @location(0) uv: vec2<f32>,",
  "  @location(1) color: vec3<f32>,",
  "};",
  "@group(0) @binding(0) var atlas: texture_2d<f32>;",
  "@group(0) @binding(1) var atlasSampler: sampler;",
  "@vertex",
  "fn vs_main(@location(0) position: vec2<f32>, @location(1) uv: vec2<f32>, @location(2) color: vec3<f32>) -> VertexOut {",
  "  var out: VertexOut;",
  "  out.position = vec4<f32>(position, 0.0, 1.0);",
  "  out.uv = uv;",
  "  out.color = color;",
  "  return out;",
  "}",
  "@fragment",
  "fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {",
  "  let tex = textureSample(atlas, atlasSampler, in.uv);",
  "  if (tex.a < 0.1) { discard; }",
  "  return vec4<f32>(tex.rgb * in.color, 1.0);",
  "}",
].join("\n");

function colorFloats(color: string): [number, number, number] {
  const value = parseInt(color.replace("#", ""), 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

const STRIDE = 7;

export async function createWebGPURenderer(canvas: HTMLCanvasElement): Promise<Renderer> {
  const gpu = (navigator as unknown as { gpu?: GPU }).gpu;
  if (!gpu) throw new Error("WebGPU is not available in this browser.");
  const adapter = await gpu.requestAdapter();
  if (!adapter) throw new Error("WebGPU has no adapter on this Mac.");
  const device = await adapter.requestDevice();
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas context is not available.");
  const format = gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: "opaque" });
  const module = device.createShaderModule({ code: SHADER });
  const pipeline = device.createRenderPipeline({
    layout: "auto",
    vertex: {
      module,
      entryPoint: "vs_main",
      buffers: [{ arrayStride: STRIDE * 4, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }, { shaderLocation: 1, offset: 8, format: "float32x2" }, { shaderLocation: 2, offset: 16, format: "float32x3" }] }],
    },
    fragment: { module, entryPoint: "fs_main", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
  });
  const sampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
  let capacity = 4096;
  let buffer = device.createBuffer({ size: capacity * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  let texture = device.createTexture({ size: [1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, { width: 1, height: 1 });
  let bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: sampler }] });
  let atlas: AtlasImage | null = null;

  const setAtlas = (next: AtlasImage) => {
    atlas = next;
    texture.destroy();
    texture = device.createTexture({ size: [next.width, next.height], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    device.queue.copyExternalImageToTexture({ source: next.image }, { texture }, [next.width, next.height]);
    bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: sampler }] });
  };

  const draw = (sprites: RenderSprite[], width: number, height: number) => {
    const values = new Float32Array(sprites.length * 6 * STRIDE);
    let offset = 0;
    for (const sprite of sprites) {
      const [r, g, b] = colorFloats(sprite.color);
      const rect = atlas ? atlas.entries[sprite.asset] : undefined;
      const u0 = rect ? rect.x / atlas!.width : 0;
      const v0 = rect ? rect.y / atlas!.height : 0;
      const u1 = rect ? (rect.x + rect.w) / atlas!.width : 1;
      const v1 = rect ? (rect.y + rect.h) / atlas!.height : 1;
      const x1 = (sprite.x / width) * 2 - 1;
      const x2 = ((sprite.x + sprite.w) / width) * 2 - 1;
      const y1 = 1 - (sprite.y / height) * 2;
      const y2 = 1 - ((sprite.y + sprite.h) / height) * 2;
      const corners = [x1, y1, u0, v0, x2, y1, u1, v0, x1, y2, u0, v1, x2, y1, u1, v0, x2, y2, u1, v1, x1, y2, u0, v1];
      for (let index = 0; index < corners.length; index += 4) {
        values[offset++] = corners[index];
        values[offset++] = corners[index + 1];
        values[offset++] = corners[index + 2];
        values[offset++] = corners[index + 3];
        values[offset++] = r;
        values[offset++] = g;
        values[offset++] = b;
      }
    }
    if (values.length > capacity) {
      buffer.destroy();
      capacity = Math.max(values.length, capacity * 2);
      buffer = device.createBuffer({ size: capacity * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    device.queue.writeBuffer(buffer, 0, values.buffer, values.byteOffset, values.byteLength);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: context.getCurrentTexture().createView(), clearValue: { r: 0.04, g: 0.05, b: 0.08, a: 1 }, loadOp: "clear", storeOp: "store" }],
    });
    if (sprites.length > 0) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.setVertexBuffer(0, buffer);
      pass.draw(sprites.length * 6);
    }
    pass.end();
    device.queue.submit([encoder.finish()]);
  };

  return {
    name: "webgpu",
    draw,
    setAtlas,
    dispose() {
      buffer.destroy();
      texture.destroy();
      device.destroy();
    },
  };
}
`;
