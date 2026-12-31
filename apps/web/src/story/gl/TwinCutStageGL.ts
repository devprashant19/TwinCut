import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { MeshSurfaceSampler } from "three/examples/jsm/math/MeshSurfaceSampler.js";

export interface StageState {
  camX: number;
  camY: number;
  camZ: number;
  lookY: number;
  rx: number;
  ry: number;
  lensY: number;
  morph: number;
  uMorph: number;
  scatter: number;
  tunnel: number;
  embers: number;
  beamIn: number;
  beamOut: number;
  uSplines: number;
  sweep: number;
  horizon: number;
  warp: number;
  spin: number;
}

export const INITIAL_STAGE: StageState = {
  camX: 0,
  camY: 0.45,
  camZ: 6.2,
  lookY: 0,
  rx: 0.56,
  ry: 0.0,
  lensY: -1.42,
  morph: 0.08,
  uMorph: 0.32,
  scatter: 0.0,
  tunnel: 1.0,
  embers: 1.0,
  beamIn: 0.65,
  beamOut: 0.65,
  uSplines: 0.92,
  sweep: 0.0,
  horizon: 0.0,
  warp: 0.0,
  spin: 0.0,
};

const GLSL_SIMPLEX = /* glsl */ `
vec3 mod289(vec3 x){return x-floor(x*(1./289.))*289.;}
vec4 mod289(vec4 x){return x-floor(x*(1./289.))*289.;}
vec4 permute(vec4 x){return mod289(((x*34.)+1.)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C=vec2(1./6.,1./3.);const vec4 D=vec4(0.,.5,1.,2.);
  vec3 i=floor(v+dot(v,C.yyy));vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz);vec3 l=1.-g;
  vec3 i1=min(g.xyz,l.zxy);vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx;vec3 x2=x0-i2+C.yyy;vec3 x3=x0-D.yyy;
  i=mod289(i);
  vec4 p=permute(permute(permute(
    i.z+vec4(0.,i1.z,i2.z,1.))+i.y+vec4(0.,i1.y,i2.y,1.))+i.x+vec4(0.,i1.x,i2.x,1.));
  float n_=.142857142857;vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.*floor(p*ns.z*ns.z);
  vec4 x_=floor(j*ns.z);vec4 y_=floor(j-7.*x_);
  vec4 x=x_*ns.x+ns.yyyy;vec4 y=y_*ns.x+ns.yyyy;vec4 h=1.-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy);vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.+1.;vec4 s1=floor(b1)*2.+1.;
  vec4 sh=-step(h,vec4(0.));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy;vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x);vec3 p1=vec3(a0.zw,h.y);
  vec3 p2=vec3(a1.xy,h.z);vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=norm.x;p1*=norm.y;p2*=norm.z;p3*=norm.w;
  vec4 m=max(.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.);m=m*m;
  return 42.*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}`;

