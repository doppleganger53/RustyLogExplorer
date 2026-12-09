// SPDX-License-Identifier: GPL-3.0-or-later
// Adapts the Mercator ribbons from SloppyLogExplorer's gps_map_renderer.py at ba1659f
// and the local-origin buffer from this project's map check.
import { MercatorCoordinate } from "maplibre-gl";
import type { CustomLayerInterface } from "maplibre-gl";
import type { Coordinate, PathPoint, Rgba } from "./flight-map-track";

type Position = [number, number, number];
type Project = (coordinate: Coordinate, altitude: number) => [number, number] | null;
export const trackLayerId = "recorded-flight-path";

export interface FlightGeometry {
  parts: readonly PathPoint[][];
  altitude: (point: PathPoint) => number;
  color: (left: PathPoint, right: PathPoint) => Rgba;
}

const stride = 7;
const guideColor: Rgba = [1, 1, 1, 0.35];

function localPosition(origin: MercatorCoordinate, coordinate: Coordinate, altitude: number): Position {
  const point = MercatorCoordinate.fromLngLat(coordinate, altitude);
  return [point.x - origin.x, point.y - origin.y, point.z];
}

function ribbon(data: number[], start: Position, end: Position, color: Rgba, halfWidth: number) {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const length = Math.hypot(dx, dy);
  if (length === 0) return;
  const scale = halfWidth / length;
  const vertex = (point: Position, side: number) => {
    data.push(point[0] - side * dy * scale, point[1] + side * dx * scale, point[2], ...color);
  };
  vertex(start, 1);
  vertex(start, -1);
  vertex(end, 1);
  vertex(start, -1);
  vertex(end, -1);
  vertex(end, 1);
}

function vertices(origin: MercatorCoordinate, geometry: FlightGeometry) {
  const path: number[] = [];
  const guides: number[] = [];
  const shadow: number[] = [];
  const guideStride = Math.max(1, Math.floor(geometry.parts.reduce((n, part) => n + part.length, 0) / 24));
  let index = 0;
  for (const part of geometry.parts) {
    let previous: { point: PathPoint; ground: Position; air: Position } | undefined;
    for (const point of part) {
      const ground = localPosition(origin, point.coordinate, 0);
      const air = localPosition(origin, point.coordinate, geometry.altitude(point));
      if (index % guideStride === 0) guides.push(...ground, ...guideColor, ...air, ...guideColor);
      index += 1;
      if (previous) {
        const halfWidth = MercatorCoordinate.fromLngLat(point.coordinate).meterInMercatorCoordinateUnits() * 12;
        const color = geometry.color(previous.point, point);
        ribbon(shadow, previous.ground, ground, [color[0], color[1], color[2], 0.24], halfWidth);
        ribbon(path, previous.air, air, color, halfWidth);
      }
      previous = { point, ground, air };
    }
  }
  const data = new Float32Array(shadow.length + guides.length + path.length);
  data.set(shadow);
  data.set(guides, shadow.length);
  data.set(path, shadow.length + guides.length);
  return {
    data,
    shadowCount: shadow.length / stride,
    guideCount: guides.length / stride,
    pathCount: path.length / stride,
  };
}

const vertexShader = `#version 300 es
layout(location = 0) in vec3 position;
layout(location = 1) in vec4 color;
uniform mat4 matrix;
out vec4 vertexColor;
void main() {
  gl_Position = matrix * vec4(position, 1.0);
  vertexColor = color;
}`;

const fragmentShader = `#version 300 es
precision highp float;
in vec4 vertexColor;
out vec4 pixel;
void main() {
  pixel = vec4(vertexColor.rgb * vertexColor.a, vertexColor.a);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Could not allocate a Flight Map shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const reason = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Flight Map shader: ${reason}`);
  }
  return shader;
}

export function flightLayer(
  coordinate: Coordinate,
  geometry: () => FlightGeometry,
  drawMarkers: (project: Project) => void,
): CustomLayerInterface {
  const origin = MercatorCoordinate.fromLngLat(coordinate);
  const matrix = new Float32Array(16);
  const translate = new Float64Array(4);
  let program: WebGLProgram;
  let buffer: WebGLBuffer;
  let attributes: WebGLVertexArrayObject;
  let matrixUniform: WebGLUniformLocation | null;
  let uploaded: FlightGeometry | undefined;
  let counts = { shadowCount: 0, guideCount: 0, pathCount: 0 };

  return {
    id: trackLayerId,
    type: "custom",
    renderingMode: "3d",
    onAdd(_map, gl) {
      const vertex = compile(gl, gl.VERTEX_SHADER, vertexShader);
      const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentShader);
      program = gl.createProgram();
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const reason = gl.getProgramInfoLog(program);
        gl.deleteProgram(program);
        throw new Error(`Flight Map layer: ${reason}`);
      }
      matrixUniform = gl.getUniformLocation(program, "matrix");
      buffer = gl.createBuffer();
      attributes = gl.createVertexArray();
      gl.bindVertexArray(attributes);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride * 4, 0);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride * 4, 12);
      gl.bindVertexArray(null);
      uploaded = undefined;
    },
    render(gl, { defaultProjectionData: { mainMatrix: world } }) {
      // Subtract the Mercator origin before Float32 conversion to preserve short segments.
      matrix.set(world);
      for (let row = 0; row < 4; row += 1) {
        translate[row] = world[12 + row] + world[row] * origin.x + world[4 + row] * origin.y;
        matrix[12 + row] = translate[row];
      }
      const next = geometry();
      if (uploaded !== next) {
        const { data, ...nextCounts } = vertices(origin, next);
        counts = nextCounts;
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
        uploaded = next;
      }
      gl.bindVertexArray(attributes);
      gl.useProgram(program);
      gl.uniformMatrix4fv(matrixUniform, false, matrix);
      gl.drawArrays(gl.TRIANGLES, 0, counts.shadowCount);
      gl.drawArrays(gl.LINES, counts.shadowCount, counts.guideCount);
      gl.drawArrays(gl.TRIANGLES, counts.shadowCount + counts.guideCount, counts.pathCount);
      gl.bindVertexArray(null);

      const width = (gl.canvas as HTMLCanvasElement).clientWidth;
      const height = (gl.canvas as HTMLCanvasElement).clientHeight;
      drawMarkers((coordinate, altitude) => {
        const [x, y, z] = localPosition(origin, coordinate, altitude);
        const w = world[3] * x + world[7] * y + world[11] * z + translate[3];
        if (w <= 0) return null;
        const horizontal = (world[0] * x + world[4] * y + world[8] * z + translate[0]) / w;
        const vertical = (world[1] * x + world[5] * y + world[9] * z + translate[1]) / w;
        return [(horizontal + 1) * width / 2, (1 - vertical) * height / 2];
      });
    },
    onRemove(_map, gl) {
      gl.deleteVertexArray(attributes);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}
