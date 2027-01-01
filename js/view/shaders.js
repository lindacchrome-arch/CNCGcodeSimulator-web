// GLSL for the machine view: the desktop app's shaders, adapted to WebGL 2.

const HEAD = `#version 300 es
precision highp float;
precision highp int;
`;

// Metal and paint lit by one shadow-casting lamp and a made-up workshop to reflect.
const LIGHTING = HEAD + `
precision highp sampler2DShadow;
uniform vec3 eye;
uniform mat4 lightMatrix;
uniform sampler2DShadow shadowMap;
const vec3 kSun = vec3(-0.3487, -0.5480, 0.7605);
float shadowLift = 0.5; // how far off a surface its shadow is looked up, mm

float hash(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise(vec3 p) {
    vec3 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
               mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
// Noise that fades out once its detail is smaller than a pixel.
float detail(vec3 p) {
    float w = max(max(fwidth(p.x), fwidth(p.y)), fwidth(p.z));
    return (noise(p) - 0.5) * clamp(1.4 - w, 0.0, 1.0);
}

float shadow(vec3 world, vec3 n) {
    vec4 q = lightMatrix * vec4(world + n * shadowLift, 1.0);
    vec3 s = q.xyz / q.w * 0.5 + 0.5;
    if (any(lessThan(s, vec3(0))) || any(greaterThan(s, vec3(1)))) return 1.0;
    vec2 t = 1.3 / vec2(textureSize(shadowMap, 0));
    float z = s.z - 0.0012;
    float sum = texture(shadowMap, vec3(s.xy, z)) * 2.0;
    sum += texture(shadowMap, vec3(s.xy + vec2(t.x, t.y * 0.4), z)) + texture(shadowMap, vec3(s.xy - vec2(t.x, t.y * 0.4), z));
    sum += texture(shadowMap, vec3(s.xy + vec2(-t.x * 0.4, t.y), z)) + texture(shadowMap, vec3(s.xy - vec2(-t.x * 0.4, t.y), z));
    return sum / 6.0;
}

// What a reflection sees: dark floor, grey walls, bright lamps overhead.
vec3 workshop(vec3 r, float rough) {
    float soft = 0.04 + rough * 0.6;
    vec3 c = mix(vec3(0.16, 0.15, 0.14), vec3(0.42, 0.45, 0.48), smoothstep(-soft, soft, r.z));
    c = mix(c, vec3(0.85, 0.9, 0.95), smoothstep(0.35, 1.0, r.z));
    float lamp = smoothstep(0.93 - soft, 0.93 + soft * 0.3, dot(r, kSun));
    float strip = (1.0 - smoothstep(0.0, soft, abs(r.z - 0.42) - 0.09)) * smoothstep(-0.2, 0.9, r.x);
    float window = (1.0 - smoothstep(0.0, soft, abs(r.z - 0.18) - 0.14)) * smoothstep(0.55, 0.95, -r.y * 0.6 - r.x * 0.8);
    return c + (lamp * 2.2 + strip * 1.1 + window * 0.7) * (1.0 - rough * 0.75);
}

vec3 shade(vec3 world, vec3 n, vec3 albedo, float metal, float rough, float occlusion) {
    vec3 v = normalize(eye - world);
    if (dot(n, v) < 0.0) n = normalize(n + v * (0.05 - dot(n, v)));
    float nv = max(dot(n, v), 0.02), nl = max(dot(n, kSun), 0.0);
    vec3 h = normalize(kSun + v);
    float nh = max(dot(n, h), 0.0), a = max(rough * rough, 0.02), a2 = a * a;
    float d = nh * nh * (a2 - 1.0) + 1.0;
    float spec = a2 / (d * d) * 0.25 / mix(nv * nl + 0.05, 1.0, a);
    vec3 f0 = mix(vec3(0.04), albedo, metal);
    vec3 f = f0 + (1.0 - f0) * pow(1.0 - max(dot(v, h), 0.0), 5.0);
    float lit = shadow(world, n);
    vec3 diffuse = albedo * (1.0 - metal);
    vec3 sun = (diffuse + f * min(spec, 12.0)) * nl * lit * vec3(1.7, 1.64, 1.55);
    vec3 sky = mix(vec3(0.3, 0.27, 0.25), vec3(0.62, 0.67, 0.75), n.z * 0.5 + 0.5);
    sky += vec3(0.22) * max(dot(n, vec3(0.93, -0.23, 0.29)), 0.0);
    vec3 env = workshop(reflect(-v, n), rough) * (f0 + (max(vec3(1.0 - rough), f0) - f0) * pow(1.0 - nv, 5.0));
    return sun + (diffuse * sky + env * mix(0.65, 1.0, lit)) * occlusion;
}

vec4 finish(vec3 c) {
    c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14); // filmic curve
    c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
    return vec4(c + (hash(vec3(gl_FragCoord.xy, 1.0)) - 0.5) / 255.0, 1.0);
}
`;

