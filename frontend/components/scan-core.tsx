'use client';
import {useEffect, useRef, useState} from 'react';

/**
 * The centrepiece drawn over a video while it is analyzed: a rotating point sphere with a scan band
 * sweeping through it and, unless `orbits` is false, one node per running model orbiting it, lit in
 * turn every 450 ms. The screening page turns the nodes off and orbits the file's frames instead.
 *
 * three.js is loaded only when this mounts. Without WebGL (old browsers, tests) `fallback` is shown.
 * With reduced motion one still frame is drawn.
 */
export function ScanCore({models, fallback, orbits: showOrbits = true}: {models: number; fallback?: React.ReactNode; orbits?: boolean}) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let disposed = false;
    let cleanup = () => {};

    import('three').then(THREE => {
      if (disposed) return;
      let renderer: InstanceType<typeof THREE.WebGLRenderer>;
      try {
        renderer = new THREE.WebGLRenderer({antialias: true, alpha: true, powerPreference: 'low-power'});
      } catch {
        setFailed(true);
        return;
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setClearColor(0x000000, 0);
      el.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 20);
      camera.position.set(0, 0.35, 5.2);
      camera.lookAt(0, 0, 0);

      // Scene colour comes from the --stage-accent token so the scan matches the dark media stage.
      const accent = new THREE.Color(getComputedStyle(el).getPropertyValue('--stage-accent').trim() || 'white');
      const hot = new THREE.Color(getComputedStyle(el).getPropertyValue('--white').trim() || 'white');
      const group = new THREE.Group();
      group.rotation.z = 0.18;
      scene.add(group);

      // Point sphere on a Fibonacci lattice, lit where the scan band passes.
      const count = 2200;
      const positions = new Float32Array(count * 3);
      const seeds = new Float32Array(count);
      const golden = Math.PI * (3 - Math.sqrt(5));
      for (let i = 0; i < count; i++) {
        const y = 1 - (i / (count - 1)) * 2;
        const r = Math.sqrt(1 - y * y);
        const theta = golden * i;
        positions.set([Math.cos(theta) * r, y, Math.sin(theta) * r], i * 3);
        seeds[i] = Math.random();
      }
      const sphereGeo = new THREE.BufferGeometry();
      sphereGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      sphereGeo.setAttribute('seed', new THREE.BufferAttribute(seeds, 1));
      const uniforms = {
        uTime: {value: 0},
        uScan: {value: 0},
        uScale: {value: 1},
        uColor: {value: accent},
        uHot: {value: hot},
      };
      const sphereMat = new THREE.ShaderMaterial({
        uniforms,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        vertexShader: `
          attribute float seed;
          uniform float uTime; uniform float uScan; uniform float uScale;
          varying float vGlow; varying float vFacing; varying float vSeed;
          void main() {
            vec3 p = position * (1.0 + 0.018 * sin(uTime * 2.0 + seed * 40.0));
            vec4 world = modelMatrix * vec4(p, 1.0);
            float band = 1.0 - smoothstep(0.0, 0.11, abs(world.y - uScan));
            float trail = (1.0 - smoothstep(0.0, 0.6, uScan - world.y)) * step(world.y, uScan) * 0.35;
            vGlow = max(band, trail);
            vSeed = seed;
            vec4 mv = viewMatrix * world;
            vFacing = clamp(normalize(mat3(modelMatrix) * p).z * 0.5 + 0.5, 0.0, 1.0);
            gl_Position = projectionMatrix * mv;
            gl_PointSize = uScale * (1.6 + 2.6 * band) * (4.6 / -mv.z);
          }`,
        fragmentShader: `
          uniform vec3 uColor; uniform vec3 uHot; uniform float uTime;
          varying float vGlow; varying float vFacing; varying float vSeed;
          void main() {
            float d = length(gl_PointCoord - 0.5);
            if (d > 0.5) discard;
            float soft = 1.0 - smoothstep(0.15, 0.5, d);
            float twinkle = 0.75 + 0.25 * sin(uTime * 3.0 + vSeed * 60.0);
            float base = mix(0.12, 0.5, vFacing) * twinkle;
            vec3 col = mix(uColor, uHot, vGlow * 0.8);
            gl_FragColor = vec4(col, soft * (base + vGlow * 0.9));
          }`,
      });
      group.add(new THREE.Points(sphereGeo, sphereMat));

      // The ring that rides the scan band around the sphere's surface.
      const ringPoints = Array.from({length: 129}, (_, i) => {
        const a = (i / 128) * Math.PI * 2;
        return new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
      });
      const ringMat = new THREE.LineBasicMaterial({color: hot, transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false});
      const ring = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(ringPoints), ringMat);
      scene.add(ring);

      // One orbit and node per running model.
      const orbitCount = showOrbits ? Math.max(1, Math.min(models, 8)) : 0;
      const orbits: {pivot: InstanceType<typeof THREE.Group>; node: InstanceType<typeof THREE.Mesh>; mat: InstanceType<typeof THREE.MeshBasicMaterial>; speed: number; phase: number}[] = [];
      const orbitGeo = new THREE.BufferGeometry().setFromPoints(ringPoints);
      const nodeGeo = new THREE.SphereGeometry(0.045, 12, 12);
      const orbitMat = new THREE.LineBasicMaterial({color: accent, transparent: true, opacity: 0.16, depthWrite: false});
      for (let i = 0; i < orbitCount; i++) {
        const pivot = new THREE.Group();
        pivot.rotation.set(1.15 + (i % 2 ? 0.35 : -0.35), (i / orbitCount) * Math.PI, 0);
        const radius = 1.38 + (i % 3) * 0.09;
        const line = new THREE.LineLoop(orbitGeo, orbitMat);
        line.scale.setScalar(radius);
        pivot.add(line);
        const mat = new THREE.MeshBasicMaterial({color: accent, transparent: true, opacity: 0.5});
        const node = new THREE.Mesh(nodeGeo, mat);
        node.userData.radius = radius;
        pivot.add(node);
        scene.add(pivot);
        orbits.push({pivot, node, mat, speed: 0.55 + i * 0.08, phase: (i / orbitCount) * Math.PI * 2});
      }

      const resize = () => {
        const {width, height} = el.getBoundingClientRect();
        if (!width || !height) return;
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        uniforms.uScale.value = (height / 220) * renderer.getPixelRatio();
      };
      resize();
      const observer = new ResizeObserver(resize);
      observer.observe(el);

      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const start = performance.now();
      let frame = 0;
      const draw = (now: number) => {
        const t = reduced ? 1.2 : (now - start) / 1000;
        uniforms.uTime.value = t;
        group.rotation.y = t * 0.32;
        const scan = Math.sin(t * 1.35) * 1.05;
        uniforms.uScan.value = scan;
        const r = Math.sqrt(Math.max(0, 1 - scan * scan)) * 1.02;
        ring.position.y = scan;
        ring.scale.set(r, 1, r);
        ringMat.opacity = 0.25 + 0.5 * r;
        const active = Math.floor((t * 1000) / 450) % Math.max(models, 1);
        orbits.forEach((orbit, i) => {
          const a = orbit.phase + t * orbit.speed;
          const radius = orbit.node.userData.radius as number;
          orbit.node.position.set(Math.cos(a) * radius, 0, Math.sin(a) * radius);
          const on = i === active;
          orbit.mat.color.copy(on ? hot : accent);
          orbit.mat.opacity = on ? 1 : 0.45;
          orbit.node.scale.setScalar(on ? 1.7 : 1);
        });
        renderer.render(scene, camera);
        if (!reduced) frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);

      cleanup = () => {
        cancelAnimationFrame(frame);
        observer.disconnect();
        sphereGeo.dispose(); sphereMat.dispose(); ringMat.dispose(); ring.geometry.dispose();
        orbitGeo.dispose(); nodeGeo.dispose(); orbitMat.dispose();
        orbits.forEach(orbit => orbit.mat.dispose());
        renderer.dispose();
        renderer.domElement.remove();
      };
    }).catch(() => { if (!disposed) setFailed(true); });

    return () => {
      disposed = true;
      cleanup();
    };
  }, [models, showOrbits]);

  return <div className="scan-core" ref={host} aria-hidden="true">{failed ? fallback : null}</div>;
}
