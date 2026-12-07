/* Original illustrative command-map geometry. District ownership comes only from the API. */
import * as THREE from 'three';

const DISTRICTS = [
  { id: 'foundry', x: -20, z: -10, bounds: [-28, -13, -20, 0], tint: '#a47e65', roof: '#5a5852' },
  { id: 'cathedral', x: -7, z: -11, bounds: [-13, 1.5, -20, 0], tint: '#c9bf9f', roof: '#6f6d63' },
  { id: 'neon', x: 18, z: -10, bounds: [9, 28, -20, 0], tint: '#718499', roof: '#465466' },
  { id: 'brick', x: -20, z: 10, bounds: [-28, -13, 0, 20], tint: '#b86c55', roof: '#5b4e4b' },
  { id: 'canal', x: -7, z: 10, bounds: [-13, 1.5, 0, 20], tint: '#9fa68d', roof: '#596b5c' },
  { id: 'docks', x: 18, z: 10, bounds: [9, 28, 0, 20], tint: '#7c8f92', roof: '#4c5e62' },
];
const riverX = z => 5.15 + Math.sin(z * .125) * 1.7;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function random(seed = 17487) {
  return () => { seed = Math.imul(seed ^ seed >>> 15, 1 | seed); seed ^= seed + Math.imul(seed ^ seed >>> 7, 61 | seed); return ((seed ^ seed >>> 14) >>> 0) / 4294967296; };
}

