// SPDX-License-Identifier: GPL-3.0-or-later
// Adapted from SloppyLogExplorer's reception-cubes.js at ba1659f.
/* Shared MapLibre layer for sparse reception grids. Coordinates are local metres. */
import { MercatorCoordinate } from "maplibre-gl";
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap, Point } from "maplibre-gl";
import { calendarDay } from "./data";
import type { Cube, Grid, LngLat } from "./data";
import { displayScale } from "../display-units";

export interface CubeFrame {
  origin: LngLat;
  cellSize: Grid;
  ground: boolean;
  zScale: 1 | 5;
  pin?: { x: number; y: number; z?: number } | null;
  layers: { cubes: Cube[]; opacity: number }[];
  decay?: { day: number; halfLife: number };
  color: (value: number) => string;
  colorKey: string;
  offset?: number;
  offline?: boolean;
  sourceLabel?: string;
  describe?: (cube: Cube) => string;
  onPick?: (cube: Cube) => void;
  onError?: (message: string) => void;
}

type Vector3 = [number, number, number];
type Ray = { start: number[]; delta: number[] };

const svgNS = "http://www.w3.org/2000/svg";
const minVisibleOpacity = 0.5 / 255;
const corners = [[0,0,0], [1,0,0], [1,-1,0], [0,-1,0],
                 [0,0,1], [1,0,1], [1,-1,1], [0,-1,1]];
const faces = [[0,1,2,3], [4,7,6,5], [0,4,5,1], [1,5,6,2], [2,6,7,3], [3,7,4,0]];
const shades = [0.78, 1, 0.86, 0.65, 0.72, 0.92];
const mesh = new Float32Array(faces.flatMap(([a,b,c,d], face) =>
    [a,b,c,a,c,d].flatMap(index => [...corners[index], shades[face]])));
const gridLines = new Float32Array(Array.from({length: 41}, (_, i) => {
    const at = i - 20;
    return [at,-20,0,1, at,20,0,1, -20,at,0,1, 20,at,0,1];
}).flat());

function components(color: string) {
    if (color.startsWith("#")) {
        const number = Number.parseInt(color.slice(1), 16);
        return [(number >> 16) & 255, (number >> 8) & 255, number & 255];
    }
    return color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [0, 0, 0];
}

function makeProgram(gl: WebGL2RenderingContext) {
    const vertex = `#version 300 es
        uniform mat4 matrix;
        uniform float edge;
        uniform float zScale;
        uniform float historyDay;
        uniform float decayRate;
        in vec4 corner;
        in vec3 position;
        in vec3 rgb;
        in float observedDay;
        out vec3 color;
        out float freshness;
        void main() {
            vec3 local = position + corner.xyz * edge;
            local.z *= zScale;
            gl_Position = matrix * vec4(local, 1.0);
            color = rgb * corner.w;
            freshness = exp2(-max(historyDay - observedDay, 0.0) * decayRate);
        }`;
    const fragment = `#version 300 es
        precision mediump float;
        uniform float opacity;
        in vec3 color;
        in float freshness;
        out vec4 result;
        void main() {
            float alpha = opacity * freshness;
            if (alpha < ${minVisibleOpacity}) discard;
            result = vec4(color * alpha, alpha);
        }`;
    const program = gl.createProgram();
    if (!program) throw new Error("Could not create the reception shader program.");
    const shaders: WebGLShader[] = [];
    try {
        for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
            const shader = gl.createShader(type);
            if (!shader) throw new Error("Could not create a reception shader.");
            shaders.push(shader);
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                throw new Error(gl.getShaderInfoLog(shader) ?? "Could not compile a reception shader.");
            }
            gl.attachShader(program, shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            throw new Error(gl.getProgramInfoLog(program) ?? "Could not link the reception shader program.");
        }
        return program;
    } catch (error) {
        gl.deleteProgram(program);
        throw error;
    } finally {
        for (const shader of shaders) gl.deleteShader(shader);
    }
}