export const SOLID_VERTEX = HEAD + `
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
uniform mat4 viewProjection;
uniform mat4 model;
out vec3 n;
out vec3 world;
out vec3 local;
void main() {
    n = mat3(model) * normal;
    local = position;
    world = (model * vec4(position, 1.0)).xyz;
    gl_Position = viewProjection * vec4(world, 1.0);
}`;

// finishKind: 0 plain, 1 paint, 2 brushed along X, 3 turned about X, 4 rough bar, 5 hatched section, 6 floor.
// 7 cutter, 8 turned about Z.
export const SOLID_FRAGMENT = LIGHTING + `
in vec3 n;
in vec3 world;
in vec3 local;
uniform vec3 color;
uniform vec3 material; // metal, roughness, finishKind
uniform vec3 centre;
uniform float turn; // of the spindle, for the marks on the bar
uniform float unmarked; // 1 leaves the painted stripe off
out vec4 result;
void main() {
    vec3 m = normalize(n);
    vec3 albedo = pow(color, vec3(2.2));
    float metal = material.x, rough = material.y, ao = 1.0;
    int kind = int(material.z + 0.5);
    vec3 bar = local; // the bar's own coordinates, turning with the spindle
    if (kind == 3 || kind == 4) bar.yz = mat2(cos(turn), -sin(turn), sin(turn), cos(turn)) * local.yz;
    if (kind == 7) shadowLift = 6.0; // fine flutes would otherwise speckle themselves
    if (kind == 1) {
        rough += detail(local * 0.9) * 0.12;
        albedo *= 1.0 + detail(local * 0.35) * 0.12;
    } else if (kind == 2) {
        float g = detail(vec3(local.x * 0.04, local.y * 2.6, local.z * 2.6));
        rough += g * 0.3;
        albedo *= 1.0 + g * 0.22 + detail(local * 0.05) * 0.15;
    } else if (kind == 3 || kind == 8) {
        // Rings round the axis, circles on end faces: distance along plus distance out.
        float u = kind == 3 ? local.x + length(local.yz) : local.z + length(local.xy);
        float g = detail(vec3(u * 1.4, 0.0, 0.0)) + detail(vec3(u * 4.5, 7.0, 0.0)) * 0.6;
        rough += g * 0.18;
        albedo *= 1.0 + g * 0.16;
        if (kind == 3) albedo *= 1.0 + (noise(bar * vec3(0.12, 0.28, 0.28)) - 0.5) * 0.3; // oil smears
    } else if (kind == 4) {
        float g = detail(bar * 0.7) + detail(bar * 2.3) * 0.6;
        rough += g * 0.25;
        albedo *= 1.0 + g * 0.45;
        // The stock's colour code, painted along one side and across the end.
        float stripe = 1.0 - smoothstep(0.22, 0.26, abs(atan(bar.z, bar.y) - 1.9));
        stripe *= 1.0 - unmarked;
        albedo = mix(albedo, vec3(0.75, 0.5, 0.03), stripe * 0.85);
        metal *= 1.0 - stripe * 0.8;
    } else if (kind == 5) {
        float u = (local.x + length(local.yz)) / 2.6;
        float line = 1.0 - smoothstep(0.08, 0.08 + fwidth(u), abs(fract(u) - 0.5));
        albedo *= 1.0 - 0.45 * line;
    } else if (kind == 6) {
        albedo *= 1.0 + detail(local * 0.06) * 0.1;
    }
    vec3 c = kind == 6 ? albedo * (vec3(0.55, 0.58, 0.64) + vec3(1.3, 1.25, 1.18) * shadow(world, m))
                       : shade(world, m, albedo, metal, clamp(rough, 0.08, 1.0), ao);
    result = finish(c);
    if (kind == 6) { // the floor melts into the background
        float fade = smoothstep(centre.z * 0.35, centre.z, length(world.xy - centre.xy));
        result.rgb = mix(result.rgb, vec3(0.105, 0.118, 0.13), fade);
    }
}`;

// Each vertex reads its height from the texture: cell = grid i, grid j, 1 for the cut surface.
export const STOCK_VERTEX = HEAD + `
precision highp sampler2D;
layout(location=0) in vec3 position; // z is 1 on the outside walls
layout(location=1) in vec3 cell;
uniform mat4 viewProjection;
uniform vec3 offset;
uniform sampler2D heights;
uniform float bottom;
out vec3 world;
out vec2 grid;
out float top;
out float height;
out float wall;
void main() {
    top = texelFetch(heights, ivec2(cell.xy), 0).r;
    height = mix(bottom, top, cell.z);
    grid = cell.xy;
    wall = position.z;
    world = vec3(position.xy, height) + offset;
    gl_Position = viewProjection * vec4(world, 1.0);
}`;

