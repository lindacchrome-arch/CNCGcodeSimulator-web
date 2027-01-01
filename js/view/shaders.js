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

export const PANO_FRAGMENT = HEAD + `
// A shop floor painted round the viewer: across is the bearing, up is the angle
// above the horizon from -50 to 50 degrees. Nothing here is modelled in 3D.
in vec2 uv;
uniform int shop; // 1 industrial plant, 2 machine shop, 3 production hall
out vec4 result;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
// 1 inside the stripe of half width w about 0.
float stripe(float x, float w) { return 1.0 - smoothstep(w - 0.015, w + 0.015, abs(x)); }

void main() {
    float az = uv.x * 6.2831853, el = (uv.y - 0.5) * 1.7453293;
    vec2 d = vec2(cos(az), sin(az));
    float t = tan(el);
    // Distance to the walls, how high they go, and the eye's height, all in metres.
    float reach = shop == 1 ? 34.0 : shop == 2 ? 9.0 : 22.0;
    float roof = shop == 1 ? 13.0 : shop == 2 ? 4.2 : 7.0;
    float eyeHeight = 1.8;
    float onFloor = t < 0.0 ? eyeHeight / -t : 1e9, onRoof = t > 0.0 ? (roof - eyeHeight) / t : 1e9;
    float far = min(reach, min(onFloor, onRoof));
    vec2 at = d * far;               // metres across the room
    float h = eyeHeight + far * t;   // and up it
    float along = az * reach;        // metres along the wall
    vec3 c;
    if (onFloor < reach) {
        float grit = noise(at * 3.0) * 0.5 + noise(at * 0.7);
        c = (shop == 3 ? vec3(0.36, 0.40, 0.40) : vec3(0.30, 0.29, 0.27)) * (0.82 + grit * 0.22);
        vec3 paintColor = shop == 3 ? vec3(0.20, 0.45, 0.30) : vec3(0.75, 0.58, 0.08);
        float aisle = shop == 2 ? 2.6 : 5.0;
        c = mix(c, paintColor, stripe(abs(at.y) - aisle, 0.09) * 0.9);
        if (shop != 2) c *= 1.0 - 0.18 * max(stripe(fract(at.x / 6.0) - 0.5, 0.01), stripe(fract(at.y / 6.0) - 0.5, 0.01));
        // Light pools under the lamps.
        c *= 0.85 + 0.35 * exp(-2.5 * dot(fract(at / 7.0) - 0.5, fract(at / 7.0) - 0.5) * 6.0);
    } else if (onRoof < reach) {
        c = shop == 3 ? vec3(0.55, 0.57, 0.58) : vec3(0.10, 0.11, 0.12);
        if (shop == 1) { // trusses
            float beam = max(stripe(fract(at.x / 7.0) - 0.5, 0.025), stripe(fract(at.y / 7.0) - 0.5, 0.012));
            c = mix(c, vec3(0.22, 0.23, 0.24), beam);
        }
        vec2 cell = fract(at / (shop == 2 ? 2.6 : 7.0)) - 0.5;
        float lamp = shop == 1 ? 1.0 - smoothstep(0.05, 0.075, length(cell))
                   : shop == 2 ? stripe(cell.x, 0.05) * stripe(cell.y, 0.3) : stripe(cell.x, 0.04) * stripe(cell.y, 0.46);
        c = mix(c, vec3(1.6, 1.55, 1.4), lamp);
    } else if (shop == 1) { // steel-clad wall, high windows, columns and a crane rail
        c = vec3(0.24, 0.27, 0.29) * (0.92 + 0.08 * stripe(fract(along * 1.6) - 0.5, 0.2) + noise(vec2(along, h) * 2.0) * 0.06);
        if (h < 2.6) c = vec3(0.30, 0.31, 0.30) * (0.9 + noise(vec2(along, h) * 5.0) * 0.15);
        float pane = stripe(fract(along / 5.2) - 0.5, 0.36) * stripe(h - 8.3, 1.4);
        float bars = 1.0 - max(stripe(fract(along / 1.3) - 0.5, 0.025), stripe(fract(h / 0.9) - 0.5, 0.03));
        c = mix(c, mix(vec3(0.55, 0.68, 0.80), vec3(0.95, 0.97, 1.0), (h - 6.9) / 2.8) * bars, pane);
        float column = stripe(fract(along / 10.4) - 0.5, 0.035);
        c = mix(c, vec3(0.42, 0.30, 0.10) * (0.8 + 0.4 * stripe(fract(along * 2.9) - 0.5, 0.2)), column);
        c = mix(c, vec3(0.80, 0.60, 0.06), stripe(h - 5.9, 0.28));              // crane beam
        c = mix(c, vec3(0.12), stripe(h - 5.5, 0.06));
        c = mix(c, vec3(0.45, 0.12, 0.08), stripe(h - 3.4, 0.07));              // pipe runs
        c = mix(c, vec3(0.20, 0.34, 0.45), stripe(h - 3.1, 0.09));
    } else if (shop == 2) { // painted block wall, windows, pegboard
        vec2 brick = vec2(along / 0.5 + 0.5 * floor(h / 0.25), h / 0.25);
        c = vec3(0.52, 0.50, 0.44) * (0.9 + hash(floor(brick)) * 0.08);
        c *= 1.0 - 0.18 * max(stripe(fract(brick.x) - 0.5, 0.48) < 0.5 ? 1.0 : 0.0, stripe(fract(brick.y) - 0.5, 0.45) < 0.5 ? 1.0 : 0.0);
        if (h < 1.2) c *= vec3(0.55, 0.65, 0.70);
        float bay = floor(along / 3.6), x = fract(along / 3.6) - 0.5;
        if (mod(bay, 3.0) == 0.0) { // window
            float pane = stripe(x, 0.34) * stripe(h - 2.5, 0.75);
            c = mix(c, vec3(0.62, 0.74, 0.86) * (1.0 - stripe(fract(x * 4.5) - 0.5, 0.04) * 0.7), pane);
        } else if (mod(bay, 3.0) == 1.0) { // tool board
            float board = stripe(x, 0.36) * stripe(h - 2.2, 0.65);
            vec2 peg = vec2(along * 5.0, h * 2.6);
            float tool = step(0.55, hash(floor(peg))) * stripe(fract(peg.x) - 0.5, 0.16) * stripe(fract(peg.y) - 0.5, 0.38);
            c = mix(c, mix(vec3(0.36, 0.24, 0.13), vec3(0.08, 0.09, 0.10), tool), board);
        }
    } else { // clean white wall with a glazed office strip
        c = vec3(0.70, 0.72, 0.72) * (0.96 + noise(vec2(along, h)) * 0.06);
        c *= 1.0 - 0.14 * stripe(fract(along / 2.4) - 0.5, 0.008);
        float glass = stripe(h - 4.4, 0.8);
        c = mix(c, vec3(0.20, 0.30, 0.38) * (1.0 + 0.7 * step(0.6, hash(vec2(floor(along / 1.6), 3.0)))), glass * (1.0 - stripe(fract(along / 1.6) - 0.5, 0.02)));
        c = mix(c, vec3(0.20, 0.45, 0.30), stripe(h - 0.12, 0.12));
    }

    // Machines, benches and racks standing in front of the walls.
    for (int row = 0; row < 2; row++) {
        float r = reach * (row == 0 ? 0.82 : 0.58), w = shop == 2 ? 2.4 : 5.0;
        if (shop == 2 && row == 1) continue;
        float s = az * r / w, k = floor(s), x = fract(s) - 0.5;
        vec2 id = vec2(k, float(row) * 17.0 + float(shop));
        if (hash(id) < (row == 0 ? 0.28 : 0.6)) continue;
        float y = eyeHeight + r * t;
        if (r > onFloor || y < 0.0) continue; // the floor in front of it
        float half_ = 0.24 + 0.18 * hash(id + 3.0);
        float top = (shop == 2 ? 1.0 : 1.7) + hash(id + 7.0) * (shop == 2 ? 0.9 : 1.1);
        if (abs(x) > half_ || y > top) continue;
        vec3 body = shop == 3 ? vec3(0.80, 0.82, 0.83) : shop == 2 ? (hash(id + 1.0) > 0.5 ? vec3(0.45, 0.08, 0.06) : vec3(0.22, 0.30, 0.34))
                  : (hash(id + 1.0) > 0.5 ? vec3(0.17, 0.33, 0.30) : vec3(0.44, 0.45, 0.43));
        c = body * (0.75 + 0.3 * smoothstep(0.0, top, y)) * (x < 0.0 ? 1.0 : 0.86);
        if (shop == 2) { // drawers
            c *= 1.0 - 0.45 * stripe(fract(y * 4.5) - 0.5, 0.06);
        } else { // a guard window, a panel and a lamp
            if (abs(x + 0.06) < half_ * 0.55 && abs(y - top * 0.62) < top * 0.17) c = vec3(0.06, 0.09, 0.11) + 0.12 * stripe(x + y * 0.25 - 0.1, 0.03);
            if (abs(x - half_ * 0.72) < 0.035 && abs(y - top * 0.6) < 0.22) c = vec3(0.07);
            if (abs(x - half_ * 0.72) < 0.012 && abs(y - top - 0.12) < 0.1) c = vec3(0.2, 1.3, 0.4);
        }
        if (y < 0.18) c *= 0.4;
        far = r;
    }

    // Haze with distance, and kept dim so that the machine stands out.
    vec3 haze = shop == 3 ? vec3(0.62, 0.66, 0.68) : vec3(0.26, 0.28, 0.31);
    c = mix(c, haze, clamp(far / 110.0, 0.0, 0.4));
    result = vec4(c * 0.68, 1.0);
}
`;

export const SHOP_FRAGMENT = HEAD + `
in vec2 uv;
uniform sampler2D pano;
uniform vec3 forward, across, above; // the backdrop's camera, scaled to its field of view
out vec4 result;
void main() {
    vec3 d = normalize(forward + across * (uv.x * 2.0 - 1.0) + above * (uv.y * 2.0 - 1.0));
    float az = atan(d.y, d.x), el = asin(clamp(d.z, -1.0, 1.0));
    vec3 c = texture(pano, vec2(az / 6.2831853, el / 1.7453293 + 0.5)).rgb;
    c *= 1.0 - 0.3 * dot(uv - 0.5, uv - 0.5);
    result = vec4(c, 1.0);
}
`;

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