function localMatrix(matrix: ArrayLike<number>, origin: {x: number; y: number}, units: number) {
    const result = new Float32Array(16);
    for (let row = 0; row < 4; row += 1) {
        for (let column = 0; column < 3; column += 1) {
            result[column * 4 + row] = matrix[column * 4 + row] * units;
        }
        result[12 + row] = matrix[12 + row] + matrix[row] * origin.x + matrix[4 + row] * origin.y;
    }
    return result;
}

function transform(matrix: ArrayLike<number>, point: Vector3) {
    return [0, 1, 2, 3].map(i =>
        matrix[i] * point[0] + matrix[4 + i] * point[1] + matrix[8 + i] * point[2] + matrix[12 + i]);
}

function pointerRay(matrix: ArrayLike<number>, x: number, y: number): Ray | null {
    // Solve the two clip-space points as a single augmented system.
    const rows = [0, 1, 2, 3].map(i => [matrix[i], matrix[4+i], matrix[8+i], matrix[12+i],
                                           [x,y,-1,1][i], [x,y,1,1][i]]);
    for (let column = 0; column < 4; column += 1) {
        let pivot = column;
        for (let i = column + 1; i < 4; i += 1) {
            if (Math.abs(rows[i][column]) > Math.abs(rows[pivot][column])) pivot = i;
        }
        if (!rows[pivot][column]) return null;
        [rows[pivot], rows[column]] = [rows[column], rows[pivot]];
        const divisor = rows[column][column];
        rows[column] = rows[column].map(value => value / divisor);
        for (let i = 0; i < 4; i += 1) {
            if (i === column) continue;
            const factor = rows[i][column];
            rows[i] = rows[i].map((value, j) => value - factor * rows[column][j]);
        }
    }
    const start = rows.slice(0, 3).map(row => row[4] / rows[3][4]);
    const delta = rows.slice(0, 3).map((row, i) => row[5] / rows[3][5] - start[i]);
    return {start, delta};
}

function cubeIntersection(ray: Ray, x: number, y: number, z: number, size: number, height: number) {
    let near = 0;
    let far = 1;
    for (let axis = 0; axis < 3; axis += 1) {
        const low = axis === 0 ? x : axis === 1 ? y - size : z;
        const high = low + (axis === 2 ? height : size);
        const start = ray.start[axis];
        const delta = ray.delta[axis];
        if (delta === 0) {
            if (start < low || start > high) return Infinity;
            continue;
        }
        const first = (low - start) / delta;
        const second = (high - start) / delta;
        near = Math.max(near, Math.min(first, second));
        far = Math.min(far, Math.max(first, second));
        if (near > far) return Infinity;
    }
    return near;
}