export const STOCK_FRAGMENT = LIGHTING + `
precision highp sampler2D;
in vec3 world;
in vec2 grid;
in float top;
in float height;
in float wall;
uniform float bottom;
uniform vec3 offset;
uniform vec3 cellSize;
uniform sampler2D heights;
out vec4 result;
// Blended by hand: not every browser can filter floating-point textures.
float at(vec2 g) {
    ivec2 last = textureSize(heights, 0) - 1;
    g = clamp(g, vec2(0), vec2(last));
    ivec2 i = ivec2(g), j = min(i + 1, last);
    vec2 f = g - vec2(i);
    return mix(mix(texelFetch(heights, i, 0).r, texelFetch(heights, ivec2(j.x, i.y), 0).r, f.x),
               mix(texelFetch(heights, ivec2(i.x, j.y), 0).r, texelFetch(heights, j, 0).r, f.x), f.y);
}
void main() {
    if (top < bottom + 0.02) discard; // cut right through
    vec3 flatNormal = normalize(cross(dFdx(world), dFdy(world)));
    if (dot(flatNormal, eye - world) < 0.0) flatNormal = -flatNormal;
    vec3 n = flatNormal;
    float ao = 1.0;
    if (wall < 0.5) {
        // Smooth the grid's stair steps, but leave flat floors exactly flat.
        if (abs(flatNormal.z) < 0.9995) {
            float gx = (at(grid + vec2(1, 0)) - at(grid - vec2(1, 0))) / (2.0 * cellSize.x);
            float gy = (at(grid + vec2(0, 1)) - at(grid - vec2(0, 1))) / (2.0 * cellSize.y);
            n = normalize(vec3(-gx, -gy, 1.0));
        }
        // Corners and pocket floors get less light.
        float hidden = 0.0;
        for (int k = 0; k < 8; k++) {
            float a = 0.7854 * float(k);
            float reach = (k % 2 == 0) ? 1.6 : 4.0;
            float h = at(grid + vec2(cos(a), sin(a)) * reach / cellSize.xy);
            hidden += clamp((h - height) / (reach * 2.0), 0.0, 1.0);
        }
        ao = 1.0 - 0.085 * hidden;
    }
    vec3 p = world - offset;
    bool cut = wall < 0.5 && height < -0.002;
    vec3 albedo;
    float rough, metal = 0.92;
    if (cut) {
        // Faint arcs left by the cutter.
        float arc = length(vec2(mod(p.x, 7.0) - 3.5, p.y - 11.0 * floor(p.y / 11.0) + 6.0));
        float swirl = sin(arc * 9.0) * clamp(1.0 - fwidth(arc) * 4.0, 0.0, 1.0) * step(0.999, n.z);
        float g = detail(vec3(p.x * 0.5, p.y * 3.0, p.z * 3.0));
        albedo = vec3(0.52, 0.55, 0.58) * (1.0 + swirl * 0.07 + g * 0.1);
        rough = 0.27 + swirl * 0.06 + g * 0.1;
    } else {
        float g = detail(p * 0.8) + detail(p * 2.6) * 0.6;
        float saw = wall > 0.5 ? detail(vec3(p.x * 0.15, p.y * 0.15, p.z * 3.0)) : 0.0;
        albedo = vec3(0.36, 0.38, 0.40) * (1.0 + g * 0.2 + saw * 0.25);
        rough = 0.5 + g * 0.2;
        metal = 0.85;
    }
    result = finish(shade(world, n, albedo, metal, clamp(rough, 0.1, 1.0), ao));
}`;

export const DEPTH_FRAGMENT = HEAD + `
void main() {}`;

export const STOCK_DEPTH_FRAGMENT = HEAD + `
in float top;
uniform float bottom;
void main() { if (top < bottom + 0.02) discard; }`;

export const LINE_FRAGMENT = HEAD + `
uniform vec4 color;
out vec4 result;
void main() { result = color; }`;

export const BACK_VERTEX = HEAD + `
out vec2 uv;
void main() {
    uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

export const BACK_FRAGMENT = HEAD + `
in vec2 uv;
out vec4 result;
void main() {
    vec3 c = mix(vec3(0.105, 0.118, 0.13), vec3(0.24, 0.27, 0.30), smoothstep(0.1, 1.0, uv.y));
    c *= 1.0 - 0.25 * dot(uv - 0.5, uv - 0.5);
    result = vec4(c + (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0, 1.0);
}`;