function paintTexture(kind, emissive = false) {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const rng = random(kind === 'wall' ? 91 : 47);
  ctx.fillStyle = emissive ? '#000000' : kind === 'wall' ? '#d4cbb5' : '#858d83';
  ctx.fillRect(0, 0, 256, 256);
  if (kind === 'wall') {
    for (let y = 5; y < 256; y += 8) {
      if (!emissive) { ctx.fillStyle = '#7c7e7044'; ctx.fillRect(0, y, 256, 1); }
    }
    for (let row = 0; row < 4; row++) for (let col = 0; col < 4; col++) {
      const x = 18 + col * 60, y = 14 + row * 62, lit = rng() > .42;
      if (!emissive) {
        ctx.fillStyle = '#5a5f58'; ctx.fillRect(x - 4, y - 4, 33, 43);
        ctx.fillStyle = lit ? '#e5c17c' : '#243036'; ctx.fillRect(x, y, 25, 34);
        ctx.fillStyle = '#ded4b8'; ctx.fillRect(x - 5, y + 37, 35, 4);
        ctx.fillStyle = '#4e554d'; ctx.fillRect(x + 11, y, 2, 34); ctx.fillRect(x, y + 15, 25, 2);
      } else if (lit) {
        ctx.fillStyle = rng() > .25 ? '#ffc970' : '#ffdf9e'; ctx.fillRect(x, y, 25, 34);
        ctx.fillStyle = '#0d1418'; ctx.fillRect(x + 11, y, 2, 34); ctx.fillRect(x, y + 15, 25, 2);
      }
    }
  } else {
    for (let i = 0; i < 4000; i++) {
      ctx.fillStyle = `rgba(${rng() > .5 ? '225,218,190' : '22,32,36'},${.04 + rng() * .13})`;
      ctx.fillRect(rng() * 256, rng() * 256, 1 + rng() * 3, 1 + rng() * 3);
    }
    ctx.strokeStyle = '#5c6a6844'; ctx.lineWidth = 1;
    for (let p = 0; p < 256; p += 16) { ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, 256); ctx.stroke(); }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function riverStrip(leftOffset, rightOffset, zStart = -90, zEnd = 90, segments = 180) {
  const vertices = [], uv = [], indices = [];
  for (let index = 0; index <= segments; index++) {
    const z = zStart + (zEnd - zStart) * index / segments, x = riverX(z);
    vertices.push(x + leftOffset, 0, z, x + rightOffset, 0, z);
    uv.push(0, index / segments * 16, 1, index / segments * 16);
    if (index < segments) { const at = index * 2; indices.push(at, at + 2, at + 1, at + 1, at + 2, at + 3); }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); geometry.setIndex(indices); geometry.computeVertexNormals();
  return geometry;
}

function ownershipColor(record) {
  if (!record || record.state === 'unknown') return '#7f939a';
  if (record.state === 'contested') return '#ffb84d';
  if (record.holder?.mine || record.state === 'mine') return '#5ee69c';
  if (record.occupier || record.state === 'occupied') return '#f07167';
  if (record.holder) {
    const key = String(record.holder.gangId || record.holder.tag || record.holder.name || '');
    const hash = [...key].reduce((value, letter) => (value * 31 + letter.charCodeAt(0)) >>> 0, 0);
    return ['#56c2d6', '#e8be63', '#a688eb', '#5ecfa0'][hash % 4];
  }
  return '#6ed6e6';
}

function tradeColor(record) {
  const shock = Number(record?.tradeShock);
  if (!Number.isFinite(shock)) return '#6ed6e6';
  if (shock <= 0.97) return '#52e3a8';
  if (shock >= 1.04) return '#ffae42';
  return '#7fb6d4';
}

export async function createStrategyMap(host, { districts = [], selected = 'docks', onSelect, onLabels } = {}) {
  if (!host?.appendChild) throw new TypeError('The city renderer needs a host element.');
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.65));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.18;
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const canvas = renderer.domElement;
  canvas.className = 'strategy-city-canvas'; canvas.dataset.strategyRenderer = 'three'; canvas.dataset.threeRevision = THREE.REVISION;
  canvas.setAttribute('aria-hidden', 'true');
  Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%', touchAction: 'pan-y', cursor: 'grab' });

  const scene = new THREE.Scene(); scene.background = new THREE.Color('#101920');
  scene.fog = new THREE.FogExp2('#16232c', .0062);
  const camera = new THREE.OrthographicCamera(-35, 35, 24, -24, .1, 300);
  const target = new THREE.Vector3(0, 0, 0), cameraOffset = new THREE.Vector3(-47, 55, 58);
  const geometries = new Set(), materials = new Set(), textures = new Set();
  const districtSurfaces = [], districtBorders = [], selections = [], tradeArcMeshes = [];
  const buildings = [], roofs = [], pitchedRoofs = [], trims = [], details = [], lamps = [], leaves = [], trunks = [], streetSegments = [];
  const rng = random();
  const box = new THREE.BoxGeometry(1, 1, 1); geometries.add(box);
  const material = options => { const value = new THREE.MeshStandardMaterial(options); materials.add(value); return value; };
  const masonry = material({ color: '#8f9387', roughness: .92, metalness: .06 });
  const stone = material({ color: '#c4ba9b', roughness: .84 });
  const darkStone = material({ color: '#455154', roughness: .88 });
  const roofMaterial = material({ color: '#5c6b64', roughness: .82, metalness: .18 });
  const roadMaterial = material({ color: '#787562', roughness: .9 });
  const brass = material({ color: '#c9a663', metalness: .62, roughness: .52 });
  const lampMaterial = material({ color: '#ffe3a6', emissive: '#ffbf5e', emissiveIntensity: 2.3, roughness: .5 });
  const furnaceMaterial = material({ color: '#ff8a4c', emissive: '#ff5d1f', emissiveIntensity: 2.8, roughness: .4 });
  const neonPinkMaterial = material({ color: '#ff7ec1', emissive: '#ff3d9e', emissiveIntensity: 2.6, roughness: .35 });
  const neonCyanMaterial = material({ color: '#7eeeff', emissive: '#22dcff', emissiveIntensity: 2.4, roughness: .35 });
  const stainedGoldMaterial = material({ color: '#ffe194', emissive: '#ffbe47', emissiveIntensity: 2.0, roughness: .4 });
  const roofTexture = paintTexture('roof'); textures.add(roofTexture); roofMaterial.map = roofTexture;
  const wallTexture = paintTexture('wall'), litTexture = paintTexture('wall', true); textures.add(wallTexture); textures.add(litTexture);
  const wallMaterial = material({ color: '#dfd1b1', map: wallTexture, emissiveMap: litTexture, emissive: '#f0be74', emissiveIntensity: .92, roughness: .88 });
  const facadeMaterials = [wallMaterial, wallMaterial, roofMaterial, masonry, wallMaterial, wallMaterial];
  const city = new THREE.Group(); scene.add(city);
  const mesh = (geometry, mat, x, y, z, sx = 1, sy = 1, sz = 1) => {
    const value = new THREE.Mesh(geometry, mat); value.position.set(x, y, z); value.scale.set(sx, sy, sz); value.castShadow = true; value.receiveShadow = true; city.add(value); return value;
  };
  const block = (mat, x, y, z, sx, sy, sz) => mesh(box, mat, x, y, z, sx, sy, sz);
  const groundGeometry = new THREE.PlaneGeometry(220, 220); geometries.add(groundGeometry);
  const groundTexture = paintTexture('ground'); textures.add(groundTexture); groundTexture.wrapS = groundTexture.wrapT = THREE.RepeatWrapping; groundTexture.repeat.set(65, 65);
  const ground = mesh(groundGeometry, material({ color: '#2b383d', map: groundTexture, roughness: 1 }), 0, -.18, 0);
  ground.rotation.x = -Math.PI / 2; ground.castShadow = false;

  const riverMaterial = new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, uTrade: { value: 0 } },
    vertexShader: 'varying vec2 vUv; varying vec3 vWorld; void main(){vUv=uv; vWorld=(modelMatrix*vec4(position,1.)).xyz; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader: `varying vec2 vUv; varying vec3 vWorld; uniform float uTime; uniform float uTrade;
      void main(){
        float wave=sin(vWorld.z*3.1+vWorld.x*5.8-uTime*.55)*.5+.5;
        float fine=pow(max(0.,sin(vWorld.z*2.2+sin(vWorld.x*3.+uTime*.28))*sin(vWorld.z*9.+vWorld.x*4.4-uTime*.52)),7.);
        float edge=smoothstep(.02,.2,vUv.x)*smoothstep(.02,.2,1.-vUv.x);
        vec3 deep=mix(vec3(.018,.075,.115),vec3(.048,.165,.205),wave*.46);
        deep+=vec3(.19,.24,.22)*fine*.32;
        deep+=vec3(.11,.15,.16)*(1.-edge)*.28;
        deep+=vec3(.14,.095,.03)*uTrade*(.22+fine*.45);
        gl_FragColor=vec4(deep,1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    side: THREE.DoubleSide,
  });
  materials.add(riverMaterial);
  const riverGeometry = riverStrip(-2.35, 2.35); geometries.add(riverGeometry);
  const river = mesh(riverGeometry, riverMaterial, 0, -.08, 0); river.castShadow = river.receiveShadow = false;
  for (const side of [-1, 1]) {
    const quayGeometry = riverStrip(side < 0 ? -2.7 : 2.35, side < 0 ? -2.35 : 2.7); geometries.add(quayGeometry);
    const quay = mesh(quayGeometry, stone, 0, -.025, 0); quay.castShadow = false;
  }

  const districtFor = (x, z) => x < -13 ? z < 0 ? 'foundry' : 'brick' : x < riverX(z) ? z < 0 ? 'cathedral' : 'canal' : z < 0 ? 'neon' : 'docks';
  const districtColors = Object.fromEntries(DISTRICTS.map(item => [item.id, new THREE.Color(item.tint)]));
  const districtRoofs = Object.fromEntries(DISTRICTS.map(item => [item.id, new THREE.Color(item.roof)]));
  const nearLandmark = (x, z) => [[-6, -10, 3.2], [-21, -11, 3], [18, -10, 2.8], [-7, 9, 2.8]].some(([cx, cz, radius]) => Math.hypot(x - cx, z - cz) < radius);
  for (let row = 0; row < 12; row++) for (let column = 0; column < 17; column++) {
    const x = -25.6 + column * 3.2, z = -17.6 + row * 3.2;
    if (Math.abs(x - riverX(z)) < 4.0) continue;
    const district = districtFor(x, z), tint = districtColors[district], roofTint = districtRoofs[district];
    if (nearLandmark(x, z)) continue;
    trims.push({ x, y: -.04, z, sx: 2.85, sy: .16, sz: 2.85, color: '#697268' });
    for (const offset of [-.64, .64]) {
      const bx = x + offset, bz = z + (rng() - .5) * .25;
      const height = district === 'neon' ? 1.85 + rng() * 4.7 : district === 'docks' || district === 'foundry' ? 1.05 + rng() * 1.9 : 1.55 + rng() * 2.4;
      const sx = 1.01 + rng() * .17, sz = 1.95 + rng() * .4;
      const color = tint.clone().multiplyScalar(.9 + rng() * .26);
      buildings.push({ x: bx, y: height / 2, z: bz, sx, sy: height, sz, color, district });
      const pitched = district !== 'neon' && district !== 'foundry' && rng() > .64;
      roofs.push({ x: bx, y: height + .085, z: bz, sx: sx + .12, sy: .17, sz: sz + .12, color: roofTint.clone().multiplyScalar(.82 + rng() * .35) });
      if (pitched) pitchedRoofs.push({ x: bx, y: height + .42, z: bz, sx: (sx + .14) / Math.sqrt(2), sy: .72, sz: (sz + .14) / Math.sqrt(2), angle: Math.PI / 4, color: roofTint.clone().multiplyScalar(.84 + rng() * .34) });
      if (rng() > .3) details.push({ x: bx + (rng() - .5) * .5, y: height + .34, z: bz, sx: .45 + rng() * .2, sy: .35, sz: .55, color: '#5c6662' });
      if (rng() > .43) details.push({ x: bx + .25, y: height + .48, z: bz + .45, sx: .16, sy: .8, sz: .18, color: '#4d5550' });
      if (district !== 'docks' && rng() > .62) {
        const corniceHeight = height * .78;
        trims.push({ x: bx, y: corniceHeight, z: bz, sx: sx + .055, sy: .065, sz: sz + .055, color: '#c4ba9b' });
      }
    }
    if ((row + column) % 3 === 0) {
      lamps.push({ x: x - 1.45, y: 1.06, z: z + 1.44, sx: .065, sy: 2.1, sz: .065 });
      details.push({ x: x - 1.45, y: .13, z: z + 1.44, sx: .23, sy: .24, sz: .23, color: '#424b4a' });
    }
  }
  for (let row = 0; row <= 12; row++) {
    const z = -19.2 + row * 3.2, edge = riverX(z);
    streetSegments.push({ x: (-28 + edge - 2.8) / 2, y: -.025, z, sx: edge + 25.2, sy: .035, sz: row % 3 === 0 ? .45 : .29 });
    streetSegments.push({ x: (edge + 2.8 + 28) / 2, y: -.025, z, sx: 25.2 - edge, sy: .035, sz: row % 3 === 0 ? .45 : .29 });
  }
  for (let column = 0; column <= 17; column++) {
    const x = -27.2 + column * 3.2;
    if (x > 1 && x < 10) continue;
    streetSegments.push({ x, y: -.02, z: 0, sx: column % 4 === 0 ? .46 : .28, sy: .04, sz: 40 });
  }

  const dummy = new THREE.Object3D();
  function instances(items, geometry, mat, shadows = true) {
    const value = new THREE.InstancedMesh(geometry, mat, items.length);
    items.forEach((item, index) => {
      dummy.position.set(item.x, item.y, item.z); dummy.rotation.set(0, item.angle || 0, 0); dummy.scale.set(item.sx, item.sy, item.sz); dummy.updateMatrix();
      value.setMatrixAt(index, dummy.matrix);
      if (item.color) value.setColorAt(index, new THREE.Color(item.color));
    });
    value.instanceMatrix.needsUpdate = true;
    if (value.instanceColor) value.instanceColor.needsUpdate = true;
    value.castShadow = shadows; value.receiveShadow = true; city.add(value); return value;
  }
  instances(streetSegments, box, roadMaterial, false);
  instances(trims, box, masonry);
  const buildingMesh = instances(buildings, box, facadeMaterials);
  instances(roofs, box, roofMaterial); instances(details, box, darkStone);
  const pitchedGeometry = new THREE.ConeGeometry(1, 1, 4); geometries.add(pitchedGeometry);
  instances(pitchedRoofs, pitchedGeometry, roofMaterial);
  instances(lamps, box, brass);
  instances(lamps.map(item => ({ ...item, y: 2.16, sx: .21, sy: .24, sz: .21 })), box, lampMaterial, false);

  function bridge(z, width) {
    const x = riverX(z), half = 3.45;
    block(stone, x, .81, z, half * 2 + .65, .24, width);
    block(darkStone, x, .96, z, half * 2 + .7, .07, width - .2);
    for (const side of [-1, 1]) {
      block(stone, x, 1.21, z + side * width / 2, half * 2 + .7, .6, .14);
      for (let index = 0; index < 16; index++) block(darkStone, x - half + index * (half * 2 / 15), 1.25, z + side * width / 2, .09, .27, .17);
      block(lampMaterial, x - half + .7, 1.68, z + side * width / 2, .18, .22, .18);
      block(lampMaterial, x + half - .7, 1.68, z + side * width / 2, .18, .22, .18);
      const arch = new THREE.Shape();
      arch.moveTo(-half, .68); arch.lineTo(half, .68); arch.lineTo(half, -.1); arch.lineTo(2.5, -.1);
      for (let i = 0; i <= 20; i++) { const t = i / 20 * Math.PI; arch.lineTo(Math.cos(t) * 2.5, -.1 + Math.sin(t) * .63); }
      arch.lineTo(-half, -.1); arch.closePath();
      const geometry = new THREE.ExtrudeGeometry(arch, { depth: .22, bevelEnabled: false }); geometries.add(geometry);
      mesh(geometry, masonry, x, 0, z + side * (width / 2 - .05));
    }
  }
  bridge(-11.2, 1.35); bridge(1.6, 1.65); bridge(14.4, 1.3);

  // Cathedral Hill: grand stone nave, glowing stained-glass lancets, and gleaming brass spire.
  const coneGeometry = new THREE.ConeGeometry(1, 1, 4); geometries.add(coneGeometry);
  const cylinderGeometry = new THREE.CylinderGeometry(1, 1, 1, 12); geometries.add(cylinderGeometry);
  block(stone, -6, 1.55, -10, 2.5, 3.1, 4.9);
  const naveRoof = mesh(coneGeometry, roofMaterial, -6, 3.7, -10, 1.88, 1.8, 3.55); naveRoof.rotation.y = Math.PI / 4;
  for (const x of [-7.35, -4.65]) {
    block(stone, x, 2.3, -7.65, .9, 4.6, .95);
    mesh(coneGeometry, roofMaterial, x, 5.5, -7.65, .8, 2.3, .8);
    block(stainedGoldMaterial, x, 2.5, -7.15, .28, 1.35, .05);
    for (let z = -11.8; z < -7; z += 1.2) block(stone, x, 1.2, z, .32, 2.4, .42);
  }
  block(stainedGoldMaterial, -6, 2.1, -7.52, .75, 1.2, .05);
  block(stone, -6, 3.8, -11.5, 1.05, 4.5, 1.05);
  mesh(coneGeometry, brass, -6, 7.2, -11.5, 1.1, 2.8, 1.1);
  block(brass, -6, 8.9, -11.5, .09, .8, .09); block(brass, -6, 9, -11.5, .48, .07, .07);

  // Old Foundry: sheds, tall chimneys, and molten amber furnace glow.
  block(darkStone, -21, 1.0, -11, 4.1, 2, 3.8);
  for (let index = 0; index < 3; index++) {
    const x = -22.4 + index * 1.4;
    const roof = mesh(coneGeometry, roofMaterial, x, 2.4, -11, 1.05, 1.1, 2.8); roof.rotation.y = Math.PI / 4;
    mesh(cylinderGeometry, masonry, x, 3.4 + index * .1, -12.1, .3, 6.7 + index * .2, .3);
    mesh(cylinderGeometry, darkStone, x, 6.85 + index * .2, -12.1, .4, .22, .4);
    block(furnaceMaterial, x, .85, -9.04, .68, 1.05, .05);
  }
  const foundryGlow = new THREE.PointLight('#ff7733', 9, 16, 1.6);
  foundryGlow.position.set(-21, 3.2, -8.5);
  city.add(foundryGlow);

  // The Neon Mile: art-deco tower with vibrant magenta & cyan neon bands.
  block(masonry, 18, 2.9, -10, 3.1, 5.8, 3.4);
  block(stone, 18, 6.6, -10, 2.3, 1.7, 2.6);
  block(roofMaterial, 18, 7.8, -10, 1.5, .7, 1.8);
  block(brass, 18, 8.7, -10, .12, 1.2, .12);
  block(neonPinkMaterial, 18, 5.75, -8.25, 3.22, .16, .08);
  block(neonCyanMaterial, 18, 7.42, -8.65, 2.42, .14, .08);
  block(neonPinkMaterial, 15.2, 2.8, -6.2, .14, 1.9, .14);
  block(neonCyanMaterial, 21.6, 2.6, -6.4, .14, 1.8, .14);
  for (let level = 1; level < 6; level++) for (let col = -1; col <= 1; col++) block(lampMaterial, 18 + col * .75, level * .8, -8.285, .25, .4, .035);
  const neonGlow = new THREE.PointLight('#ff56ad', 9, 16, 1.6);
  neonGlow.position.set(18, 5.5, -7.2);
  city.add(neonGlow);

  // Canal Row: bright emerald gardens and illuminated fountain square.
  block(darkStone, -7, .02, 9, 4.3, .12, 4.3);
  mesh(cylinderGeometry, stone, -7, .18, 9, 1.12, .3, 1.12);
  mesh(cylinderGeometry, neonCyanMaterial, -7, .34, 9, .86, .06, .86);
  mesh(cylinderGeometry, brass, -7, .69, 9, .12, .95, .12);
  const leafGeometry = new THREE.SphereGeometry(1, 6, 5); geometries.add(leafGeometry);
  for (const [x, z] of [[-8.7, 7.3], [-5.3, 7.3], [-8.7, 10.7], [-5.3, 10.7], [-24, 17], [-15, -17], [23, -16], [14, 17]]) {
    trunks.push({ x, y: .65, z, sx: .15, sy: 1.3, sz: .15 });
    leaves.push({ x, y: 1.5, z, sx: .65, sy: 1.05, sz: .65, color: new THREE.Color('#5a8e58').multiplyScalar(.88 + rng() * .26) });
  }
  instances(trunks, box, darkStone); instances(leaves, leafGeometry, material({ color: '#78ad6e', roughness: .95 }));

  // The Docks: waterfront piers, harbor cranes, cargo, and warm pier lanterns.
  for (const z of [6.5, 10, 17]) {
    const edge = riverX(z) + 2.6;
    block(darkStone, edge - .9, .03, z, 2.3, .24, .7);
    for (const dx of [-1.7, -.5]) for (const dz of [-.25, .25]) block(masonry, edge + dx, -.05, z + dz, .12, .8, .12);
    block(masonry, edge + 1.2, .3, z + .7, .55, .55, .55);
    block(lampMaterial, edge - 1.85, .55, z, .16, .2, .16);
  }
  for (const [z, side] of [[-3, -1], [8, 1], [18, -.6]]) {
    const x = riverX(z) + side * .65;
    block(darkStone, x, .16, z, .65, .32, 2.3); block(masonry, x, .45, z + .65, .5, .45, .65);
    block(brass, x, .45, z - .45, .42, .3, .85);
    block(lampMaterial, x, .76, z + .65, .14, .14, .14);
  }

  // District territory washes + raised glowing border rails (thick & legible on every GPU).
  const borderY = .16, records = new Map(districts.map(item => [item.id, item]));
  for (const definition of DISTRICTS) {
    const [left, right, top, bottom] = definition.bounds;
    const shape = new THREE.Shape(); shape.moveTo(left, top); shape.lineTo(right, top); shape.lineTo(right, bottom); shape.lineTo(left, bottom); shape.closePath();
    const fillGeometry = new THREE.ShapeGeometry(shape); fillGeometry.rotateX(-Math.PI / 2); geometries.add(fillGeometry);
    const fillMaterial = new THREE.MeshBasicMaterial({ color: ownershipColor(records.get(definition.id)), transparent: true, opacity: .1, depthWrite: false, side: THREE.DoubleSide }); materials.add(fillMaterial);
    const surface = mesh(fillGeometry, fillMaterial, 0, .04, 0); surface.castShadow = surface.receiveShadow = false; surface.userData.district = definition.id; districtSurfaces.push(surface); selections.push(surface);
    surface.scale.z = -1;

    const borderMat = new THREE.MeshBasicMaterial({ color: '#e6ca86', transparent: true, opacity: .45 }); materials.add(borderMat);
    const group = new THREE.Group();
    group.userData.district = definition.id;
    group.userData.material = borderMat;
    const w = right - left, h = bottom - top, cx = (left + right) / 2, cz = (top + bottom) / 2, thick = .24;
    for (const [px, pz, sx, sz] of [
      [cx, top, w + thick, thick], [cx, bottom, w + thick, thick],
      [left, cz, thick, h], [right, cz, thick, h],
    ]) {
      const seg = new THREE.Mesh(box, borderMat);
      seg.position.set(px, borderY, pz); seg.scale.set(sx, .11, sz);
      group.add(seg);
    }
    city.add(group);
    districtBorders.push(group);
  }

  // Pulsing "YOU ARE HERE" beacon + Flashpoint beacon.
  const ringGeometry = new THREE.RingGeometry(1.4, 2.05, 32); ringGeometry.rotateX(-Math.PI / 2); geometries.add(ringGeometry);
  const beamGeometry = new THREE.CylinderGeometry(.18, .65, 9.5, 16, 1, true); geometries.add(beamGeometry);
  const hereMat = new THREE.MeshBasicMaterial({ color: '#5ee69c', transparent: true, opacity: .82, side: THREE.DoubleSide, depthWrite: false }); materials.add(hereMat);
  const hereBeamMat = new THREE.MeshBasicMaterial({ color: '#5ee69c', transparent: true, opacity: .24, side: THREE.DoubleSide, depthWrite: false }); materials.add(hereBeamMat);
  const hereGroup = new THREE.Group();
  const hereRing = new THREE.Mesh(ringGeometry, hereMat); hereRing.position.y = .26;
  const hereBeam = new THREE.Mesh(beamGeometry, hereBeamMat); hereBeam.position.y = 5.0;
  hereGroup.add(hereRing, hereBeam);
  city.add(hereGroup);

  const diamondGeometry = new THREE.OctahedronGeometry(.85, 0); geometries.add(diamondGeometry);
  const flashMat = new THREE.MeshBasicMaterial({ color: '#ffd166', transparent: true, opacity: .92 }); materials.add(flashMat);
  const flashHaloMat = new THREE.MeshBasicMaterial({ color: '#ffb84d', transparent: true, opacity: .55, side: THREE.DoubleSide, depthWrite: false }); materials.add(flashHaloMat);
  const flashGroup = new THREE.Group();
  const flashDiamond = new THREE.Mesh(diamondGeometry, flashMat); flashDiamond.position.y = 9.2;
  const flashRing = new THREE.Mesh(ringGeometry, flashHaloMat); flashRing.position.y = .28; flashRing.scale.setScalar(1.25);
  flashGroup.add(flashDiamond, flashRing);
  city.add(flashGroup);

  // Curved golden trade-route arcs (visible in Trade mode, showing top spread across wards).
  const tradeGroup = new THREE.Group();
  city.add(tradeGroup);
  const arcMat = new THREE.MeshBasicMaterial({ color: '#ffd466', transparent: true, opacity: .82 }); materials.add(arcMat);
  const pulseGeo = new THREE.SphereGeometry(.42, 10, 10); geometries.add(pulseGeo);
  const pulseMat = new THREE.MeshBasicMaterial({ color: '#fff3b8' }); materials.add(pulseMat);
  const tradeCurves = [];
  function rebuildTradeArcs() {
    while (tradeGroup.children.length) tradeGroup.remove(tradeGroup.children[0]);
    tradeCurves.length = 0;
    const ranked = DISTRICTS.map(def => ({ def, shock: Number(records.get(def.id)?.tradeShock ?? 1) })).sort((a, b) => a.shock - b.shock);
    const pairs = ranked.length >= 2
      ? [[ranked[0].def, ranked[ranked.length - 1].def], [ranked[1].def, ranked[ranked.length - 2].def]]
      : [];
    for (const [from, to] of pairs) {
      if (!from || !to || from.id === to.id) continue;
      const start = new THREE.Vector3(from.x, 2.2, from.z);
      const end = new THREE.Vector3(to.x, 2.2, to.z);
      const mid = start.clone().lerp(end, .5); mid.y = 10.5;
      const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
      const tubeGeo = new THREE.TubeGeometry(curve, 28, .16, 6, false); geometries.add(tubeGeo);
      const tube = new THREE.Mesh(tubeGeo, arcMat);
      const traveler = new THREE.Mesh(pulseGeo, pulseMat);
      tradeGroup.add(tube, traveler);
      tradeCurves.push({ curve, traveler });
      tradeArcMeshes.push(tube);
    }
  }
  rebuildTradeArcs();

  function syncBeacons() {
    const hereRec = [...records.values()].find(d => d.isHere);
    const hereDef = DISTRICTS.find(item => item.id === hereRec?.id);
    hereGroup.visible = !!hereDef;
    if (hereDef) hereGroup.position.set(hereDef.x, 0, hereDef.z);

    const flashRec = [...records.values()].find(d => d.flashpoint);
    const flashDef = DISTRICTS.find(item => item.id === flashRec?.id);
    flashGroup.visible = !!flashDef;
    if (flashDef) flashGroup.position.set(flashDef.x, 0, flashDef.z);
  }
  syncBeacons();

  const hemisphere = new THREE.HemisphereLight('#9bc4df', '#1e272e', 2.05); scene.add(hemisphere);
  const sun = new THREE.DirectionalLight('#ffd798', 3.3); sun.position.set(-26, 46, -12); sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024); sun.shadow.camera.left = -40; sun.shadow.camera.right = 40; sun.shadow.camera.top = 34; sun.shadow.camera.bottom = -34;
  sun.shadow.camera.near = 1; sun.shadow.camera.far = 110; sun.shadow.bias = -.0003; sun.shadow.normalBias = .08; sun.shadow.radius = 2;
  scene.add(sun, new THREE.AmbientLight('#7a94a6', .45));

  let destroyed = false, contextLost = false, labelsDirty = true, mode = 'districts', hovered = null, zoom = 1, width = 1, height = 1, dragging = null, frame = 0, visible = true, lastTime = 0;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const pointer = new THREE.Vector2(), raycaster = new THREE.Raycaster();
  const cameraRight = new THREE.Vector3(.777, 0, .63), cameraUpGround = new THREE.Vector3(-.63, 0, .777);

  function reportLabels() {
    if (!labelsDirty || typeof onLabels !== 'function') return;
    labelsDirty = false;
    onLabels(DISTRICTS.map(item => {
      const value = new THREE.Vector3(item.x, 2.6, item.z).project(camera);
      return { id: item.id, x: (value.x + 1) * 50, y: (1 - value.y) * 50 };
    }));
  }
  function render() {
    if (destroyed || contextLost) return;
    camera.position.copy(target).add(cameraOffset); camera.lookAt(target); camera.updateMatrixWorld(); renderer.render(scene, camera); reportLabels();
  }
  function updateEmphasis() {
    for (const surface of districtSurfaces) {
      const id = surface.userData.district, record = records.get(id);
      const isSel = id === selected, isHov = id === hovered;
      surface.material.color.set(mode === 'trade' ? tradeColor(record) : ownershipColor(record));
      surface.material.opacity = isSel ? (mode === 'influence' ? .38 : .27)
        : isHov ? .22
        : mode === 'influence' ? .24 : mode === 'trade' ? .17 : .09;
    }
    for (const group of districtBorders) {
      const id = group.userData.district, record = records.get(id), mat = group.userData.material;
      const isSel = id === selected, isHov = id === hovered;
      mat.color.set(isSel ? '#ffe79e' : isHov ? '#fff2c2' : mode === 'trade' ? tradeColor(record) : ownershipColor(record));
      mat.opacity = isSel ? .96 : isHov ? .82 : mode === 'influence' ? .76 : .48;
    }
    tradeGroup.visible = mode === 'trade';
    roadMaterial.color.set(mode === 'trade' ? '#d4b56a' : '#787562');
    riverMaterial.uniforms.uTrade.value = mode === 'trade' ? 1 : 0;
    render();
  }
  function resize() {
    if (destroyed) return;
    const rect = host.getBoundingClientRect(); width = Math.max(1, Math.round(rect.width)); height = Math.max(1, Math.round(rect.height));
    const aspect = width / height, viewHeight = Math.max(48, 66 / aspect);
    camera.left = -viewHeight * aspect / 2; camera.right = viewHeight * aspect / 2; camera.top = viewHeight / 2; camera.bottom = -viewHeight / 2; camera.zoom = zoom; camera.updateProjectionMatrix();
    renderer.setSize(width, height, false); labelsDirty = true; render();
  }
  function stopAnimation() { if (frame) cancelAnimationFrame(frame); frame = 0; }
  function animate(time) {
    frame = 0;
    if (destroyed || contextLost || !visible || document.hidden || reduceMotion.matches) return;
    if (time - lastTime > 55) {
      const sec = time / 1000;
      riverMaterial.uniforms.uTime.value = sec;
      if (hereGroup.visible) {
        const s = 1 + Math.sin(sec * 2.6) * .16;
        hereRing.scale.set(s, s, s);
        hereMat.opacity = .62 + Math.sin(sec * 2.6) * .26;
      }
      if (flashGroup.visible) {
        flashDiamond.rotation.y = sec * 1.4;
        flashDiamond.position.y = 9.0 + Math.sin(sec * 2.8) * .55;
        const fs = 1.15 + Math.sin(sec * 3.1) * .22;
        flashRing.scale.set(fs, fs, fs);
      }
      if (tradeGroup.visible) {
        tradeCurves.forEach((item, idx) => {
          const t = (sec * .32 + idx * .5) % 1;
          item.curve.getPoint(t, item.traveler.position);
        });
      }
      render(); lastTime = time;
    }
    frame = requestAnimationFrame(animate);
  }
  function syncAnimation() {
    stopAnimation(); if (!destroyed && !contextLost && visible && !document.hidden && !reduceMotion.matches) frame = requestAnimationFrame(animate);
  }
  function zoomBy(amount) { zoom = clamp(zoom + Number(amount || 0), .7, 1.8); resize(); }
  function reset() { zoom = 1; target.set(0, 0, 0); resize(); }
  function select(id) { if (!DISTRICTS.some(item => item.id === id)) return; selected = id; updateEmphasis(); }
  function setMode(next) { mode = ['districts', 'influence', 'trade'].includes(String(next).toLowerCase()) ? String(next).toLowerCase() : 'districts'; canvas.dataset.mapMode = mode; updateEmphasis(); }
  function hitDistrict(event) {
    const rect = canvas.getBoundingClientRect();
    pointer.set((event.clientX - rect.left) / rect.width * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    const building = raycaster.intersectObject(buildingMesh)[0];
    let id = building?.instanceId !== undefined ? buildings[building.instanceId]?.district : null;
    if (!id) id = raycaster.intersectObjects(selections)[0]?.object.userData.district;
    return id || null;
  }

  const onPointerDown = event => {
    if (event.button !== 0) return;
    dragging = { x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false, pointer: event.pointerId };
    canvas.setPointerCapture(event.pointerId); canvas.style.cursor = 'grabbing';
  };
  const onPointerMove = event => {
    if (dragging && dragging.pointer === event.pointerId) {
      const dx = event.clientX - dragging.lastX, dy = event.clientY - dragging.lastY;
      if (Math.hypot(event.clientX - dragging.x, event.clientY - dragging.y) > 5) dragging.moved = true;
      if (dragging.moved) {
        const scale = (camera.right - camera.left) / width / zoom;
        target.addScaledVector(cameraRight, -dx * scale).addScaledVector(cameraUpGround, dy * scale * 1.25);
        target.x = clamp(target.x, -14, 14); target.z = clamp(target.z, -12, 12); labelsDirty = true; render();
      }
      dragging.lastX = event.clientX; dragging.lastY = event.clientY;
      return;
    }
    const nextHover = hitDistrict(event);
    if (nextHover !== hovered) {
      hovered = nextHover;
      canvas.style.cursor = hovered ? 'pointer' : 'grab';
      updateEmphasis();
    }
  };
  const onPointerLeave = () => {
    if (!dragging && hovered) { hovered = null; canvas.style.cursor = 'grab'; updateEmphasis(); }
  };
  const onPointerUp = event => {
    if (!dragging || dragging.pointer !== event.pointerId) return;
    if (!dragging.moved) {
      const id = hitDistrict(event);
      if (id) { select(id); onSelect?.(id); }
    }
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    dragging = null; canvas.style.cursor = hovered ? 'pointer' : 'grab';
  };
  const onPointerCancel = () => { dragging = null; canvas.style.cursor = 'grab'; };
  const onWheel = event => { if (event.ctrlKey || event.metaKey) return; event.preventDefault(); zoomBy(-Math.sign(event.deltaY) * .08); };
  const onContextLost = event => { event.preventDefault(); contextLost = true; stopAnimation(); host.dataset.strategyRenderer = 'lost'; canvas.style.visibility = 'hidden'; };
  const onContextRestored = () => { if (destroyed) return; contextLost = false; canvas.style.visibility = ''; host.dataset.strategyRenderer = 'ready'; resize(); syncAnimation(); };
  canvas.addEventListener('pointerdown', onPointerDown); canvas.addEventListener('pointermove', onPointerMove); canvas.addEventListener('pointerleave', onPointerLeave); canvas.addEventListener('pointerup', onPointerUp); canvas.addEventListener('pointercancel', onPointerCancel);
  canvas.addEventListener('wheel', onWheel, { passive: false }); canvas.addEventListener('webglcontextlost', onContextLost); canvas.addEventListener('webglcontextrestored', onContextRestored);
  document.addEventListener('visibilitychange', syncAnimation); reduceMotion.addEventListener('change', syncAnimation);
  const resizeObserver = new ResizeObserver(resize); resizeObserver.observe(host);
  const intersectionObserver = new IntersectionObserver(entries => { visible = entries[0]?.isIntersecting !== false; syncAnimation(); }, { threshold: .01 }); intersectionObserver.observe(host);
  function destroy() {
    if (destroyed) return; destroyed = true; stopAnimation(); resizeObserver.disconnect(); intersectionObserver.disconnect();
    document.removeEventListener('visibilitychange', syncAnimation); reduceMotion.removeEventListener('change', syncAnimation);
    canvas.removeEventListener('pointerdown', onPointerDown); canvas.removeEventListener('pointermove', onPointerMove); canvas.removeEventListener('pointerleave', onPointerLeave); canvas.removeEventListener('pointerup', onPointerUp); canvas.removeEventListener('pointercancel', onPointerCancel);
    canvas.removeEventListener('wheel', onWheel); canvas.removeEventListener('webglcontextlost', onContextLost); canvas.removeEventListener('webglcontextrestored', onContextRestored);
    for (const value of geometries) value.dispose(); for (const value of materials) value.dispose(); for (const value of textures) value.dispose();
    scene.traverse(value => { if (value.isInstancedMesh) value.dispose(); });
    renderer.renderLists.dispose(); renderer.dispose(); renderer.forceContextLoss(); canvas.remove(); delete host.dataset.strategyRenderer;
  }
  try {
    host.append(canvas); host.dataset.strategyRenderer = 'ready'; canvas.dataset.buildings = String(buildings.length); canvas.dataset.mapMode = mode;
    updateEmphasis(); resize(); syncAnimation();
  } catch (error) { destroy(); throw error; }
  return { select, setMode, resize, zoom: zoomBy, reset, destroy };
}
