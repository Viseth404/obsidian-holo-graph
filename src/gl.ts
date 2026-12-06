import * as THREE from "three";
import type { Vec3 } from "./math";

/** Converts an "r,g,b" string (sRGB, 0-255) to a linear color for rendering. */
export const toColor = (rgb: string): THREE.Color => {
  const [r = 0, g = 0, b = 0] = rgb.split(",").map(Number);
  return new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
};

const additive = {
  transparent: true,
  blending: THREE.AdditiveBlending,
  depthTest: false,
  depthWrite: false,
} as const;

/**
 * Material for the static hologram lines (fragments, panels, grid, rings).
 * Lines facing the viewer are brighter; each line flickers at its own speed.
 */
export const createShellMaterial = (): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    ...additive,
    uniforms: {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color() },
      uGlitch: { value: 0 },
      uResolution: { value: new THREE.Vector2(1, 1) },
    },
    vertexShader: /* glsl */ `
      attribute float aPhase;
      attribute float aSpeed;
      attribute float aWeight;
      uniform float uTime;
      uniform float uGlitch;
      uniform vec2 uResolution;
      varying float vAlpha;
      float hash(float n) { return fract(sin(n) * 43758.5453); }
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vec4 center = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        float facing = clamp((mv.z - center.z) * 0.5 + 0.5, 0.0, 1.0);
        float flicker = aSpeed > 0.0 ? 0.65 + 0.35 * sin(uTime * aSpeed + aPhase) : 1.0;
        vAlpha = (0.06 + 0.75 * facing * facing) * flicker * aWeight;
        gl_Position = projectionMatrix * mv;
        if (uGlitch > 0.0) {
          gl_Position.x += (hash(aPhase + floor(uTime * 30.0)) - 0.5) * 24.0 / uResolution.x * gl_Position.w;
        }
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      varying float vAlpha;
      void main() { gl_FragColor = vec4(uColor * vAlpha, 1.0); }
    `,
  });

/** Collects line segments with per-line flicker attributes, then builds one geometry. */
export class ShellBuilder {
  private positions: number[] = [];
  private phases: number[] = [];
  private speeds: number[] = [];
  private weights: number[] = [];

  segment(a: Vec3, b: Vec3, phase: number, speed: number, weight: number): void {
    this.positions.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    this.phases.push(phase, phase);
    this.speeds.push(speed, speed);
    this.weights.push(weight, weight);
  }

  polyline(points: Vec3[], phase: number, speed: number, weight: number): void {
    for (let i = 1; i < points.length; i++) this.segment(points[i - 1], points[i], phase, speed, weight);
  }

  build(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute("aPhase", new THREE.Float32BufferAttribute(this.phases, 1));
    geometry.setAttribute("aSpeed", new THREE.Float32BufferAttribute(this.speeds, 1));
    geometry.setAttribute("aWeight", new THREE.Float32BufferAttribute(this.weights, 1));
    return geometry;
  }
}

/** Base for buffers that are refilled every frame and grow when needed. */
abstract class DynamicBuffer {
  protected readonly geometry = new THREE.BufferGeometry();
  protected count = 0;
  private capacity = 0;
  private arrays: Record<string, Float32Array> = {};

  protected constructor(private readonly layout: Record<string, number>, capacity: number) {
    this.allocate(capacity);
  }

  private allocate(capacity: number): void {
    const previous = this.arrays;
    this.geometry.dispose();
    this.capacity = capacity;
    this.arrays = {};
    for (const [name, size] of Object.entries(this.layout)) {
      const array = new Float32Array(capacity * size);
      const old = previous[name];
      if (old) array.set(old.subarray(0, Math.min(old.length, array.length)));
      this.arrays[name] = array;
      const attribute = new THREE.BufferAttribute(array, size);
      attribute.setUsage(THREE.DynamicDrawUsage);
      this.geometry.setAttribute(name, attribute);
    }
  }

  /** Returns the arrays to write `n` more vertices into, starting at `this.count`. */
  protected reserve(n: number): Record<string, Float32Array> {
    if (this.count + n > this.capacity) this.allocate(Math.max(this.count + n, this.capacity * 2));
    return this.arrays;
  }

  reset(): void {
    this.count = 0;
  }

  commit(): void {
    this.geometry.setDrawRange(0, this.count);
    for (const name of Object.keys(this.layout)) {
      const attribute = this.geometry.getAttribute(name) as THREE.BufferAttribute;
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, this.count * attribute.itemSize);
      attribute.needsUpdate = true;
    }
  }

  dispose(): void {
    this.geometry.dispose();
  }
}