function rng(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class TwinCutStageGL {
  public readonly state: StageState = { ...INITIAL_STAGE };
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private composer: EffectComposer;
  private bloomPass: UnrealBloomPass;
  private lensGroup = new THREE.Group();
  private uSplineGroup = new THREE.Group();
  private tunnelGroup = new THREE.Group();

  private ringUniforms = { uSweep: { value: 0 }, uTime: { value: 0 } };
  private glassUniforms = { uAlpha: { value: 0.9 } };
  private glintUniforms = { uTime: { value: 0 }, uAlpha: { value: 1 } };
  private splineUniforms = { uTime: { value: 0 }, uAlpha: { value: 0.9 } };
  private beamInUniforms = { uTime: { value: 0 }, uAlpha: { value: 0.65 } };
  private beamOutUniforms = { uTime: { value: 0 }, uAlpha: { value: 0.65 } };
  private particleUniforms = {
    uTime: { value: 0 },
    uMorph: { value: 0.08 },
    uUMorph: { value: 0.32 },
    uScatter: { value: 0 },
    uRatio: { value: 1 },
  };
  private emberUniforms = { uTime: { value: 0 }, uAlpha: { value: 1 }, uRatio: { value: 1 } };
  private dustUniforms = { uTime: { value: 0 }, uRatio: { value: 1 } };
  private tunnelUniforms = { uTime: { value: 0 }, uAlpha: { value: 1 } };
  private horizonUniforms = { uTime: { value: 0 }, uAlpha: { value: 0 } };
  private warpUniforms = { uTime: { value: 0 }, uAlpha: { value: 0 } };

  private ringMesh?: THREE.Mesh;
  private glassMesh?: THREE.Mesh;
  private dustPoints?: THREE.Points;
  private floorLines: THREE.Line[] = [];
  private rafId = 0;
  private startMs = performance.now();
  private pointerX = 0;
  private pointerY = 0;
  private smoothPX = 0;
  private smoothPY = 0;
  private reducedMotion: boolean;
  private destroyed = false;
  /** The most points for each pixel of the page. All of it glows, so more than this is hard to see. */
  private sharpness = 1.5;
  private lastTick = 0;
  private slow = 0;
  private horizonMesh?: THREE.Mesh;
  private warpLines?: THREE.LineSegments;

  constructor(canvas: HTMLCanvasElement, reducedMotion = false) {
    this.reducedMotion = reducedMotion;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, this.sharpness);

    // The canvas gets a finished picture, so smooth edges would cost much and change nothing.
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
    this.renderer.setSize(w, h, false);
    this.renderer.setPixelRatio(dpr);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.96;
    this.renderer.setClearColor(new THREE.Color(0x02080a), 1);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x041418, 0.044);

    this.camera = new THREE.PerspectiveCamera(44, w / h, 0.1, 120);
    this.camera.position.set(0, 0.45, 6.2);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();

    const key = new THREE.DirectionalLight(0xa8ffe8, 2.2);
    key.position.set(3, 5, 4);
    this.scene.add(key);

    const cyanRim = new THREE.PointLight(0x1ce8ff, 18, 22);
    cyanRim.position.set(-4.2, -1.6, 2.4);
    this.scene.add(cyanRim);

    const emeraldRim = new THREE.PointLight(0x39ff88, 16, 20);
    emeraldRim.position.set(3.8, -1.2, 2.2);
    this.scene.add(emeraldRim);

    this.scene.add(this.lensGroup);
    this.scene.add(this.uSplineGroup);
    this.scene.add(this.tunnelGroup);

    this.buildCradleLens();
    this.buildTwinUBranchSplines();
    this.buildParticles();
    this.buildBeams();
    this.buildEmbers();
    this.buildTunnel();
    this.buildDust();
    this.buildHorizon();
    this.buildWarp();

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(w, h), 0.62, 0.56, 0.64);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());

    this.onResize();
    window.addEventListener("resize", this.onResize);
    window.addEventListener("pointermove", this.onPointerMove, { passive: true });
    this.tick();
  }

  private buildCradleLens(): void {
    const ringGeo = new THREE.TorusGeometry(1.3, 0.28, 64, 200);
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0x0b262a,
      metalness: 0.96,
      roughness: 0.14,
      emissive: new THREE.Color(0x004d40),
      emissiveIntensity: 0.45,
      transparent: true,
    });
    ringMat.onBeforeCompile = (sh) => {
      sh.uniforms.uSweep = this.ringUniforms.uSweep;
      sh.uniforms.uTime = this.ringUniforms.uTime;
      sh.vertexShader = `varying vec3 vObjPos;\n${sh.vertexShader}`.replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nvObjPos=position;",
      );
      sh.fragmentShader = `${GLSL_SIMPLEX}
        uniform float uSweep,uTime;
        varying vec3 vObjPos;
        ${sh.fragmentShader}`.replace(
        "#include <dithering_fragment>",
        `float n=snoise(vObjPos*2.4+vec3(0.,uTime*.15,0.));
         float sweep=(vObjPos.x+vObjPos.y*.38+1.85)/3.6;
         float edge=smoothstep(uSweep-.12,uSweep+.02,sweep+n*.18);
         if(uSweep>.001){
           if(edge<.04) discard;
           float glow=smoothstep(.52,.04,edge);
           vec3 aura=mix(vec3(.11,.91,1.),vec3(.22,1.,.53),clamp((vObjPos.x+1.3)/2.6,0.,1.));
           gl_FragColor.rgb+=aura*glow*4.5;
         } else {
           float arc=smoothstep(-.6,1.2,vObjPos.y);
           vec3 bgTint=mix(vec3(.11,.91,1.),vec3(.22,1.,.53),.5+.5*sin(vObjPos.x*1.5+uTime*.6));
           gl_FragColor.rgb+=bgTint*(1.-arc)*.18;
         }
         #include <dithering_fragment>`,
      );
    };
    this.ringMesh = new THREE.Mesh(ringGeo, ringMat);
    this.lensGroup.add(this.ringMesh);

    const glassGeo = new THREE.CircleGeometry(1.0, 96);
    const glassMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: { uAlpha: this.glassUniforms.uAlpha, uTime: this.ringUniforms.uTime },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main(){vUv=uv*2.-1.;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
      fragmentShader: /* glsl */ `
        uniform float uAlpha,uTime;
        varying vec2 vUv;
        void main(){
          float r=length(vUv);
          if(r>1.) discard;
          float fres=pow(r,3.4);
          vec3 col=mix(vec3(.02,.18,.20),vec3(.11,.91,1.),fres*.75);
          col=mix(col,vec3(.22,1.,.53),smoothstep(-.6,.8,vUv.x)*fres*.6);
          float pulse=.06*sin(r*12.-uTime*2.4);
          gl_FragColor=vec4(col+pulse*vec3(.22,1.,.72),(.16+fres*.55)*uAlpha);
        }`,
    });
    this.glassMesh = new THREE.Mesh(glassGeo, glassMat);
    this.lensGroup.add(this.glassMesh);

    const glintGeo = new THREE.PlaneGeometry(0.18, 0.18);
    const glintMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: this.glintUniforms,
      vertexShader: `varying vec2 vU;void main(){vU=uv-.5;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
      fragmentShader: `uniform float uTime,uAlpha;varying vec2 vU;void main(){
        float d=length(vU);
        float star=exp(-abs(vU.x)*28.)*exp(-abs(vU.y)*6.)+exp(-abs(vU.y)*28.)*exp(-abs(vU.x)*6.);
        float a=(exp(-d*12.)*.65+star*.85)*(.78+.22*sin(uTime*3.1))*uAlpha;
        gl_FragColor=vec4(vec3(.66,1.,.88),a);
      }`,
    });
    const glint = new THREE.Mesh(glintGeo, glintMat);
    glint.position.set(0.86, 0.96, 0.34);
    this.lensGroup.add(glint);
  }

  private buildTwinUBranchSplines(): void {
    // Dual U-bend parabolic splines bending symmetrically below the lens toward the central splice
    const leftCurve = new THREE.CubicBezierCurve3(
      new THREE.Vector3(-4.4, 2.3, -1.2),
      new THREE.Vector3(-3.1, -3.5, 0.2),
      new THREE.Vector3(-0.9, -3.4, 0.5),
      new THREE.Vector3(0.0, -1.42, 0.25),
    );
    const rightCurve = new THREE.CubicBezierCurve3(
      new THREE.Vector3(0.0, -1.42, 0.25),
      new THREE.Vector3(0.95, -3.4, 0.5),
      new THREE.Vector3(3.15, -3.5, 0.2),
      new THREE.Vector3(4.4, 2.3, -1.2),
    );
    const outerU = new THREE.CubicBezierCurve3(
      new THREE.Vector3(-5.2, 1.2, -1.8),
      new THREE.Vector3(-2.6, -4.4, -0.4),
      new THREE.Vector3(2.6, -4.4, -0.4),
      new THREE.Vector3(5.2, 1.2, -1.8),
    );

    const makeTubeMat = (c0: THREE.Color, c1: THREE.Color) =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: this.splineUniforms.uTime,
          uAlpha: this.splineUniforms.uAlpha,
          uColA: { value: c0 },
          uColB: { value: c1 },
        },
        vertexShader: `varying vec2 vUv;void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
        fragmentShader: `
          uniform float uTime,uAlpha;
          uniform vec3 uColA,uColB;
          varying vec2 vUv;
          void main(){
            float packet=pow(max(0.,sin(vUv.x*18.-uTime*4.2)),6.);
            float edge=1.-abs(vUv.y-.5)*2.;
            float fade=smoothstep(0.,.14,vUv.x)*smoothstep(1.,.86,vUv.x);
            vec3 col=mix(uColA,uColB,vUv.x)+vec3(.65,1.,.88)*packet*.85;
            gl_FragColor=vec4(col,(edge*.38+packet*.8)*fade*uAlpha);
          }`,
      });

    this.uSplineGroup.add(
      new THREE.Mesh(
        new THREE.TubeGeometry(leftCurve, 96, 0.042, 10, false),
        makeTubeMat(new THREE.Color(0x00b8ff), new THREE.Color(0x1ce8ff)),
      ),
    );
    this.uSplineGroup.add(
      new THREE.Mesh(
        new THREE.TubeGeometry(rightCurve, 96, 0.042, 10, false),
        makeTubeMat(new THREE.Color(0x00f5b8), new THREE.Color(0x39ff88)),
      ),
    );
    this.uSplineGroup.add(
      new THREE.Mesh(
        new THREE.TubeGeometry(outerU, 120, 0.055, 10, false),
        makeTubeMat(new THREE.Color(0x1ce8ff), new THREE.Color(0x39ff88)),
      ),
    );
  }

  private buildParticles(): void {
    const mobile = window.innerWidth < 768;
    const count = mobile ? 9000 : 18000;
    const r = rng(4217);

    const aSphere = new Float32Array(count * 3);
    const aLens = new Float32Array(count * 3);
    const aUArch = new Float32Array(count * 3);
    const aSpiral = new Float32Array(count * 3);
    const aCol = new Float32Array(count * 3);
    const aSize = new Float32Array(count);

    const dummy = new THREE.Mesh(new THREE.TorusGeometry(1.3, 0.28, 28, 80));
    const sampler = new MeshSurfaceSampler(dummy).build();
    const tmp = new THREE.Vector3();

    const cCyan = new THREE.Color(0x1ce8ff);
    const cTeal = new THREE.Color(0x00f5b8);
    const cNeon = new THREE.Color(0x39ff88);
    const cMint = new THREE.Color(0xb8ffe8);

    for (let i = 0; i < count; i++) {
      // 1. Fibonacci sphere
      const k = i + 0.5;
      const phi = Math.acos(1 - (2 * k) / count);
      const theta = Math.PI * (1 + Math.sqrt(5)) * k;
      const rad = 1.65 + r() * 0.65;
      aSphere[i * 3] = rad * Math.sin(phi) * Math.cos(theta);
      aSphere[i * 3 + 1] = rad * Math.cos(phi);
      aSphere[i * 3 + 2] = rad * Math.sin(phi) * Math.sin(theta);

      // 2. Torus lens sampler
      sampler.sample(tmp);
      aLens[i * 3] = tmp.x + (r() - 0.5) * 0.06;
      aLens[i * 3 + 1] = tmp.y + (r() - 0.5) * 0.06;
      aLens[i * 3 + 2] = tmp.z + (r() - 0.5) * 0.06;

      // 3. Parabolic U-arch cradle
      const u = r() * 2 - 1; // [-1, 1]
      const archX = u * 3.4;
      const archY = (u * u) * 2.9 - 2.15 + (r() - 0.5) * 0.26;
      const archZ = (r() - 0.5) * 0.7;
      aUArch[i * 3] = archX;
      aUArch[i * 3 + 1] = archY;
      aUArch[i * 3 + 2] = archZ;

      // 4. 3-arm logarithmic spiral galaxy
      const arm = i % 3;
      const gr = Math.pow(r(), 0.7) * 5.2;
      const angle = arm * ((Math.PI * 2) / 3) + gr * 1.15 + (r() - 0.5) * 0.42;
      aSpiral[i * 3] = Math.cos(angle) * gr;
      aSpiral[i * 3 + 1] = (r() - 0.5) * 0.34 * (1 + gr * 0.14);
      aSpiral[i * 3 + 2] = Math.sin(angle) * gr;

      const pick = r();
      const col = pick < 0.36 ? cCyan : pick < 0.68 ? cTeal : pick < 0.92 ? cNeon : cMint;
      aCol[i * 3] = col.r;
      aCol[i * 3 + 1] = col.g;
      aCol[i * 3 + 2] = col.b;
      aSize[i] = 0.75 + r() * 2.1;
    }
    dummy.geometry.dispose();

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(aSphere, 3));
    geo.setAttribute("aLens", new THREE.BufferAttribute(aLens, 3));
    geo.setAttribute("aUArch", new THREE.BufferAttribute(aUArch, 3));
    geo.setAttribute("aSpiral", new THREE.BufferAttribute(aSpiral, 3));
    geo.setAttribute("aCol", new THREE.BufferAttribute(aCol, 3));
    geo.setAttribute("aSize", new THREE.BufferAttribute(aSize, 1));

    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: this.particleUniforms,
      vertexShader: /* glsl */ `
        attribute vec3 aLens,aUArch,aSpiral,aCol;
        attribute float aSize;
        uniform float uTime,uMorph,uUMorph,uScatter,uRatio;
        varying vec3 vCol;varying float vA;
        void main(){
          vec3 base=mix(position,aLens,uMorph);
          base=mix(base,aUArch,uUMorph);
          float gr=length(aSpiral.xz);
          float spin=uTime*(1.6/(0.8+gr*.35));
          float cs=cos(spin),sn=sin(spin);
          vec3 gal=vec3(aSpiral.x*cs-aSpiral.z*sn,aSpiral.y,aSpiral.x*sn+aSpiral.z*cs);
          float tilt=0.62;float ct=cos(tilt),st=sin(tilt);
          gal=vec3(gal.x,gal.y*ct-gal.z*st,gal.y*st+gal.z*ct);
          vec3 pos=mix(base,gal,uScatter);
          pos.y+=sin(uTime*.8+pos.x*1.2)*.04*(1.-uScatter*.6);
          vec4 mv=modelViewMatrix*vec4(pos,1.);
          gl_PointSize=aSize*uRatio*(12.5/max(1.,-mv.z));
          gl_Position=projectionMatrix*mv;
          vCol=aCol;
          vA=max(.18,.44+.16*uUMorph-.14*uScatter);
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vCol;varying float vA;
        void main(){
          float d=length(gl_PointCoord-.5);
          if(d>.5) discard;
          float core=exp(-d*7.5);
          gl_FragColor=vec4(vCol,core*vA);
        }`,
    });

    const pts = new THREE.Points(geo, mat);
    this.scene.add(pts);
  }

  private buildBeams(): void {
    const makeBeam = (rTop: number, rBot: number, col: THREE.Color, uni: { uTime: { value: number }; uAlpha: { value: number } }, posY: number) => {
      const geo = new THREE.CylinderGeometry(rTop, rBot, 9, 32, 1, true);
      const mat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        uniforms: { uTime: uni.uTime, uAlpha: uni.uAlpha, uCol: { value: col } },
        vertexShader: `varying vec2 vUv;void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
        fragmentShader: `${GLSL_SIMPLEX}
          uniform float uTime,uAlpha;uniform vec3 uCol;varying vec2 vUv;
          void main(){
            float n=snoise(vec3(vUv.x*8.,vUv.y*3.-uTime*1.4,uTime*.2))*.5+.5;
            float fade=smoothstep(0.,.2,vUv.y)*smoothstep(1.,.8,vUv.y);
            gl_FragColor=vec4(uCol,n*fade*.14*uAlpha);
          }`,
      });
      const m = new THREE.Mesh(geo, mat);
      m.position.set(0, posY, -0.4);
      this.scene.add(m);
    };
    makeBeam(0.65, 0.22, new THREE.Color(0x1ce8ff), this.beamInUniforms, 3.8);
    makeBeam(0.18, 0.9, new THREE.Color(0x39ff88), this.beamOutUniforms, -4.1);
  }

  private buildEmbers(): void {
    const count = 650;
    const r = rng(9001);
    const pos = new Float32Array(count * 3);
    const seed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const a = r() * Math.PI * 2;
      const rr = 1.15 + r() * 0.4;
      pos[i * 3] = Math.cos(a) * rr;
      pos[i * 3 + 1] = Math.sin(a) * rr - 1.2;
      pos[i * 3 + 2] = (r() - 0.5) * 0.5;
      seed[i] = r();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("aSeed", new THREE.BufferAttribute(seed, 1));
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: this.emberUniforms,
      vertexShader: /* glsl */ `
        attribute float aSeed;uniform float uTime,uRatio;varying float vA,vS;
        void main(){
          float t=fract(uTime*(.12+aSeed*.18)+aSeed);
          vec3 p=position;
          p.y+=t*3.8;
          p.x+=sin(t*6.28+aSeed*10.)*.32;
          vec4 mv=modelViewMatrix*vec4(p,1.);
          gl_PointSize=(1.6+aSeed*2.2)*uRatio*(10./max(1.,-mv.z));
          gl_Position=projectionMatrix*mv;
          vA=(1.-t)*.85;
          vS=aSeed;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uAlpha;varying float vA,vS;
        void main(){
          float d=length(gl_PointCoord-.5);if(d>.5) discard;
          vec3 c=mix(vec3(.11,.91,1.),vec3(.22,1.,.53),vS);
          gl_FragColor=vec4(c,exp(-d*7.)*vA*uAlpha);
        }`,
    });
    this.scene.add(new THREE.Points(geo, mat));
  }

  private buildTunnel(): void {
    const bars = 320;
    const r = rng(1337);
    const barGeo = new THREE.BoxGeometry(0.032, 1.0, 0.032);
    const barMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: this.tunnelUniforms,
      vertexShader: /* glsl */ `
        varying float vSeed;
        void main(){
          vSeed=fract(sin(dot(vec2(instanceMatrix[3][0],instanceMatrix[3][2]),vec2(12.9898,78.233)))*43758.5453);
          gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.);
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime,uAlpha;varying float vSeed;
        void main(){
          float pulse=.45+.55*sin(uTime*1.8+vSeed*25.);
          vec3 col=mix(vec3(.04,.65,.88),vec3(.15,1.,.65),vSeed);
          gl_FragColor=vec4(col,.38*pulse*uAlpha);
        }`,
    });
    const inst = new THREE.InstancedMesh(barGeo, barMat, bars);
    const m4 = new THREE.Matrix4();
    for (let i = 0; i < bars; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const x = side * (2.6 + r() * 4.4);
      const y = (r() - 0.5) * 4.5;
      const z = -1.5 - r() * 22;
      const sy = 1.2 + r() * 3.8;
      m4.makeTranslation(x, y, z);
      m4.scale(new THREE.Vector3(1, sy, 1));
      inst.setMatrixAt(i, m4);
    }
    this.tunnelGroup.add(inst);

    for (let k = -4; k <= 4; k++) {
      const lineGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(k * 1.15, -2.55, 3),
        new THREE.Vector3(k * 0.42, -2.55, -24),
      ]);
      const lineMat = new THREE.LineBasicMaterial({
        color: k === 0 ? 0x39ff88 : k % 2 === 0 ? 0x00f5b8 : 0x1ce8ff,
        transparent: true,
        opacity: k === 0 ? 0.45 : 0.2,
      });
      const line = new THREE.Line(lineGeo, lineMat);
      this.floorLines.push(line);
      this.tunnelGroup.add(line);
    }
  }

  private buildDust(): void {
    const count = 650;
    const r = rng(777);
    const pos = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = (r() - 0.5) * 22;
      pos[i * 3 + 1] = (r() - 0.5) * 14;
      pos[i * 3 + 2] = (r() - 0.5) * 18 - 4;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: this.dustUniforms,
      vertexShader: `uniform float uTime,uRatio;void main(){
        vec3 p=position;p.y+=sin(uTime*.35+p.x)*.25;
        vec4 mv=modelViewMatrix*vec4(p,1.);
        gl_PointSize=1.4*uRatio*(12./max(1.,-mv.z));
        gl_Position=projectionMatrix*mv;
      }`,
      fragmentShader: `void main(){float d=length(gl_PointCoord-.5);if(d>.5)discard;gl_FragColor=vec4(.28,.95,.85,exp(-d*6.)*.22);}`,
    });
    this.dustPoints = new THREE.Points(geo, mat);
    this.scene.add(this.dustPoints);
  }

  private buildHorizon(): void {
    const geo = new THREE.SphereGeometry(32, 96, 64);
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.FrontSide,
      uniforms: this.horizonUniforms,
      vertexShader: `varying vec3 vN,vV;void main(){
        vec4 mv=modelViewMatrix*vec4(position,1.);
        vN=normalize(normalMatrix*normal);vV=normalize(-mv.xyz);
        gl_Position=projectionMatrix*mv;
      }`,
      fragmentShader: `uniform float uAlpha,uTime;varying vec3 vN,vV;void main(){
        float f=pow(1.-max(0.,dot(vN,vV)),4.8);
        vec3 c=mix(vec3(.04,.65,.92),vec3(.22,1.,.55),f*.8+.1*sin(uTime));
        gl_FragColor=vec4(c,f*.75*uAlpha);
      }`,
    });
    this.horizonMesh = new THREE.Mesh(geo, mat);
    this.horizonMesh.position.set(0, -40.5, -18);
    this.scene.add(this.horizonMesh);
  }

  private buildWarp(): void {
    const lines = 1200;
    const r = rng(555);
    const pos = new Float32Array(lines * 6);
    for (let i = 0; i < lines; i++) {
      const a = r() * Math.PI * 2;
      const rad = 1.4 + r() * 8.5;
      const x = Math.cos(a) * rad;
      const y = Math.sin(a) * rad * 0.65;
      const z = -r() * 24;
      pos[i * 6] = x;
      pos[i * 6 + 1] = y;
      pos[i * 6 + 2] = z;
      pos[i * 6 + 3] = x;
      pos[i * 6 + 4] = y;
      pos[i * 6 + 5] = z - (0.6 + r() * 2.1);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: this.warpUniforms,
      vertexShader: `uniform float uTime;varying float vT;void main(){
        vec3 p=position;p.z=mod(p.z+uTime*16.,24.)-24.;vT=fract(p.x+p.y);
        gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);
      }`,
      fragmentShader: `uniform float uAlpha;varying float vT;void main(){
        vec3 c=mix(vec3(.11,.91,1.),vec3(.22,1.,.53),vT);
        gl_FragColor=vec4(c,.45*uAlpha);
      }`,
    });
    this.warpLines = new THREE.LineSegments(geo, mat);
    this.scene.add(this.warpLines);
  }

  /** On a computer that is too slow for it, the picture gets coarser rather than the page rough. */
  private keepUp(now: number): void {
    const took = now - this.lastTick;
    this.lastTick = now;
    // Longer than that is no slow frame. The page was out of sight.
    if (took > 250) return;
    this.slow = Math.max(0, this.slow + (took > 21 ? 1 : -0.34));
    if (this.slow > 24 && this.sharpness > 0.75) {
      this.slow = 0;
      this.sharpness = Math.max(0.75, Math.min(this.sharpness, window.devicePixelRatio || 1) - 0.25);
      this.onResize();
    }
  }

  private onPointerMove = (e: PointerEvent): void => {
    this.pointerX = (e.clientX / window.innerWidth) * 2 - 1;
    this.pointerY = -(e.clientY / window.innerHeight) * 2 + 1;
  };

  private onResize = (): void => {
    if (this.destroyed) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, this.sharpness);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.renderer.setPixelRatio(dpr);
    this.composer.setPixelRatio(dpr);
    this.composer.setSize(w, h);
    this.bloomPass.setSize(w, h);
    this.particleUniforms.uRatio.value = dpr;
    this.emberUniforms.uRatio.value = dpr;
    this.dustUniforms.uRatio.value = dpr;
  };

  private tick = (): void => {
    if (this.destroyed) return;
    this.rafId = requestAnimationFrame(this.tick);
    this.keepUp(performance.now());
    const t = this.reducedMotion ? 0 : (performance.now() - this.startMs) * 0.001;

    this.smoothPX += (this.pointerX - this.smoothPX) * 0.045;
    this.smoothPY += (this.pointerY - this.smoothPY) * 0.045;

    const s = this.state;
    this.camera.position.set(
      s.camX + this.smoothPX * 0.22,
      s.camY + this.smoothPY * 0.14,
      s.camZ,
    );
    this.camera.lookAt(0, s.lookY, 0);

    this.lensGroup.position.set(0, s.lensY, 0);
    this.lensGroup.rotation.set(
      s.rx + this.smoothPY * 0.08,
      s.ry + this.smoothPX * 0.12 + s.spin * 0.6,
      t * 0.05,
    );
    this.uSplineGroup.position.set(0, Math.min(0, s.lensY * 0.25), 0);
    this.uSplineGroup.rotation.y = this.smoothPX * 0.06;

    this.ringUniforms.uSweep.value = s.sweep;
    this.ringUniforms.uTime.value = t;
    this.glassUniforms.uAlpha.value = Math.max(0, 1 - s.sweep * 1.4);
    this.glintUniforms.uTime.value = t;
    this.glintUniforms.uAlpha.value = Math.max(0, 1 - s.sweep);
    this.splineUniforms.uTime.value = t;
    this.splineUniforms.uAlpha.value = s.uSplines;
    this.beamInUniforms.uTime.value = t;
    this.beamInUniforms.uAlpha.value = s.beamIn;
    this.beamOutUniforms.uTime.value = t;
    this.beamOutUniforms.uAlpha.value = s.beamOut;
    this.particleUniforms.uTime.value = t;
    this.particleUniforms.uMorph.value = s.morph;
    this.particleUniforms.uUMorph.value = s.uMorph;
    this.particleUniforms.uScatter.value = s.scatter;
    this.emberUniforms.uTime.value = t;
    this.emberUniforms.uAlpha.value = s.embers;
    this.dustUniforms.uTime.value = t;
    this.tunnelUniforms.uTime.value = t;
    this.tunnelUniforms.uAlpha.value = s.tunnel;
    this.horizonUniforms.uTime.value = t;
    this.horizonUniforms.uAlpha.value = s.horizon;
    this.warpUniforms.uTime.value = t;
    this.warpUniforms.uAlpha.value = s.warp;

    if (this.ringMesh) this.ringMesh.visible = s.sweep < 0.99;
    if (this.glassMesh) this.glassMesh.visible = s.sweep < 0.95;
    this.tunnelGroup.visible = s.tunnel > 0.02;
    this.uSplineGroup.visible = s.uSplines > 0.02;
    if (this.horizonMesh) this.horizonMesh.visible = s.horizon > 0.005;
    if (this.warpLines) this.warpLines.visible = s.warp > 0.005;
    for (const ln of this.floorLines) {
      const m = ln.material as THREE.LineBasicMaterial;
      m.opacity = 0.28 * s.tunnel;
    }

    this.composer.render();
  };

  public destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    window.removeEventListener("resize", this.onResize);
    window.removeEventListener("pointermove", this.onPointerMove);
    this.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry.dispose();
      const mat = (obj as THREE.Mesh).material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    });
    this.composer.dispose();
    this.renderer.dispose();
  }
}
