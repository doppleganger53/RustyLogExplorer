// SPDX-License-Identifier: GPL-3.0-or-later
// The Mercator ribbon and custom-layer rendering are adapted from SloppyLogExplorer's
// sloppy_log_explorer/gps_map_renderer.py at f6e0f0f5a1a7cb477f4464cac534fa49d49b9808.
import { MercatorCoordinate } from "maplibre-gl";
import type { CustomLayerInterface } from "maplibre-gl";
import { flight, signalColor } from "./fixture";
import type { FlightSample } from "./fixture";

type Position = [number, number, number];
type Color = [number, number, number, number];

const origin = MercatorCoordinate.fromLngLat(flight[0].coordinate);
const unitsPerMeter = origin.meterInMercatorCoordinateUnits();
const stride = 7;

function localPosition(sample: FlightSample, altitude: number): Position {
  const point = MercatorCoordinate.fromLngLat(sample.coordinate, altitude);
  return [point.x - origin.x, point.y - origin.y, point.z];
}

function ribbon(data: number[], start: Position, end: Position, color: Color, widthMeters: number) {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const halfWidth = unitsPerMeter * widthMeters / 2;
  const scale = halfWidth / Math.hypot(dx, dy);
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

function flightVertices() {
  const path: number[] = [];
  const guides: number[] = [];
  const shadow: number[] = [];
  for (const [index, start] of flight.slice(0, -1).entries()) {
    const end = flight[index + 1];
    const startGround = localPosition(start, 0);
    const startAir = localPosition(start, start.altitude);
    const color = signalColor((start.rssi + end.rssi) / 2);
    ribbon(shadow, startGround, localPosition(end, 0), [0.75, 0.88, 0.86, 0.31], 4);
    ribbon(path, startAir, localPosition(end, end.altitude), [...color, 1], 8);
    const guideColor: Color = [0.85, 0.95, 0.98, 0.43];
    guides.push(...startGround, ...guideColor, ...startAir, ...guideColor);
  }
  return {
    data: new Float32Array([...shadow, ...guides, ...path, 0, 0, 0, 1, 1, 1, 1]),
    shadowCount: shadow.length / stride,
    guideCount: guides.length / stride,
    pathCount: path.length / stride,
    cursorIndex: (shadow.length + guides.length + path.length) / stride,
  };
}

const vertexShader = `#version 300 es
layout(location = 0) in vec3 position;
layout(location = 1) in vec4 color;
uniform mat4 matrix;
uniform float pointSize;
out vec4 vertexColor;
void main() {
  gl_Position = matrix * vec4(position, 1.0);
  gl_PointSize = pointSize;
  vertexColor = color;
}`;

const fragmentShader = `#version 300 es
precision highp float;
in vec4 vertexColor;
uniform float pointSize;
out vec4 pixel;
void main() {
  vec4 color = vertexColor;
  if (pointSize > 0.0) {
    float radius = distance(gl_PointCoord, vec2(0.5));
    if (radius > 0.49) discard;
    if (radius > 0.36 && radius < 0.43) color.rgb = vec3(0.08, 0.12, 0.17);
  }
  pixel = vec4(color.rgb * color.a, color.a);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Could not allocate the flight shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const reason = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Flight shader: ${reason}`);
  }
  return shader;
}

export function makeFlightLayer(cursor: () => FlightSample, altitudeScale: () => number): CustomLayerInterface {
  const geometry = flightVertices();
  const matrix = new Float32Array(16);
  let program: WebGLProgram;
  let buffer: WebGLBuffer;
  let attributes: WebGLVertexArrayObject;
  let matrixUniform: WebGLUniformLocation | null;
  let sizeUniform: WebGLUniformLocation | null;
  let lastCursor: FlightSample | undefined;

  return {
    id: "map-check-flight",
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
        throw new Error(`Flight layer: ${reason}`);
      }
      matrixUniform = gl.getUniformLocation(program, "matrix");
      sizeUniform = gl.getUniformLocation(program, "pointSize");
      buffer = gl.createBuffer();
      attributes = gl.createVertexArray();
      gl.bindVertexArray(attributes);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, geometry.data, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride * 4, 0);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride * 4, 12);
      gl.bindVertexArray(null);
      lastCursor = undefined;
    },
    render(gl, { defaultProjectionData: { mainMatrix: worldMatrix } }) {
      // Translate before converting to float32 so small changes in position survive at map zoom.
      matrix.set(worldMatrix);
      for (let row = 0; row < 4; row += 1) {
        matrix[12 + row] = worldMatrix[12 + row] + worldMatrix[row] * origin.x + worldMatrix[4 + row] * origin.y;
        matrix[8 + row] = worldMatrix[8 + row] * altitudeScale();
      }
      const sample = cursor();
      if (lastCursor !== sample) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        const position = localPosition(sample, sample.altitude + 1.5);
        gl.bufferSubData(gl.ARRAY_BUFFER, geometry.cursorIndex * stride * 4, new Float32Array(position));
        lastCursor = sample;
      }
      gl.bindVertexArray(attributes);
      gl.useProgram(program);
      gl.uniformMatrix4fv(matrixUniform, false, matrix);
      gl.uniform1f(sizeUniform, 0);
      gl.drawArrays(gl.TRIANGLES, 0, geometry.shadowCount);
      gl.drawArrays(gl.LINES, geometry.shadowCount, geometry.guideCount);
      gl.drawArrays(gl.TRIANGLES, geometry.shadowCount + geometry.guideCount, geometry.pathCount);
      gl.uniform1f(sizeUniform, 19 * window.devicePixelRatio);
      gl.drawArrays(gl.POINTS, geometry.cursorIndex, 1);
      gl.bindVertexArray(null);
    },
    onRemove(_map, gl) {
      gl.deleteVertexArray(attributes);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}
