/**
 * 体素小人：头/身/四肢 BoxGeometry 拼装（共 7 个 draw call，含像素脸面片）。
 * 位置/朝向阻尼跟随目标（WS 实时状态映射），走动时四肢摆动、静止时轻微待机摆臂。
 */
import {
  BoxGeometry,
  CanvasTexture,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  NearestFilter,
  PlaneGeometry,
  SRGBColorSpace,
} from "three";
import { damp, dampAngle } from "./math";

/** 像素脸纹理（8×6 逻辑像素：眼睛+嘴，NearestFilter 保持体素感）。 */
function createFaceTexture(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 12;
  const ctx = canvas.getContext("2d");
  if (ctx !== null) {
    ctx.clearRect(0, 0, 16, 12);
    // 眼白
    ctx.fillStyle = "#f4f4f4";
    ctx.fillRect(2, 4, 4, 3);
    ctx.fillRect(10, 4, 4, 3);
    // 瞳孔（发光青色，AI 感）
    ctx.fillStyle = "#3fd8e8";
    ctx.fillRect(4, 4, 2, 3);
    ctx.fillRect(10, 4, 2, 3);
    // 嘴
    ctx.fillStyle = "#6b4a30";
    ctx.fillRect(6, 9, 4, 1);
  }
  const tex = new CanvasTexture(canvas);
  tex.magFilter = NearestFilter;
  tex.minFilter = NearestFilter;
  tex.colorSpace = SRGBColorSpace;
  return tex;
}

export class Avatar {
  readonly group = new Group();

  private readonly legL = new Group();
  private readonly legR = new Group();
  private readonly armL = new Group();
  private readonly armR = new Group();

  private readonly headGeo = new BoxGeometry(0.52, 0.52, 0.52);
  private readonly bodyGeo = new BoxGeometry(0.56, 0.68, 0.3);
  private readonly limbGeo = new BoxGeometry(0.22, 0.66, 0.22);
  private readonly faceGeo = new PlaneGeometry(0.44, 0.3);

  private readonly matHead = new MeshLambertMaterial({ color: 0xc98f5f });
  private readonly matBody = new MeshLambertMaterial({ color: 0x3d7df0 });
  private readonly matLeg = new MeshLambertMaterial({ color: 0x2c4470 });
  private readonly faceTexture = createFaceTexture();
  private readonly matFace = new MeshBasicMaterial({ map: this.faceTexture, transparent: true });

  private targetX = 0;
  private targetY = 3;
  private targetZ = 0;
  private targetYaw = 0;
  private walkPhase = 0;
  private moveEnergy = 0;

  constructor() {
    const body = new Mesh(this.bodyGeo, this.matBody);
    body.position.y = 1.0;

    const head = new Mesh(this.headGeo, this.matHead);
    head.position.y = 1.6;

    const face = new Mesh(this.faceGeo, this.matFace);
    face.position.set(0, 1.62, 0.27);

    const legMeshL = new Mesh(this.limbGeo, this.matLeg);
    legMeshL.position.y = -0.33;
    this.legL.add(legMeshL);
    this.legL.position.set(-0.14, 0.66, 0);

    const legMeshR = new Mesh(this.limbGeo, this.matLeg);
    legMeshR.position.y = -0.33;
    this.legR.add(legMeshR);
    this.legR.position.set(0.14, 0.66, 0);

    const armMeshL = new Mesh(this.limbGeo, this.matBody);
    armMeshL.position.y = -0.28;
    armMeshL.scale.set(0.8, 1, 0.8);
    this.armL.add(armMeshL);
    this.armL.position.set(-0.39, 1.3, 0);

    const armMeshR = new Mesh(this.limbGeo, this.matBody);
    armMeshR.position.y = -0.28;
    armMeshR.scale.set(0.8, 1, 0.8);
    this.armR.add(armMeshR);
    this.armR.position.set(0.39, 1.3, 0);

    this.group.add(body, head, face, this.legL, this.legR, this.armL, this.armR);
    this.group.position.set(0, 3, 0);
  }

  /** 直接落位（初始化/传送/回绕跳变，不做插值滑行）。 */
  snap(x: number, y: number, z: number): void {
    this.targetX = x;
    this.targetY = y;
    this.targetZ = z;
    this.group.position.set(x, y, z);
    this.moveEnergy = 0;
  }

  /** 设定移动目标；moved=true 表示这是一次实际位移（触发走路动画）。 */
  setTarget(x: number, y: number, z: number, yaw: number | null, moved: boolean): void {
    this.targetX = x;
    this.targetY = y;
    this.targetZ = z;
    if (yaw !== null) this.targetYaw = yaw;
    if (moved) this.moveEnergy = 1;
  }

  update(dt: number, time: number): void {
    this.moveEnergy = Math.max(0, this.moveEnergy - dt * 1.6);
    const e = this.moveEnergy;

    const p = this.group.position;
    p.x = damp(p.x, this.targetX, 9, dt);
    p.y = damp(p.y, this.targetY, 9, dt);
    p.z = damp(p.z, this.targetZ, 9, dt);
    this.group.rotation.y = dampAngle(this.group.rotation.y, this.targetYaw, 8, dt);

    this.walkPhase += dt * (4 + 7 * e);
    const swing = Math.sin(this.walkPhase) * 0.75 * e;
    const idleSway = Math.sin(time * 1.7) * 0.06 * (1 - e);
    this.legL.rotation.x = swing;
    this.legR.rotation.x = -swing;
    this.armL.rotation.x = -swing * 0.85;
    this.armR.rotation.x = swing * 0.85;
    this.armL.rotation.z = idleSway + 0.03;
    this.armR.rotation.z = -idleSway - 0.03;
  }

  dispose(): void {
    this.headGeo.dispose();
    this.bodyGeo.dispose();
    this.limbGeo.dispose();
    this.faceGeo.dispose();
    this.matHead.dispose();
    this.matBody.dispose();
    this.matLeg.dispose();
    this.matFace.dispose();
    this.faceTexture.dispose();
  }
}