/** Line segments with a color per vertex. The color carries brightness (additive blending). */
export class DynamicLines extends DynamicBuffer {
  readonly object: THREE.LineSegments;

  constructor(capacity = 8192) {
    super({ position: 3, color: 3 }, capacity);
    this.object = new THREE.LineSegments(this.geometry, new THREE.LineBasicMaterial({ ...additive, vertexColors: true }));
    this.object.frustumCulled = false;
  }

  /** Adds a polyline. With `dash`, only every other segment is drawn, shifted by `offset`. */
  polyline(points: Vec3[], color: THREE.Color, brightness: number, dash = false, offset = 0): void {
    const segments = points.length - 1;
    const { position, color: colors } = this.reserve(segments * 2);
    const r = color.r * brightness, g = color.g * brightness, b = color.b * brightness;
    for (let i = 0; i < segments; i++) {
      if (dash && (i + offset) % 2 === 1) continue;
      for (const p of [points[i], points[i + 1]]) {
        const o = this.count * 3;
        position[o] = p[0]; position[o + 1] = p[1]; position[o + 2] = p[2];
        colors[o] = r; colors[o + 1] = g; colors[o + 2] = b;
        this.count++;
      }
    }
  }

  dispose(): void {
    super.dispose();
    (this.object.material as THREE.Material).dispose();
  }
}

export const PointShape = { Circle: 0, Diamond: 1, Spark: 2 } as const;
export type PointShape = (typeof PointShape)[keyof typeof PointShape];

/** Glowing point sprites for notes and sparks. Size is the note radius in CSS pixels. */
export class DynamicPoints extends DynamicBuffer {
  readonly object: THREE.Points;
  private readonly material: THREE.ShaderMaterial;

  constructor(capacity = 2048) {
    super({ position: 3, aColor: 3, aSize: 1, aShape: 1 }, capacity);
    this.material = new THREE.ShaderMaterial({
      ...additive,
      uniforms: { uPixelRatio: { value: 1 }, uHalo: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute vec3 aColor;
        attribute float aSize;
        attribute float aShape;
        uniform float uPixelRatio;
        varying vec3 vColor;
        varying float vSize;
        varying float vShape;
        void main() {
          vColor = aColor;
          vSize = aSize;
          vShape = aShape;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = aSize * 8.0 * uPixelRatio;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uHalo;
        varying vec3 vColor;
        varying float vSize;
        varying float vShape;
        void main() {
          vec2 p = gl_PointCoord * 2.0 - 1.0;
          if (vShape > 1.5) {
            float s = 1.0 - smoothstep(0.0, 1.0, length(p));
            gl_FragColor = vec4(vColor * s * s, 1.0);
            return;
          }
          float d = vShape > 0.5 ? (abs(p.x) + abs(p.y)) / 1.2 : length(p);
          float px = 1.0 / max(vSize * 4.0, 1.0);
          float ring = 1.0 - smoothstep(0.0, 1.5 * px, abs(d - 0.25));
          float core = 1.0 - smoothstep(0.08, 0.1 + px, d);
          float glow = exp(-d * d * 18.0) * 0.35 * uHalo;
          vec3 hot = mix(vColor, vec3(max(vColor.r, max(vColor.g, vColor.b))), 0.35) * 1.2;
          vec3 color = vColor * (ring + glow) + hot * core;
          if (color.r + color.g + color.b < 0.004) discard;
          gl_FragColor = vec4(color, 1.0);
        }
      `,
    });
    this.object = new THREE.Points(this.geometry, this.material);
    this.object.frustumCulled = false;
  }

  setPixelRatio(ratio: number): void {
    this.material.uniforms.uPixelRatio.value = ratio;
  }

  /** Soft halo around notes, 0 (crisp) to 1. */
  setHalo(amount: number): void {
    this.material.uniforms.uHalo.value = amount;
  }

  push(p: Vec3, color: THREE.Color, brightness: number, size: number, shape: PointShape): void {
    const { position, aColor, aSize, aShape } = this.reserve(1);
    const i = this.count, o = i * 3;
    position[o] = p[0]; position[o + 1] = p[1]; position[o + 2] = p[2];
    aColor[o] = color.r * brightness; aColor[o + 1] = color.g * brightness; aColor[o + 2] = color.b * brightness;
    aSize[i] = size;
    aShape[i] = shape;
    this.count++;
  }

  dispose(): void {
    super.dispose();
    this.material.dispose();
  }
}

/** A square canvas texture with a radial gradient, for the background and the core glow. */
export const radialTexture = (stops: Array<[offset: number, color: string]>, size = 256): THREE.CanvasTexture => {
  const canvas = createEl("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    stops.forEach(([offset, color]) => gradient.addColorStop(offset, color));
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
};