function svgElement(name: keyof SVGElementTagNameMap, attributes: Record<string, string | number>) {
    const node = document.createElementNS(svgNS, name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    return node;
}

export class ReceptionCubeLayer implements CustomLayerInterface {
    readonly id = "reception-cubes";
    readonly type = "custom";
    readonly renderingMode = "3d";
    private readonly buffers = new Map<Cube[], WebGLBuffer>();
    private readonly groundIndex = new WeakMap<Cube[], Map<string, Cube>>();
    private readonly axes = svgElement("svg", {
        "aria-hidden": "true",
        style: "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1"
    });
    private readonly tooltip = document.createElement("div");
    private frame: CubeFrame | null = null;
    private renderedFrame: CubeFrame | null = null;
    private matrix: Float32Array | null = null;
    private origin?: MercatorCoordinate;
    private units = 0;
    private highest = 0;
    private axisKey: string | null = null;
    private invalidateBuffers = false;
    private error: string | null = null;
    private program: WebGLProgram | null = null;
    private matrixUniform: WebGLUniformLocation | null = null;
    private edge: WebGLUniformLocation | null = null;
    private zScale: WebGLUniformLocation | null = null;
    private opacity: WebGLUniformLocation | null = null;
    private historyDay: WebGLUniformLocation | null = null;
    private decayRate: WebGLUniformLocation | null = null;
    private corner = 0;
    private position = 0;
    private rgb = 0;
    private observedDay = 0;
    private mesh: WebGLBuffer | null = null;
    private grid: WebGLBuffer | null = null;
    private vao: WebGLVertexArrayObject | null = null;

    constructor(private readonly map: MapLibreMap) {
        this.tooltip.setAttribute("role", "status");
        this.tooltip.style.cssText = "position:absolute;pointer-events:none;z-index:5;max-width:300px;"
            + "background:#18212bee;color:white;padding:7px 9px;border-radius:5px;"
            + "font:12px/1.4 Arial,sans-serif;white-space:pre-line";
        this.tooltip.hidden = true;
        map.getContainer().append(this.axes, this.tooltip);
        map.on("mousemove", event => this.inspect(event.point));
        map.on("movestart", () => { this.tooltip.hidden = true; });
        map.on("mouseout", () => { this.tooltip.hidden = true; });
        map.on("click", event => {
            if (!this.frame?.onPick) return;
            const cube = this.pick(event.point);
            if (cube) this.frame.onPick(cube);
        });
    }

    setFrame(frame: CubeFrame, beforeId?: string) {
        const old = this.frame;
        const size = frame.cellSize;
        if (!old || old.origin[0] !== frame.origin[0] || old.origin[1] !== frame.origin[1]) {
            this.origin = MercatorCoordinate.fromLngLat(frame.origin);
            this.units = this.origin.meterInMercatorCoordinateUnits();
        }
        if (!old || old.colorKey !== frame.colorKey || old.cellSize !== size || old.offset !== frame.offset) {
            this.invalidateBuffers = true;
        }
        const sameLayers = old && old.layers.length === frame.layers.length
            && old.layers.every((item, i) => item.cubes === frame.layers[i].cubes);
        this.frame = frame;
        if (!sameLayers || this.invalidateBuffers || old.zScale !== frame.zScale) {
            this.highest = 0;
            for (const {cubes} of frame.layers) {
                for (const cube of cubes) this.highest = Math.max(this.highest, (cube[2] + 1) * size);
            }
            this.axisKey = null;
        }
        if (!this.map.getLayer(this.id)) this.map.addLayer(this, beforeId);
        this.map.triggerRepaint();
    }

    clear() {
        this.frame = null;
        this.matrix = null;
        this.axisKey = null;
        this.axes.replaceChildren();
        this.tooltip.hidden = true;
        if (this.map.getLayer(this.id)) this.map.removeLayer(this.id);
    }

    onAdd(_map: MapLibreMap, gl: WebGL2RenderingContext) {
        try {
            this.error = null;
            this.program = makeProgram(gl);
            this.corner = gl.getAttribLocation(this.program, "corner");
            this.position = gl.getAttribLocation(this.program, "position");
            this.rgb = gl.getAttribLocation(this.program, "rgb");
            this.observedDay = gl.getAttribLocation(this.program, "observedDay");
            this.matrixUniform = gl.getUniformLocation(this.program, "matrix");
            this.edge = gl.getUniformLocation(this.program, "edge");
            this.zScale = gl.getUniformLocation(this.program, "zScale");
            this.opacity = gl.getUniformLocation(this.program, "opacity");
            this.historyDay = gl.getUniformLocation(this.program, "historyDay");
            this.decayRate = gl.getUniformLocation(this.program, "decayRate");
            this.mesh = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh);
            gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);
            this.grid = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.grid);
            gl.bufferData(gl.ARRAY_BUFFER, gridLines, gl.STATIC_DRAW);
            this.vao = gl.createVertexArray();
        } catch (error) {
            this.fail(error);
        }
    }

    onRemove(_map: MapLibreMap, gl: WebGL2RenderingContext) {
        for (const buffer of this.buffers.values()) gl.deleteBuffer(buffer);
        this.buffers.clear();
        gl.deleteVertexArray(this.vao);
        gl.deleteBuffer(this.mesh);
        gl.deleteBuffer(this.grid);
        gl.deleteProgram(this.program);
        this.program = null;
    }

    private fail(error: unknown) {
        if (this.error) return;
        this.error = (error instanceof Error && error.message) || String(error);
        const message = this.error;
        setTimeout(() => { if (this.error === message) this.frame?.onError?.(message); }, 0);
    }

    private bufferFor(gl: WebGL2RenderingContext, cubes: Cube[], frame: CubeFrame) {
        const cached = this.buffers.get(cubes);
        if (cached) return cached;
        const {cellSize, offset = -0.5, color} = frame;
        const vertices = new Float32Array(cubes.length * 7);
        cubes.forEach((cube, i) => {
            const [x,y,z,value,,,lastSeen] = cube;
            const index = i * 7;
            vertices[index] = (x + offset) * cellSize;
            vertices[index + 1] = -(y + offset) * cellSize;
            vertices[index + 2] = z * cellSize;
            const rgb = components(color(value));
            for (let channel = 0; channel < 3; channel += 1) vertices[index + 3 + channel] = rgb[channel] / 255;
            vertices[index + 6] = lastSeen ? calendarDay(lastSeen) : 0;
        });
        const buffer = gl.createBuffer();
        if (!buffer) throw new Error("Could not create a reception cell buffer.");
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
        this.buffers.set(cubes, buffer);
        return buffer;
    }

    render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput) {
        const { frame, origin: frameOrigin } = this;
        if (!frame || !frameOrigin || this.error || !this.program) return;
        const {layers, cellSize, offline, ground, zScale, decay} = frame;
        try {
            const matrix = args.defaultProjectionData.mainMatrix;
            // Use the world copy closest to the visible map after Antimeridian pans.
            const center = MercatorCoordinate.fromLngLat(this.map.getCenter());
            const origin = {x: frameOrigin.x + Math.round(center.x - frameOrigin.x), y: frameOrigin.y};
            this.matrix = localMatrix(matrix, origin, this.units);
            const active = new Set(layers.map(layer => layer.cubes));
            for (const [cubes, buffer] of this.buffers) {
                if (!this.invalidateBuffers && active.has(cubes)) continue;
                gl.deleteBuffer(buffer);
                this.buffers.delete(cubes);
            }
            this.invalidateBuffers = false;
            gl.useProgram(this.program);
            gl.bindVertexArray(this.vao);
            gl.uniformMatrix4fv(this.matrixUniform, false, this.matrix);
            gl.uniform1f(this.zScale, ground ? 0 : zScale);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            gl.enableVertexAttribArray(this.corner);
            if (offline) {
                const spacing = Math.max(25, cellSize * 5)
                    * Math.max(1, Math.ceil(2 ** (17 - this.map.getZoom())));
                gl.depthMask(false);
                gl.bindBuffer(gl.ARRAY_BUFFER, this.grid);
                gl.vertexAttribPointer(this.corner, 4, gl.FLOAT, false, 16, 0);
                gl.disableVertexAttribArray(this.position);
                gl.disableVertexAttribArray(this.rgb);
                gl.disableVertexAttribArray(this.observedDay);
                gl.vertexAttrib3f(this.position, 0, 0, 0);
                gl.vertexAttrib3f(this.rgb, 0.58, 0.64, 0.72);
                gl.uniform1f(this.edge, spacing);
                gl.uniform1f(this.opacity, 0.45);
                gl.uniform1f(this.decayRate, 0);
                gl.drawArrays(gl.LINES, 0, gridLines.length / 4);
            }
            gl.depthMask(!ground);
            gl.uniform1f(this.edge, cellSize);
            gl.uniform1f(this.historyDay, decay?.day ?? 0);
            gl.uniform1f(this.decayRate, decay ? 1 / decay.halfLife : 0);
            // The flattened quad is an overlay and stays visible from either winding.
            if (ground) gl.disable(gl.CULL_FACE);
            else gl.enable(gl.CULL_FACE);
            gl.cullFace(gl.BACK);
            gl.frontFace(gl.CCW);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh);
            gl.vertexAttribPointer(this.corner, 4, gl.FLOAT, false, 16, 0);
            for (const {cubes, opacity} of layers) {
                if (!cubes.length || opacity <= 0) continue;
                gl.uniform1f(this.opacity, opacity);
                gl.bindBuffer(gl.ARRAY_BUFFER, this.bufferFor(gl, cubes, frame));
                for (const [attribute, components, offset] of [[this.position, 3, 0], [this.rgb, 3, 12], [this.observedDay, 1, 24]]) {
                    gl.enableVertexAttribArray(attribute);
                    gl.vertexAttribPointer(attribute, components, gl.FLOAT, false, 28, offset);
                    gl.vertexAttribDivisor(attribute, 1);
                }
                // Ground cells draw only the top rectangle, flattened onto the map.
                gl.drawArraysInstanced(gl.TRIANGLES, ground ? 6 : 0, ground ? 6 : mesh.length / 4, cubes.length);
            }
            gl.depthMask(true);
            gl.bindVertexArray(null);
            gl.disable(gl.CULL_FACE);
            this.drawAxes(frame, this.matrix);
            this.renderedFrame = frame;
        } catch (error) {
            gl.bindVertexArray(null);
            gl.disable(gl.CULL_FACE);
            this.fail(error);
        }
    }

    private drawAxes(frame: CubeFrame, matrix: Float32Array) {
        const width = this.axes.clientWidth;
        const height = this.axes.clientHeight;
        const {sourceLabel, cellSize, zScale, ground, pin} = frame;
        const distance = ground ? "" : displayScale("distance", "m").unit;
        const altitude = ground ? "" : displayScale("altitude", "m").unit;
        const key = [width, height, this.highest, sourceLabel, distance, altitude, zScale, ground,
            pin?.x, pin?.y, pin?.z, ...matrix].join(",");
        if (key === this.axisKey) return;
        this.axisKey = key;
        this.axes.replaceChildren();
        const project = (point: Vector3) => {
            const [x,y,_z,w] = transform(matrix, point);
            return w > 0 ? [width * (1 + x/w) / 2, height * (1 - y/w) / 2] : null;
        };
        if (pin) {
            const z = pin.z === undefined ? 0 : (pin.z + .5) * cellSize * zScale;
            const screen = project([pin.x * cellSize, -pin.y * cellSize, z]);
            if (screen) {
                const [x, y] = screen;
                this.axes.append(svgElement("rect", {x:x - 4, y:y - 4, width:8, height:8,
                    fill:"none", stroke:"#10191f", "stroke-width":4}));
                this.axes.append(svgElement("rect", {x:x - 4, y:y - 4, width:8, height:8,
                    fill:"none", stroke:"#ecf1f3", "stroke-width":1.4}));
            }
        }
        if (ground) return;
        const line = (group: SVGElement, start: Vector3, end: Vector3, stroke: string, opacity: number, width = 1) => {
            const a = project(start);
            const b = project(end);
            if (a && b) group.append(svgElement("line", {
                x1:a[0], y1:a[1], x2:b[0], y2:b[1], stroke, opacity, "stroke-width":width
            }));
        };
        const label = (point: Vector3, text: string) => {
            const screen = project(point);
            if (!screen) return;
            const node = svgElement("text", {
                x: Math.max(6, Math.min(width - 6, screen[0] + 4)),
                y: Math.max(14, Math.min(height - 8, screen[1] - 5)),
                fill: "white", stroke: "#141e29", "stroke-width": 3, "paint-order": "stroke",
                "text-anchor": screen[0] > width - 150 ? "end" : "start",
                style: "font:600 12px Arial,sans-serif"
            });
            node.textContent = text;
            this.axes.append(node);
        };
        const step = Math.max(25, cellSize * 5);
        const vertical = step * Math.max(1, Math.ceil(this.highest / step));
        const axes: [Vector3, string, string][] = [
            [[step,0,0], `East (${distance})`, "#fca5a5"],
            [[0,-step,0], `North (${distance})`, "#86efac"],
            [[0,0,vertical * zScale], `Height (${altitude}${zScale === 1 ? "" : ", 5×"})`, "#93c5fd"]
        ];
        for (const [end, name, color] of axes) {
            line(this.axes, [0,0,0], end, "#141e29", 0.8, 4);
            line(this.axes, [0,0,0], end, color, 1, 2);
            label(end, name);
        }
        label([0,0,0], `0 ${altitude}`);
        if (sourceLabel) this.axes.setAttribute("data-height-source", sourceLabel);
    }

    pick(point: Point): Cube | null {
        if (!this.frame || !this.matrix) return null;
        const {layers, cellSize, offset = -0.5, zScale, ground, decay} = this.frame;
        const visible = (cube: Cube, opacity: number) => {
            const lastSeen = cube[6];
            const age = decay && lastSeen ? Math.max(0, decay.day - calendarDay(lastSeen)) : 0;
            return opacity * 2 ** (-age / (decay?.halfLife ?? 1)) >= minVisibleOpacity;
        };
        const ray = pointerRay(this.matrix, point.x * 2 / this.axes.clientWidth - 1,
            1 - point.y * 2 / this.axes.clientHeight);
        if (!ray) return null;
        if (ground) {
            if (!ray.delta[2]) return null;
            const distance = -ray.start[2] / ray.delta[2];
            const x = Math.floor((ray.start[0] + distance * ray.delta[0]) / cellSize - offset);
            const y = Math.floor(-(ray.start[1] + distance * ray.delta[1]) / cellSize - offset);
            let strongest = null, weight = 0;
            for (const {cubes, opacity} of layers) {
                if (opacity < weight || opacity <= 0) continue;
                let index = this.groundIndex.get(cubes);
                if (!index) {
                    index = new Map(cubes.map(cube => [cube.slice(0, 2).join(","), cube]));
                    this.groundIndex.set(cubes, index);
                }
                const cube = index.get(x + "," + y);
                if (cube && visible(cube, opacity)) {
                    strongest = cube;
                    weight = opacity;
                }
            }
            return strongest;
        }
        let best = null;
        let distance = Infinity;
        for (const {cubes, opacity} of layers) {
            if (opacity <= 0) continue;
            for (const cube of cubes) {
                if (!visible(cube, opacity)) continue;
                const hit = cubeIntersection(ray, (cube[0] + offset) * cellSize,
                    -(cube[1] + offset) * cellSize, cube[2] * cellSize * zScale, cellSize, cellSize * zScale);
                if (hit < distance) {
                    best = cube;
                    distance = hit;
                }
            }
        }
        return best;
    }

    private inspect(point: Point) {
        if (!this.frame?.describe || this.map.isMoving()) return;
        const cube = this.pick(point);
        this.tooltip.hidden = !cube;
        if (!cube) return;
        this.tooltip.textContent = this.frame.describe(cube);
        const x = Math.max(4, Math.min(point.x + 12, this.axes.clientWidth - this.tooltip.offsetWidth - 4));
        const y = Math.max(4, Math.min(point.y + 12, this.axes.clientHeight - this.tooltip.offsetHeight - 4));
        this.tooltip.style.left = `${x}px`;
        this.tooltip.style.top = `${y}px`;
    }

    cellPoint(x: number, y: number, z: number) {
        if (!this.frame || !this.matrix) return null;
        const {cellSize, zScale, ground} = this.frame;
        const [cx, cy, _depth, w] = transform(this.matrix, [
            x * cellSize, -y * cellSize, ground ? 0 : (z + .5) * cellSize * zScale,
        ]);
        if (w <= 0) return null;
        const rect = this.axes.getBoundingClientRect();
        return {
            x: rect.left + rect.width * (1 + cx / w) / 2,
            y: rect.top + rect.height * (1 - cy / w) / 2,
        };
    }

    getState() {
        return {
            ready: Boolean(this.program && this.matrix && this.frame && this.renderedFrame === this.frame && !this.error),
            cubeCount: this.frame?.layers.reduce((sum, layer) => sum + layer.cubes.length, 0) || 0,
            highest: this.highest || 0,
            error: this.error || null
        };
    }
}
